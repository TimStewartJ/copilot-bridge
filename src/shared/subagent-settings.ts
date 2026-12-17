import { modelMaker, resolveBestModels, type BestModels, type ResolvedBestModel } from "./best-models.js";
import { CODER_SUBAGENT, FAST_WORKER_SUBAGENT, VISUAL_REVIEW_SUBAGENT, WRITER_SUBAGENT } from "./bridge-subagents.js";
import {
  modelSupportsLongContext,
  modelUsesDynamicSelection,
  type CopilotContextTier,
  type CopilotModelContextMetadata,
} from "./copilot-context.js";

/** Use the parent session's model. Understood by the runtime. */
export const SUBAGENT_INHERIT_MODEL = "inherit";

export const HELPER_SUBAGENTS = ["task", "explore", "research", FAST_WORKER_SUBAGENT] as const;
export const WORKER_SUBAGENTS = ["general-purpose"] as const;
export const REVIEWER_SUBAGENTS = ["code-review", "security-review"] as const;
export const SECOND_OPINION_SUBAGENT = "rubber-duck";

/** What Helpers run on when their role is Automatic. */
export const BRIDGE_HELPER_DEFAULT: Readonly<{ model: string; effortLevel: string }> = { model: "gpt-6-luna", effortLevel: "max" };

export type SubagentModelPolicy = "preferred" | "required";

export interface SubagentAgentSetting {
  model?: string;
  modelPolicy?: SubagentModelPolicy;
  effortLevel?: string;
  contextTier?: CopilotContextTier | "inherit";
}

export interface SubagentPlan {
  agents: Record<string, SubagentAgentSetting>;
  reviews: ReviewPool;
}

export interface SubagentModelMetadata extends CopilotModelContextMetadata {
  readonly vendor?: string | null;
  readonly policy?: { readonly state?: string };
}

export interface ReviewCandidate extends ResolvedBestModel {
  vendor?: string;
}

export interface ReviewPool {
  candidates: ReviewCandidate[];
  catalog: readonly SubagentModelMetadata[];
}

export interface SubagentModelChoice {
  model?: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
}

/** Unlisted model: undefined (runtime swaps it). Effort and context only when confirmed. */
function entryFor(
  model: string,
  effort: string | undefined,
  contextTier: CopilotContextTier | undefined,
  models: readonly SubagentModelMetadata[] | undefined,
): (SubagentAgentSetting & { model: string }) | undefined {
  const catalog = models && models.length > 0 ? models : undefined;
  if (!catalog) {
    return {
      model,
      modelPolicy: "preferred",
      ...(contextTier ? { contextTier } : {}),
    };
  }
  const metadata = catalog.find((candidate) => candidate.id === model && candidate.policy?.state !== "disabled");
  if (!metadata) return undefined;
  const keepsEffort = effort && !modelUsesDynamicSelection(metadata) && metadata.supportedReasoningEfforts?.includes(effort);
  const resolvedContext = contextTier === "long_context"
    ? (modelSupportsLongContext(metadata) ? "long_context" : "default")
    : contextTier;
  return {
    model,
    modelPolicy: "preferred",
    ...(keepsEffort ? { effortLevel: effort } : {}),
    ...(resolvedContext ? { contextTier: resolvedContext } : {}),
  };
}

function assignRole(
  agents: Record<string, SubagentAgentSetting>,
  names: readonly string[],
  choice: SubagentModelChoice | undefined,
  models: readonly SubagentModelMetadata[] | undefined,
): void {
  const entry = choice?.model ? entryFor(choice.model, choice.reasoningEffort, choice.contextTier, models) : undefined;
  for (const name of names) {
    agents[name] = entry ? { ...entry } : { model: SUBAGENT_INHERIT_MODEL, modelPolicy: "preferred" };
  }
}

function catalogModel(catalog: readonly SubagentModelMetadata[], modelId: string) {
  const id = modelId.trim().toLowerCase();
  const exact = catalog.find((entry) => entry.id.toLowerCase() === id);
  // SDK dispatches can include the serving provider's prefix even for a bare catalog ID.
  if (exact || !id.includes("/")) return exact;
  const bare = id.slice(id.indexOf("/") + 1);
  return catalog.find((entry) => entry.id.toLowerCase() === bare);
}

/** Copilot's vendor label can name the serving company rather than the model's maker. */
export function reviewVendor(pool: Pick<ReviewPool, "catalog">, modelId: string): string | undefined {
  const vendor = catalogModel(pool.catalog, modelId)?.vendor?.trim();
  if (!vendor || ["experimental", "other", "unknown"].includes(vendor.toLowerCase())) return undefined;
  return vendor;
}

export function resolveReviewPool(models?: readonly SubagentModelMetadata[], choices?: BestModels): ReviewPool {
  const pool: ReviewPool = { catalog: models ?? [], candidates: resolveBestModels(models, choices) };
  for (const entry of pool.candidates) entry.vendor = reviewVendor(pool, entry.model);
  return pool;
}

export interface SubagentRoleInputs {
  helpers?: SubagentModelChoice;
  workers?: SubagentModelChoice;
  coder?: SubagentModelChoice;
  visualReview?: SubagentModelChoice;
  writer?: SubagentModelChoice;
  reviewers?: SubagentModelChoice;
  bestModels?: BestModels;
}

export function buildSubagentPlan(
  roles: SubagentRoleInputs,
  models?: readonly SubagentModelMetadata[],
): SubagentPlan {
  const agents: Record<string, SubagentAgentSetting> = {};
  const helper = roles.helpers?.model
    ? entryFor(roles.helpers.model, roles.helpers.reasoningEffort, roles.helpers.contextTier, models)
    : entryFor(BRIDGE_HELPER_DEFAULT.model, BRIDGE_HELPER_DEFAULT.effortLevel, undefined, models);
  // Without a usable helper model the runtime chooses, as it does for any unknown model.
  if (helper) for (const name of HELPER_SUBAGENTS) agents[name] = { ...helper };
  assignRole(agents, WORKER_SUBAGENTS, roles.workers, models);
  assignRole(agents, [CODER_SUBAGENT], roles.coder, models);
  assignRole(agents, [VISUAL_REVIEW_SUBAGENT], roles.visualReview, models);
  assignRole(agents, [WRITER_SUBAGENT], roles.writer, models);
  assignRole(agents, REVIEWER_SUBAGENTS, roles.reviewers, models);
  return { agents, reviews: resolveReviewPool(models, roles.bestModels) };
}

/** One entry per family. Unknown vendor labels are a last resort, not proof of diversity. */
export function eligibleReviewers(pool: ReviewPool, authors: readonly string[]): ReviewCandidate[] {
  if (!authors.length) return [];
  const makers = new Set<string>();
  const vendors = new Set<string>();
  for (const author of authors) {
    const metadata = catalogModel(pool.catalog, author);
    const id = (metadata?.id ?? author).trim().toLowerCase();
    if (!id || id === "auto" || id === "unknown" || modelUsesDynamicSelection(metadata)) return [];
    makers.add(modelMaker(id));
    const vendor = metadata && reviewVendor(pool, metadata.id);
    if (vendor) vendors.add(vendor.toLowerCase());
  }
  const others = pool.candidates.filter((entry) => !makers.has(entry.maker));
  const named = others.filter((entry) => entry.vendor && !vendors.has(entry.vendor.toLowerCase()));
  return named.length ? named : others.filter((entry) => !entry.vendor);
}

/** Each seat has equal odds among the remaining eligible families, regardless of price. */
export function drawReviewers(
  pool: ReviewPool, authors: readonly string[], count: number, randomIndex: (max: number) => number,
): ReviewCandidate[] {
  const picks: ReviewCandidate[] = [];
  const exclusions = [...authors];
  while (picks.length < count) {
    const eligible = eligibleReviewers(pool, exclusions);
    if (!eligible.length) break;
    const pick = eligible[randomIndex(eligible.length)]!;
    picks.push(pick);
    exclusions.push(pick.model);
  }
  return picks;
}

export function reviewTaskArgs(pick: ReviewCandidate) {
  return {
    model: pick.model,
    ...(pick.reasoningEffort ? { reasoning_effort: pick.reasoningEffort } : {}),
    context_tier: pick.contextTier,
  };
}
