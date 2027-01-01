import { envName } from "./product.ts";

export type ProviderKind = "anthropic" | "foundry";
/** ask: confirm everything that changes something. auto: confirm only risky actions. full: never confirm. */
export type ApprovalMode = "ask" | "auto" | "full";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max" | "default";

export interface Config {
  provider: ProviderKind;
  model: string;
  /** "default" leaves the model's own default in place (needed for models that reject the setting). */
  effort: Effort;
  /** false omits the thinking setting, for older models that reject adaptive thinking. */
  adaptiveThinking: boolean;
  maxTokens: number;
  approval: ApprovalMode;
  cwd: string;
  /** R home, Rscript or Rterm to use instead of the one found automatically. */
  rPath?: string;
  /** Start R with --vanilla: no profiles, no saved workspace, no renv activation. */
  rVanilla: boolean;
  /** Default time limit for one R evaluation or shell command, in seconds. */
  timeoutSec: number;
}

export interface Flags {
  provider?: string;
  model?: string;
  effort?: string;
  thinking?: string;
  maxTokens?: string;
  approval?: string;
  cwd?: string;
  r?: string;
  vanilla?: boolean;
  timeout?: string;
}

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max", "default"];
const APPROVALS: readonly ApprovalMode[] = ["ask", "auto", "full"];

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], what: string): T | undefined {
  if (value === undefined || value === "") return undefined;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`Invalid ${what} "${value}". Use one of: ${allowed.join(", ")}.`);
}

function positiveInt(value: string | undefined, what: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid ${what} "${value}": expected a positive whole number.`);
  return n;
}

const truthy = (value: string | undefined) => value !== undefined && !/^(|0|false|no|off)$/i.test(value);

export function resolveConfig(flags: Flags, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Config {
  const own = (suffix: string) => env[envName(suffix)];

  const hasFoundry = Boolean(env.ANTHROPIC_FOUNDRY_RESOURCE || env.ANTHROPIC_FOUNDRY_BASE_URL);
  const provider =
    oneOf<ProviderKind>(flags.provider ?? own("PROVIDER"), ["anthropic", "foundry"], "provider") ??
    (hasFoundry && (truthy(env.CLAUDE_CODE_USE_FOUNDRY) || !env.ANTHROPIC_API_KEY) ? "foundry" : "anthropic");

  // On Foundry the model is the name of a deployment in the user's resource, so honour the names their
  // environment already declares before falling back to a default.
  const model =
    flags.model ??
    own("MODEL") ??
    (provider === "foundry" ? (env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? "claude-opus-5-5") : "claude-opus-5-6");

  return {
    provider,
    model,
    effort: oneOf(flags.effort ?? own("EFFORT"), EFFORTS, "effort") ?? "high",
    adaptiveThinking: (flags.thinking ?? own("THINKING") ?? "adaptive") !== "off",
    maxTokens: positiveInt(flags.maxTokens ?? own("MAX_TOKENS"), "max tokens") ?? 64_000,
    approval: oneOf(flags.approval ?? own("APPROVAL"), APPROVALS, "approval mode") ?? "auto",
    cwd: flags.cwd ?? cwd,
    rPath: flags.r ?? own("R"),
    rVanilla: flags.vanilla ?? truthy(own("R_VANILLA")),
    timeoutSec: positiveInt(flags.timeout ?? own("TIMEOUT"), "timeout") ?? 120,
  };
}
