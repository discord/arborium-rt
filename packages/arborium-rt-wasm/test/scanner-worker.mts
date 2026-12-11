import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

// Shared harness for scanner regression tests.
//
// A scanner that spins never returns to the parser, and a hung wasm call would
// hang the vitest worker with it. Each case therefore runs in its own worker
// thread, which `runCase` terminates on timeout so a regression fails instead
// of hanging the suite.
//
// The worker also isolates the runtime: a corrupted heap from one case can't
// leak into the next.

/** Another grammar build to test instead of the default one, e.g. one made
 * with a scanner patch reverted, to check that a case fails without the patch.
 * An empty value counts as unset. */
const GRAMMARS_OVERRIDE = process.env.ARBORIUM_RT_TEST_GRAMMARS || undefined;

/** Where `build wasm grammar` writes each grammar's wasm and queries, unless
 * `ARBORIUM_RT_TEST_GRAMMARS` names another build. */
const GRAMMARS_DIR =
	GRAMMARS_OVERRIDE ??
	fileURLToPath(new URL("../../../target/grammars", import.meta.url));
const DIST_INDEX = new URL("../dist/index.js", import.meta.url).href;

/** Well above a normal parse of these inputs. */
const WORKER_TIMEOUT_MS = 10_000;

/** Outlasts the worker timeout so a hang is reported by `runCase`, which
 * also terminates the spinning worker, rather than by vitest. */
export const TEST_TIMEOUT_MS = WORKER_TIMEOUT_MS + 5_000;

export interface Case {
	lang: string;
	text: string;
	/** Highlighted after `text` in the same runtime, so damage `text` did to
	 * the runtime's memory shows up as a crash or as different captures. */
	followUp?: string;
}

/** Raw query captures, as `[capture, source text]` pairs. */
export type Captures = [string, string][];

export interface CaseResult {
	captures: Captures;
	/** Whether highlighting `Case.text` ran out of fuel, i.e. its parse or
	 * query was abandoned part-way. */
	outOfFuel: boolean;
	/** Captures for `Case.followUp`, when one was given. */
	followUpCaptures?: Captures;
}

// Runs in the worker. Plain JS so it pulls the ESM runtime in with a dynamic import.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { readFile } = require("node:fs/promises");
(async () => {
	const { distIndex, dir, lang, text, followUp } = workerData;
	const { loadArboriumRuntime } = await import(distIndex);
	const [wasm, highlights] = await Promise.all([
		readFile(dir + "tree-sitter-" + lang + ".wasm"),
		readFile(dir + "highlights.scm", "utf8"),
	]);
	const runtime = await loadArboriumRuntime();
	const grammar = await runtime.loadGrammar({
		languageId: lang,
		languageExport: "tree_sitter_" + lang,
		wasm,
		highlights,
	});
	const highlight = (source) => {
		const session = grammar.createSession();
		session.setText(source);
		const { spans, out_of_fuel: outOfFuel } = session.parse();
		// Exercise the themed pipeline too; it reparses nothing but runs the
		// full query/dedup path over the same tree.
		session.highlightToSpans();
		session.free();
		return {
			captures: spans.map((s) => [s.capture, source.slice(s.start, s.end)]),
			outOfFuel,
		};
	};
	const { captures, outOfFuel } = highlight(text);
	const followUpCaptures =
		followUp === undefined ? undefined : highlight(followUp).captures;
	grammar.unregister();
	parentPort.postMessage({ captures, outOfFuel, followUpCaptures });
})().catch((err) => {
	parentPort.postMessage({ error: String(err && err.stack ? err.stack : err) });
});
`;

const grammarDir = (lang: string) => join(GRAMMARS_DIR, lang);

/** Whether `lang` has been built. The package's `pretest` only packages
 * json, so the grammars these suites need are there only after a
 * `build wasm grammars` run. */
export const grammarBuilt = (lang: string) =>
	existsSync(join(grammarDir(lang), `tree-sitter-${lang}.wasm`));

/** True when a suite for `lang` should be skipped: the grammar isn't built,
 * this isn't CI (which builds every grammar and must not skip any), and no
 * build was named with `ARBORIUM_RT_TEST_GRAMMARS`. A named build is expected
 * to have every grammar under test, so a mistyped path or a missing grammar
 * fails the case instead of skipping it and passing the run. */
export const skipWithoutGrammar = (lang: string) =>
	!grammarBuilt(lang) && !process.env.CI && GRAMMARS_OVERRIDE === undefined;

export function runCase({ lang, text, followUp }: Case): Promise<CaseResult> {
	if (!grammarBuilt(lang)) {
		return Promise.reject(
			new Error(
				`${lang} grammar not found in ${grammarDir(lang)}; build it with \`./scripts/arborium-rt build wasm grammars ${lang}\``,
			),
		);
	}
	return new Promise((resolve, reject) => {
		const worker = new Worker(WORKER_SOURCE, {
			eval: true,
			workerData: {
				distIndex: DIST_INDEX,
				dir: `${grammarDir(lang)}/`,
				lang,
				text,
				followUp,
			},
		});
		const timer = setTimeout(() => {
			void worker.terminate();
			reject(
				new Error(
					`${lang} parse did not finish within ${WORKER_TIMEOUT_MS} ms (scanner hang?)`,
				),
			);
		}, WORKER_TIMEOUT_MS);
		worker.once("message", (msg: CaseResult & { error?: string }) => {
			clearTimeout(timer);
			void worker.terminate();
			if (msg.error) reject(new Error(msg.error));
			else resolve(msg);
		});
		worker.once("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		worker.once("exit", (code) => {
			clearTimeout(timer);
			reject(
				new Error(`${lang} worker exited (code ${code}) without a result`),
			);
		});
	});
}

export const capturesOf = (result: CaseResult, capture: string) =>
	result.captures.filter(([c]) => c === capture).map(([, text]) => text);
