import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { loadArboriumRuntime } from "../dist/index.js";
import {
	JAVASCRIPT_GRAMMAR_WASM,
	JAVASCRIPT_HIGHLIGHTS_SCM,
	KOTLIN_GRAMMAR_WASM,
	KOTLIN_HIGHLIGHTS_SCM,
	MARKDOWN_GRAMMAR_WASM,
	MARKDOWN_HIGHLIGHTS_SCM,
	MARKDOWN_INJECTIONS_SCM,
} from "./artifacts.mts";
import {
	runCase,
	skipWithoutGrammar,
	TEST_TIMEOUT_MS,
} from "./scanner-worker.mjs";

// Coverage for the parse side of the fuel pool. Parsing is metered in the
// same fuel as queries (`PARSE_FUEL_PER_*` in arborium-plugin-runtime), and
// one highlight call's pool (`HIGHLIGHT_FUEL` in src/highlight.rs) covers
// every parse and every query it runs: the primary parse (which `setText`
// runs on the whole pool, and highlighting then charges), the primary query,
// and each injected block's parse and query in document order. A parse that
// runs out is abandoned, leaving no tree, and its language is reported as out
// of fuel just as a cut-off query's is.
//
// Two parse-side attack shapes, both in error recovery:
//
// - Repeated kotlin `-}`: one parser operation costs 5–10x an ordinary one,
//   and the operations needed roughly double each time the input doubles.
//   4 KB of it takes ~3 s to parse unbounded.
// - An unterminated javascript template literal: recovery keeps growing one
//   ERROR node and rebuilds it from all of its children for every token it
//   skips, so the work is quadratic while the operation count stays linear.
//   50 KB takes ~2 s to parse unbounded.

/** Mirrors `HIGHLIGHT_FUEL` in src/highlight.rs. */
const HIGHLIGHT_FUEL = 110_000_000;

const SUPERLINEAR_KOTLIN = "-}".repeat(2000);

async function loadGrammars(
	runtime: Awaited<ReturnType<typeof loadArboriumRuntime>>,
) {
	const [
		markdownWasm,
		markdownHighlights,
		markdownInjections,
		kotlinWasm,
		kotlinHighlights,
	] = await Promise.all([
		readFile(MARKDOWN_GRAMMAR_WASM),
		readFile(MARKDOWN_HIGHLIGHTS_SCM, "utf8"),
		readFile(MARKDOWN_INJECTIONS_SCM, "utf8"),
		readFile(KOTLIN_GRAMMAR_WASM),
		readFile(KOTLIN_HIGHLIGHTS_SCM, "utf8"),
	]);
	const markdown = await runtime.loadGrammar({
		languageId: "markdown",
		languageExport: "tree_sitter_markdown",
		wasm: markdownWasm,
		highlights: markdownHighlights,
		injections: markdownInjections,
	});
	const kotlin = await runtime.loadGrammar({
		languageId: "kotlin",
		languageExport: "tree_sitter_kotlin",
		wasm: kotlinWasm,
		highlights: kotlinHighlights,
	});
	return { markdown, kotlin };
}

it("abandons a parse that drains the pool", async () => {
	const runtime = await loadArboriumRuntime();
	const { markdown, kotlin } = await loadGrammars(runtime);
	const session = kotlin.createSession();
	try {
		const start = performance.now();
		session.setText(SUPERLINEAR_KOTLIN);
		const elapsed = performance.now() - start;

		// An abandoned parse leaves the session with no tree. Highlighting
		// reports that the way it reports a cut-off query: out of fuel, with
		// whatever was resolved, which here is nothing.
		const result = session.highlightToSpans();
		expect(result.spans).toEqual([]);
		expect(result.outOfFuelLanguages).toEqual(["kotlin"]);
		// The parse spent the whole pool and stopped within a tick of it;
		// nothing was left for a query.
		expect(result.fuelUsed).toBeGreaterThanOrEqual(HIGHLIGHT_FUEL);
		expect(result.fuelUsed).toBeLessThan(HIGHLIGHT_FUEL * 1.05);
		expect(result.parseFuelUsed).toBe(result.fuelUsed);

		// The raw parse says the same thing.
		const parsed = session.parse();
		expect(parsed.spans).toEqual([]);
		expect(parsed.out_of_fuel).toBe(true);

		// The fuel assertions above are the real check. This is a loose
		// backstop with headroom for a slow CI box: ~250 ms locally (CI has
		// taken ~1.3 s), against ~3 s unbounded.
		expect(elapsed).toBeLessThan(3000);
	} finally {
		session.free();
		markdown.unregister();
		kotlin.unregister();
	}
});

it("charges recovery that keeps rebuilding one ERROR node", async () => {
	// Rebuilding the ERROR node summarizes ~N²/2 children over N skipped
	// tokens, while every other term in the parse cost model grows linearly.
	// Measured, this input's parse fuel is ~4,400·N + N² for N repeats of
	// `a `, the N² being the summarized-children charge. At N = 12,500 the
	// linear terms come to ~55e6, half the pool, and the summarized children
	// bring it to ~210e6, so it runs out of fuel only because that charge
	// is there. (At N = 25,000 the linear terms alone already come to about
	// the pool, which is why an out-of-fuel check can't be the guard at
	// that size.)
	const runtime = await loadArboriumRuntime();
	const [wasm, highlights] = await Promise.all([
		readFile(JAVASCRIPT_GRAMMAR_WASM),
		readFile(JAVASCRIPT_HIGHLIGHTS_SCM, "utf8"),
	]);
	const javascript = await runtime.loadGrammar({
		languageId: "javascript",
		languageExport: "tree_sitter_javascript",
		wasm,
		highlights,
	});
	const session = javascript.createSession();
	try {
		const start = performance.now();
		session.setText(`\`${"a ".repeat(12_500)}`);
		const elapsed = performance.now() - start;

		const result = session.highlightToSpans();
		expect(result.spans).toEqual([]);
		expect(result.outOfFuelLanguages).toEqual(["javascript"]);
		expect(result.parseFuelUsed).toBeGreaterThanOrEqual(HIGHLIGHT_FUEL);
		expect(result.parseFuelUsed).toBeLessThan(HIGHLIGHT_FUEL * 1.05);
		// The fuel assertions above are the real check. This is a loose
		// backstop: ~290 ms locally, but CI runners have taken over 1.3 s
		// while other test files run in parallel.
		expect(elapsed).toBeLessThan(3000);
	} finally {
		session.free();
		javascript.unregister();
	}
});

it("starts the next parse fresh after abandoning one", async () => {
	// tree-sitter resumes an abandoned parse on the next call unless the
	// parser is reset, which would parse the new text as a continuation of
	// the old.
	const runtime = await loadArboriumRuntime();
	const { markdown, kotlin } = await loadGrammars(runtime);
	const session = kotlin.createSession();
	try {
		session.setText(SUPERLINEAR_KOTLIN);
		expect(session.highlightToSpans().outOfFuelLanguages).toEqual(["kotlin"]);

		session.setText('fun main() {\n    println("hi")\n}\n');
		const result = session.highlightToSpans();
		expect(result.spans.length).toBeGreaterThan(0);
		expect(result.outOfFuelLanguages).toEqual([]);
	} finally {
		session.free();
		markdown.unregister();
		kotlin.unregister();
	}
});

it("charges the parse and the query to the same pool", async () => {
	// `fuelUsed` is the whole call's cost: the primary parse (run by
	// `setText`) plus its query. The raw parse reports the query alone.
	const runtime = await loadArboriumRuntime();
	const { markdown, kotlin } = await loadGrammars(runtime);
	const session = kotlin.createSession();
	try {
		session.setText(
			'fun main(args: Array<String>) {\n    val x = listOf(1, 2, 3).map { it * 2 }\n    println("hello $x")\n}\n'.repeat(
				50,
			),
		);
		const result = session.highlightToSpans({ maxInjectionDepth: 0 });
		const queryFuel = session.parse().fuel_used;

		expect(result.outOfFuelLanguages).toEqual([]);
		expect(result.parseFuelUsed).toBeGreaterThan(0);
		expect(queryFuel).toBeGreaterThan(0);
		expect(result.fuelUsed).toBe(result.parseFuelUsed + queryFuel);
	} finally {
		session.free();
		markdown.unregister();
		kotlin.unregister();
	}
});

it("leaves the host document highlighted when an injected parse runs out", async () => {
	const runtime = await loadArboriumRuntime();
	const { markdown, kotlin } = await loadGrammars(runtime);
	const session = markdown.createSession();
	try {
		session.setText(
			["# Heading", "", "```kotlin", SUPERLINEAR_KOTLIN, "```", ""].join("\n"),
		);

		const start = performance.now();
		const result = session.highlightToSpans();
		const elapsed = performance.now() - start;

		// The injected kotlin parse drains the pool and that block is
		// skipped; the markdown around it still highlights, and only kotlin
		// is reported.
		expect(result.spans.length).toBeGreaterThan(0);
		expect(result.outOfFuelLanguages).toContain("kotlin");
		expect(result.outOfFuelLanguages).not.toContain("markdown");
		expect(result.fuelUsed).toBeLessThan(HIGHLIGHT_FUEL * 1.05);
		// Loose backstop for a slow CI box; the fuel assertions are the check.
		expect(elapsed).toBeLessThan(3000);
	} finally {
		session.free();
		markdown.unregister();
		kotlin.unregister();
	}
});

it("bounds a document's parsing by the pool, not by the number of injected blocks", async () => {
	// Each `-}` x 200 block costs ~13e6 fuel to parse, comfortably inside the
	// pool on its own. Were every injected parse given its own allotment,
	// ten of them would cost ten times one. Sharing the call's pool, the
	// first blocks drain it and the rest are reported.
	const runtime = await loadArboriumRuntime();
	const { markdown, kotlin } = await loadGrammars(runtime);

	const blocks = (count: number) => {
		const lines: string[] = [];
		for (let i = 0; i < count; i++) {
			lines.push("```kotlin", "-}".repeat(200), "```", "");
		}
		return lines.join("\n");
	};

	const session = markdown.createSession();
	try {
		// One block fits in the pool.
		session.setText(blocks(1));
		expect(session.highlightToSpans().outOfFuelLanguages).toEqual([]);

		// Ten don't, though each alone would.
		session.setText(blocks(10));
		const start = performance.now();
		const result = session.highlightToSpans();
		const elapsed = performance.now() - start;

		expect(result.outOfFuelLanguages).toEqual(["kotlin"]);
		expect(result.spans.length).toBeGreaterThan(0);
		expect(result.fuelUsed).toBeLessThan(HIGHLIGHT_FUEL * 1.05);
		// ~280 ms locally, against ~49 ms per block (~490 ms for all ten)
		// were each block given its own allotment. Loose backstop for a slow
		// CI box; the out-of-fuel assertion above is what tells the two apart.
		expect(elapsed).toBeLessThan(3000);
	} finally {
		session.free();
		markdown.unregister();
		kotlin.unregister();
	}
});

// Abandoning a parse frees its whole graph-structured stack. Upstream
// tree-sitter's stack_node_release recursed once per merged version, and
// fsharp error recovery on this 178-byte input merges enough versions that
// freeing the abandoned parse nested tens of thousands of frames deep, far
// past the wasm stack, so the overflow corrupted memory and the call trapped
// ("null function or function signature mismatch"). Patch 0012 makes it
// iterative. The fix only matters on the abandoned-parse path, so the test
// also checks the input still runs out of fuel: if a change to the fuel
// constants lets it finish, this needs a new input.
// The fix is in the host, not the grammar, so ARBORIUM_RT_TEST_GRAMMARS can't
// show this failing without it; that needs a host built with 0012 reverted.
// Runs in a worker so a regression can't take the test process down.
it.skipIf(skipWithoutGrammar("fsharp"))(
	"frees an abandoned parse with many merged stack versions",
	async () => {
		const text = `let C(=let=\n| \n${"            \n  \n".repeat(10)} | `;
		const followUp = 'let add x y = x + y\nprintfn "%d" (add 1 2)\n';
		const [attacked, fresh] = await Promise.all([
			runCase({ lang: "fsharp", text, followUp }),
			runCase({ lang: "fsharp", text: followUp }),
		]);
		expect(Array.isArray(attacked.captures)).toBe(true);
		expect(attacked.outOfFuel).toBe(true);
		expect(fresh.captures.length).toBeGreaterThan(0);
		expect(attacked.followUpCaptures).toEqual(fresh.captures);
	},
	TEST_TIMEOUT_MS,
);
