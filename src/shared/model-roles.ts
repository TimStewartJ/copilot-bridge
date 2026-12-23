// Tiers (Fast/Standard/Deep) and roles: each kind of work points at a tier or its own model.
import type { CopilotContextTier } from "./copilot-context.js";
import type { ModelPresetSlot } from "./model-presets.js";

export type ModelRole =
  | "chat"
  | "helm"
  | "handsFree"
  | "helper"
  | "background"
  | "subagents"
  | "workers"
  | "coder"
  | "visual"
  | "writer"
  | "reviewers";

export const MODEL_ROLES: readonly ModelRole[] = [
  "chat",
  "helm",
  "handsFree",
  "background",
  "subagents",
  "workers",
  "coder",
  "visual",
  "writer",
  "reviewers",
  "helper",
];

export interface ModelRoleInfo {
  label: string;
  description: string;
  /** What the role runs on when its tier has no model yet or its model can't be used. */
  automatic: string;
  /** An alternative to the tiers and Custom, such as "Same as chat". */
  automaticLabel?: string;
  /** The tier the role runs on until you choose another, and what Use recommended picks. */
  recommended?: ModelPresetSlot;
  /** How this role's reasoning effort is decided when it uses a tier. */
  effortNote?: string;
  /** Where the role's own model is kept when that is not modelRoles, as a path in the settings. */
  ownModelPath?: readonly string[];
  /** What a role with an ownModelPath runs on when no model is set there. */
  emptyLabel?: string;
}

export const MODEL_ROLE_INFO: Record<ModelRole, ModelRoleInfo> = {
  chat: {
    label: "New chats",
    description: "Includes Helm conversations and chats started by agents or triggers.",
    automatic: "The Copilot default model",
    ownModelPath: [],
    emptyLabel: "Copilot's default",
    recommended: "preset2",
  },
  helm: {
    label: "Helm brief",
    description: "Writes the brief on Home.",
    automatic: "Your default chat model, or the strongest when that's a router",
    recommended: "preset3",
  },
  handsFree: {
    label: "Hands-free",
    description: "Understands what you say and reads replies back.",
    automatic: "The Small jobs model",
    recommended: "preset1",
    effortNote: "Always low effort, even if the tier is set higher.",
  },
  background: {
    label: "Trigger workers",
    description: "Workers that triggers start to check on a chat.",
    automatic: "The cheapest model, at low effort",
    ownModelPath: ["deferWorker"],
    emptyLabel: "Cheapest available",
    recommended: "preset1",
  },
  subagents: {
    label: "Helpers",
    description: "Read-only lookups, searches, CLI/browser checks (explore, research, task, fast-worker).",
    automatic: "GPT-6 Luna at max effort (Bridge's built-in default)",
    recommended: "preset1",
  },
  workers: {
    label: "General workers",
    description: "General-purpose sub-agents for open-ended delegated tasks.",
    automatic: "Runs on the chat's own model.",
    automaticLabel: "Chat",
  },
  coder: {
    label: "Coding",
    description: "Focused implementation, edits, refactors, and test runs (coder).",
    automatic: "Runs on the chat's own model.",
    automaticLabel: "Chat",
  },
  visual: {
    label: "Visual",
    description: "2D/3D visuals, generated images, diagrams, and live UI review (visual).",
    automatic: "Runs on the chat's own model.",
    automaticLabel: "Chat",
  },
  writer: {
    label: "Writing",
    description: "Voice-matched drafts, emails, docs, and copy editing (writer).",
    automatic: "Runs on the chat's own model.",
    automaticLabel: "Chat",
  },
  reviewers: {
    label: "Reviewers",
    description: "Code review and security review sub-agents.",
    automatic: "Runs on the chat's own model.",
    automaticLabel: "Chat",
  },
  helper: {
    label: "Small jobs",
    description: "Naming chats.",
    automatic: "The cheapest model that can answer without reasoning",
    recommended: "preset1",
    effortNote: "Always the lowest effort the model allows.",
  },
};

/** The roles, in the order and groups Settings › Models shows them. */
export const MODEL_ROLE_GROUPS: ReadonlyArray<{ label: string; roles: readonly ModelRole[] }> = [
  { label: "Chats", roles: ["chat", "handsFree"] },
  { label: "Bridge automation", roles: ["helm", "background", "helper"] },
  { label: "Sub-agents", roles: ["subagents", "workers", "coder", "visual", "writer", "reviewers"] },
];

export interface ModelTierInfo {
  label: string;
}

export const MODEL_TIER_INFO: Record<ModelPresetSlot, ModelTierInfo> = {
  preset1: { label: "Fast" },
  preset2: { label: "Standard" },
  preset3: { label: "Deep" },
};

export interface ModelRoleCustom {
  model: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
}

export type ModelRoleChoice = { tier: ModelPresetSlot } | { family: string } | ModelRoleCustom;

export type ModelRoles = Partial<Record<ModelRole, ModelRoleChoice>>;

export function isModelRole(value: unknown): value is ModelRole {
  return typeof value === "string" && (MODEL_ROLES as readonly string[]).includes(value);
}

/** Roles that run on their recommended tier when nobody chose one. */
const DEFAULT_TIER_ROLES: ReadonlySet<ModelRole> = new Set(["helm", "handsFree", "helper", "subagents"]);

export function defaultRoleTier(role: ModelRole): ModelPresetSlot | undefined {
  return DEFAULT_TIER_ROLES.has(role) ? MODEL_ROLE_INFO[role].recommended : undefined;
}

export function isTierChoice(choice: ModelRoleChoice | undefined): choice is { tier: ModelPresetSlot } {
  return !!choice && "tier" in choice;
}

export function isFamilyChoice(choice: ModelRoleChoice | undefined): choice is { family: string } {
  return !!choice && "family" in choice;
}

/** How a role is set up, as the Models page and the role API describe it. */
export type ModelRoleSource = "tier" | "family" | "custom" | "automatic";

export interface ResolvedModelRole {
  role: ModelRole;
  source: ModelRoleSource;
  tier?: ModelPresetSlot;
  family?: string;
  model?: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
  /** Nobody chose this role's tier: it runs on its default. */
  isDefault?: true;
  /** Set when the chosen tier or model can't be used and the role fell back to its default. */
  warning?: string;
}

/** What this Bridge's model settings hold, for clients without a copy of these lists. */
export interface ModelSettingsCatalog {
  tiers: Array<{ id: ModelPresetSlot; label: string }>;
  roles: Array<{
    id: ModelRole;
    label: string;
    description: string;
    group: string;
    defaultLabel: string;
    accepts: Array<"tier" | "family" | "model">;
    ownModelPath?: readonly string[];
  }>;
  families: Array<{ id: string; label: string; models: string[] }>;
}

export interface ModelRolesView {
  tiers: Partial<Record<ModelPresetSlot, ModelRoleCustom>>;
  roles: ResolvedModelRole[];
  catalog: ModelSettingsCatalog;
}
