import { describe, expect, it } from "vitest";
import {
	capturesOf,
	runCase,
	skipWithoutGrammar,
	TEST_TIMEOUT_MS,
} from "./scanner-worker.mjs";

// Regression tests for scanner bugs fixed by patches 0009 and 0011. See
// scanner-worker.mts for why each case runs in its own worker thread.

// Perl
// After an autoquote-candidate bareword (`foo` in `(foo => 1)` or `$h{foo}`),
// the scanner would skip a trailing `#` comment by looking for a newline.
// At end of input the the column never returns to 0, so the scan would spin forever.
// Therefore, any document ending in `bareword # comment` with no trailing newline
// could hang (before our fix checking for EOF as well).
describe.skipIf(skipWithoutGrammar("perl"))(
	"perl scanner: comment skip at end of input",
	() => {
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
	},
);

// PHP
// There was a subtle out-of-bounds write when closing a heredoc/nowdoc.
describe.skipIf(skipWithoutGrammar("php"))(
	"php scanner: heredoc stack on close",
	() => {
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
	},
);

// TLA+
// There was a subtle out-of-bounds write when closing a PlusCal block
describe.skipIf(skipWithoutGrammar("tlaplus"))(
	"tlaplus scanner: PlusCal context stack on close",
	() => {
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
	},
);

// Elm (patch 0011)
// `in` on the same line as its binding closes the `let` section by popping the
// indent stack, unchecked. A misindented binding (one the scanner never pushed
// a section for) made that pop take the base entry, leaving the stack empty:
// serialize then read ~1 KB past the array, and the next pop wrapped the
// length so the following push wrote outside the allocation.
describe.skipIf(skipWithoutGrammar("elm"))(
	"elm scanner: same-line `in` with an empty indent stack",
	() => {
		const followUp =
			"module Main exposing (main)\n\nmain =\n    let\n        x = 1\n    in\n    x + 1\n";
		it.each([
			["misindented let binding", 'main = let x = ""\n  s = [] in 1\n'],
			["minimal", '=let=""\n s=[]in'],
		])(
			"%s leaves the runtime intact",
			async (_name, text) => {
				const [attacked, fresh] = await Promise.all([
					runCase({ lang: "elm", text, followUp }),
					runCase({ lang: "elm", text: followUp }),
				]);
				expect(Array.isArray(attacked.captures)).toBe(true);
				expect(fresh.captures.length).toBeGreaterThan(0);
				expect(attacked.followUpCaptures).toEqual(fresh.captures);
			},
			TEST_TIMEOUT_MS,
		);

		// In wasm the stray reads stay inside linear memory, so the runtime
		// survives: the two cases above pass against the unpatched scanner too
		// (they only crashed natively) and are kept as a guard against a trap.
		// The damage shows up as garbage indents restored into the scanner,
		// after which the rest of the document misparses; this is the case that
		// fails without the fix. Unpatched, only the first of these blocks kept
		// its declarations highlighted.
		it(
			"keeps highlighting declarations after the bad `in`",
			async () => {
				const block =
					'main = let x = ""\n  s = [] in 1\n\nf y =\n    case y of\n        0 -> "a"\n        _ -> "b"\n';
				const result = await runCase({ lang: "elm", text: block.repeat(50) });
				const functions = capturesOf(result, "function.elm");
				expect(functions.filter((t) => t === "main")).toHaveLength(50);
				expect(functions.filter((t) => t === "f")).toHaveLength(50);
				expect(capturesOf(result, "keyword.control.elm")).toHaveLength(200);
			},
			TEST_TIMEOUT_MS,
		);
	},
);
