// The full-screen interactive layout: a script editor at the top, the conversation and R output in the middle, and the
// command line at the bottom. Ctrl+R sends the script's current line (or the selection) to the R session; Ctrl+G sends
// the comment or code at the cursor to the model, which writes its answer into the script.
//
//   ┌ script  analysis.R ●                      Ln 3, Col 1 · Ctrl+R run line ┐
//   │  1 library(stats)                                                       │
//   │  2 fit <- lm(mpg ~ wt, mtcars)                                           │
//   ├── output ───────────────────────────────────────────────────────────────┤
//   │ > fit <- lm(mpg ~ wt, mtcars)                                           │
//   │ ...                                                                     │
//   │ status: working, queued runs, or key hints                              │
//   └ R> command line                                                         ┘

import { writeSync } from "node:fs";
import { relative } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { Writable } from "node:stream";
import type { ScriptBuffer } from "./editor.ts";
import { askLabel } from "./pane.ts";
import { highlightR, type TokenKind } from "./rsyntax.ts";
import type { Input, InputSource } from "./ui.ts";

interface Key {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export interface ScreenOptions {
  input: NodeJS.ReadStream;
  output: NodeJS.WriteStream;
  script: ScriptBuffer;
  /** Project folder, for showing the script's name relative to it. */
  cwd: string;
  /** Ctrl+C with nothing to copy. */
  onInterrupt: () => void;
  /** Ctrl+S. */
  onSave: () => void;
}

type Focus = "script" | "command";

const ESC = "\x1b[";
const RESET = `${ESC}0m`;
const SGR_AT = /\x1b\[[0-9;:]*m/y;
const MAX_LOG_LINES = 5000;
const SCRIPT_SHARE = 0.45;
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const LONG_PROMPT = 12;

const WIDE = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
] as const;

/** Columns a character takes in the terminal. */
export function charWidth(cp: number): number {
  if (cp < 0x300) return 1;
  if (/[\p{Mn}\p{Me}\u200b-\u200f]/u.test(String.fromCodePoint(cp))) return 0;
  return WIDE.some(([from, to]) => cp >= from && cp <= to) ? 2 : 1;
}

function textWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charWidth(ch.codePointAt(0) ?? 32);
  return width;
}

/** Cuts text that may hold colour codes to exactly `width` columns, padding with spaces. */
export function fit(text: string, width: number): string {
  let out = "";
  let cols = 0;
  for (let i = 0; i < text.length; ) {
    if (text[i] === "\x1b") {
      SGR_AT.lastIndex = i;
      const match = SGR_AT.exec(text);
      if (match) out += match[0];
      i += match ? match[0].length : 1;
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(i) ?? 32);
    const w = charWidth(ch.codePointAt(0) ?? 32);
    if (cols + w > width) break;
    out += ch;
    cols += w;
    i += ch.length;
  }
  return out + " ".repeat(Math.max(0, width - cols));
}

/** Splits one line that may hold colour codes into rows of at most `width` columns, carrying the colours over. */
export function wrapLine(line: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  let cols = 0;
  let active = "";
  for (let i = 0; i < line.length; ) {
    if (line[i] === "\x1b") {
      SGR_AT.lastIndex = i;
      const match = SGR_AT.exec(line);
      if (match) {
        row += match[0];
        active = match[0] === RESET || match[0] === `${ESC}m` ? "" : active + match[0];
      }
      i += match ? match[0].length : 1;
      continue;
    }
    const ch = String.fromCodePoint(line.codePointAt(i) ?? 32);
    const w = charWidth(ch.codePointAt(0) ?? 32);
    if (cols + w > width && cols > 0) {
      rows.push(row);
      row = active;
      cols = 0;
    }
    row += ch;
    cols += w;
    i += ch.length;
  }
  rows.push(row);
  return rows;
}

/** Keeps colour codes and drops every other control sequence, so output cannot move the cursor or clear the screen. */
function sanitize(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b\[[0-9;:?]*[A-Za-ln-z@`]/g, "")
    .replace(/\x1b(?!\[[0-9;:]*m)/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

interface LogLine {
  text: string;
  rows?: string[];
  width?: number;
}

export class Screen implements InputSource {
  /** Give this to the terminal renderer: what is written to it appears in the output pane. */
  readonly sink: NodeJS.WriteStream;
  #input: NodeJS.ReadStream;
  #output: NodeJS.WriteStream;
  #script: ScriptBuffer;
  #options: ScreenOptions;
  #color: boolean;

  #focus: Focus = "command";
  #log: LogLine[] = [{ text: "" }];
  /** Rows the output is scrolled back from the end; 0 follows new output. */
  #scroll = 0;
  #top = 0;
  #left = 0;

  #cmd = "";
  #cmdPos = 0;
  #cmdLeft = 0;
  #history: string[] = [];
  #historyAt = -1;
  #draft = "";
  #prompt = "R> ";
  #mainPrompt = "R> ";
  #asking = false;

  #queue: Input[] = [];
  #nextWaiter: ((input: Input | null) => void) | undefined;
  #lineWaiter: ((line: string | null) => void) | undefined;
  #closed = false;

  #busy: string | undefined;
  #spin = 0;
  #spinner: NodeJS.Timeout | undefined;
  #flash: { text: string; until: number } | undefined;
  #clipboard = "";
  #pasting = false;
  #burst = false;
  #lastKey = "";

  #frame: string[] = [];
  #scheduled = false;

  #onKeypress = (ch: string | undefined, key: Key | undefined) => {
    try {
      this.#key(ch, key ?? { name: ch, sequence: ch });
    } catch (error) {
      this.flash(`Key not handled: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.#lastKey = key?.name ?? "";
      this.#schedule();
    }
  };
  #onData = (data: Buffer | string) => {
    // Terminals that do not mark pastes send them as one burst of input. A line break with more text after it in the
    // same burst is pasted text, not Enter; a burst that merely ends in Enter (fast typing) still submits.
    const text = String(data).replace(/\x1b\[[0-9;]*[~A-Za-z]/g, "");
    if (/[\r\n][^\r\n]/.test(text)) {
      this.#burst = true;
      queueMicrotask(() => (this.#burst = false));
    }
  };
  #onResize = () => this.redraw();
  #onExit = () => this.#restoreTerminal();

  constructor(options: ScreenOptions) {
    this.#options = options;
    this.#input = options.input;
    this.#output = options.output;
    this.#script = options.script;
    const depth = typeof options.output.getColorDepth === "function" ? options.output.getColorDepth() : 8;
    this.#color = depth > 1 && !("NO_COLOR" in process.env);

    const sink = new Writable({
      decodeStrings: false,
      write: (chunk: string | Buffer, _encoding, done) => {
        this.#append(String(chunk));
        done();
      },
    });
    this.sink = Object.assign(sink, { isTTY: true, getColorDepth: () => depth, columns: options.output.columns }) as unknown as NodeJS.WriteStream;

    this.#input.prependListener("data", this.#onData);
    emitKeypressEvents(this.#input);
    this.#input.on("keypress", this.#onKeypress);
    if (this.#input.isTTY) this.#input.setRawMode(true);
    this.#input.resume();
    this.#output.on("resize", this.#onResize);
    process.on("exit", this.#onExit);
    // Alternate screen, so the shell's screen comes back untouched; bracketed paste, so pasted lines are not run.
    this.#output.write(`${ESC}?1049h${ESC}?2004h${ESC}2J`);
    this.#schedule();
  }

  // ---- InputSource ------------------------------------------------------------------------------------------------

  /** The next thing to do: a line typed on the command line, or script code sent with Ctrl+R. */
  next(prompt: string): Promise<Input | null> {
    this.#mainPrompt = this.#prompt = prompt;
    this.#asking = false;
    this.#schedule();
    const queued = this.#queue.shift();
    if (queued) {
      this.#echo(queued);
      return Promise.resolve(queued);
    }
    if (this.#closed) return Promise.resolve(null);
    return new Promise((resolve) => (this.#nextWaiter = resolve));
  }

  /** A line typed in answer to a question. Lines queued earlier, and script runs, wait for next() instead. */
  ask(prompt: string): Promise<string | null> {
    if (this.#closed) return Promise.resolve(null);
    this.#prompt = prompt;
    this.#asking = true;
    this.#focus = "command";
    this.#scroll = 0;
    this.#schedule();
    return new Promise((resolve) => (this.#lineWaiter = resolve));
  }

  /** Nothing to do: questions only take lines typed after they are shown. */
  discardTypeAhead(): void {}

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#nextWaiter?.(null);
    this.#lineWaiter?.(null);
    this.#nextWaiter = this.#lineWaiter = undefined;
    this.#input.off("keypress", this.#onKeypress);
    this.#input.off("data", this.#onData);
    this.#output.off("resize", this.#onResize);
    process.off("exit", this.#onExit);
    if (this.#spinner) clearInterval(this.#spinner);
    if (this.#input.isTTY) this.#input.setRawMode(false);
    this.#input.pause();
    this.#output.write(`${ESC}?2004l${ESC}?1049l${ESC}?25h`);
  }

  // ---- state set by the session -----------------------------------------------------------------------------------

  /** Shows that work is under way (a label with a spinner), or that it has finished (undefined). */
  setBusy(label: string | undefined): void {
    this.#busy = label;
    if (label && !this.#spinner) {
      this.#spinner = setInterval(() => {
        this.#spin = (this.#spin + 1) % SPINNER.length;
        this.#schedule();
      }, 120);
      this.#spinner.unref();
    } else if (!label && this.#spinner) {
      clearInterval(this.#spinner);
      this.#spinner = undefined;
    }
    this.#schedule();
  }

  /** A short message in the status line for a few seconds. */
  flash(text: string): void {
    this.#flash = { text, until: Date.now() + 3000 };
    setTimeout(() => this.#schedule(), 3100).unref();
    this.#schedule();
  }

  /** Asks the session to end, as typing /exit would. A question being asked is answered with no. */
  requestExit(): void {
    const waiter = this.#lineWaiter;
    this.#lineWaiter = undefined;
    this.#prompt = this.#mainPrompt;
    this.#asking = false;
    waiter?.(null);
    this.#enqueue({ kind: "line", text: "/exit" });
  }

  /** Repaints everything, as after a resize. */
  redraw(): void {
    this.#frame = [];
    this.#output.write(`${ESC}2J`);
    this.#schedule();
  }

  // ---- output pane ------------------------------------------------------------------------------------------------

  #append(chunk: string): void {
    const text = sanitize(chunk);
    if (!text) return;
    const before = this.#scroll > 0 ? this.#rowsOf(this.#log.at(-1) as LogLine).length : 0;
    const parts = text.split("\n");
    let last = this.#log.at(-1) as LogLine;
    const added: LogLine[] = [last];
    parts.forEach((part, i) => {
      if (i > 0) {
        last = { text: "" };
        this.#log.push(last);
        added.push(last);
      }
      // A carriage return starts the line over, as progress bars expect.
      const cr = part.lastIndexOf("\r");
      last.text = cr >= 0 ? part.slice(cr + 1) : last.text + part;
      last.rows = undefined;
    });
    if (this.#log.length > MAX_LOG_LINES) this.#log.splice(0, this.#log.length - MAX_LOG_LINES);
    // When scrolled back, keep the same rows in view as new output arrives below them.
    if (this.#scroll > 0) this.#scroll += added.reduce((sum, line) => sum + this.#rowsOf(line).length, 0) - before;
    this.#schedule();
  }

  #echo(input: Input): void {
    if ((this.#log.at(-1) as LogLine).text !== "") this.#append("\n");
    if (input.kind === "line") {
      if (input.text.trim()) this.#append(`${this.#mainPrompt}${input.text}\n`);
    } else if (input.kind === "ask") {
      this.#append(`${this.#paint("36;1", "✦ ")}${this.#paint("36", askLabel(input.target))}\n`);
    } else {
      const lines = input.code.split("\n").map((line, i) => `${i === 0 ? "> " : "+ "}${line}`);
      this.#append(`${this.#paint("34", lines.join("\n"))}\n`);
    }
  }

  #rowsOf(line: LogLine): string[] {
    const width = this.#width;
    if (!line.rows || line.width !== width) {
      line.rows = wrapLine(line.text, width);
      line.width = width;
    }
    return line.rows;
  }

  /** The last `count` rows of the output (fewer if there are not that many). */
  #tailRows(count: number): string[] {
    const rows: string[] = [];
    for (let i = this.#log.length - 1; i >= 0 && rows.length < count; i--) {
      // A trailing empty line is where the next output goes, not a row to show.
      if (i === this.#log.length - 1 && this.#log[i]?.text === "") continue;
      rows.unshift(...this.#rowsOf(this.#log[i] as LogLine));
    }
    return rows.slice(-count);
  }

  #scrollOutput(rows: number): void {
    this.#scroll = Math.max(0, this.#scroll + rows);
  }

  // ---- keys -------------------------------------------------------------------------------------------------------

  #key(ch: string | undefined, key: Key): void {
    if (this.#closed) return;
    const name = key.name ?? "";
    if (name === "paste-start") return void (this.#pasting = true);
    if (name === "paste-end") return void (this.#pasting = false);
    // Windows line ends arrive as Enter twice.
    if (name === "enter" && this.#lastKey === "return" && (this.#pasting || this.#burst)) return;

    if (key.ctrl && !key.meta) {
      if (name === "c") {
        if (this.#focus === "script" && this.#script.selection()) return this.#copy(this.#script.selectedText());
        return this.#options.onInterrupt();
      }
      if (name === "r") return this.#runScript();
      if (name === "g") return this.#askModel();
      if (name === "s") return this.#options.onSave();
      if (name === "l") return this.redraw();
      if (name === "up" && !key.shift) return void (this.#focus = "script");
      if (name === "down" && !key.shift) return void (this.#focus = "command");
    }
    if (name === "f6") return void (this.#focus = this.#focus === "script" ? "command" : "script");
    if (this.#focus === "script") this.#scriptKey(ch, key);
    else this.#commandKey(ch, key);
  }

  #scriptKey(ch: string | undefined, key: Key): void {
    const s = this.#script;
    const name = key.name ?? "";
    const pasting = this.#pasting || this.#burst;
    const motions: Record<string, Parameters<ScriptBuffer["move"]>[0]> = {
      left: key.ctrl ? "wordLeft" : "left",
      right: key.ctrl ? "wordRight" : "right",
      up: "up",
      down: "down",
      home: key.ctrl ? "top" : "home",
      end: key.ctrl ? "bottom" : "end",
      pageup: "pageUp",
      pagedown: "pageDown",
    };
    const motion = motions[name];
    if (motion) return s.move(motion, key.shift === true);
    if (key.ctrl && !key.meta) {
      if (name === "a") return s.selectAll();
      if (name === "z") return s.undo();
      if (name === "y") return s.redo();
      if (name === "x") return this.#copy(s.cut());
      if (name === "v") return s.insert(this.#clipboard);
      return;
    }
    if (name === "return" || name === "enter") return s.newline(!pasting);
    if (name === "backspace") return s.backspace();
    if (name === "delete") return s.deleteForward();
    if (name === "tab") return s.tab(key.shift === true);
    if (name === "escape") return s.clearSelection();
    if (key.meta) return;
    if (ch && !/[\x00-\x1f\x7f]/.test(ch)) s.insert(ch);
  }

  #commandKey(ch: string | undefined, key: Key): void {
    const name = key.name ?? "";
    const pasting = this.#pasting || this.#burst;
    const set = (text: string, pos = text.length) => {
      this.#cmd = text;
      this.#cmdPos = pos;
    };
    const before = this.#cmd.slice(0, this.#cmdPos);
    const after = this.#cmd.slice(this.#cmdPos);
    if (key.ctrl && !key.meta) {
      if (name === "a") this.#cmdPos = 0;
      else if (name === "e") this.#cmdPos = this.#cmd.length;
      else if (name === "u") set(after, 0);
      else if (name === "k") set(before);
      else if (name === "w") {
        const kept = before.replace(/\S+\s*$|\s+$/, "");
        set(kept + after, kept.length);
      } else if (name === "d") {
        if (this.#cmd === "") this.requestExit();
        else set(before + after.slice(1), this.#cmdPos);
      } else if (name === "left") this.#cmdPos = before.replace(/\S+\s*$|\s+$/, "").length;
      else if (name === "right") this.#cmdPos = this.#cmd.length - after.replace(/^\s*\S+|^\s+/, "").length;
      else if (name === "home") this.#scroll = Number.MAX_SAFE_INTEGER;
      else if (name === "end") this.#scroll = 0;
      return;
    }
    switch (name) {
      case "return":
      case "enter":
        if (pasting) return set(`${before}\n${after}`, this.#cmdPos + 1);
        return this.#submitCommand();
      case "backspace":
        if (this.#cmdPos > 0) set(before.slice(0, -1) + after, this.#cmdPos - 1);
        return;
      case "delete":
        return set(before + after.slice(1), this.#cmdPos);
      case "left":
        this.#cmdPos = Math.max(0, this.#cmdPos - 1);
        return;
      case "right":
        this.#cmdPos = Math.min(this.#cmd.length, this.#cmdPos + 1);
        return;
      case "home":
        this.#cmdPos = 0;
        return;
      case "end":
        this.#cmdPos = this.#cmd.length;
        return;
      case "up":
        if (key.shift) return this.#scrollOutput(1);
        return this.#historyMove(-1);
      case "down":
        if (key.shift) return this.#scrollOutput(-1);
        return this.#historyMove(1);
      case "pageup":
        return this.#scrollOutput(Math.max(1, this.#outputRows - 1));
      case "pagedown":
        return this.#scrollOutput(-Math.max(1, this.#outputRows - 1));
      case "escape":
        return set("");
      case "tab":
        return;
    }
    if (key.meta) return;
    if (ch && !/[\x00-\x1f\x7f]/.test(ch)) set(before + ch + after, this.#cmdPos + ch.length);
  }

  #historyMove(step: number): void {
    if (this.#history.length === 0) return;
    if (this.#historyAt === -1) {
      if (step > 0) return;
      this.#draft = this.#cmd;
      this.#historyAt = this.#history.length - 1;
    } else {
      this.#historyAt += step;
      if (this.#historyAt >= this.#history.length) {
        this.#historyAt = -1;
        this.#cmd = this.#draft;
        this.#cmdPos = this.#cmd.length;
        return;
      }
      this.#historyAt = Math.max(0, this.#historyAt);
    }
    this.#cmd = this.#history[this.#historyAt] ?? "";
    this.#cmdPos = this.#cmd.length;
  }

  #submitCommand(): void {
    const text = this.#cmd;
    this.#cmd = "";
    this.#cmdPos = 0;
    this.#cmdLeft = 0;
    this.#historyAt = -1;
    this.#scroll = 0;
    this.#deliverLine(text, !this.#lineWaiter);
  }

  #deliverLine(text: string, remember: boolean): void {
    if (remember && text.trim() && this.#history.at(-1) !== text) this.#history.push(text);
    const waiter = this.#lineWaiter;
    if (waiter) {
      this.#lineWaiter = undefined;
      if ((this.#log.at(-1) as LogLine).text !== "") this.#append("\n");
      this.#append(`${this.#prompt}${text}\n`);
      this.#prompt = this.#mainPrompt;
      this.#asking = false;
      waiter(text);
      return;
    }
    this.#enqueue({ kind: "line", text });
  }

  #enqueue(input: Input): void {
    const waiter = this.#nextWaiter;
    if (waiter) {
      this.#nextWaiter = undefined;
      this.#echo(input);
      waiter(input);
    } else this.#queue.push(input);
    this.#schedule();
  }

  #runScript(): void {
    const code = this.#script.takeRun();
    if (code !== undefined) this.#enqueue({ kind: "script", code });
  }

  #askModel(): void {
    const target = this.#script.askTarget();
    if (target) this.#enqueue({ kind: "ask", target });
    else this.flash("Ctrl+G asks the model about the script: put the cursor on a comment or on code, or select lines.");
  }

  /** True while the user is typing in the script rather than on the command line. */
  get scriptFocused(): boolean {
    return this.#focus === "script";
  }

  #copy(text: string): void {
    if (!text) return;
    this.#clipboard = text;
    // OSC 52 puts the text on the system clipboard in terminals that allow it (Windows Terminal, iTerm2, kitty...).
    this.#output.write(`\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`);
    this.flash(`Copied ${text.split("\n").length} line${text.includes("\n") ? "s" : ""}.`);
  }

  // ---- drawing ----------------------------------------------------------------------------------------------------

  get #width(): number {
    return Math.max(20, this.#output.columns || 80);
  }

  get #height(): number {
    return Math.max(10, this.#output.rows || 24);
  }

  get #scriptRows(): number {
    const h = this.#height;
    return Math.max(3, Math.min(h - 9, Math.round((h - 4) * SCRIPT_SHARE)));
  }

  get #outputRows(): number {
    return this.#height - this.#scriptRows - 4;
  }

  #paint(code: string, text: string): string {
    return this.#color ? `${ESC}${code}m${text}${RESET}` : text;
  }

  #schedule(): void {
    if (this.#scheduled || this.#closed) return;
    this.#scheduled = true;
    setTimeout(() => {
      this.#scheduled = false;
      if (!this.#closed) this.#render();
    }, 8);
  }

  #render(): void {
    const width = this.#width;
    const height = this.#height;
    const scriptRows = this.#scriptRows;
    const outputRows = this.#outputRows;
    const editor = this.#editorRows(scriptRows, width);
    const command = this.#commandRow(width - 1);
    const rows = [
      fit(this.#titleBar(width), width) + RESET,
      ...editor.rows,
      fit(this.#outputBar(width), width) + RESET,
      ...this.#visibleOutput(outputRows).map((row) => fit(row, width) + RESET),
      fit(this.#statusRow(), width) + RESET,
      command.text,
    ];
    let out = `${ESC}?2026h${ESC}?25l`;
    rows.forEach((row, i) => {
      if (this.#frame[i] !== row) out += `${ESC}${i + 1};1H${row}`;
    });
    this.#frame = rows;
    const [y, x] = this.#focus === "script" ? [editor.cursorRow + 2, editor.cursorCol + 1] : [height, command.cursorCol + 1];
    out += `${ESC}${y};${x}H${ESC}?25h${ESC}?2026l`;
    this.#output.write(out);
  }

  #titleBar(width: number): string {
    const s = this.#script;
    const focused = this.#focus === "script";
    const name = s.file ? relative(this.#options.cwd, s.file) || s.file : "untitled";
    const left = ` script  ${name}${s.dirty ? " ●" : ""}`;
    const position = `Ln ${s.cursor.row + 1}, Col ${s.cursor.col + 1}`;
    // The longest set of hints that fits.
    const hints = focused
      ? ["Ctrl+R run line · Ctrl+G ask the model · Ctrl+S save · F6 command line", "Ctrl+R run · Ctrl+G ask · Ctrl+S save · F6 command", "Ctrl+R run · Ctrl+G ask · F6"]
      : ["Ctrl+R run line · Ctrl+G ask the model · F6 edit script", "Ctrl+R run · Ctrl+G ask · F6 edit"];
    const right = [...hints.map((hint) => `${position} · ${hint} `), `${position} `].find((candidate) => width - textWidth(left) - textWidth(candidate) >= 1);
    const text = right ? left + " ".repeat(width - textWidth(left) - textWidth(right)) + right : left;
    if (!this.#color) return focused ? `${ESC}7m${text}` : text;
    return `${focused ? `${ESC}44;97;1m` : `${ESC}100;97m`}${text}`;
  }

  #outputBar(width: number): string {
    const label = this.#scroll > 0 ? "── output ── scrolled back: PgDn for newer, Ctrl+End for the latest " : "── output ";
    return this.#paint("90", label + "─".repeat(Math.max(0, width - textWidth(label))));
  }

  #visibleOutput(count: number): string[] {
    const rows = this.#tailRows(count + this.#scroll);
    this.#scroll = Math.max(0, Math.min(this.#scroll, rows.length - count));
    const visible = rows.slice(Math.max(0, rows.length - this.#scroll - count), rows.length - this.#scroll);
    return [...visible, ...new Array<string>(Math.max(0, count - visible.length)).fill("")];
  }

  #statusRow(): string {
    if (this.#asking && textWidth(this.#plain(this.#prompt)) > LONG_PROMPT) return this.#prompt;
    if (this.#flash && this.#flash.until > Date.now()) return this.#paint("32", ` ${this.#flash.text}`);
    const queued = this.#queue.length ? ` · ${this.#queue.length} waiting to run` : "";
    if (this.#busy) return this.#paint("35", ` ${SPINNER[this.#spin]} ${this.#busy}`) + this.#paint("90", `${queued} · Ctrl+C stops`);
    const selected = this.#script.selection() ? this.#script.askTarget() : undefined;
    if (selected) {
      const lines = selected.from === selected.to ? `Line ${selected.from + 1} is` : `Lines ${selected.from + 1}-${selected.to + 1} are`;
      return this.#paint("36", ` ▸ ${lines} selected: a message you send is about ${selected.from === selected.to ? "it" : "them"} · Ctrl+G asks the model to look at ${selected.from === selected.to ? "it" : "them"}`);
    }
    return this.#paint("90", " Enter asks the model · !code runs R · Ctrl+R runs a script line · Ctrl+G asks about it · /keep · /script · /help");
  }

  #plain(text: string): string {
    return text.replace(/\x1b\[[0-9;:]*m/g, "");
  }

  #commandRow(width: number): { text: string; cursorCol: number } {
    const longQuestion = this.#asking && textWidth(this.#plain(this.#prompt)) > LONG_PROMPT;
    const prompt = longQuestion ? this.#paint("33;1", "› ") : this.#prompt;
    const promptWidth = textWidth(this.#plain(prompt));
    const room = Math.max(1, width - promptWidth);
    const shown = this.#cmd.replace(/\n/g, "↵");
    const cursorX = textWidth(shown.slice(0, this.#cmdPos));
    if (cursorX < this.#cmdLeft) this.#cmdLeft = cursorX;
    if (cursorX >= this.#cmdLeft + room) this.#cmdLeft = cursorX - room + 1;
    let visible = "";
    let x = 0;
    for (const ch of shown) {
      const w = charWidth(ch.codePointAt(0) ?? 32);
      if (x >= this.#cmdLeft && x + w <= this.#cmdLeft + room) visible += ch;
      x += w;
    }
    return { text: fit(prompt + RESET + visible, width) + RESET, cursorCol: promptWidth + cursorX - this.#cmdLeft };
  }

  #styleFor(kind: TokenKind, selected: boolean): string {
    if (!this.#color) return selected ? `${ESC}7m` : "";
    const colour = ({ plain: "", comment: "90;3", string: "32", number: "36", keyword: "94", constant: "35", operator: "" } as const)[kind];
    const codes = [colour, selected ? "7" : ""].filter(Boolean).join(";");
    return codes ? `${ESC}${codes}m` : "";
  }

  #editorRows(count: number, width: number): { rows: string[]; cursorRow: number; cursorCol: number } {
    const s = this.#script;
    s.pageRows = Math.max(1, count - 1);
    const digits = Math.max(2, String(s.lines.length).length);
    const gutter = digits + 2;
    const room = Math.max(1, width - gutter);
    if (s.cursor.row < this.#top) this.#top = s.cursor.row;
    if (s.cursor.row >= this.#top + count) this.#top = s.cursor.row - count + 1;
    this.#top = Math.max(0, Math.min(this.#top, Math.max(0, s.lines.length - 1)));
    const cursorX = textWidth(s.line.slice(0, s.cursor.col));
    if (cursorX < this.#left) this.#left = cursorX;
    if (cursorX >= this.#left + room) this.#left = cursorX - room + 1;
    const left = this.#left;
    const selection = s.selection();

    const rows: string[] = [];
    for (let i = 0; i < count; i++) {
      const r = this.#top + i;
      const line = s.lines[r];
      if (line === undefined) {
        rows.push(fit("", width));
        continue;
      }
      const number = ` ${String(r + 1).padStart(digits)}`;
      const current = r === s.cursor.row && this.#focus === "script";
      // A bar beside the lines the model wrote last.
      let text = (current ? this.#paint("97;1", number) : this.#paint("90", number)) + (s.marks.has(r) ? this.#paint("92", "▌") : " ");
      const kinds = highlightR(line);
      let selFrom = -1;
      let selTo = -1;
      if (selection && r >= selection.start.row && r <= selection.end.row) {
        selFrom = r === selection.start.row ? selection.start.col : 0;
        selTo = r === selection.end.row ? selection.end.col : line.length + 1; // the line break is selected too
      }
      let x = 0;
      let style = "";
      for (let j = 0; j <= line.length; ) {
        const atEnd = j === line.length;
        const selected = j >= selFrom && j < selTo;
        if (atEnd && !selected) break;
        const cp = atEnd ? 32 : (line.codePointAt(j) ?? 32);
        const ch = cp < 32 ? " " : String.fromCodePoint(cp);
        const w = charWidth(cp);
        if (x >= left && x + w <= left + room) {
          const next = this.#styleFor(atEnd ? "plain" : (kinds[j] ?? "plain"), selected);
          if (next !== style) {
            text += RESET + next;
            style = next;
          }
          text += ch;
        }
        x += w;
        if (atEnd || x >= left + room) break;
        j += ch.length;
      }
      rows.push(fit(text + RESET, width) + RESET);
    }
    return { rows, cursorRow: s.cursor.row - this.#top, cursorCol: gutter + cursorX - left };
  }

  /** Leaves the alternate screen if the process ends without close(), so the shell is not left in raw mode. */
  #restoreTerminal(): void {
    if (this.#closed) return;
    try {
      if (this.#input.isTTY) this.#input.setRawMode(false);
      const fd = (this.#output as { fd?: number }).fd;
      const reset = `${ESC}?2004l${ESC}?1049l${ESC}?25h`;
      if (typeof fd === "number") writeSync(fd, reset);
      else this.#output.write(reset);
    } catch {
      // the terminal is already gone
    }
  }
}
