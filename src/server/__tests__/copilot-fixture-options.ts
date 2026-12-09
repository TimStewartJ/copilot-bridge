import type { CopilotClientMode, CreateSessionOptions, NamedProviderConfig } from "@microsoft/copilot-sdk";
import { buildCopilotClientOptions } from "../copilot-client-options.js";

export function fixtureClientOptions(
  env: NodeJS.ProcessEnv,
  baseDirectory: string,
  mode: CopilotClientMode = "coding-agent",
) {
  const { runtime } = buildCopilotClientOptions(env);
  return {
    mode, runtime: { ...runtime, baseDirectory },
    github: { useLoggedInUser: false }, observability: { logLevel: "error" as const },
  };
}

export function fixtureProvider(
  provider: Omit<NamedProviderConfig, "name">, id = "gpt-5-mini",
): Pick<CreateSessionOptions, "github" | "inference"> {
  return {
    github: { capi: { enabled: false } },
    inference: {
      providers: [{ ...provider, name: "fixture" }], models: [{ id, provider: "fixture" }],
      defaultProvider: "fixture",
    },
  };
}
