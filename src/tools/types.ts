import type Anthropic from "@anthropic-ai/sdk";
import type { Config } from "../config.ts";
import type { Risk } from "../r/risk.ts";
import type { RSessionManager } from "../r/session.ts";

export type ToolKind = "read" | "write" | "r" | "shell";

export interface ToolContext {
  config: Config;
  r: RSessionManager;
  signal: AbortSignal;
}

/** What a tool call is about to do, for the approval policy and the prompt shown to the user. */
export interface Assessment {
  kind: ToolKind;
  risk: Risk;
  /** One line: what will happen. */
  title: string;
  /** The exact content to review (code, command, diff). */
  detail?: string;
  reasons?: string[];
}

export type ToolResultContent = NonNullable<Anthropic.ToolResultBlockParam["content"]>;

export interface ToolOutput {
  content: ToolResultContent;
  isError?: boolean;
}

export interface JsonSchema {
  type: "object";
  properties: Record<string, { type: "string" | "integer" | "number" | "boolean"; description: string; enum?: string[] }>;
  required: string[];
  additionalProperties: false;
}

export type ToolInput = Record<string, string | number | boolean | undefined>;

export interface Tool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  assess(input: ToolInput, context: ToolContext): Promise<Assessment>;
  run(input: ToolInput, context: ToolContext): Promise<ToolOutput>;
}

/** Checks a model-supplied tool input against the tool's schema. Returns the problems found. */
export function validateInput(schema: JsonSchema, input: unknown): string[] {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return ["input must be an object"];
  const problems: string[] = [];
  const record = input as Record<string, unknown>;
  for (const key of schema.required) {
    if (record[key] === undefined || record[key] === null) problems.push(`missing required property "${key}"`);
  }
  for (const [key, value] of Object.entries(record)) {
    const spec = schema.properties[key];
    if (!spec) {
      problems.push(`unknown property "${key}"`);
      continue;
    }
    if (value === undefined || value === null) continue;
    const ok =
      spec.type === "integer"
        ? typeof value === "number" && Number.isInteger(value)
        : spec.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : typeof value === spec.type;
    if (!ok) problems.push(`property "${key}" must be ${spec.type === "integer" ? "an integer" : `a ${spec.type}`}`);
    else if (spec.enum && !spec.enum.includes(String(value))) problems.push(`property "${key}" must be one of: ${spec.enum.join(", ")}`);
  }
  return problems;
}

/** Keeps the head and tail of a long text so a tool result stays a sensible size. */
export function clip(text: string, limit = 30_000): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  return `${text.slice(0, head)}\n[... ${text.length - limit} characters omitted ...]\n${text.slice(-tail)}`;
}
