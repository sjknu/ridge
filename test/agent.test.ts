import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { Agent, withCacheMark, type AgentEvents } from "../src/agent.ts";
import { ApprovalPolicy, type ApprovalAnswer } from "../src/approval.ts";
import { resolveConfig, type ApprovalMode } from "../src/config.ts";
import type { ModelClient } from "../src/provider.ts";
import { findR } from "../src/r/locate.ts";
import { RSessionManager } from "../src/r/session.ts";
import { readFileTool, writeFileTool } from "../src/tools/files.ts";
import { runR } from "../src/tools/r.ts";
import { shellTool } from "../src/tools/shell.ts";

type Reply = Partial<Anthropic.Message> | Error;

const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const text = (value: string): Reply => ({ stop_reason: "end_turn", content: [{ type: "text", text: value, citations: null }] });
const call = (name: string, input: unknown, id = `tu_${name}`): Reply => ({
  stop_reason: "tool_use",
  content: [{ type: "tool_use", id, name, input, caller: { type: "direct" } } as Anthropic.ToolUseBlock],
});

/** A model that replies from a script and records every request it receives. */
function scripted(replies: Reply[]) {
  const requests: Anthropic.MessageStreamParams[] = [];
  const client: ModelClient = {
    messages: {
      stream(body) {
        requests.push(structuredClone(body));
        const reply = replies.shift();
        if (!reply) throw new Error("the script has no more replies");
        return {
          async *[Symbol.asyncIterator]() {
            if (reply instanceof Error) throw reply;
          },
          async finalMessage() {
            if (reply instanceof Error) throw reply;
            return { id: "msg", type: "message", role: "assistant", model: "test", usage, ...reply } as Anthropic.Message;
          },
        };
      },
    },
  };
  return { client, requests };
}

function recorder(answer: ApprovalAnswer = { allow: true }) {
  const log: string[] = [];
  const events: AgentEvents = {
    text: (delta) => log.push(`text:${delta}`),
    textEnd: () => undefined,
    thinking: () => undefined,
    toolStart: (tool, assessment) => log.push(`start:${tool.name}:${assessment.risk}`),
    toolEnd: (tool, _assessment, output) => log.push(`end:${tool.name}:${output.isError ? "error" : "ok"}`),
    notice: (message) => log.push(`notice:${message}`),
    approve: async (tool) => {
      log.push(`approve:${tool.name}`);
      return answer;
    },
  };
  return { log, events };
}

const cwd = mkdtempSync(join(tmpdir(), "ridge-agent-"));
const r = new RSessionManager({ cwd, vanilla: true });
after(() => r.dispose());

function build(replies: Reply[], mode: ApprovalMode = "auto", answer?: ApprovalAnswer) {
  const config = resolveConfig({ approval: mode, model: "test-model" }, {}, cwd);
  const { client, requests } = scripted(replies);
  const { log, events } = recorder(answer);
  const agent = new Agent({ client, config, system: "system text", tools: [runR, readFileTool, writeFileTool, shellTool], r, policy: new ApprovalPolicy(mode), events });
  return { agent, requests, log };
}

const resultsOf = (request: Anthropic.MessageStreamParams | undefined): Anthropic.ToolResultBlockParam[] => {
  const last = request?.messages.at(-1);
  assert.ok(last && Array.isArray(last.content));
  return (last.content as Anthropic.ContentBlockParam[]).filter((block): block is Anthropic.ToolResultBlockParam => block.type === "tool_result");
};
const flat = (result: Anthropic.ToolResultBlockParam | undefined) =>
  typeof result?.content === "string" ? result.content : JSON.stringify(result?.content);
const signal = () => new AbortController().signal;

describe("agent loop", () => {
  test("sends the request the way the provider expects", async () => {
    const { agent, requests } = build([text("hello")]);
    assert.equal(await agent.runTurn("hi", signal()), "done");
    const request = requests[0];
    assert.equal(request?.model, "test-model");
    assert.deepEqual(request?.thinking, { type: "adaptive" });
    assert.deepEqual(request?.output_config, { effort: "high" });
    assert.deepEqual(request?.system, [{ type: "text", text: "system text", cache_control: { type: "ephemeral" } }]);
    assert.deepEqual(request?.tools?.map((tool) => ("name" in tool ? tool.name : "")), ["run_r", "read_file", "write_file", "shell"]);
    assert.deepEqual(request?.messages, [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }]);
    assert.equal(agent.usage.output, 5);
  });

  test("runs a tool, returns its result and continues to the answer", async () => {
    const { agent, requests, log } = build([call("write_file", { path: "a.txt", content: "one\n" }), text("written")]);
    assert.equal(await agent.runTurn("write it", signal()), "done");
    assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "one\n");
    const [result] = resultsOf(requests[1]);
    assert.equal(result?.tool_use_id, "tu_write_file");
    assert.equal(result?.is_error, false);
    assert.deepEqual(log, ["start:write_file:safe", "end:write_file:ok"]);
    assert.equal(agent.messageCount, 4);
  });

  test("answers every call of a parallel turn in one message, in order", async () => {
    const both: Reply = {
      stop_reason: "tool_use",
      content: [
        { type: "tool_use", id: "t1", name: "read_file", input: { path: "a.txt" }, caller: { type: "direct" } } as Anthropic.ToolUseBlock,
        { type: "tool_use", id: "t2", name: "read_file", input: { path: "missing.txt" }, caller: { type: "direct" } } as Anthropic.ToolUseBlock,
      ],
    };
    const { agent, requests } = build([both, text("done")]);
    await agent.runTurn("read both", signal());
    const results = resultsOf(requests[1]);
    assert.deepEqual(results.map((result) => [result.tool_use_id, result.is_error]), [["t1", false], ["t2", true]]);
  });

  test("rejects an invalid or unknown tool call without running anything", async () => {
    const { agent, requests } = build([call("write_file", { path: "b.txt" }), call("no_such_tool", {}), text("ok")]);
    await agent.runTurn("go", signal());
    assert.match(flat(resultsOf(requests[1])[0]), /missing required property "content"/);
    assert.match(flat(resultsOf(requests[2])[0]), /no tool named/);
  });

  test("refuses paths outside the project", async () => {
    const { agent, requests } = build([call("write_file", { path: "../escape.txt", content: "x" }), text("ok")]);
    await agent.runTurn("go", signal());
    assert.match(flat(resultsOf(requests[1])[0]), /outside the project folder/);
  });

  test("asks before a risky action and passes the user's words back when declined", async () => {
    const { agent, requests, log } = build([call("shell", { command: "echo hi" }), text("ok")], "auto", { allow: false, feedback: "use R instead" });
    await agent.runTurn("go", signal());
    assert.deepEqual(log, ["start:shell:danger", "approve:shell"]);
    const [result] = resultsOf(requests[1]);
    assert.equal(result?.is_error, true);
    assert.match(flat(result), /use R instead/);
  });

  test("does not ask in full mode", async () => {
    const { agent, log } = build([call("shell", { command: "echo hi" }), text("ok")], "full");
    await agent.runTurn("go", signal());
    assert.deepEqual(log, ["start:shell:danger", "end:shell:ok"]);
  });

  test("a reply cut off inside a tool call is not run and not kept", async () => {
    const cut = { ...call("write_file", { path: "cut.txt", content: "partial" }), stop_reason: "max_tokens" } as Reply;
    const { agent, log } = build([cut]);
    assert.equal(await agent.runTurn("go", signal()), "truncated");
    assert.equal(agent.messageCount, 1);
    assert.ok(log.every((entry) => !entry.startsWith("start:")));
  });

  test("a refusal removes the request from the conversation", async () => {
    const { agent } = build([text("first"), { stop_reason: "refusal", content: [] }]);
    await agent.runTurn("one", signal());
    assert.equal(await agent.runTurn("two", signal()), "refused");
    assert.equal(agent.messageCount, 2);
  });

  test("asks again when the reply breaks off part-way", async () => {
    const { agent, requests } = build([new SyntaxError("bad tool input"), text("recovered")]);
    assert.equal(await agent.runTurn("go", signal()), "done");
    assert.equal(requests.length, 2);
  });

  test("stops when the user interrupts before the request", async () => {
    const { agent, requests } = build([text("never")]);
    const controller = new AbortController();
    controller.abort();
    assert.equal(await agent.runTurn("go", controller.signal), "interrupted");
    assert.equal(requests.length, 0);
  });

  test("the cache mark moves with the conversation and leaves the history untouched", () => {
    const history: Anthropic.MessageParam[] = [
      { role: "user", content: "a" },
      { role: "assistant", content: [{ type: "text", text: "b" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "c" }] },
    ];
    const snapshot = structuredClone(history);
    const marked = withCacheMark(history);
    assert.deepEqual(history, snapshot);
    assert.deepEqual(marked.slice(0, 2), history.slice(0, 2));
    assert.deepEqual(marked[2]?.content, [{ type: "tool_result", tool_use_id: "t", content: "c", cache_control: { type: "ephemeral" } }]);
  });
});

describe("agent with a live R session", { skip: findR(undefined).length ? false : "no R installation found" }, () => {
  test("runs R code, keeps state between calls and classifies risk from the code", async () => {
    const { agent, requests, log } = build(
      [call("run_r", { code: "agent_x <- 20 + 1" }, "r1"), call("run_r", { code: "agent_x * 2" }, "r2"), call("run_r", { code: 'unlink("nothing-here.txt")' }, "r3"), text("42")],
      "auto",
      { allow: false },
    );
    assert.equal(await agent.runTurn("compute", signal()), "done");
    assert.match(flat(resultsOf(requests[2])[0]), /\[1\] 42/);
    assert.match(flat(resultsOf(requests[3])[0]), /declined/);
    assert.deepEqual(log, ["start:run_r:safe", "end:run_r:ok", "start:run_r:safe", "end:run_r:ok", "start:run_r:danger", "approve:run_r"]);
  });

  test("returns plots to the model as images", async () => {
    const { agent, requests } = build([call("run_r", { code: "plot(cars)" }), text("plotted")]);
    await agent.runTurn("plot", signal());
    const [result] = resultsOf(requests[1]);
    assert.ok(Array.isArray(result?.content));
    assert.ok(result.content.some((block) => block.type === "image"));
  });
});
