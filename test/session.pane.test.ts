import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findR } from "../src/r/locate.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "..", "bin", "ridge.mjs");
const FAKE_TTY = pathToFileURL(join(HERE, "support", "fake-tty.mjs")).href;

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };

/** One model reply as the provider's event stream. */
function sse(blocks: Block[], stopReason: string): string {
  const events: [string, unknown][] = [
    ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "mock", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }],
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }]);
    } else {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

const say = (text: string) => sse([{ type: "text", text }], "end_turn");
const use = (name: string, input: unknown) => sse([{ type: "tool_use", id: `toolu_${name}_${Math.random().toString(36).slice(2, 8)}`, name, input }], "tool_use");

/** The text of the last user message in a request, and the tool results in it. */
function lastUser(body: Record<string, any>): string {
  const content = body.messages.at(-1).content;
  if (typeof content === "string") return content;
  return content.map((block: any) => (block.type === "text" ? block.text : typeof block.content === "string" ? block.content : JSON.stringify(block.content))).join("\n");
}

describe("the script pane in a full-screen session, against a stand-in for the model", { skip: findR(undefined).length ? false : "no R installation found" }, () => {
  const requests: Record<string, any>[] = [];
  let replies: string[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      requests.push(JSON.parse(raw || "{}"));
      const reply = replies.shift();
      response.writeHead(reply ? 200 : 400, { "content-type": reply ? "text/event-stream" : "application/json" });
      response.end(reply ?? JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "mock has no reply left" } }));
    });
  });
  const cwd = mkdtempSync(join(tmpdir(), "ridge-pane-"));
  let child: ChildProcessWithoutNullStreams;
  let screen = "";

  const until = async (what: string, done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((wait) => setTimeout(wait, 50));
    assert.ok(done(), `timed out waiting for ${what}\n--- screen ---\n${screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "\n").replace(/\n+/g, "\n").slice(-3000)}`);
  };
  /** Types keys and waits for the model to have been asked `count` times in all. */
  const type = async (keys: string, count?: number) => {
    child.stdin.write(keys);
    if (count !== undefined) await until(`request ${count}`, () => requests.length >= count && replies.length === 0);
    await new Promise((wait) => setTimeout(wait, 150));
  };
  const seen = (text: string) => screen.includes(text);

  before(async () => {
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    writeFileSync(join(cwd, "analysis.R"), "# mean of the first ten numbers\n\nx <- c(1, 2\n");
    const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|RIDGE|CLAUDE)/i.test(name)));
    child = spawn(
      process.execPath,
      ["--import", FAKE_TTY, BIN, "--provider", "anthropic", "--model", "mock-model", "--vanilla", "--no-viewer", "--cwd", cwd, "--script", "analysis.R"],
      { env: { ...kept, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, NO_COLOR: "1" } },
    );
    child.stdout.on("data", (chunk) => (screen += chunk));
    child.stderr.on("data", (chunk) => (screen += chunk));
    await until("the start screen", () => seen("Ctrl+G"));
  });
  after(() => {
    child?.kill();
    server.close();
  });

  test("Ctrl+G on a comment: the model is shown the script and writes the code beneath the comment", async () => {
    replies = [
      use("run_r", { code: "mean(1:10)" }),
      use("edit_script", { old_text: "# mean of the first ten numbers", new_text: "# mean of the first ten numbers\nm <- mean(1:10)" }),
      say("Added the mean at line 2."),
    ];
    await type("\x07", 3); // Ctrl+G from the command line; the script's cursor is on the comment
    const first = requests[0] as Record<string, any>;
    assert.deepEqual(first.tools.map((tool: { name: string }) => tool.name).slice(-3), ["read_script", "edit_script", "write_script"]);
    assert.match(first.system[0].text, /# The script pane/);
    const asked = lastUser(first);
    assert.match(asked, /\[Script pane: analysis\.R, 3 lines, cursor on line 1\. Its current text, with line numbers:\]/);
    assert.match(asked, /1 {2}# mean of the first ten numbers\n2 {2}\n3 {2}x <- c\(1, 2/);
    assert.match(asked, /line 1 is a comment that says what I want[\s\S]*directly below/);
    assert.match(lastUser(requests[2] as Record<string, any>), /Script pane updated: line 2 is new or changed; it now has 4 lines/);
    await until("the change on screen", () => seen("m <- mean(1:10)") && seen("script changed from line 2"));
    assert.equal(readFileSync(join(cwd, "analysis.R"), "utf8"), "# mean of the first ten numbers\n\nx <- c(1, 2\n", "the file is untouched until the user saves");
  });

  test("Ctrl+R then steps through what the model wrote, and the next message does not repeat a script the model knows", async () => {
    replies = [say("It is 5.5.")];
    await type("\x12"); // Ctrl+R: the cursor was put on the model's new line
    await type("!m\r");
    await until("R's output", () => seen("[1] 5.5"));
    await type("what is m?\r", 4);
    const asked = lastUser(requests[3] as Record<string, any>);
    assert.match(asked, /Since my last message I ran this myself[\s\S]*m <- mean\(1:10\)/);
    assert.doesNotMatch(asked, /Script pane:/);
    assert.match(asked, /what is m\?$/);
  });

  test("a selection goes with the message; Ctrl+G on code asks for a fix", async () => {
    replies = [say("Those lines are fine.")];
    // F6 to the script, to the top, select two lines, F6 back, then ask.
    await type("\x1b[17~\x1b[1;5H\x1b[1;2B\x1b[1;2B\x1b[17~");
    await type("tidy this\r", 5);
    const asked = lastUser(requests[4] as Record<string, any>);
    assert.match(asked, /\[I have lines 1-2 of the script selected; my message is about that part unless it says otherwise:\]\n```r\n# mean of the first ten numbers\nm <- mean\(1:10\)\n```\n\ntidy this$/);

    replies = [use("edit_script", { old_text: "x <- c(1, 2", new_text: "x <- c(1, 2)" }), say("The closing bracket was missing.")];
    // In the script: clear the selection, go to the last line, Ctrl+G.
    await type("\x1b[17~\x1b\x1b[1;5F\x07", 7);
    assert.match(lastUser(requests[5] as Record<string, any>), /Look at line 4 of my script:\n\n```r\nx <- c\(1, 2\n```[\s\S]*fix it in the script/);
    await until("the fix on screen", () => seen("x <- c(1, 2)"));
  });

  test("/keep takes the code of a reply into the script, /script asks for the whole conversation, Ctrl+S saves", async () => {
    replies = [say("Plot it like this:\n\n```r\nhist(x)\n```\n")];
    await type("\x1b[17~how do I plot x?\r", 8);
    await type("/keep\r");
    await until("the kept code", () => seen("kept 1 line in the script at line 5"));

    replies = [say("The script already holds the whole analysis.")];
    await type("/script only the plot\r", 9);
    const asked = lastUser(requests[8] as Record<string, any>);
    assert.match(asked, /Script pane: analysis\.R \(unsaved changes\), 5 lines/);
    assert.match(asked, /5 {2}hist\(x\)/);
    assert.match(asked, /Turn what we have worked out[\s\S]*What I want in it: only the plot/);

    await type("\x13"); // Ctrl+S
    await until("the save", () => seen("Saved analysis.R."));
    assert.equal(readFileSync(join(cwd, "analysis.R"), "utf8"), "# mean of the first ten numbers\nm <- mean(1:10)\n\nx <- c(1, 2)\nhist(x)\n");
    await type("/exit\r");
    child.stdin.end(); // the pipe standing in for the keyboard would keep the process alive
    await until("the session to end", () => child.exitCode !== null);
    assert.equal(child.exitCode, 0);
  });
});
