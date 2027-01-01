import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { ScriptBuffer } from "../src/editor.ts";
import { ScriptPane, askRequest, distillRequest } from "../src/pane.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import type { RSessionManager } from "../src/r/session.ts";
import { scriptTools } from "../src/tools/script.ts";
import type { Tool, ToolInput } from "../src/tools/types.ts";
import { CodeTrail, rBlocks } from "../src/trail.ts";

const cwd = process.cwd();

function paneWith(text: string, file?: string) {
  const script = new ScriptBuffer();
  script.load(text, file ? join(cwd, file) : undefined);
  const pane = new ScriptPane(script, cwd);
  const tools = Object.fromEntries(scriptTools(pane).map((tool) => [tool.name, tool])) as Record<string, Tool>;
  const context = { config: resolveConfig({ cwd }), r: undefined as unknown as RSessionManager, signal: new AbortController().signal };
  const run = async (name: string, input: ToolInput = {}) => {
    const output = await (tools[name] as Tool).run(input, context);
    return { text: String(output.content), isError: output.isError === true };
  };
  return { script, pane, tools, run };
}

describe("the model's changes to the script buffer", () => {
  test("changes only the rows that differ, marks them, and one undo takes the change back", () => {
    const { script } = paneWith("library(stats)\nx <- 1\ny <- 2\nprint(y)");
    script.cursor = { row: 3, col: 2 };
    assert.deepEqual(script.setText("library(stats)\nx <- 10\nz <- x * 2\ny <- 2\nprint(y)", false), { from: 1, count: 2 });
    assert.deepEqual(script.lines, ["library(stats)", "x <- 10", "z <- x * 2", "y <- 2", "print(y)"]);
    assert.deepEqual([...script.marks], [1, 2]);
    assert.deepEqual(script.cursor, { row: 4, col: 2 }); // the cursor stays on print(y)
    assert.equal(script.dirty, true);
    script.undo();
    assert.deepEqual(script.lines, ["library(stats)", "x <- 1", "y <- 2", "print(y)"]);
    assert.equal(script.marks.size, 0);
  });

  test("with follow, the cursor goes to the first new row, ready for Ctrl+R", () => {
    const { script } = paneWith("a <- 1");
    script.setText("a <- 1\nb <- 2\nc <- 3", true);
    assert.deepEqual(script.cursor, { row: 1, col: 0 });
    assert.equal(script.takeRun(), "b <- 2");
  });

  test("a second change keeps the first one's marks in place; typing clears them", () => {
    const { script } = paneWith("a\nb\nc");
    script.setText("a\nb\nc\nd", false);
    script.setText("A0\nA1\nb\nc\nd", false);
    assert.deepEqual([...script.marks].sort(), [0, 1, 4]);
    script.insert("x");
    assert.equal(script.marks.size, 0);
  });

  test("nothing to change, removing rows, and emptying the script", () => {
    const { script } = paneWith("a\nb\nc");
    assert.equal(script.setText("a\nb\nc\n", false), undefined);
    assert.equal(script.dirty, false);
    assert.deepEqual(script.setText("a\nc", false), { from: 1, count: 0 });
    assert.deepEqual(script.setText("", false), { from: 0, count: 1 });
    assert.deepEqual(script.lines, [""]);
  });

  test("Ctrl+G's target: a comment block, a whole statement, or the selected lines", () => {
    const { script } = paneWith("# fit a model of mpg on weight\n# and plot the residuals\n\nfit <- lm(mpg ~ wt,\n  data = mtcars)\nsummary(fit)");
    script.cursor = { row: 1, col: 3 };
    assert.deepEqual(script.askTarget(), { from: 0, to: 1, text: "# fit a model of mpg on weight\n# and plot the residuals", about: "comment" });
    script.cursor = { row: 2, col: 0 };
    assert.equal(script.askTarget(), undefined);
    script.cursor = { row: 3, col: 0 };
    assert.deepEqual(script.askTarget(), { from: 3, to: 4, text: "fit <- lm(mpg ~ wt,\n  data = mtcars)", about: "code" });
    script.move("down", true);
    script.move("down", true);
    script.move("down", true); // the selection ends at the start of a line after the script's last row: rows 3 to 5
    assert.deepEqual(script.askTarget()?.to, 5);
    assert.equal(script.cursor.row, 5);
  });
});

describe("what the model is told about the script pane", () => {
  test("the script goes with a message once, and again only after it changes", () => {
    const { script, pane } = paneWith("x <- 1\ny <- 2", "analysis.R");
    const first = pane.note();
    assert.match(first, /Script pane: analysis\.R, 2 lines, cursor on line 1/);
    assert.match(first, /1 {2}x <- 1\n2 {2}y <- 2/);
    assert.equal(pane.note(), "");
    script.cursor = { row: 1, col: 6 };
    script.insert("0");
    assert.match(pane.note(), /analysis\.R \(unsaved changes\), 2 lines, cursor on line 2[\s\S]*y <- 20/);
    pane.forget();
    assert.match(pane.note(), /y <- 20/);
  });

  test("an empty, unnamed script is not mentioned; a selection always is", () => {
    const { script, pane } = paneWith("");
    assert.equal(pane.note(), "");
    script.load("a <- 1\nb <- 2\nc <- 3");
    pane.markSeen();
    script.cursor = { row: 1, col: 0 };
    script.move("down", true);
    const note = pane.note();
    assert.match(note, /I have line 2 of the script selected; my message is about that part/);
    assert.match(note, /```r\nb <- 2\n```/);
    assert.doesNotMatch(note, /a <- 1/);
  });

  test("a long script is not attached, only announced", () => {
    const { pane } = paneWith(Array.from({ length: 900 }, (_, i) => `value_${i} <- ${i}`).join("\n"));
    const note = pane.note();
    assert.match(note, /too long to attach; read it with read_script/);
    assert.ok(note.length < 400);
  });

  test("the requests made by Ctrl+G and /script", () => {
    const comment = askRequest({ from: 2, to: 2, text: "# histogram of mpg", about: "comment" });
    assert.match(comment, /line 3 is a comment[\s\S]*# histogram of mpg[\s\S]*directly below/);
    assert.match(askRequest({ from: 0, to: 1, text: "x <- c(1,\n2", about: "code" }), /lines 1-2 of my script[\s\S]*fix it in the script/);
    assert.match(distillRequest("only the regression"), /What I want in it: only the regression/);
  });

  test("the system prompt explains the pane only when it is there", () => {
    const config = resolveConfig({ cwd });
    assert.doesNotMatch(buildSystemPrompt(config, {}), /script pane/);
    const withPane = buildSystemPrompt(config, { scriptPane: true });
    assert.match(withPane, /# The script pane/);
    assert.ok(withPane.indexOf("# The script pane") < withPane.indexOf("# Talking to the user"));
  });
});

describe("script pane tools", () => {
  test("read_script shows the live text, the cursor and the selection", async () => {
    const { script, pane, run } = paneWith("a <- 1\nb <- 2", "work.R");
    script.cursor = { row: 0, col: 0 };
    script.move("end", true);
    const read = await run("read_script");
    assert.match(read.text, /^work\.R, 2 lines, cursor on line 1, line 1 selected\n\n1 {2}a <- 1\n2 {2}b <- 2$/);
    assert.equal(pane.upToDate, true);
  });

  test("edit_script replaces exact text in the editor, not in a file", async () => {
    const { script, pane, run } = paneWith("library(stats)\nfit <- lm(mpg ~ wt, mtcars)\nsummary(fit)");
    pane.markSeen();
    const edit = await run("edit_script", { old_text: "lm(mpg ~ wt, mtcars)", new_text: "lm(mpg ~ wt + hp, data = mtcars)" });
    assert.equal(edit.isError, false);
    assert.match(edit.text, /line 2 is new or changed; it now has 3 lines/);
    assert.equal(script.lines[1], "fit <- lm(mpg ~ wt + hp, data = mtcars)");
    assert.deepEqual([...script.marks], [1]);
    assert.equal(script.file, undefined);
    assert.equal(pane.changes, 1);
    assert.equal(pane.firstChange, 1);
    assert.equal(pane.upToDate, true); // the model made the change, so it knows the script
    script.undo();
    assert.equal(script.lines[1], "fit <- lm(mpg ~ wt, mtcars)");
  });

  test("an empty old_text adds at the end; a rewrite replaces everything", async () => {
    const { script, run } = paneWith("");
    await run("edit_script", { old_text: "", new_text: "x <- 1\n" });
    await run("edit_script", { old_text: "", new_text: "y <- x + 1" });
    assert.deepEqual(script.lines, ["x <- 1", "y <- x + 1"]);
    await run("write_script", { content: "# clean\nz <- 3\n" });
    assert.deepEqual(script.lines, ["# clean", "z <- 3"]);
  });

  test("text that is missing or ambiguous changes nothing", async () => {
    const { script, run } = paneWith("x <- 1\nx <- 1");
    assert.match((await run("edit_script", { old_text: "y <- 2", new_text: "y <- 3" })).text, /not found in the script/);
    const twice = await run("edit_script", { old_text: "x <- 1", new_text: "x <- 2" });
    assert.equal(twice.isError, true);
    assert.match(twice.text, /occurs 2 times/);
    assert.deepEqual(script.lines, ["x <- 1", "x <- 1"]);
    assert.equal(script.dirty, false);
  });

  test("the model's change does not move the cursor while the user is typing in the script", async () => {
    const { script, pane, run } = paneWith("a <- 1\nb <- 2");
    pane.focused = () => true;
    script.cursor = { row: 1, col: 3 };
    await run("edit_script", { old_text: "a <- 1", new_text: "library(stats)\na <- 1" });
    assert.deepEqual(script.cursor, { row: 2, col: 3 });
    pane.focused = () => false;
    await run("edit_script", { old_text: "", new_text: "c <- 3" });
    assert.deepEqual(script.cursor, { row: 3, col: 0 });
  });

  test("a rewrite of a script with content asks for more care than filling an empty one", async () => {
    const context = { config: resolveConfig({ cwd }), r: undefined as unknown as RSessionManager, signal: new AbortController().signal };
    assert.equal((await (paneWith("").tools.write_script as Tool).assess({ content: "x" }, context)).risk, "safe");
    assert.equal((await (paneWith("old").tools.write_script as Tool).assess({ content: "x" }, context)).risk, "caution");
  });
});

describe("the code of the last reply", () => {
  test("finds R code blocks and leaves output blocks alone", () => {
    const reply = "Try this:\n\n```r\nplot(cars)\n```\n\nIt prints:\n\n```\n[1] 42\n```\n\nor in a document:\n\n```{r fig, echo=FALSE}\nhist(x)\n```\n";
    assert.deepEqual(rBlocks(reply), ["plot(cars)", "hist(x)"]);
  });

  test("keeps the blocks the model showed, or else the last code it ran", () => {
    const trail = new CodeTrail();
    assert.equal(trail.latest(), undefined);
    trail.begin();
    trail.ran("str(mtcars)");
    trail.ran("fit <- lm(mpg ~ wt, mtcars)\n");
    trail.text("The slope is -5.3.");
    trail.textEnd();
    trail.end();
    assert.equal(trail.latest(), "fit <- lm(mpg ~ wt, mtcars)");
    assert.equal(trail.latest(true), "str(mtcars)\n\nfit <- lm(mpg ~ wt, mtcars)");

    trail.begin();
    trail.ran("x <- 1");
    trail.text("Use:\n```r\nsum");
    trail.text("mary(fit)\n```");
    trail.textEnd();
    trail.end();
    assert.equal(trail.latest(), "summary(fit)");

    trail.begin();
    trail.text("That is the residual standard error.");
    trail.end();
    assert.equal(trail.latest(), "summary(fit)"); // a reply without code leaves the earlier code in place
    trail.clear();
    assert.equal(trail.latest(), undefined);
  });
});
