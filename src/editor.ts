// The script pane's text: lines, a cursor, a selection and undo. No terminal code, so it can be tested directly.

import { incompleteR, isBlankOrComment } from "./rsyntax.ts";

export interface Pos {
  row: number;
  col: number;
}

export type Motion = "left" | "right" | "up" | "down" | "home" | "end" | "wordLeft" | "wordRight" | "pageUp" | "pageDown" | "top" | "bottom";

interface Snapshot {
  lines: string[];
  cursor: Pos;
}

/** A part of the script to ask the model about: whole lines, and whether they hold only comments. */
export interface AskTarget {
  /** First and last row, counting from 0. */
  from: number;
  to: number;
  text: string;
  about: "comment" | "code";
}

const UNDO_LIMIT = 500;
const INDENT = "  ";

const before = (a: Pos, b: Pos) => a.row < b.row || (a.row === b.row && a.col < b.col);

export class ScriptBuffer {
  lines: string[] = [""];
  cursor: Pos = { row: 0, col: 0 };
  /** The other end of the selection, when there is one. */
  anchor: Pos | undefined;
  /** The file the script is saved to, if it has one. */
  file: string | undefined;
  dirty = false;
  /** Modification time of the file when it was last read or written, to notice changes made elsewhere. */
  diskTime: number | undefined;
  /** Rows moved by page up and page down; the screen sets it to the pane's height. */
  pageRows = 10;
  /** Rows the model wrote last, marked in the gutter until the user edits or the next reply starts. */
  readonly marks = new Set<number>();
  #goalCol: number | undefined;
  #undo: Snapshot[] = [];
  #redo: Snapshot[] = [];
  #lastEdit = { kind: "", at: 0 };

  get text(): string {
    return this.lines.join("\n");
  }

  get line(): string {
    return this.lines[this.cursor.row] ?? "";
  }

  /** Replaces the whole text, as when a file is opened. Undo history is cleared. */
  load(text: string, file?: string, diskTime?: number): void {
    this.lines = text.replace(/\r\n?/g, "\n").split("\n");
    if (this.lines.length > 1 && this.lines.at(-1) === "") this.lines.pop(); // the file's final newline
    this.cursor = { row: 0, col: 0 };
    this.anchor = undefined;
    this.file = file;
    this.diskTime = diskTime;
    this.dirty = false;
    this.#undo = [];
    this.#redo = [];
    this.#goalCol = undefined;
    this.marks.clear();
  }

  /** The text as it is written to a file: lines ending in a newline. */
  get fileText(): string {
    return this.lines.length === 1 && this.lines[0] === "" ? "" : `${this.text}\n`;
  }

  /** Ordered selection bounds, or undefined when nothing is selected. */
  selection(): { start: Pos; end: Pos } | undefined {
    const a = this.anchor;
    if (!a || (a.row === this.cursor.row && a.col === this.cursor.col)) return undefined;
    return before(a, this.cursor) ? { start: a, end: { ...this.cursor } } : { start: { ...this.cursor }, end: a };
  }

  selectedText(): string {
    const range = this.selection();
    if (!range) return "";
    const { start, end } = range;
    if (start.row === end.row) return (this.lines[start.row] ?? "").slice(start.col, end.col);
    return [(this.lines[start.row] ?? "").slice(start.col), ...this.lines.slice(start.row + 1, end.row), (this.lines[end.row] ?? "").slice(0, end.col)].join("\n");
  }

  selectAll(): void {
    this.anchor = { row: 0, col: 0 };
    const last = this.lines.length - 1;
    this.cursor = { row: last, col: (this.lines[last] ?? "").length };
  }

  clearSelection(): void {
    this.anchor = undefined;
  }

  move(motion: Motion, select = false): void {
    if (select) this.anchor ??= { ...this.cursor };
    else if (this.anchor) {
      // Moving sideways without shift collapses the selection to the side moved towards.
      const range = this.selection();
      this.anchor = undefined;
      if (range && motion === "left") return this.#place(range.start);
      if (range && motion === "right") return this.#place(range.end);
    }
    const { row, col } = this.cursor;
    const lastRow = this.lines.length - 1;
    const vertical = (to: number) => {
      const target = Math.max(0, Math.min(lastRow, to));
      this.#goalCol ??= col;
      this.cursor = { row: target, col: Math.min(this.#goalCol, (this.lines[target] ?? "").length) };
      if (to < 0) this.cursor.col = this.#goalCol = 0;
      if (to > lastRow) this.cursor.col = this.#goalCol = (this.lines[lastRow] ?? "").length;
    };
    switch (motion) {
      case "up":
        return vertical(row - 1);
      case "down":
        return vertical(row + 1);
      case "pageUp":
        return vertical(Math.max(0, row - this.pageRows));
      case "pageDown":
        return vertical(Math.min(lastRow, row + this.pageRows));
      case "left":
        return this.#place(col > 0 ? { row, col: col - 1 } : row > 0 ? { row: row - 1, col: (this.lines[row - 1] ?? "").length } : this.cursor);
      case "right":
        return this.#place(col < this.line.length ? { row, col: col + 1 } : row < lastRow ? { row: row + 1, col: 0 } : this.cursor);
      case "home": {
        // Home goes to the first non-blank character, or to the very start if already there.
        const indent = /^\s*/.exec(this.line)?.[0].length ?? 0;
        return this.#place({ row, col: col === indent ? 0 : indent });
      }
      case "end":
        return this.#place({ row, col: this.line.length });
      case "top":
        return this.#place({ row: 0, col: 0 });
      case "bottom":
        return this.#place({ row: lastRow, col: (this.lines[lastRow] ?? "").length });
      case "wordLeft": {
        if (col === 0) return this.move("left", select);
        const text = this.line.slice(0, col);
        const match = /[\p{L}\p{N}._]+\s*$|[^\p{L}\p{N}._\s]+\s*$|\s+$/u.exec(text);
        return this.#place({ row, col: col - (match?.[0].length ?? 1) });
      }
      case "wordRight": {
        if (col >= this.line.length) return this.move("right", select);
        const match = /^\s*(?:[\p{L}\p{N}._]+|[^\p{L}\p{N}._\s]+)/u.exec(this.line.slice(col));
        return this.#place({ row, col: col + (match?.[0].length ?? 1) });
      }
    }
  }

  #place(pos: Pos): void {
    this.cursor = { ...pos };
    this.#goalCol = undefined;
  }

  /** Inserts text at the cursor, replacing the selection. */
  insert(text: string): void {
    if (!text) return;
    this.#checkpoint(text.length === 1 && text !== "\n" ? "type" : "insert");
    this.#deleteSelection();
    const { row, col } = this.cursor;
    const line = this.line;
    const parts = text.replace(/\r\n?/g, "\n").split("\n");
    const first = line.slice(0, col) + (parts[0] ?? "");
    const tail = line.slice(col);
    if (parts.length === 1) {
      this.lines[row] = first + tail;
      this.#place({ row, col: first.length });
    } else {
      const last = parts.at(-1) ?? "";
      this.lines.splice(row, 1, first, ...parts.slice(1, -1), last + tail);
      this.#place({ row: row + parts.length - 1, col: last.length });
    }
    this.dirty = true;
  }

  /** Breaks the line, keeping the indentation and indenting further after an opening bracket. */
  newline(autoIndent = true): void {
    if (!autoIndent) return this.insert("\n");
    const before = this.line.slice(0, this.cursor.col);
    let indent = /^[ \t]*/.exec(before)?.[0] ?? "";
    if (/[{([]\s*$/.test(before)) indent += INDENT;
    this.insert(`\n${indent}`);
  }

  /** Tab: indents the selected lines, or inserts spaces at the cursor. */
  tab(outdent = false): void {
    const range = this.selection();
    if (!range && !outdent) return this.insert(INDENT);
    this.#checkpoint("indent");
    const startRow = range?.start.row ?? this.cursor.row;
    const endRow = range ? (range.end.col === 0 && range.end.row > range.start.row ? range.end.row - 1 : range.end.row) : this.cursor.row;
    for (let r = startRow; r <= endRow; r++) {
      const line = this.lines[r] ?? "";
      const change = outdent ? -(/^ {0,2}/.exec(line)?.[0].length ?? 0) : INDENT.length;
      this.lines[r] = outdent ? line.slice(-change) : INDENT + line;
      if (this.anchor?.row === r) this.anchor.col = Math.max(0, this.anchor.col + change);
      if (this.cursor.row === r) this.cursor.col = Math.max(0, this.cursor.col + change);
    }
    this.dirty = true;
  }

  backspace(): void {
    if (this.selection()) return void this.#cut();
    const { row, col } = this.cursor;
    if (col === 0 && row === 0) return;
    this.#checkpoint("delete");
    if (col > 0) {
      // In leading spaces, remove back to the previous indentation stop.
      const lead = /^ */.exec(this.line)?.[0].length ?? 0;
      const count = col <= lead && col >= INDENT.length ? (col % INDENT.length || INDENT.length) : 1;
      this.lines[row] = this.line.slice(0, col - count) + this.line.slice(col);
      this.#place({ row, col: col - count });
    } else {
      const previous = this.lines[row - 1] ?? "";
      this.lines.splice(row - 1, 2, previous + this.line);
      this.#place({ row: row - 1, col: previous.length });
    }
    this.dirty = true;
  }

  deleteForward(): void {
    if (this.selection()) return void this.#cut();
    const { row, col } = this.cursor;
    if (col < this.line.length) {
      this.#checkpoint("delete");
      this.lines[row] = this.line.slice(0, col) + this.line.slice(col + 1);
    } else if (row < this.lines.length - 1) {
      this.#checkpoint("delete");
      this.lines.splice(row, 2, this.line + (this.lines[row + 1] ?? ""));
    } else return;
    this.dirty = true;
  }

  /** Removes the selection, or the current line when nothing is selected. Returns the removed text. */
  cut(): string {
    if (this.selection()) return this.#cut();
    this.#checkpoint("cut");
    const { row } = this.cursor;
    const removed = `${this.line}\n`;
    if (this.lines.length === 1) this.lines = [""];
    else this.lines.splice(row, 1);
    this.#place({ row: Math.min(row, this.lines.length - 1), col: 0 });
    this.dirty = true;
    return removed;
  }

  #cut(): string {
    const text = this.selectedText();
    this.#checkpoint("cut");
    this.#deleteSelection();
    this.dirty = true;
    return text;
  }

  #deleteSelection(): void {
    const range = this.selection();
    this.anchor = undefined;
    if (!range) return;
    const { start, end } = range;
    const head = (this.lines[start.row] ?? "").slice(0, start.col);
    const tail = (this.lines[end.row] ?? "").slice(end.col);
    this.lines.splice(start.row, end.row - start.row + 1, head + tail);
    this.#place(start);
  }

  undo(): void {
    const snapshot = this.#undo.pop();
    if (!snapshot) return;
    this.#redo.push(this.#snapshot());
    this.#restore(snapshot);
  }

  redo(): void {
    const snapshot = this.#redo.pop();
    if (!snapshot) return;
    this.#undo.push(this.#snapshot());
    this.#restore(snapshot);
  }

  #snapshot(): Snapshot {
    return { lines: [...this.lines], cursor: { ...this.cursor } };
  }

  #restore(snapshot: Snapshot): void {
    this.lines = snapshot.lines;
    this.cursor = snapshot.cursor;
    this.anchor = undefined;
    this.#goalCol = undefined;
    this.#lastEdit = { kind: "", at: 0 };
    this.dirty = true;
    this.marks.clear();
  }

  /** Records the state before an edit. Runs of typing are grouped into one undo step. */
  #checkpoint(kind: string): void {
    const now = Date.now();
    const grouped = kind === this.#lastEdit.kind && (kind === "type" || kind === "delete") && now - this.#lastEdit.at < 1000;
    this.#lastEdit = { kind, at: now };
    // The marks point at rows; once the user edits, they no longer say where the model's lines are.
    if (kind !== "model") this.marks.clear();
    if (grouped) return;
    this.#undo.push(this.#snapshot());
    if (this.#undo.length > UNDO_LIMIT) this.#undo.shift();
    this.#redo = [];
  }

  /**
   * Replaces rows `from` up to (not including) `to` with `lines`, as one undo step. This is how the model's changes
   * and kept code enter the script: the new rows are marked, and Ctrl+Z takes the change back. With `follow`, the
   * cursor goes to the first new row, so Ctrl+R steps through what was written; otherwise it stays with the text it
   * was on.
   */
  replaceRows(from: number, to: number, lines: string[], follow: boolean): void {
    from = Math.max(0, Math.min(from, this.lines.length));
    to = Math.max(from, Math.min(to, this.lines.length));
    this.#checkpoint("model");
    const shift = lines.length - (to - from);
    const kept = [...this.marks].filter((row) => row < from || row >= to).map((row) => (row >= to ? row + shift : row));
    this.lines.splice(from, to - from, ...lines);
    if (this.lines.length === 0) this.lines = [""];
    this.marks.clear();
    for (const row of kept) this.marks.add(row);
    for (let row = from; row < from + lines.length; row++) this.marks.add(row);
    this.anchor = undefined;
    const last = this.lines.length - 1;
    if (follow || (this.cursor.row >= from && this.cursor.row < to)) this.#place({ row: Math.min(from, last), col: 0 });
    else if (this.cursor.row >= to) this.#place({ row: Math.min(this.cursor.row + shift, last), col: this.cursor.col });
    this.dirty = true;
  }

  /**
   * Makes the script read `text`, changing only the rows that differ (see replaceRows). Returns the new rows that
   * were written, counting from 0 (`count` is 0 when rows were only removed), or undefined when nothing changed.
   */
  setText(text: string, follow: boolean): { from: number; count: number } | undefined {
    const next = text.replace(/\r\n?/g, "\n").split("\n");
    if (next.length > 1 && next.at(-1) === "") next.pop();
    const old = this.lines;
    let head = 0;
    while (head < old.length && head < next.length && old[head] === next[head]) head++;
    if (head === old.length && head === next.length) return undefined;
    let tail = 0;
    while (tail < old.length - head && tail < next.length - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
    const lines = next.slice(head, next.length - tail);
    this.replaceRows(head, old.length - tail, lines, follow);
    return { from: head, count: lines.length };
  }

  /** Forgets which rows the model wrote. */
  clearMarks(): void {
    this.marks.clear();
  }

  /**
   * The part of the script Ctrl+G asks the model about, as whole lines: the selected lines; or the comment block the
   * cursor is in; or the statement on the cursor's line, with the lines that complete it. Undefined on a blank line.
   */
  askTarget(): AskTarget | undefined {
    const range = this.selection();
    let from: number;
    let to: number;
    if (range) {
      from = range.start.row;
      to = range.end.col === 0 && range.end.row > range.start.row ? range.end.row - 1 : range.end.row;
    } else {
      from = to = this.cursor.row;
      if (this.line.trim() === "") return undefined;
      const comment = (row: number) => /^\s*#/.test(this.lines[row] ?? "");
      if (comment(from)) {
        while (from > 0 && comment(from - 1)) from--;
        while (to < this.lines.length - 1 && comment(to + 1)) to++;
      } else {
        let code = this.line;
        while (incompleteR(code) && to < this.lines.length - 1) code += `\n${this.lines[++to]}`;
      }
    }
    const rows = this.lines.slice(from, to + 1);
    if (rows.every((line) => line.trim() === "")) return undefined;
    return { from, to, text: rows.join("\n"), about: rows.every(isBlankOrComment) ? "comment" : "code" };
  }

  /**
   * The code Ctrl+R should run, and moves the cursor on. With a selection, that is the selected text. Otherwise it is
   * the cursor's line, together with the lines after it that an unfinished expression needs (a function body, an open
   * bracket, a trailing pipe). The cursor then goes to the next line with code, as in R's own script editor.
   * Returns undefined when the cursor is on a blank or comment line, after moving past it.
   */
  takeRun(): string | undefined {
    const range = this.selection();
    if (range) {
      const code = this.selectedText();
      this.anchor = undefined;
      const lastRow = range.end.col === 0 && range.end.row > range.start.row ? range.end.row - 1 : range.end.row;
      this.#advancePast(lastRow);
      return code.trim() ? code : undefined;
    }
    const row = this.cursor.row;
    if (isBlankOrComment(this.line)) {
      this.#advancePast(row);
      return undefined;
    }
    let end = row;
    let code = this.line;
    while (incompleteR(code) && end < this.lines.length - 1) code += `\n${this.lines[++end]}`;
    this.#advancePast(end);
    return code;
  }

  /** Puts the cursor at the start of the next line with code after `row`; at the end of the script if there is none. */
  #advancePast(row: number): void {
    let next = row + 1;
    while (next < this.lines.length && isBlankOrComment(this.lines[next] ?? "")) next++;
    if (next < this.lines.length) this.#place({ row: next, col: 0 });
    else if (row + 1 < this.lines.length) this.#place({ row: row + 1, col: 0 });
    else this.#place({ row, col: (this.lines[row] ?? "").length });
  }
}
