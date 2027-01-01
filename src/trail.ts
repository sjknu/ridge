// The code in the model's latest reply, so /keep can put it into the script without asking the model again.

const FENCE = /^[ \t]*```+[ \t]*(?:\{r[^}\n]*\}|r)[ \t]*\n([\s\S]*?)^[ \t]*```+[ \t]*$/gim;

/** The R code blocks in a reply's text: fences marked r or {r}. Unmarked blocks are often output, so they are left out. */
export function rBlocks(text: string): string[] {
  const blocks: string[] = [];
  for (const match of text.replace(/\r\n?/g, "\n").matchAll(FENCE)) {
    const code = (match[1] ?? "").replace(/\s+$/, "");
    if (code.trim()) blocks.push(code);
  }
  return blocks;
}

export class CodeTrail {
  #text = "";
  #ran: string[] = [];
  #kept: { shown: string[]; ran: string[] } | undefined;

  /** A reply is starting. */
  begin(): void {
    this.#text = "";
    this.#ran = [];
  }

  /** Text the model wrote. */
  text(delta: string): void {
    this.#text += delta;
  }

  /** A block of the model's text has ended. */
  textEnd(): void {
    if (this.#text && !this.#text.endsWith("\n")) this.#text += "\n";
  }

  /** R code the model ran without an error. */
  ran(code: string): void {
    const trimmed = code.replace(/\s+$/, "");
    if (trimmed.trim()) this.#ran.push(trimmed);
  }

  /** The reply has ended. A reply without code leaves the code of the one before it in place. */
  end(): void {
    const shown = rBlocks(this.#text);
    if (shown.length || this.#ran.length) this.#kept = { shown, ran: this.#ran };
    this.begin();
  }

  /** Forgets everything, as when a new conversation starts. */
  clear(): void {
    this.begin();
    this.#kept = undefined;
  }

  /**
   * The code to keep from the latest reply that had any: the code blocks the model showed, or else the last code it
   * ran. With `all`, everything it ran successfully in that reply, in order. Undefined when there is nothing.
   */
  latest(all = false): string | undefined {
    const kept = this.#kept;
    if (!kept) return undefined;
    if (all) return kept.ran.length ? kept.ran.join("\n\n") : undefined;
    if (kept.shown.length) return kept.shown.join("\n\n");
    return kept.ran.at(-1);
  }
}
