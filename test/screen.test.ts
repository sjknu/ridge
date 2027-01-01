import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { describe, test } from "node:test";
import { ScriptBuffer } from "../src/editor.ts";
import { incompleteR, highlightR } from "../src/rsyntax.ts";
import { fit, Screen, wrapLine } from "../src/screen.ts";

describe("R syntax", () => {
  test("finds unfinished expressions", () => {
    for (const code of [
      "f <- function(x) {",
      "f <- function(x)",
      "mtcars |>",
      "x <- 1 +",
      "c(1,",
      'paste("a',
      "if (x > 1)",
      "if (x) y else",
      "df %>%",
      "lm(mpg ~",
      'r"(raw',
      "for (i in 1:3)",
      "sapply(x, \\(v)",
    ]) assert.equal(incompleteR(code), true, code);
  });

  test("finds finished expressions", () => {
    for (const code of [
      "x <- 1",
      "f <- function(x) x + 1",
      "mean(c(1, 2)) # a comment with ( and \"",
      'paste("a(", "{")',
      "x[[1]]",
      "f <- function(x) {\n  x + 1\n}",
      'r"(a ) " ( b)"',
      "`odd name (` <- 1",
      "x <- -1; y <- 2",
      "",
      "# only a comment",
    ]) assert.equal(incompleteR(code), false, code);
  });

  test("code with a syntax error counts as finished, so R reports it", () => {
    assert.equal(incompleteR("c(1, 2]"), false);
    assert.equal(incompleteR(")"), false);
  });

  test("colours strings, comments, numbers and keywords", () => {
    const line = 'if (x) print("hi", 2) # done';
    const kinds = highlightR(line);
    assert.equal(kinds[0], "keyword");
    assert.equal(kinds[line.indexOf('"')], "string");
    assert.equal(kinds[line.indexOf("2")], "number");
    assert.equal(kinds[line.indexOf("#")], "comment");
    assert.equal(kinds[line.indexOf("print")], "plain");
  });
});

describe("script buffer", () => {
  const buffer = (text: string) => {
    const b = new ScriptBuffer();
    b.load(text);
    return b;
  };

  test("Ctrl+R runs one line at a time and skips blank and comment lines", () => {
    const b = buffer("x <- 1\n\n# note\ny <- 2\nz <- 3");
    assert.equal(b.takeRun(), "x <- 1");
    assert.deepEqual(b.cursor, { row: 3, col: 0 });
    assert.equal(b.takeRun(), "y <- 2");
    assert.equal(b.takeRun(), "z <- 3");
    assert.deepEqual(b.cursor, { row: 4, col: 6 }); // stays at the end of the last line
  });

  test("an unfinished line takes the lines that complete it", () => {
    const b = buffer("f <- function(x) {\n  x + 1\n}\nmtcars |>\n  head()\nprint(1)");
    assert.equal(b.takeRun(), "f <- function(x) {\n  x + 1\n}");
    assert.equal(b.takeRun(), "mtcars |>\n  head()");
    assert.equal(b.takeRun(), "print(1)");
  });

  test("a blank line runs nothing and moves on", () => {
    const b = buffer("\nx");
    assert.equal(b.takeRun(), undefined);
    assert.deepEqual(b.cursor, { row: 1, col: 0 });
  });

  test("with a selection, runs exactly the selection and moves past it", () => {
    const b = buffer("a <- 1\nb <- 2\nc <- 3");
    b.cursor = { row: 0, col: 5 };
    b.move("down", true);
    assert.equal(b.takeRun(), "1\nb <- ");
    assert.equal(b.anchor, undefined);
    assert.deepEqual(b.cursor, { row: 2, col: 0 });
  });

  test("edits, auto-indent, undo and redo", () => {
    const b = buffer("");
    for (const ch of "f <- function() {") b.insert(ch);
    b.newline();
    assert.deepEqual(b.lines, ["f <- function() {", "  "]);
    b.insert("x");
    b.undo();
    assert.deepEqual(b.lines, ["f <- function() {", "  "]);
    b.undo();
    assert.deepEqual(b.lines, ["f <- function() {"]);
    b.undo();
    assert.deepEqual(b.lines, [""]);
    b.redo();
    assert.deepEqual(b.lines, ["f <- function() {"]);
    assert.equal(b.dirty, true);
  });

  test("backspace removes a whole indent step in leading spaces", () => {
    const b = buffer("    x");
    b.cursor = { row: 0, col: 4 };
    b.backspace();
    assert.equal(b.line, "  x");
  });

  test("cut without a selection takes the line; pasting multi-line text splits lines", () => {
    const b = buffer("one\ntwo\nthree");
    b.cursor = { row: 1, col: 1 };
    assert.equal(b.cut(), "two\n");
    assert.deepEqual(b.lines, ["one", "three"]);
    b.insert("a\nb");
    assert.deepEqual(b.lines, ["one", "a", "bthree"]);
  });

  test("keeps the file's final newline when saving", () => {
    const b = buffer("x\ny\n");
    assert.deepEqual(b.lines, ["x", "y"]);
    assert.equal(b.fileText, "x\ny\n");
  });
});

describe("terminal text", () => {
  test("wraps and fits coloured text by visible width", () => {
    const red = "\x1b[31mabcdef\x1b[39m";
    assert.deepEqual(wrapLine(red, 4), ["\x1b[31mabcd", "\x1b[31mef\x1b[39m"]);
    assert.equal(fit("\x1b[1mab\x1b[22m", 4), "\x1b[1mab\x1b[22m  ");
    assert.equal(fit("日本語", 5), "日本 ");
  });
});

/** A screen driven by fake streams: keys go in as text, the frame comes out as text without colour. */
function fakeScreen(rows = 24, columns = 80) {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  let written = "";
  const output = Object.assign(
    new Writable({
      write(chunk, _encoding, done) {
        written += String(chunk);
        done();
      },
    }),
    { rows, columns, getColorDepth: () => 1 },
  ) as unknown as NodeJS.WriteStream;
  const script = new ScriptBuffer();
  const events: string[] = [];
  const screen = new Screen({ input, output, script, cwd: process.cwd(), onInterrupt: () => events.push("interrupt"), onSave: () => events.push("save") });
  const type = (text: string) => (input as unknown as PassThrough).write(text);
  const settle = () => new Promise((done) => setTimeout(done, 30));
  return { screen, script, events, type, settle, written: () => written };
}

describe("full-screen layout", () => {
  test("Ctrl+R sends the script line to the session from either pane", async () => {
    const { screen, script, type, settle } = fakeScreen();
    try {
      script.load("x <- 1\ny <- 2");
      const first = screen.next("R> ");
      type("\x12"); // Ctrl+R from the command line
      assert.deepEqual(await first, { kind: "script", code: "x <- 1" });
      type("\x1b[17~"); // F6: to the script
      await settle();
      type("\x12");
      assert.deepEqual(await screen.next("R> "), { kind: "script", code: "y <- 2" });
    } finally {
      screen.close();
    }
  });

  test("typed lines reach the session; input typed while busy waits its turn", async () => {
    const { screen, type, settle } = fakeScreen();
    try {
      type("hello\r");
      type("\x12"); // empty script: nothing to run
      await settle();
      assert.deepEqual(await screen.next("R> "), { kind: "line", text: "hello" });
    } finally {
      screen.close();
    }
  });

  test("a question takes only a line typed after it, not earlier input", async () => {
    const { screen, script, type, settle } = fakeScreen();
    try {
      script.load("x <- 1");
      type("queued task\r");
      await settle();
      const answer = screen.ask("  Allow? [y]es, [a]lways this session, [n]o, or say what to do instead: ");
      type("\x12y\r");
      assert.equal(await answer, "y");
      assert.deepEqual(await screen.next("R> "), { kind: "line", text: "queued task" });
      assert.deepEqual(await screen.next("R> "), { kind: "script", code: "x <- 1" });
    } finally {
      screen.close();
    }
  });

  test("a pasted block is typed into the script, not run", async () => {
    const { screen, script, type, settle } = fakeScreen();
    try {
      type("\x1b[17~");
      await settle();
      type("\x1b[200~a <- 1\r\n  b <- 2\x1b[201~");
      await settle();
      assert.deepEqual(script.lines, ["a <- 1", "  b <- 2"]);
      // Without paste markers, a burst with text after a line break is a paste too.
      script.load("");
      type("c <- 3\r  d <- 4");
      await settle();
      assert.deepEqual(script.lines, ["c <- 3", "  d <- 4"]);
    } finally {
      screen.close();
    }
  });

  test("shows the script and the output, and Ctrl+C and Ctrl+S reach the session", async () => {
    const { screen, script, events, type, settle, written } = fakeScreen();
    try {
      script.load("plot(cars)");
      screen.sink.write("first line of output\n");
      type("\x03\x13");
      await settle();
      assert.match(written(), /plot\(cars\)/);
      assert.match(written(), /first line of output/);
      assert.deepEqual(events, ["interrupt", "save"]);
    } finally {
      screen.close();
    }
  });

  test("Ctrl+D on an empty command line asks to leave", async () => {
    const { screen, type } = fakeScreen();
    try {
      type("\x04");
      assert.deepEqual(await screen.next("R> "), { kind: "line", text: "/exit" });
    } finally {
      screen.close();
    }
  });
});
