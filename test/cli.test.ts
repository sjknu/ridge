import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findR } from "../src/r/locate.ts";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "ridge.mjs");

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };

/** Renders one model reply as the provider's server-sent event stream. */
function sse(blocks: Block[], stopReason: string): string {
  const events: [string, unknown][] = [
    ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "mock", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }],
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
      for (const piece of block.text.match(/.{1,9}/gs) ?? []) {
        events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: piece } }]);
      }
    } else {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }]);
      for (const piece of JSON.stringify(block.input).match(/.{1,7}/gs) ?? []) {
        events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: piece } }]);
      }
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

interface Mock {
  server: Server;
  url: string;
  requests: { path: string; body: Record<string, any> }[];
  replies: string[];
}

function startMock(): Promise<Mock> {
  const mock: Mock = { server: createServer(), url: "", requests: [], replies: [] };
  mock.server.on("request", (request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      mock.requests.push({ path: request.url ?? "", body: JSON.parse(raw || "{}") });
      const reply = mock.replies.shift();
      if (!reply) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "mock has no reply left" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(reply);
    });
  });
  return new Promise((resolve) =>
    mock.server.listen(0, "127.0.0.1", () => {
      mock.url = `http://127.0.0.1:${(mock.server.address() as AddressInfo).port}`;
      resolve(mock);
    }),
  );
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("command line, against a local stand-in for the model provider", { skip: findR(undefined).length ? false : "no R installation found" }, () => {
  let mock: Mock;
  const cwd = mkdtempSync(join(tmpdir(), "ridge-cli-"));
  // Only what the tool needs: no provider settings from the developer's own environment leak in.
  const env = () => {
    const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|RIDGE|CLAUDE)/i.test(name)));
    return { ...kept, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: mock.url, NO_COLOR: "1" };
  };
  const base = ["--provider", "anthropic", "--model", "mock-model", "--vanilla", "--cwd", cwd];

  before(async () => {
    mock = await startMock();
  });
  after(() => mock.server.close());

  test("one task: streams a tool call, runs it in R, sends the result back and prints the answer", async () => {
    mock.requests.length = 0;
    mock.replies = [
      sse([{ type: "text", text: "Let me compute that." }, { type: "tool_use", id: "toolu_1", name: "run_r", input: { code: 'answer <- 6 * 7\ncat("value:", answer, "\\n")' } }], "tool_use"),
      sse([{ type: "text", text: "The answer is 42." }], "end_turn"),
    ];
    const result = await runCli([...base, "-p", "what is 6 times 7"], env());
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "Let me compute that.\nThe answer is 42.\n");
    assert.match(result.stderr, /Run R code/);
    assert.match(result.stderr, /value: 42/);

    assert.equal(mock.requests.length, 2);
    const [first, second] = mock.requests;
    assert.equal(first?.path, "/v1/messages");
    assert.equal(first?.body.model, "mock-model");
    assert.equal(first?.body.stream, true);
    assert.match(first?.body.system[0].text, /R version \d/);
    assert.equal(first?.body.tools.length, 9);
    const toolResult = second?.body.messages.at(-1).content[0];
    assert.equal(toolResult.type, "tool_result");
    assert.equal(toolResult.tool_use_id, "toolu_1");
    assert.equal(toolResult.is_error, false);
    assert.match(toolResult.content, /value: 42/);
  });

  test("without a terminal, a risky action is declined instead of run", async () => {
    mock.requests.length = 0;
    mock.replies = [
      sse([{ type: "tool_use", id: "toolu_2", name: "run_r", input: { code: 'unlink("important.csv")' } }], "tool_use"),
      sse([{ type: "text", text: "I did not delete it." }], "end_turn"),
    ];
    const result = await runCli([...base, "delete the file"], env());
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /deletes or moves files \(unlink\)/);
    const toolResult = mock.requests[1]?.body.messages.at(-1).content[0];
    assert.equal(toolResult.is_error, true);
    assert.match(toolResult.content, /declined/);
  });

  test("a provider error is reported in plain words with a failing exit code", async () => {
    mock.replies = [];
    const result = await runCli([...base, "-p", "hello"], env());
    assert.equal(result.code, 1);
    assert.match(result.stderr, /The model provider rejected the request: .*mock has no reply left/);
  });
});
