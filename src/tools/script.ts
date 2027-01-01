// The model's access to the script pane. These tools change the editor's text, not the file: the user sees the changed
// lines marked, takes a change back with Ctrl+Z and decides when to save.

import { span, type ScriptPane } from "../pane.ts";
import { clip, type Tool } from "./types.ts";

/** Applies new text to the pane and reports what changed, in words for the model. */
function apply(pane: ScriptPane, text: string): string {
  // If the user changed the script since the model last saw it, the model still has to be told after this edit.
  const known = pane.upToDate;
  const change = pane.script.setText(text, !pane.focused());
  if (!change) return "The script already reads that way; nothing was changed.";
  pane.changes++;
  pane.firstChange = Math.min(pane.firstChange ?? change.from, change.from);
  if (known) pane.markSeen();
  const what = change.count ? `${span(change.from, change.from + change.count - 1)} ${change.count === 1 ? "is" : "are"} new or changed` : `lines were removed at line ${change.from + 1}`;
  return `Script pane updated: ${what}; it now has ${pane.script.lines.length} lines. The change is in the user's editor, not yet saved to a file, and they can undo it.`;
}

export function scriptTools(pane: ScriptPane): Tool[] {
  const readScript: Tool = {
    name: "read_script",
    description:
      "Read the script in the user's script pane as it is now, including changes they have not saved: its text with line " +
      "numbers, where their cursor is and what they have selected.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    async assess() {
      return { kind: "read", risk: "safe", title: `Read the script pane (${pane.name})` };
    },
    async run() {
      const selected = pane.selection();
      const header = `${pane.headline()}${selected ? `, ${span(selected.from, selected.to)} selected` : ""}`;
      pane.markSeen();
      const body = pane.script.text === "" ? "(the script is empty)" : clip(pane.numbered(), 120_000);
      return { content: `${header}\n\n${body}` };
    },
  };

  const editScript: Tool = {
    name: "edit_script",
    description:
      "Change the script in the user's script pane by replacing one exact piece of its text with another. old_text must match " +
      "the script exactly, including indentation, without the line numbers, and must occur exactly once; include enough " +
      "surrounding lines to make it unique. To add lines, replace a neighbouring line with itself plus the new lines; an empty " +
      "old_text adds new_text at the end of the script. The change appears in the user's editor at once, with the lines marked.",
    inputSchema: {
      type: "object",
      properties: {
        old_text: { type: "string", description: "The exact text to replace. Empty to add new_text at the end of the script." },
        new_text: { type: "string", description: "The text to put in its place. May be empty to delete old_text." },
      },
      required: ["old_text", "new_text"],
      additionalProperties: false,
    },
    async assess(input) {
      const minus = String(input.old_text) === "" ? [] : String(input.old_text).split("\n").map((line) => `- ${line}`);
      const plus = String(input.new_text) === "" ? [] : String(input.new_text).replace(/\n$/, "").split("\n").map((line) => `+ ${line}`);
      return { kind: "write", risk: "safe", title: `Edit script ${pane.name}`, detail: clip([...minus, ...plus].join("\n"), 4000) };
    },
    async run(input) {
      const text = pane.script.text;
      const oldText = String(input.old_text).replace(/\r\n?/g, "\n");
      const newText = String(input.new_text).replace(/\r\n?/g, "\n");
      if (oldText === newText) return { content: "old_text and new_text are identical; nothing to change.", isError: true };
      if (oldText === "") {
        const addition = newText.replace(/\n$/, "");
        return { content: apply(pane, text === "" ? addition : `${text.replace(/\n+$/, "")}\n${addition}`) };
      }
      const occurrences = text.split(oldText).length - 1;
      if (occurrences === 0) {
        return { content: "old_text was not found in the script. The user may have edited it; read it again with read_script and copy the text exactly.", isError: true };
      }
      if (occurrences > 1) return { content: `old_text occurs ${occurrences} times in the script. Add surrounding lines to make it unique.`, isError: true };
      return { content: apply(pane, text.replace(oldText, () => newText)) };
    },
  };

  const writeScript: Tool = {
    name: "write_script",
    description:
      "Replace the whole text of the script in the user's script pane. Use it to fill an empty script or to rewrite one from " +
      "top to bottom; to change part of a script, use edit_script, which leaves the user's other lines alone.",
    inputSchema: {
      type: "object",
      properties: { content: { type: "string", description: "The complete new text of the script." } },
      required: ["content"],
      additionalProperties: false,
    },
    async assess(input) {
      const content = String(input.content);
      const empty = pane.script.text.trim() === "";
      return {
        kind: "write",
        risk: empty ? "safe" : "caution",
        title: `${empty ? "Write" : "Rewrite"} script ${pane.name} (${content.replace(/\n$/, "").split("\n").length} lines)`,
        detail: clip(content, 4000),
      };
    },
    async run(input) {
      return { content: apply(pane, String(input.content)) };
    },
  };

  return [readScript, editScript, writeScript];
}
