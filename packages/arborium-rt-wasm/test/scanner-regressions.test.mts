import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";

// Regression tests for scanner bugs fixed by patch 0009.
//
// A scanner that spins never returns to the parser, and a hung wasm call would
// hang the vitest worker with it. Each case therefore runs in its own worker
// thread, which the test terminates on timeout so a regression fails instead
// of hanging the suite.
//
// The worker also isolates the runtime: a corrupted heap from one case can't
// leak into the next.

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DIST_INDEX = new URL("../dist/index.js", import.meta.url).href;

/** Well above a normal parse of these few-hundred-byte inputs. */
const WORKER_TIMEOUT_MS = 10_000;

/** Outlasts the worker timeout so a hang is reported by `runCase`, which
 * also terminates the spinning worker, rather than by vitest. */
const TEST_TIMEOUT_MS = WORKER_TIMEOUT_MS + 5_000;

interface Case {
	lang: string;
	text: string;
}

interface CaseResult {
	/** Raw query captures, as `[capture, source text]` pairs. */
	captures: [string, string][];
}

// Runs in the worker. Plain JS so it pulls the ESM runtime in with a dynamic import.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { readFile } = require("node:fs/promises");
(async () => {
	const { distIndex, root, lang, text } = workerData;
	const { loadArboriumRuntime } = await import(distIndex);
	const dir = root + "target/grammars/" + lang + "/";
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
	const session = grammar.createSession();
	session.setText(text);
	const { spans } = session.parse();
	// Exercise the themed pipeline too; it reparses nothing but runs the
	// full query/dedup path over the same tree.
	session.highlightToSpans();
	session.free();
	grammar.unregister();
	parentPort.postMessage({
		captures: spans.map((s) => [s.capture, text.slice(s.start, s.end)]),
	});
})().catch((err) => {
	parentPort.postMessage({ error: String(err && err.stack ? err.stack : err) });
});
`;

function runCase({ lang, text }: Case): Promise<CaseResult> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(WORKER_SOURCE, {
			eval: true,
			workerData: { distIndex: DIST_INDEX, root: REPO_ROOT, lang, text },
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

const capturesOf = (result: CaseResult, capture: string) =>
	result.captures.filter(([c]) => c === capture).map(([, text]) => text);

// Perl
// After an autoquote-candidate bareword (`foo` in `(foo => 1)` or `$h{foo}`),
// the scanner would skip a trailing `#` comment by looking for a newline.
// At end of input the the column never returns to 0, so the scan would spin forever.
// Therefore, any document ending in `bareword # comment` with no trailing newline
// could hang (before our fix checking for EOF as well).
describe("perl scanner: comment skip at end of input", () => {
	// Each input ends inside the comment with no newline, which is what kept
	// the column from ever reaching 0.
	it.each([
		["fat-comma bareword", "my %h = (foo # trailing comment"],
		["brace-subscript bareword", "my $x = $h{foo # trailing comment"],
		["bare `#` after bareword", "foo #"],
	])(
		"terminates on a %s followed by a comment at EOF",
		async (_name, text) => {
			const result = await runCase({ lang: "perl", text });
			expect(Array.isArray(result.captures)).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"still highlights a bareword followed by a comment mid-file",
		async () => {
			const text = "my %h = (foo # comment\n  => 1);\nprint 'done';\n";
			const result = await runCase({ lang: "perl", text });
			expect(capturesOf(result, "comment")).toContain("# comment");
		},
		TEST_TIMEOUT_MS,
	);
});

// PHP
// There was a subtle out-of-bounds write when closing a heredoc/nowdoc.
describe("php scanner: heredoc stack on close", () => {
	// Several heredocs/nowdocs in sequence, with code after each close: every
	// close used to wrap the stack size, and the following serialize/push
	// walked off the end of the array.
	const text = [
		"<?php",
		"$a = <<<EOT",
		"first $x",
		"EOT;",
		"$b = <<<'NOW'",
		"second",
		"NOW;",
		"$c = <<<EOT",
		"third",
		"EOT;",
		"echo $a . $b . $c;",
		"",
	].join("\n");

	it(
		"parses sequential heredocs and nowdocs without corrupting the scanner",
		async () => {
			const result = await runCase({ lang: "php", text });
			const strings = capturesOf(result, "string");
			expect(strings.some((s) => s.includes("first"))).toBe(true);
			expect(strings.some((s) => s.includes("second"))).toBe(true);
			expect(strings.some((s) => s.includes("third"))).toBe(true);
			// The statement after the last close is still parsed as code.
			expect(capturesOf(result, "variable")).toContain("$c");
		},
		TEST_TIMEOUT_MS,
	);
});

// TLA+
// There was a subtle out-of-bounds write when closing a PlusCal block
describe("tlaplus scanner: PlusCal context stack on close", () => {
	// Two PlusCal blocks in one module: closing the first used to wrap the
	// context stack's size, so the second's push (and every serialize in
	// between) went out of bounds.
	const algorithm = (name: string) =>
		[
			`(* --algorithm ${name}`,
			"variables x = 0;",
			"begin",
			"  x := x + 1;",
			"end algorithm; *)",
		].join("\n");
	const text = [
		"---- MODULE Spec ----",
		"EXTENDS Naturals",
		algorithm("First"),
		algorithm("Second"),
		"Next == TRUE",
		"====",
		"",
	].join("\n");

	it(
		"parses consecutive PlusCal algorithms without corrupting the scanner",
		async () => {
			const result = await runCase({ lang: "tlaplus", text });
			const modules = capturesOf(result, "module");
			expect(modules).toContain("First");
			expect(modules).toContain("Second");
		},
		TEST_TIMEOUT_MS,
	);
});
