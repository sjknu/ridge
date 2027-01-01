import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { clip, type Tool } from "./types.ts";

const SKIP_DIRS = new Set([".git", "node_modules", ".Rproj.user", ".refs", ".scratch", "__pycache__", ".venv"]);
const SKIP_PATHS = ["renv/library", "renv/staging", "renv/sandbox", "packrat/lib", "packrat/src"];
const MAX_READ_BYTES = 2_000_000;

const inside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
};

/**
 * Resolves a model-supplied path and refuses anything outside the project root, both as written and
 * after following links (checked on the nearest existing ancestor, so new files are covered too).
 */
export async function resolveInProject(root: string, path: string): Promise<string> {
  const target = resolve(root, path);
  if (!inside(root, target)) throw new Error(`"${path}" is outside the project folder; file tools only work inside it.`);
  const realRoot = await realpath(root);
  let existing = target;
  for (;;) {
    try {
      const real = await realpath(existing);
      if (!inside(realRoot, real)) throw new Error(`"${path}" resolves through a link to a place outside the project folder.`);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
  }
  return target;
}

const display = (root: string, target: string) => relative(root, target).split(sep).join("/") || ".";

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8000).includes(0);
}

export const readFileTool: Tool = {
  name: "read_file",
  description:
    "Read a text file in the project, with line numbers. Read a file before you edit it. For large files, read the part you " +
    "need with start_line and line_count.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the project root." },
      start_line: { type: "integer", description: "First line to return, counting from 1. Defaults to 1." },
      line_count: { type: "integer", description: "How many lines to return. Defaults to 800." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  async assess(input) {
    return { kind: "read", risk: "safe", title: `Read ${String(input.path)}` };
  },
  async run(input, context) {
    const target = await resolveInProject(context.config.cwd, String(input.path));
    const info = await stat(target);
    if (info.isDirectory()) return { content: `${String(input.path)} is a folder. Use list_files to see what it contains.`, isError: true };
    if (info.size > MAX_READ_BYTES) {
      return { content: `File is ${info.size} bytes, too large to read whole. Use search_files to find the part you need, or read it from R.`, isError: true };
    }
    const buffer = await readFile(target);
    if (looksBinary(buffer)) return { content: "This is a binary file. For data files (.rds, .RData, .parquet, .xlsx) load and inspect them with run_r.", isError: true };
    const lines = buffer.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const start = Math.max(1, typeof input.start_line === "number" ? input.start_line : 1);
    const count = Math.max(1, typeof input.line_count === "number" ? input.line_count : 800);
    const slice = lines.slice(start - 1, start - 1 + count);
    if (slice.length === 0) return { content: lines.length === 0 ? "(empty file)" : `The file has ${lines.length} lines; nothing at line ${start}.` };
    const width = String(start + slice.length - 1).length;
    const body = slice.map((line, i) => `${String(start + i).padStart(width)}  ${line}`).join("\n");
    const end = start + slice.length - 1;
    const note = end < lines.length || start > 1 ? `\n[lines ${start}-${end} of ${lines.length}]` : "";
    return { content: clip(body, 120_000) + note };
  },
};

export const writeFileTool: Tool = {
  name: "write_file",
  description:
    "Create a file in the project, or replace an existing file's whole content. To change part of an existing file, use " +
    "edit_file instead. Missing parent folders are created.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the project root." },
      content: { type: "string", description: "The complete new content of the file." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  async assess(input, context) {
    const target = await resolveInProject(context.config.cwd, String(input.path));
    const exists = await stat(target).then(() => true, () => false);
    const content = String(input.content);
    return {
      kind: "write",
      risk: exists ? "caution" : "safe",
      title: `${exists ? "Overwrite" : "Create"} ${display(context.config.cwd, target)} (${content.split("\n").length} lines)`,
      detail: clip(content, 4000),
    };
  },
  async run(input, context) {
    const target = await resolveInProject(context.config.cwd, String(input.path));
    await mkdir(dirname(target), { recursive: true });
    const content = String(input.content);
    await writeFile(target, content, "utf8");
    return { content: `Wrote ${display(context.config.cwd, target)} (${content.split("\n").length} lines).` };
  },
};

export const editFileTool: Tool = {
  name: "edit_file",
  description:
    "Change part of an existing text file by replacing one exact piece of text with another. old_text must match the file " +
    "exactly, including indentation, and must occur exactly once unless replace_all is true; include enough surrounding lines " +
    "to make it unique. Line endings in the file are preserved.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the project root." },
      old_text: { type: "string", description: "The exact text to replace." },
      new_text: { type: "string", description: "The text to put in its place. May be empty to delete old_text." },
      replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring exactly one." },
    },
    required: ["path", "old_text", "new_text"],
    additionalProperties: false,
  },
  async assess(input, context) {
    const target = await resolveInProject(context.config.cwd, String(input.path));
    const minus = String(input.old_text).split("\n").map((line) => `- ${line}`);
    const plus = String(input.new_text).split("\n").map((line) => `+ ${line}`);
    return { kind: "write", risk: "safe", title: `Edit ${display(context.config.cwd, target)}`, detail: clip([...minus, ...plus].join("\n"), 4000) };
  },
  async run(input, context) {
    const target = await resolveInProject(context.config.cwd, String(input.path));
    const original = await readFile(target, "utf8");
    const crlf = original.includes("\r\n");
    const text = crlf ? original.replace(/\r\n/g, "\n") : original;
    const oldText = String(input.old_text).replace(/\r\n/g, "\n");
    const newText = String(input.new_text).replace(/\r\n/g, "\n");
    if (oldText === "") return { content: "old_text is empty. Use write_file to create a file.", isError: true };
    if (oldText === newText) return { content: "old_text and new_text are identical; nothing to change.", isError: true };
    const occurrences = text.split(oldText).length - 1;
    if (occurrences === 0) return { content: "old_text was not found in the file. Read the file again and copy the text exactly.", isError: true };
    if (occurrences > 1 && input.replace_all !== true) {
      return { content: `old_text occurs ${occurrences} times. Add surrounding lines to make it unique, or set replace_all.`, isError: true };
    }
    const updated = input.replace_all === true ? text.split(oldText).join(newText) : text.replace(oldText, () => newText);
    await writeFile(target, crlf ? updated.replace(/\n/g, "\r\n") : updated, "utf8");
    return { content: `Edited ${display(context.config.cwd, target)} (${occurrences} replacement${occurrences === 1 ? "" : "s"}).` };
  },
};

async function* walk(root: string, dir: string, signal: AbortSignal): AsyncGenerator<{ path: string; rel: string; isDir: boolean }> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (signal.aborted) return;
    const path = resolve(dir, entry.name);
    const rel = display(root, path);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_PATHS.some((skip) => rel === skip || rel.endsWith(`/${skip}`))) continue;
      yield { path, rel, isDir: true };
      yield* walk(root, path, signal);
    } else if (entry.isFile()) {
      yield { path, rel, isDir: false };
    }
  }
}

/** Turns a glob with *, ** and ? into a regular expression over forward-slash paths. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] ?? "";
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          source += "(?:.*/)?";
        } else source += ".*";
      } else source += "[^/]*";
    } else if (ch === "?") source += "[^/]";
    else source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, process.platform === "win32" ? "i" : "");
}

export const listFilesTool: Tool = {
  name: "list_files",
  description:
    "List files in the project, optionally only those matching a glob such as \"R/*.R\", \"**/*.qmd\" or \"tests/**\". " +
    "Version-control data, package libraries (renv, packrat, node_modules) and build caches are skipped.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: 'Glob relative to the project root. A pattern without "/" matches file names in any folder. Omit to list everything.' },
    },
    required: [],
    additionalProperties: false,
  },
  async assess() {
    return { kind: "read", risk: "safe", title: "List project files" };
  },
  async run(input, context) {
    const root = context.config.cwd;
    const pattern = typeof input.pattern === "string" && input.pattern.trim() ? input.pattern.trim().replace(/\\/g, "/") : undefined;
    const matcher = pattern ? globToRegExp(pattern.includes("/") ? pattern : `**/${pattern}`) : undefined;
    const found: string[] = [];
    let total = 0;
    for await (const entry of walk(root, root, context.signal)) {
      if (entry.isDir) continue;
      if (matcher && !matcher.test(entry.rel)) continue;
      total++;
      if (found.length < 500) found.push(entry.rel);
    }
    if (total === 0) return { content: pattern ? `No files match ${pattern}.` : "The project folder is empty." };
    return { content: found.join("\n") + (total > found.length ? `\n[${total - found.length} more not shown; narrow the pattern]` : "") };
  },
};

export const searchFilesTool: Tool = {
  name: "search_files",
  description:
    "Search the text of project files with a regular expression (JavaScript syntax) and return matching lines with their " +
    "file and line number. Use it to find where a function is defined or used before reading whole files.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to search for." },
      files: { type: "string", description: 'Glob limiting which files are searched, for example "R/**/*.R". Omit to search all text files.' },
      ignore_case: { type: "boolean", description: "Match without regard to letter case." },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  async assess(input) {
    return { kind: "read", risk: "safe", title: `Search project files for ${String(input.pattern)}` };
  },
  async run(input, context) {
    let regex: RegExp;
    try {
      regex = new RegExp(String(input.pattern), input.ignore_case === true ? "i" : "");
    } catch (error) {
      return { content: `Invalid regular expression: ${(error as Error).message}`, isError: true };
    }
    const root = context.config.cwd;
    const glob = typeof input.files === "string" && input.files.trim() ? input.files.trim().replace(/\\/g, "/") : undefined;
    const matcher = glob ? globToRegExp(glob.includes("/") ? glob : `**/${glob}`) : undefined;
    const hits: string[] = [];
    let more = false;
    for await (const entry of walk(root, root, context.signal)) {
      if (entry.isDir || (matcher && !matcher.test(entry.rel))) continue;
      const info = await stat(entry.path).catch(() => undefined);
      if (!info || info.size > MAX_READ_BYTES) continue;
      const buffer = await readFile(entry.path).catch(() => undefined);
      if (!buffer || looksBinary(buffer)) continue;
      const lines = buffer.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (!regex.test(line)) continue;
        if (hits.length >= 200) {
          more = true;
          break;
        }
        hits.push(`${entry.rel}:${i + 1}: ${line.length > 300 ? `${line.slice(0, 300)}...` : line}`);
      }
      if (more) break;
    }
    if (hits.length === 0) return { content: "No matches." };
    return { content: hits.join("\n") + (more ? "\n[more matches not shown; narrow the pattern or the files]" : "") };
  },
};
