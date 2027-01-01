import { readFile, stat } from "node:fs/promises";
import { classifyRCode } from "../r/risk.ts";
import { rString, type REvalResult } from "../r/session.ts";
import { clip, type Tool, type ToolOutput, type ToolResultContent } from "./types.ts";

const MAX_INLINE_PLOTS = 4;
const MAX_PLOT_BYTES = 3_000_000;

const LOST_STATE = "The R session ended and a new one will start on the next call: all objects, loaded packages and options from before are gone.";

async function formatEval(result: REvalResult): Promise<ToolOutput> {
  const parts: string[] = [];
  if (result.output) parts.push(clip(result.output.replace(/\n$/, "")));
  if (result.outputTruncated) parts.push("[output was very long; only its start and end are shown]");
  if (result.stray) parts.push(`[written outside the R console]\n${clip(result.stray, 8000)}`);

  switch (result.status) {
    case "ok":
      break;
    case "error":
      parts.push(result.error ?? "Error");
      if (result.traceback.length > 1) parts.push(`Traceback (outermost first):\n${result.traceback.map((call, i) => `${i + 1}. ${call}`).join("\n")}`);
      break;
    case "parse_error":
      parts.push(`Parse error, nothing was run: ${result.error ?? ""}`);
      break;
    case "timeout":
      parts.push("Stopped: the code reached its time limit. The session and its objects are intact. Pass a larger timeout_seconds if the work really needs longer.");
      break;
    case "interrupted":
      parts.push("Interrupted by the user. The session and its objects are intact.");
      break;
    case "killed":
      parts.push(`Stopped by force (time limit or user interrupt) while R was busy. ${LOST_STATE}`);
      break;
    case "exited":
      parts.push(`R exited (quit() was called, or R crashed). ${LOST_STATE}`);
      break;
    default:
      parts.push(`The R session reported an internal problem: ${result.error ?? result.status}`);
  }

  const blocks: Exclude<ToolResultContent, string> = [];
  let inlined = 0;
  for (const plot of result.plots) {
    const isPng = plot.toLowerCase().endsWith(".png");
    const size = await stat(plot).then((s) => s.size, () => 0);
    if (isPng && inlined < MAX_INLINE_PLOTS && size > 0 && size <= MAX_PLOT_BYTES) {
      const data = (await readFile(plot)).toString("base64");
      blocks.push({ type: "image", source: { type: "base64", media_type: "image/png", data } });
      parts.push(`[plot ${++inlined} shown below, saved at ${plot}]`);
    } else {
      parts.push(`[plot saved at ${plot}, not shown]`);
    }
  }

  if (result.status === "ok" && parts.length === 0) parts.push("(no output)");
  const text = parts.join("\n\n");
  const isError = result.status !== "ok";
  return blocks.length ? { content: [{ type: "text", text }, ...blocks], isError } : { content: text, isError };
}

export const runR: Tool = {
  name: "run_r",
  description:
    "Run R code in the user's live R session and return what the console would show: printed values, messages, warnings, " +
    "errors with a traceback, and any plots (returned as images). The session persists between calls, so objects, loaded " +
    "packages and options stay available; build on earlier calls instead of repeating setup. Use this to inspect data, " +
    "check how installed packages actually behave, run tests, and verify code before and after you change it. " +
    "Every top-level expression's visible value is printed, as at the console. Plots are finalised at the end of each call, " +
    "so create and complete a plot within one call. The working directory is the project root.",
  inputSchema: {
    type: "object",
    properties: {
      code: { type: "string", description: "R code to run. May span many lines." },
      timeout_seconds: { type: "integer", description: "Time limit for this call in seconds. Defaults to the session's limit; raise it for long computations." },
    },
    required: ["code"],
    additionalProperties: false,
  },
  async assess(input, context) {
    const code = String(input.code);
    const listing = await context.r.eval(`.ridge_calls(${rString(code)})`, { timeoutSec: 20 });
    const verdict = classifyRCode(listing.output);
    return { kind: "r", risk: verdict.risk, title: "Run R code", detail: code, reasons: verdict.reasons };
  },
  async run(input, context) {
    const timeoutSec = typeof input.timeout_seconds === "number" ? input.timeout_seconds : context.config.timeoutSec;
    const result = await context.r.eval(String(input.code), { timeoutSec, signal: context.signal });
    return formatEval(result);
  },
};

export const rHelp: Tool = {
  name: "r_help",
  description:
    "Read the documentation of an R function, dataset or topic from the packages installed in the user's library, so it " +
    "matches the versions they actually have. Prefer this over recalling an API from memory whenever arguments, defaults or " +
    "return values matter. If the topic is not found, related topics are listed.",
  inputSchema: {
    type: "object",
    properties: {
      topic: { type: "string", description: 'Function or topic name, for example "pivot_longer" or "lm". "pkg::name" is accepted.' },
      package: { type: "string", description: "Package to look in. Omit to search all installed packages that are loaded or attached first." },
    },
    required: ["topic"],
    additionalProperties: false,
  },
  async assess(input) {
    return { kind: "read", risk: "safe", title: `Read R help for ${String(input.topic)}` };
  },
  async run(input, context) {
    let topic = String(input.topic).trim();
    let pkg = typeof input.package === "string" && input.package.trim() ? input.package.trim() : undefined;
    const qualified = /^([A-Za-z][A-Za-z0-9.]*):{2,3}(.+)$/.exec(topic);
    if (qualified) {
      pkg ??= qualified[1];
      topic = qualified[2] ?? topic;
    }
    const call = `.ridge_help(${rString(topic)}${pkg ? `, package = ${rString(pkg)}` : ""})`;
    const result = await context.r.eval(call, { timeoutSec: 60, signal: context.signal });
    if (result.status !== "ok") return formatEval(result);
    // Rd2txt marks bold text with backspace overstrikes; drop them.
    return { content: clip(result.output.replace(/_\x08/g, "").replace(/.\x08/g, "").trim()) || "(empty help page)" };
  },
};

export const rRestart: Tool = {
  name: "r_restart",
  description:
    "Start a fresh R session, discarding all objects, loaded packages and options. Use it when the session is in a confusing " +
    "state, after installing or updating packages that were already loaded, or to confirm that code runs from a clean start.",
  inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  async assess() {
    return { kind: "r", risk: "caution", title: "Restart the R session (all objects are lost)" };
  },
  async run(_input, context) {
    const session = await context.r.restart();
    return { content: `New session started: ${session.hello.r}.` };
  },
};

/** A short description of the session for the system prompt and status output. */
export async function describeSession(context: Pick<import("./types.ts").ToolContext, "r">): Promise<Record<string, string>> {
  const result = await context.r.eval(".ridge_info()", { timeoutSec: 20 });
  const info: Record<string, string> = {};
  for (const line of result.output.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab > 0) info[line.slice(0, tab)] = line.slice(tab + 1);
  }
  return info;
}
