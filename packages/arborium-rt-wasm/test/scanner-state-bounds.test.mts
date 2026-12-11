import { describe, expect, it } from "vitest";
import {
	type Captures,
	runCase,
	skipWithoutGrammar,
	TEST_TIMEOUT_MS,
} from "./scanner-worker.mjs";

// Regression tests for patches 0010 and 0011: scanner state that didn't fit
// tree-sitter's fixed 1024-byte serialization buffer
// (TREE_SITTER_SERIALIZATION_BUFFER_SIZE), or didn't survive the round trip
// through it.
//
// Each scanner below wrote past that buffer, or mishandled its own oversized
// state, when the input nested deeply enough. The buffer is a field inside
// the parser struct, so an overflow overwrites live parser state, and the
// host is built without the assert that would catch it. Some cases trapped
// (an assert or abort() inside the grammar module, or a ~4 GB memcpy); the
// rest damaged memory silently.
//
// So every case checks three things: highlighting the hostile input finishes,
// it still produces captures (an overflow that didn't trap left the parser
// unable to produce a tree, so the unpatched perl and typst scanners returned
// none), and known-good code highlighted afterwards *in the same runtime*
// comes out exactly as it does in a fresh runtime.
//
// Every case here fails against the scanners without its fix, except: the
// agda "too deep to serialize" one without a `check` (its stray read lands on
// allocator bookkeeping that happens to be zero in the wasm build, so it only
// crashed natively), the python case with a `check`, which pins behaviour the
// patch deliberately kept, and the markdown lazy-line list item, which guards
// the limit check in the paragraph-interrupt lookahead (it fails if that check
// counts the whole stack rather than the matched blocks). To re-check after changing a case,
// build the grammars with the patch reverted into another directory and
// point ARBORIUM_RT_TEST_GRAMMARS at it (see scanner-worker.mts).
//
// Fixes in 0010/0011 with no case here, because no input was found whose
// highlighting differs without them:
// - elm and fsharp declining a section/indent/`#if` that wouldn't fit, and
//   fsharp's preprocessor count: the stack has to be ~500 deep, and the
//   highlight queries capture the same tokens whether or not the deepest
//   blocks close correctly.
// - tlaplus proof-level and column saturation, and its int32 nest_address:
//   undefined behaviour or wrapped values that the wasm build tolerates.
// - swift's calloc(0) and typst's vec_u32_pop: out-of-bounds accesses that
//   land on allocator slack in wasm (they were found natively, under ASan).
// - cobol: disabled, so it isn't built.
//
// Once a scanner's stack is as deep as it can serialize, it declines the
// token that would nest further, so it never holds state it can't restore.
// yaml and python are the exception: they stop tracking indents past what
// fits, because declining there was measured to highlight worse (see the
// comments in their serialize functions). The cases with a `check` pin down
// that what follows the over-deep part is still tokenized sensibly.

const repeat = (s: string, n: number) => s.repeat(n);

interface BoundsCase {
	name: string;
	lang: string;
	/** Hostile input that drove the scanner's state past 1024 bytes. */
	text: string;
	/** Ordinary code for the same language, checked after `text`. */
	followUp: string;
	/** Extra assertions on the hostile input's own captures. */
	check?: (captures: Captures) => void;
}

const texts = (captures: Captures, capture: string) =>
	captures.filter(([c]) => c === capture).map(([, text]) => text);

const MARKDOWN_FOLLOW_UP =
	"# Title\n\nSome *emphasis*:\n\n- one\n- two\n\n> quote\n";
// biome-ignore lint/suspicious/noTemplateCurlyInString: Perl interpolation, not a JS template
const PERL_FOLLOW_UP = "my $x = qq{hello ${\\ 'world'}};\nprint $x;\n";
const RUBY_FOLLOW_UP = "x = <<~EOS\n  hi\nEOS\nputs x\n";
const IDRIS_FOLLOW_UP = "module M\nf : IO ()\nf = do\n  pure ()\n";
// biome-ignore lint/suspicious/noTemplateCurlyInString: Kotlin interpolation, not a JS template
const KOTLIN_FOLLOW_UP = 'val s = "a ${b} c"\n';
const ELM_FOLLOW_UP = 'module M exposing (..)\n\nh : String\nh =\n    "s"\n';
const AGDA_FOLLOW_UP = "module M where\nprivate\n  x : Set\n  x = Set\n";

/** `n` nested agda modules, each on its own line one column deeper. */
const nestedAgdaModules = (n: number) =>
	Array.from(
		{ length: n },
		(_, i) => `${repeat(" ", i + 1)}module N${i} where\n`,
	).join("");

// Five heredocs in one call: 4 x 200-char words plus a 203-char one land the
// serialized size exactly where the off-by-two check let one byte past.
const rubyHeredocs = (() => {
	const words = [0, 1, 2, 3].map((i) => `A${i}${repeat("B", 198)}`);
	words.push(`E${repeat("C", 202)}`);
	const call = `foo(${words.map((w) => `<<${w}`).join(", ")})`;
	return [call, ...words.flatMap((w) => ["x", w]), ""].join("\n");
})();

// Four heredocs that fit, then 30 nested interpolated strings in the same
// call. Each string adds 8 bytes of state after the heredocs were admitted, so
// the scanner has to decline the strings that wouldn't fit. Pushing them made
// serialize return 0, which dropped every open heredoc, and the heredoc bodies
// were highlighted as code.
const rubyHeredocsThenLiterals = (() => {
	const words = [0, 1, 2, 3].map((i) => `A${i}${repeat("B", 240)}`);
	let literal = '"x"';
	for (let i = 0; i < 30; i++) literal = `"#{${literal}}"`;
	const call = `foo(${words.map((w) => `<<${w}`).join(", ")}, ${literal})`;
	return [call, ...words.flatMap((w) => ["body", w]), ""].join("\n");
})();

const CASES: BoundsCase[] = [
	{
		name: "nested block quotes",
		lang: "markdown",
		text: `${repeat("> ", 300)}x\n`,
		followUp: MARKDOWN_FOLLOW_UP,
	},
	{
		name: "nested list items",
		lang: "markdown",
		text: `${repeat("- ", 300)}x\n`,
		followUp: MARKDOWN_FOLLOW_UP,
	},
	{
		// The scanner declines blocks past the 254 it can serialize, and the
		// next line has to match those and carry on.
		name: "nested block quotes continued on the next line",
		lang: "markdown",
		text: `${repeat("> ", 300)}x\n${repeat("> ", 300)}y\n\n# Title\n`,
		followUp: MARKDOWN_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "text.title")).toEqual(["Title"]);
		},
	},
	{
		// A fence inside the deepest quote that fits would be block 255. Its
		// start token is declined: emitting it without tracking the block
		// left the parser with an open block the scanner didn't know about.
		// The blocks after it are unaffected.
		name: "a fenced code block nested past the deepest block that fits",
		lang: "markdown",
		text: `${repeat("> ", 254)}\`\`\`js\n${repeat("> ", 254)}code\n\n# Title\n\n\`\`\`py\nx\n\`\`\`\n`,
		followUp: MARKDOWN_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "text.title")).toEqual(["Title"]);
			expect(texts(captures, "text.literal")).toEqual(["```py\nx\n```\n"]);
		},
	},
	{
		name: "nested interpolated quotes",
		lang: "perl",
		text: `my $x = ${repeat("qq{${\\ ", 100)}1${repeat(" }}", 100)};\n`,
		followUp: PERL_FOLLOW_UP,
	},
	{
		// 82 quotes is all that serializes. The 83rd is declined rather than
		// pushed and then lost, so the 82nd still ends at its own `}` and
		// the statement after the string is highlighted as code.
		name: "a quote nested inside the deepest one that fits",
		lang: "perl",
		text: `my $x = ${repeat("qq{${\\ ", 82)}q(a}b)${repeat(" }}", 82)};\nprint 1;\n`,
		followUp: PERL_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "function.builtin")).toEqual(["print"]);
		},
	},
	{
		name: "deep junction list",
		lang: "tlaplus",
		text: `---- MODULE M ----\nop == ${repeat("/\\ ", 400)}TRUE\n====\n`,
		followUp: "---- MODULE M ----\nop == /\\ TRUE\n      /\\ FALSE\n====\n",
	},
	{
		// The conjunct that doesn't fit is declined. Serializing nothing
		// instead reset the scanner mid-module, and the definition after the
		// list was highlighted as a bare reference.
		name: "definition after a deep junction list",
		lang: "tlaplus",
		text: `---- MODULE M ----\nop == ${repeat("/\\ ", 400)}TRUE\nfoo == 1\n====\n`,
		followUp: "---- MODULE M ----\nop == /\\ TRUE\n      /\\ FALSE\n====\n",
		check: (captures) => {
			expect(texts(captures, "operator")).toEqual(["op", "foo"]);
		},
	},
	{
		// Same for typst: a reset forgot the open containers, so only 6 of
		// the closing brackets were still tokens (126 are now: the blocks
		// that fit, every other one being a content block).
		name: "nested content blocks that are closed again",
		lang: "typst",
		text: `${repeat("#[", 260)}x${repeat("]", 260)}\n= Heading\n*bold*\n`,
		followUp: "= Heading\n*bold* _emph_ [content]\n",
		check: (captures) => {
			const closers = texts(captures, "operator").filter((t) => t === "]");
			expect(closers.length).toBeGreaterThan(100);
			expect(texts(captures, "markup.bold")).toEqual(["*bold*"]);
		},
	},
	{
		name: "nested content blocks",
		lang: "typst",
		text: `${repeat("#[", 300)}\n`,
		followUp: "= Heading\n*bold* _emph_ [content]\n",
	},
	{
		name: "nested strong/emphasis",
		lang: "typst",
		text: `= Heading\n${repeat("*_", 150)}x\n`,
		followUp: "= Heading\n*bold* _emph_ [content]\n",
	},
	{
		name: "nested block sequences",
		lang: "yaml",
		text: `${repeat("- ", 260)}x\n`,
		followUp: "a:\n  - b\n  - c: d\n",
	},
	{
		// yaml drops the indents that don't fit rather than declining them,
		// so the mappings after the deep sequence are still highlighted.
		name: "mappings after nested block sequences",
		lang: "yaml",
		text: `first: 1\nseq:\n  ${repeat("- ", 260)}x\nkey: value\nother:\n  - a\n  - b: "str"\n`,
		followUp: "a:\n  - b\n  - c: d\n",
		check: (captures) => {
			expect(texts(captures, "property")).toEqual([
				"first",
				"seq",
				"key",
				"other",
				"b",
			]);
			expect(texts(captures, "string")).toContain('"str"');
		},
	},
	{
		// Same for python: every `if` is still a keyword, and so is what
		// follows the dedent.
		name: "statements after blocks nested past what serializes",
		lang: "python",
		text: `${Array.from({ length: 520 }, (_, i) => `${repeat(" ", i)}if a:\n`).join("")}${repeat(" ", 520)}pass\n${repeat(" ", 300)}x = 1\ndef f(x):\n    return 'y'\n`,
		followUp: "def f(x):\n    if x:\n        return 'y'\n",
		check: (captures) => {
			const keywords = texts(captures, "keyword");
			expect(keywords.filter((t) => t === "if")).toHaveLength(520);
			expect(keywords.slice(-3)).toEqual(["pass", "def", "return"]);
		},
	},
	{
		name: "deeply nested blocks with an open string",
		lang: "python",
		text: `${Array.from({ length: 512 }, (_, i) => `${repeat(" ", i)}if a:\n`).join("")}${repeat(" ", 512)}'x'\n`,
		followUp: "def f(x):\n    if x:\n        return 'y'\n",
	},
	{
		name: "heredoc words filling the buffer",
		lang: "ruby",
		text: rubyHeredocs,
		followUp: RUBY_FOLLOW_UP,
	},
	{
		name: "strings opened after heredocs that fill the buffer",
		lang: "ruby",
		text: rubyHeredocsThenLiterals,
		followUp: RUBY_FOLLOW_UP,
		check: (captures) => {
			const bodies = texts(captures, "string").filter((t) =>
				t.startsWith("\nbody\n"),
			);
			expect(bodies).toHaveLength(4);
			for (const [, text] of captures) expect(text).not.toBe("body");
		},
	},
	{
		name: "heredoc word longer than 255 characters",
		lang: "ruby",
		text: `x = <<${repeat("A", 300)}\nfoo\n${repeat("A", 300)}\n`,
		followUp: RUBY_FOLLOW_UP,
	},
	{
		// The over-long heredoc is declined, so starting it must not throw
		// away the enclosing string the scanner is still inside.
		name: "over-long heredoc word inside an interpolation",
		lang: "ruby",
		text: `y = "a#{ <<${repeat("A", 300)} } b"\nputs y\n`,
		followUp: RUBY_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "string").length).toBeGreaterThan(0);
			expect(texts(captures, "function.method")).toContain("puts");
		},
	},
	{
		name: "128+ nested layouts",
		lang: "idris",
		text: `module M\nf : IO ()\nf = ${repeat("do ", 200)}pure ()\n`,
		followUp: IDRIS_FOLLOW_UP,
	},
	{
		// The count is stored in one byte, so the 256th layout is declined.
		name: "256+ nested layouts",
		lang: "idris",
		text: `module M\nf : IO ()\nf = ${repeat("do ", 300)}pure ()\n`,
		followUp: IDRIS_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "keyword").filter((t) => t === "do")).toHaveLength(
				300,
			);
		},
	},
	{
		name: "1024+ nested string interpolations",
		lang: "kotlin",
		text: `val x = ${repeat('"${', 1100)}\n`,
		followUp: KOTLIN_FOLLOW_UP,
	},
	{
		// The string start that doesn't fit is declined before its quote is
		// consumed, so no other token (a comment here) can swallow the quote.
		name: "declined string start followed by a comment",
		lang: "kotlin",
		text: `val x = ${repeat('"${', 1024)}"/* x */\n`,
		followUp: KOTLIN_FOLLOW_UP,
		check: (captures) => {
			for (const [capture, text] of captures) {
				if (capture === "comment") expect(text).not.toContain('"');
			}
		},
	},
	{
		// One newline closes all 300 sections and queues an END_SECTION for
		// each. The queue's count was stored in one byte, so only 255 of
		// them survived to the next token, the other sections stayed open,
		// and the definitions after them misparsed (the last string lost
		// its content capture).
		name: "one line closing more than 255 sections",
		lang: "elm",
		text: `module M exposing (..)\n\nf x =\n${Array.from({ length: 300 }, (_, i) => `${repeat(" ", 2 * i + 1)}case x of\n${repeat(" ", 2 * i + 2)}_ ->\n`).join("")}${repeat(" ", 602)}1\n\ng : Int\ng =\n    2\n\nh : String\nh =\n    "s"\n`,
		followUp: ELM_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "keyword.control.elm")).toHaveLength(600);
			expect(texts(captures, "string.elm")).toEqual(['"', "s", '"']);
		},
	},
	{
		name: "indent stack too deep to serialize",
		lang: "agda",
		text: `module M where\n${repeat("private ", 600)}x : Set\n`,
		followUp: AGDA_FOLLOW_UP,
	},
	{
		// More layouts than fit (511). serialize returned 0 for the deep
		// stack, which reset the scanner: it forgot every open layout and
		// most of the modules after that lost their highlighting. The INDENT
		// that doesn't fit is declined instead.
		name: "more nested layouts than fit, one per line",
		lang: "agda",
		text: `module M where\n${nestedAgdaModules(600)}${repeat(" ", 601)}x : Set\ny : Set\n`,
		followUp: AGDA_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "namespace")).toHaveLength(601);
			expect(texts(captures, "function")).toEqual(["x", "y"]);
		},
	},
	{
		// One line at column 0 closes all 300 layouts and queues a DEDENT
		// for each. The count was stored in one byte, so 44 survived and the
		// other layouts were never closed.
		name: "one line closing more than 255 layouts",
		lang: "agda",
		text: `module M where\n${nestedAgdaModules(300)}x : Set\nx = y\n`,
		followUp: AGDA_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "namespace")).toHaveLength(301);
		},
	},
	{
		// The paragraph-interrupt lookahead saw a block quote start on the
		// second line, which the real scan then declined (254 blocks are
		// open), so the paragraph ended there. The line is a continuation:
		// the setext heading is the whole paragraph, not just its last line.
		name: "paragraph continuation at the open-block limit",
		lang: "markdown",
		text: `${repeat("> ", 254)}para one\n${repeat("> ", 254)}> x\n${repeat("> ", 254)}===\n`,
		followUp: MARKDOWN_FOLLOW_UP,
		check: (captures) => {
			const [title] = texts(captures, "text.title");
			expect(title?.startsWith("para one\n")).toBe(true);
		},
	},
	{
		// The other direction: a list item on a lazy line under 254 quotes
		// interrupts the paragraph, and the quotes close before it opens, so
		// it fits. The lookahead checked the whole stack (still 254 deep at
		// that point) and declined it, leaving the line as paragraph text.
		name: "a list item interrupting a lazy line at the open-block limit",
		lang: "markdown",
		text: `${repeat("> ", 254)}para one\n- item\n\nafter\n`,
		followUp: MARKDOWN_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "punctuation.special")).toContain("- ");
		},
	},
	{
		// A literal's nesting depth was stored in one byte. The
		// interpolation makes the scanner serialize with the depth at 301,
		// which restored as 45, so the string ended 256 parens early and
		// the rest were highlighted as brackets.
		name: "256+ nested delimiters before an interpolation",
		lang: "ruby",
		text: `x = %(${repeat("(", 300)} #{y} ${repeat(")", 300)})\nputs x\n`,
		followUp: RUBY_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "punctuation.bracket")).not.toContain(")");
			expect(texts(captures, "function.method")).toContain("puts");
		},
	},
	{
		// Indents were serialized one byte each, so this block's indent
		// restored as 300 - 256 = 44 and the lines after it got the wrong
		// DEDENTs: `let g` didn't parse as a binding.
		name: "block opened past column 255",
		lang: "fsharp",
		text: `module M\n\nlet f x =\n${repeat(" ", 300)}let a = 1\n${repeat(" ", 300)}let b = "s"\n${repeat(" ", 300)}a\n\nlet g = "t"\n`,
		followUp: 'module M\n\nlet g = "t"\n',
		check: (captures) => {
			expect(texts(captures, "variable")).toContain("g");
			expect(texts(captures, "function.call")).toEqual([]);
		},
	},
	{
		// The live column wrapped the same way at 65536: `1` sits at column
		// 65542, so the block it opened was recorded at column 6 and the rest
		// of `f` misparsed. Columns now saturate at 65535. (A block opened at
		// 65535 or beyond still can't be told apart from its body.)
		name: "block body running past column 65535",
		lang: "fsharp",
		text: `module M\n\nlet f x =\n${repeat(" ", 65534)}let a = 1\n${repeat(" ", 65534)}let b = "s"\n${repeat(" ", 65534)}a\n\nlet g = "t"\n`,
		followUp: 'module M\n\nlet g = "t"\n',
		check: (captures) => {
			expect(texts(captures, "variable")).toContain("g");
		},
	},
	{
		// Indents were kept in a uint8_t, so these bindings' column was
		// recorded as 44 and the second one wasn't seen as a new binding.
		name: "section opened past column 255",
		lang: "elm",
		text: `module M exposing (..)\n\nf x =\n    let\n${repeat(" ", 300)}a = 1\n${repeat(" ", 300)}b = "s"\n    in\n    a\n\ng : Int\ng =\n    2\n`,
		followUp: ELM_FOLLOW_UP,
		check: (captures) => {
			expect(texts(captures, "function.elm")).toEqual([
				"f",
				"a",
				"b",
				"g",
				"g",
			]);
		},
	},
];

describe("scanner state stays within the serialization buffer", () => {
	for (const { name, lang, text, followUp, check } of CASES) {
		it.skipIf(skipWithoutGrammar(lang))(
			`${lang}: ${name}`,
			async () => {
				const [attacked, fresh] = await Promise.all([
					runCase({ lang, text, followUp }),
					runCase({ lang, text: followUp }),
				]);
				expect(attacked.captures.length).toBeGreaterThan(0);
				check?.(attacked.captures);
				expect(fresh.captures.length).toBeGreaterThan(0);
				expect(attacked.followUpCaptures).toEqual(fresh.captures);
			},
			TEST_TIMEOUT_MS,
		);
	}
});
