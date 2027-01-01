import Anthropic from "@anthropic-ai/sdk";
import type { ApprovalAnswer, ApprovalPolicy } from "./approval.ts";
import type { Config } from "./config.ts";
import type { ModelClient } from "./provider.ts";
import type { RSessionManager } from "./r/session.ts";
import { validateInput, type Assessment, type Tool, type ToolInput, type ToolOutput } from "./tools/types.ts";

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** What the agent reports while it works. The terminal UI implements this; tests record it. */
export interface AgentEvents {
  text(delta: string): void;
  /** A block of visible text has ended. */
  textEnd(): void;
  thinking(): void;
  toolStart(tool: Tool, assessment: Assessment): void;
  toolEnd(tool: Tool, assessment: Assessment, output: ToolOutput): void;
  notice(message: string): void;
  /** Asks the user about an action the approval policy will not run by itself. */
  approve(tool: Tool, assessment: Assessment): Promise<ApprovalAnswer>;
}

export type TurnOutcome = "done" | "interrupted" | "truncated" | "refused" | "context_full";

export interface AgentOptions {
  client: ModelClient;
  config: Config;
  system: string;
  tools: Tool[];
  r: RSessionManager;
  policy: ApprovalPolicy;
  events: AgentEvents;
}

const MAX_STREAM_RETRIES = 2;

/** Holds one conversation and runs the model/tool loop for each user message. */
export class Agent {
  readonly usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  /** Input tokens of the latest request, a measure of how full the context is. */
  contextTokens = 0;
  system: string;
  #messages: Anthropic.MessageParam[] = [];
  #options: AgentOptions;
  #tools: Map<string, Tool>;

  constructor(options: AgentOptions) {
    this.#options = options;
    this.system = options.system;
    this.#tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  }

  get messageCount(): number {
    return this.#messages.length;
  }

  /** Forgets the conversation. The R session is separate and keeps its state. */
  clear(): void {
    this.#messages = [];
    this.contextTokens = 0;
  }

  async runTurn(userText: string, signal: AbortSignal): Promise<TurnOutcome> {
    const { events } = this.#options;
    const turnStart = this.#messages.length;
    this.#messages.push({ role: "user", content: userText });

    for (;;) {
      if (signal.aborted) return "interrupted";

      let message: Anthropic.Message;
      try {
        message = await this.#request(signal);
      } catch (error) {
        if (signal.aborted || error instanceof Anthropic.APIUserAbortError) return "interrupted";
        throw error;
      }
      this.#countUsage(message.usage);

      const calls = message.content.filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use");
      const keep = () => {
        if (message.content.length > 0) this.#messages.push({ role: "assistant", content: message.content });
      };

      switch (message.stop_reason) {
        case "tool_use": {
          keep();
          const results = await this.#runTools(calls, signal);
          this.#messages.push({ role: "user", content: results });
          if (signal.aborted) return "interrupted";
          continue;
        }
        case "pause_turn":
          keep();
          continue;
        case "max_tokens":
          // A tool call cut off part-way must not run, and an unanswered tool call cannot stay in the history.
          if (calls.length === 0) keep();
          events.notice("The reply was cut off at the output limit. Ask it to continue, or raise the limit with --max-tokens.");
          return "truncated";
        case "refusal": {
          // Leave no trace of the refused exchange, so the next message starts from a clean history.
          this.#messages.length = turnStart;
          const detail = message.stop_details?.explanation ?? message.stop_details?.category;
          events.notice(`The model declined this request${detail ? ` (${detail})` : ""}. Nothing from it was run; the request was removed from the conversation.`);
          return "refused";
        }
        case "model_context_window_exceeded":
          keep();
          events.notice("The conversation no longer fits in the model's context window. Use /clear to start a new one; the R session keeps its state.");
          return "context_full";
        default:
          if (calls.length === 0) keep();
          return "done";
      }
    }
  }

  async #request(signal: AbortSignal): Promise<Anthropic.Message> {
    const { client, config, events } = this.#options;
    const body: Anthropic.MessageStreamParams = {
      model: config.model,
      max_tokens: config.maxTokens,
      system: [{ type: "text", text: this.system, cache_control: { type: "ephemeral" } }],
      tools: [...this.#tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: { ...tool.inputSchema },
        // Large inputs (file contents, code) stream as they are written. The provider then no longer
        // validates them, which is why every input is checked against its schema before a tool runs.
        eager_input_streaming: true,
      })),
      messages: withCacheMark(this.#messages),
      ...(config.adaptiveThinking ? { thinking: { type: "adaptive" as const } } : {}),
      ...(config.effort !== "default" ? { output_config: { effort: config.effort } } : {}),
    };

    for (let attempt = 0; ; attempt++) {
      let wroteText = false;
      try {
        const stream = client.messages.stream(body, { signal });
        for await (const event of stream) {
          if (event.type === "content_block_start" && event.content_block.type === "thinking") events.thinking();
          else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            wroteText = true;
            events.text(event.delta.text);
          } else if (event.type === "content_block_stop" && wroteText) {
            wroteText = false;
            events.textEnd();
          }
        }
        return await stream.finalMessage();
      } catch (error) {
        if (wroteText) events.textEnd();
        // The SDK retries provider errors itself. What is left to retry here is a tool input that
        // could not be parsed or a stream that broke part-way; neither is an APIError.
        if (signal.aborted || error instanceof Anthropic.APIError || attempt >= MAX_STREAM_RETRIES) throw error;
        events.notice("The reply broke off part-way; asking again.");
      }
    }
  }

  #countUsage(usage: Anthropic.Usage | undefined): void {
    if (!usage) return;
    const read = usage.cache_read_input_tokens ?? 0;
    const write = usage.cache_creation_input_tokens ?? 0;
    this.usage.input += usage.input_tokens;
    this.usage.output += usage.output_tokens;
    this.usage.cacheRead += read;
    this.usage.cacheWrite += write;
    this.contextTokens = usage.input_tokens + read + write;
  }

  /** Runs the calls one at a time: the R session is serial and approvals need the user's attention in order. */
  async #runTools(calls: Anthropic.ToolUseBlock[], signal: AbortSignal): Promise<Anthropic.ToolResultBlockParam[]> {
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      const output: ToolOutput = signal.aborted
        ? { content: "Not run: the user interrupted.", isError: true }
        : await this.#runTool(call, signal);
      results.push({ type: "tool_result", tool_use_id: call.id, content: output.content, is_error: output.isError === true });
    }
    return results;
  }

  async #runTool(call: Anthropic.ToolUseBlock, signal: AbortSignal): Promise<ToolOutput> {
    const { config, r, policy, events } = this.#options;
    const tool = this.#tools.get(call.name);
    if (!tool) return { content: `There is no tool named "${call.name}".`, isError: true };

    const problems = validateInput(tool.inputSchema, call.input);
    if (problems.length) {
      return { content: `Invalid input for ${tool.name}: ${problems.join("; ")}. Nothing was run; send the call again with a complete, valid input.`, isError: true };
    }
    const input = call.input as ToolInput;
    const context = { config, r, signal };

    let assessment: Assessment | undefined;
    try {
      assessment = await tool.assess(input, context);
      events.toolStart(tool, assessment);
      if (policy.needsApproval(assessment)) {
        const answer = await events.approve(tool, assessment);
        if (!answer.allow) {
          return {
            content: answer.feedback
              ? `The user declined this action and said: ${answer.feedback}`
              : "The user declined this action. Do not retry it in another form; ask what they would prefer if it is unclear.",
            isError: true,
          };
        }
        if (answer.always) policy.grant(assessment);
      }
      if (signal.aborted) return { content: "Not run: the user interrupted.", isError: true };
      const output = await tool.run(input, context);
      events.toolEnd(tool, assessment, output);
      return output;
    } catch (error) {
      const output: ToolOutput = { content: `${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      if (assessment) events.toolEnd(tool, assessment, output);
      else events.notice(String(output.content));
      return output;
    }
  }
}

/**
 * Marks the end of the conversation as a cache point on a copy of the history, so each request reuses
 * everything sent before it. The stored history itself is never modified.
 */
export function withCacheMark(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = messages.at(-1);
  if (!last) return messages;
  const cache_control = { type: "ephemeral" as const };
  let content: Anthropic.ContentBlockParam[];
  if (typeof last.content === "string") {
    content = [{ type: "text", text: last.content, cache_control }];
  } else {
    const tail = last.content.at(-1);
    // Thinking blocks cannot carry a cache mark and must be passed back unchanged.
    if (!tail || tail.type === "thinking" || tail.type === "redacted_thinking") return messages;
    content = [...last.content.slice(0, -1), { ...tail, cache_control } as Anthropic.ContentBlockParam];
  }
  return [...messages.slice(0, -1), { role: last.role, content } as Anthropic.MessageParam];
}
