// What connects the script pane to the conversation: what the model is told about the script, and the requests the
// pane's own commands (Ctrl+G, /script, /keep) turn into. No terminal code, so it can be tested directly.

import { relative } from "node:path";
import type { AskTarget, ScriptBuffer } from "./editor.ts";

/** A script up to this size is sent whole with a message; a longer one is read by the model when it needs it. */
const MAX_NOTE_CHARS = 8000;
const MAX_SELECTION_CHARS = 6000;

const fence = (code: string) => `\`\`\`r\n${code}\n\`\`\``;
export const span = (from: number, to: number) => (from === to ? `line ${from + 1}` : `lines ${from + 1}-${to + 1}`);

/** The script pane as the session and the model's tools see it. */
export class ScriptPane {
  readonly script: ScriptBuffer;
  readonly cwd: string;
  /** True while the user is typing in the script, when the model's changes must not move their cursor. */
  focused: () => boolean = () => false;
  /** Counts the model's changes, so the session can tell whether a reply touched the script. */
  changes = 0;
  /** The first row the model changed since the count was last read. */
  firstChange: number | undefined;
  #seen = "";

  constructor(script: ScriptBuffer, cwd: string) {
    this.script = script;
    this.cwd = cwd;
    this.forget();
  }

  /** The script's name as shown to the user and the model. */
  get name(): string {
    const { file } = this.script;
    return file ? relative(this.cwd, file).replaceAll("\\", "/") || file : "untitled";
  }

  #stamp(): string {
    return `${this.script.file ?? ""}\n${this.script.text}`;
  }

  /** True when the model has been shown the script as it is now. */
  get upToDate(): boolean {
    return this.#seen === this.#stamp();
  }

  /** Records that the model knows the script as it is now. */
  markSeen(): void {
    this.#seen = this.#stamp();
  }

  /** A new conversation knows nothing of the script, unless there is nothing to know. */
  forget(): void {
    this.#seen = this.script.file || this.script.text ? "" : this.#stamp();
  }

  /** The script with line numbers, as the model reads it. */
  numbered(): string {
    const { lines } = this.script;
    const width = String(lines.length).length;
    return lines.map((line, i) => `${String(i + 1).padStart(width)}  ${line}`).join("\n");
  }

  /** One line on the state of the pane: name, size, cursor. */
  headline(): string {
    const s = this.script;
    const empty = s.lines.length === 1 && s.lines[0] === "";
    const size = empty ? "empty" : `${s.lines.length} line${s.lines.length === 1 ? "" : "s"}`;
    return `${this.name}${s.file ? "" : " (not saved to a file yet)"}${s.dirty && s.file ? " (unsaved changes)" : ""}, ${size}, cursor on line ${s.cursor.row + 1}`;
  }

  /** The selected lines, when there is a selection. */
  selection(): AskTarget | undefined {
    return this.script.selection() ? this.script.askTarget() : undefined;
  }

  /**
   * What to tell the model about the pane with the user's next message: the script, when it differs from what the
   * model last saw, and the selection, which the message is taken to be about. Empty when there is nothing new.
   */
  note(): string {
    const parts: string[] = [];
    if (!this.upToDate) {
      const body = this.numbered();
      parts.push(
        body.length <= MAX_NOTE_CHARS
          ? `[Script pane: ${this.headline()}. Its current text, with line numbers:]\n${fence(body)}`
          : `[Script pane: ${this.headline()}. It changed since you last saw it and is too long to attach; read it with read_script when you need it.]`,
      );
      this.markSeen();
    }
    const selected = this.selection();
    if (selected) {
      const text = selected.text.length > MAX_SELECTION_CHARS ? `${selected.text.slice(0, MAX_SELECTION_CHARS)}\n# ... (cut; read_script shows all of it)` : selected.text;
      parts.push(`[I have ${span(selected.from, selected.to)} of the script selected; my message is about that part unless it says otherwise:]\n${fence(text)}`);
    }
    return parts.length ? `${parts.join("\n\n")}\n\n` : "";
  }
}

/** The request Ctrl+G makes for a part of the script. */
export function askRequest(target: AskTarget): string {
  const where = span(target.from, target.to);
  if (target.about === "comment") {
    return (
      `In my script, ${where} ${target.from === target.to ? "is a comment that says" : "are comments that say"} what I want:\n\n${fence(target.text)}\n\n` +
      "Write the R code for it and put it in the script directly below, keeping the comment. Try it in the session first, so that what goes into the script is code you have seen work."
    );
  }
  return (
    `Look at ${where} of my script:\n\n${fence(target.text)}\n\n` +
    "Run it in the session. If it fails, or does something other than what it is evidently meant to do, fix it in the script and tell me in a sentence or two what was wrong. " +
    "If it works, say so, and change it only if there is a clear improvement."
  );
}

/** The request /script makes: turn the conversation into a script. */
export function distillRequest(focus: string): string {
  return (
    "Turn what we have worked out in this conversation into a script I can keep, in the script pane. " +
    (focus ? `What I want in it: ${focus}\n\n` : "") +
    "Take the steps that worked, in the order they have to run, including what I ran myself where the result depends on it. Leave out dead ends, things that failed and calls that only looked at something. " +
    "Build on what the script already holds instead of repeating it. It should run from top to bottom in a new R session: library() calls first, data read from where it comes from, and no reliance on objects that exist only in the session now. " +
    "Give each step a short comment saying what it is for. Then check the result as far as you can without restarting my session, and tell me what you checked and what you could not."
  );
}

/** The line shown in the output when Ctrl+G sends part of the script to the model. */
export function askLabel(target: AskTarget): string {
  const first = target.text.split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
  return `${span(target.from, target.to)} of the script: ${first.length > 60 ? `${first.slice(0, 60)}...` : first}`;
}
