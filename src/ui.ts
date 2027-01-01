import type { Interface } from "node:readline";
import { styleText } from "node:util";
import type { AgentEvents } from "./agent.ts";
import type { ApprovalAnswer } from "./approval.ts";
import type { AskTarget } from "./editor.ts";
import type { Assessment, Tool, ToolOutput } from "./tools/types.ts";

type Style = Parameters<typeof styleText>[0];

const DETAIL_LINES = 14;
const RESULT_LINES = 10;

/**
 * What the session does next: a line the user typed, code they sent from the script pane to R (Ctrl+R), or a part of
 * the script they sent to the model (Ctrl+G).
 */
export type Input = { kind: "line"; text: string } | { kind: "script"; code: string } | { kind: "ask"; target: AskTarget };

/** Where the interactive session gets its input: the plain line prompt, or the full-screen layout. */
export interface InputSource {
  /** The next line or script run for the session loop. */
  next(prompt: string): Promise<Input | null>;
  /** A typed line answering a question (an approval, a continued line). Null when input has ended. */
  ask(prompt: string): Promise<string | null>;
  /** Drops lines typed ahead, so they cannot answer a question the user has not seen yet. */
  discardTypeAhead(): void;
  close(): void;
}

/** Reads whole lines from the terminal (or a pipe), one question at a time. */
export class LineReader implements InputSource {
  #rl: Interface;
  #queue: string[] = [];
  #waiter: ((line: string | null) => void) | undefined;
  #closed = false;

  constructor(rl: Interface) {
    this.#rl = rl;
    rl.on("line", (line) => {
      if (this.#waiter) {
        const waiter = this.#waiter;
        this.#waiter = undefined;
        waiter(line);
      } else this.#queue.push(line);
    });
    rl.on("close", () => {
      this.#closed = true;
      this.#waiter?.(null);
      this.#waiter = undefined;
    });
  }

  async next(prompt: string): Promise<Input | null> {
    const line = await this.ask(prompt);
    return line === null ? null : { kind: "line", text: line };
  }

  /** Resolves with the next line, or null when input has ended. */
  ask(prompt: string): Promise<string | null> {
    const queued = this.#queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.#closed) return Promise.resolve(null);
    this.#rl.setPrompt(prompt);
    this.#rl.prompt();
    return new Promise((resolve) => (this.#waiter = resolve));
  }

  /** Drops lines typed ahead, so they cannot answer a question the user has not seen yet. */
  discardTypeAhead(): void {
    if (this.#rl.terminal) this.#queue.length = 0;
  }

  close(): void {
    this.#rl.close();
  }
}

function head(text: string, lines: number): string[] {
  const all = text.replace(/\s+$/, "").split("\n");
  if (all.length <= lines) return all;
  return [...all.slice(0, lines), `... ${all.length - lines} more lines`];
}

function outputText(output: ToolOutput): { text: string; images: number } {
  if (typeof output.content === "string") return { text: output.content, images: 0 };
  let images = 0;
  const parts: string[] = [];
  for (const block of output.content) {
    if (block.type === "text") parts.push(block.text);
    else if (block.type === "image") images++;
  }
  return { text: parts.join("\n"), images };
}

export interface TerminalOptions {
  /** Where the model's answer goes. */
  out: NodeJS.WriteStream;
  /** Where progress, tool activity and prompts go. In print mode this is stderr, so stdout holds only the answer. */
  chrome: NodeJS.WriteStream;
  /** Absent when nobody can be asked (input is not a terminal). */
  reader?: InputSource;
}

/** Renders the agent's activity in the terminal and asks the user for approvals. */
export class Terminal implements AgentEvents {
  #out: NodeJS.WriteStream;
  #chrome: NodeJS.WriteStream;
  #reader: InputSource | undefined;
  #midLine = false;
  #thinkingShown = false;

  constructor(options: TerminalOptions) {
    this.#out = options.out;
    this.#chrome = options.chrome;
    this.#reader = options.reader;
  }

  /** Colour depth of the interface stream in bits; 1 when colour is off or output is not a terminal. */
  get colorDepth(): number {
    return this.#chrome.isTTY && typeof this.#chrome.getColorDepth === "function" ? this.#chrome.getColorDepth() : 1;
  }

  paint(style: Style, text: string): string {
    return styleText(style, text, { stream: this.#chrome });
  }

  /** Writes a line of interface text (not model output). */
  line(text = ""): void {
    this.#endLine();
    this.#chrome.write(`${text}\n`);
  }

  #endLine(): void {
    if (this.#midLine) {
      this.#out.write("\n");
      this.#midLine = false;
    }
  }

  text(delta: string): void {
    if (!delta) return;
    this.#thinkingShown = false;
    this.#out.write(delta);
    this.#midLine = !delta.endsWith("\n");
  }

  textEnd(): void {
    this.#endLine();
  }

  thinking(): void {
    if (this.#thinkingShown) return;
    this.#thinkingShown = true;
    this.line(this.paint(["magenta", "italic"], "  ✻ thinking..."));
  }

  toolStart(_tool: Tool, assessment: Assessment): void {
    this.#thinkingShown = false;
    const kindColour = ({ r: "blue", read: "cyan", write: "magenta", shell: "yellow" } as const)[assessment.kind];
    const colour = assessment.risk === "danger" ? "red" : kindColour;
    const badge = assessment.risk === "danger" ? this.paint(["bold", "red"], "  risky") : assessment.risk === "caution" ? this.paint("yellow", "  changes things") : "";
    this.line(`${this.paint(colour, "●")} ${this.paint(["bold", colour], assessment.title)}${badge}`);
    if (assessment.detail && assessment.kind !== "read") {
      const bar = this.paint(colour, "  │ ");
      for (const line of head(assessment.detail, DETAIL_LINES)) {
        // File edits are shown as removed and added lines.
        const diff = assessment.kind === "write" && assessment.title.startsWith("Edit ");
        this.line(bar + (diff && line.startsWith("+ ") ? this.paint("green", line) : diff && line.startsWith("- ") ? this.paint("red", line) : line));
      }
    }
  }

  toolEnd(_tool: Tool, assessment: Assessment, output: ToolOutput): void {
    const shown = outputText(output);
    const images = shown.images;
    // The plot notes are written for the model; the user gets the one-line summary below instead.
    const text = shown.text.split("\n").filter((line) => line.trim() !== "" && !/^\[plot \d+ shown below/.test(line)).join("\n");
    const lines = head(text, RESULT_LINES);
    const style: Style = output.isError ? "red" : "gray";
    // Reading tools return content meant for the model; a line count is enough for the user.
    if (assessment.kind === "read" && !output.isError) this.line(this.paint("dim", `  ${text.split("\n").length} lines`));
    else for (const line of lines) this.line(this.paint(style, `  ${line}`));
    if (images) this.line(this.paint("green", `  ▣ ${images} plot${images === 1 ? "" : "s"} sent to the model`));
  }

  notice(message: string): void {
    this.line(this.paint(["bold", "yellow"], "▲ ") + this.paint("yellow", message));
  }

  async approve(_tool: Tool, assessment: Assessment): Promise<ApprovalAnswer> {
    for (const reason of assessment.reasons ?? []) this.line(this.paint("yellow", `  - ${reason}`));
    if (!this.#reader) {
      this.line(this.paint("yellow", "  Not run: this needs confirmation and there is no terminal to ask in. Use --approval full to allow it."));
      return { allow: false, feedback: "No one is available to confirm this action in this non-interactive run, so it was not run." };
    }
    this.#reader.discardTypeAhead();
    const answer = await this.#reader.ask(
      `${this.paint(["bold", "yellow"], "  Allow? ")}${this.paint("green", "[y]es")}, ${this.paint("cyan", "[a]lways this session")}, ${this.paint("red", "[n]o")}, or say what to do instead: `,
    );
    if (answer === null) return { allow: false };
    const reply = answer.trim();
    if (/^(y|yes)$/i.test(reply)) return { allow: true };
    if (/^(a|always)$/i.test(reply)) return { allow: true, always: true };
    if (reply === "" || /^(n|no)$/i.test(reply)) return { allow: false };
    return { allow: false, feedback: reply };
  }
}
