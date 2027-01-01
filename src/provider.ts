import Anthropic from "@anthropic-ai/sdk";
import { AnthropicFoundry } from "@anthropic-ai/foundry-sdk";
import type { Config } from "./config.ts";

/** The part of a streamed response the agent loop relies on. */
export interface ModelStream extends AsyncIterable<Anthropic.MessageStreamEvent> {
  finalMessage(): Promise<Anthropic.Message>;
}

/** The part of the SDK client the agent loop relies on; tests supply a scripted one. */
export interface ModelClient {
  messages: {
    stream(body: Anthropic.MessageStreamParams, options?: { signal?: AbortSignal }): ModelStream;
  };
}

/** Says what is missing before a client can be built, or undefined when the environment looks complete. */
export function credentialProblem(config: Config, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (config.provider === "foundry") {
    if (!env.ANTHROPIC_FOUNDRY_RESOURCE && !env.ANTHROPIC_FOUNDRY_BASE_URL) {
      return "Microsoft Foundry needs ANTHROPIC_FOUNDRY_RESOURCE (the resource name) or ANTHROPIC_FOUNDRY_BASE_URL.";
    }
    if (!env.ANTHROPIC_FOUNDRY_API_KEY) return "Microsoft Foundry needs ANTHROPIC_FOUNDRY_API_KEY.";
  }
  // The first-party client can also use a signed-in profile, so a missing key there is not an error by itself.
  return undefined;
}

export function createClient(config: Config, env: NodeJS.ProcessEnv = process.env): ModelClient {
  const problem = credentialProblem(config, env);
  if (problem) throw new Error(problem);
  return config.provider === "foundry" ? new AnthropicFoundry() : new Anthropic();
}

/** Turns an SDK error into one line a user can act on. */
export function describeApiError(error: unknown, config: Config): string {
  if (error instanceof Anthropic.AuthenticationError) {
    return config.provider === "foundry"
      ? "The model provider rejected the credentials. Check ANTHROPIC_FOUNDRY_API_KEY."
      : "The model provider rejected the credentials. Sign in with `ant auth login` or set ANTHROPIC_API_KEY.";
  }
  if (error instanceof Anthropic.PermissionDeniedError) return `Access denied by the model provider: ${error.message}`;
  if (error instanceof Anthropic.NotFoundError) {
    return config.provider === "foundry"
      ? `Model "${config.model}" was not found. On Foundry the model is the name of a deployment in your resource; pick one with --model.`
      : `Model "${config.model}" was not found. Pick another with --model.`;
  }
  if (error instanceof Anthropic.RateLimitError) return "Rate limited by the model provider. Wait a moment and try again.";
  if (error instanceof Anthropic.BadRequestError) return `The model provider rejected the request: ${error.message}`;
  if (error instanceof Anthropic.APIConnectionError) return `Could not reach the model provider: ${error.message}`;
  if (error instanceof Anthropic.APIError) return `Model provider error${error.status ? ` ${error.status}` : ""}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
