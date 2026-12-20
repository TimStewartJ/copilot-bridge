// Settings store — SQLite persistence

import type { DatabaseSync } from "./db.js";
import { validateHelmSettingsPatch, type HelmBriefMode, type HelmLegacySettings, type HelmLegacySettingKey, type UnifiedHelmSettings } from "../shared/helm-settings.js";
import { SPEECH_MODEL_IDS, type ChatMicSettings, type SpeechModelId } from "../shared/chat-mic.js";

import type { ProvidersConfig } from "./providers/types.js";
import type { McpServerConfig } from "./mcp-config.js";
import { createMcpServerStore } from "./mcp-server-store.js";
import {
  isCopilotContextTier,
  type CopilotContextTier,
} from "../shared/copilot-context.js";
import { isModelFamily, type ModelFamily } from "../shared/model-families.js";
import {
  getModelPresetSlotForFamily,
  getModelPresetSlotLabel,
  isModelPresetSlot,
  type ModelPresetSlot,
} from "../shared/model-presets.js";
import { MODEL_COMPARISON_JUDGE_COUNT, type ModelAbTestArmChoice, type ModelAbTestSettings } from "../shared/model-ab-test.js";
import { modelMaker, type BestModels } from "../shared/best-models.js";
import { MAX_USER_NAME_LENGTH } from "../shared/user-name.js";
import { isRecord } from "../shared/is-record.js";
import { isFamilyChoice, isModelRole, isTierChoice, type ModelRoleChoice, type ModelRoles } from "../shared/model-roles.js";
import {
  MAX_SKILL_PACKS,
  isAcceptableGitRef,
  isAcceptableGitUrl,
  isValidSkillPackId,
  type SkillPackConfig,
  type SkillPackSource,
} from "../shared/skill-packs.js";
import { isAbsolute } from "node:path";
import {
  IMAGE_BUDGET_MAX_CEILING_MB,
  IMAGE_BUDGET_MODEL_PATTERN,
  type ImageBudgetSettings,
} from "../shared/image-budget.js";
import {
  SMART_COMPACT_MAX_ALLOWED_TOKENS,
  SMART_COMPACT_MIN_ALLOWED_TOKENS,
  type ContextHygieneSettings,
} from "../shared/context-hygiene.js";
import { parseDeployGuardSettings, type DeployGuardSettings } from "./deploy-guards.js";

import {
  DEFAULT_RESPONSE_STYLE_GUIDANCE,
  MAX_RESPONSE_STYLE_GUIDANCE_LENGTH,
  isResponseDetail,
  resolveResponseStyle,
  type ResponseStyleSettings,
} from "../shared/response-style.js";

export type ThemePreference = "light" | "dark" | "system";
export type MotionPreference = "system" | "reduce" | "full";
// Open string: effort ids come from each model's SDK `supportedReasoningEfforts`.
export type ReasoningEffort = string;

export interface BrowserSettings {
  executablePath?: string;
  masterProfileDirectory?: string;
  headed?: boolean;
}

export interface DeferWorkerSettings {
  model?: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: CopilotContextTier;
}

export type ComputerUseEngine = "cua" | "github";

export interface ComputerUseSettings {
  enabled?: boolean;
  /** Cua Driver (default on Windows) or the Copilot SDK's Computer Use plugin. */
  engine?: ComputerUseEngine;
  /** Minutes without keyboard or mouse input before a chat may take the foreground. */
  awayAfterMinutes?: number;
}

export const DEFAULT_COMPUTER_USE_AWAY_MINUTES = 3;
export const MAX_COMPUTER_USE_AWAY_MINUTES = 120;

/** Cua Driver ships for Windows only here, so other hosts keep the SDK plugin. */
export function resolveComputerUseEngine(
  settings: Pick<AppSettings, "computerUse"> | undefined,
  platform: NodeJS.Platform = process.platform,
): ComputerUseEngine {
  if (platform !== "win32") return "github";
  return settings?.computerUse?.engine ?? "cua";
}

export function resolveComputerUseAwayMinutes(settings: Pick<AppSettings, "computerUse"> | undefined): number {
  return settings?.computerUse?.awayAfterMinutes ?? DEFAULT_COMPUTER_USE_AWAY_MINUTES;
}

/** The runtime's image tool, billed per image on a separate model; on unless `enabled` is false. */
export interface ImageGenerationSettings {
  enabled?: boolean;
}

/** Hands-free voice settings and Helm's names list; `modelRoles.helm` is for briefs only. */
export interface HelmSettings extends Partial<Omit<UnifiedHelmSettings, HelmLegacySettingKey>> {
  /** Names speech mishears or Helm can't know; given to Helm and the hands-free layer. */
  glossary?: string;
  /** Tether's last retired model and effort settings, echoed back as written; unused. */
  legacy?: HelmLegacySettings;
}

export const HELM_GLOSSARY_MAX_LENGTH = 2_000;

export interface ModelFamilyDefault {
  model: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: CopilotContextTier;
}

export type ModelFamilyDefaults = Partial<Record<ModelFamily, ModelFamilyDefault>>;

export interface ModelPreset {
  model: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: CopilotContextTier;
}

export type ModelPresets = Partial<Record<ModelPresetSlot, ModelPreset>>;

export interface AppSettings {
  providers?: ProvidersConfig;
  mcpServers: Record<string, McpServerConfig>;
  favicon?: string;
  theme?: ThemePreference;
  /** Overrides the device prefers-reduced-motion setting when not "system". */
  motion?: MotionPreference;
  helmBriefMode?: HelmBriefMode;
  identity?: string;
  /** What the user is called; prompts say it instead of only "the user". */
  userName?: string;
  customInstructions?: string;
  responseStyle?: ResponseStyleSettings;
  /** Skill sets added from git repositories or folders (Settings › Skills). */
  skillPacks?: SkillPackConfig[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: CopilotContextTier;
  modelPresets?: ModelPresets;
  lastModelPreset?: ModelPresetSlot;
  /** Per-role models; missing is Automatic. Tiers mirror into legacy fields old readers use. */
  modelRoles?: ModelRoles;
  /** Starts new chats on one of two random tiers to compare them; see shared/model-ab-test.ts. */
  modelAbTest?: ModelAbTestSettings;
  /** Best model per maker; a missing maker uses its priciest (shared/best-models.ts). */
  bestModels?: BestModels;
  /** Legacy input fields migrated into modelPresets. */
  familyDefaults?: ModelFamilyDefaults;
  lastModelFamily?: ModelFamily;
  browser?: BrowserSettings;
  deferWorker?: DeferWorkerSettings;
  computerUse?: ComputerUseSettings;
  imageGeneration?: ImageGenerationSettings;
  /** Automatic idle compaction preferences; they do not change the model's window. */
  contextHygiene?: ContextHygieneSettings;
  helm?: HelmSettings;
  /** Chat mic speech model and dictation review; read and written via /api/voice/chat-mic. */
  chatMic?: ChatMicSettings;
  /** Early compaction for models whose provider rejects large requests; unset uses the defaults. */
  imageBudget?: ImageBudgetSettings;
  /** Checks staging_deploy runs before it merges; unset runs none. */
  deployGuards?: DeployGuardSettings;
}

export type AppSettingsUpdates = Partial<AppSettings>;

export interface PreparedSettingsUpdate {
  current: AppSettings;
  next: AppSettings;
}

export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsValidationError";
  }
}

export class SettingsReadError extends Error {
  constructor(reason: string) {
    super(
      `Persisted app settings are unreadable: ${reason}. `
      + 'The settings row was left unchanged; repair or remove key "app" in the Bridge database.',
    );
    this.name = "SettingsReadError";
  }
}

// ── Defaults (no hardcoded org — users configure their own) ───────

const DEFAULT_SETTINGS: AppSettings = {
  mcpServers: {},
};

function validationError(message: string): never {
  throw new SettingsValidationError(message);
}

function normalizeOptionalString(
  value: unknown,
  field: keyof AppSettings,
  options: { trim?: boolean; emptyAsUndefined?: boolean } = {},
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") validationError(`${field} must be a string`);
  const normalized = options.trim ? value.trim() : value;
  return options.emptyAsUndefined && !normalized ? undefined : normalized;
}

function normalizeUserName(value: unknown): string | undefined {
  const name = normalizeOptionalString(value, "userName", { trim: true, emptyAsUndefined: true });
  if (name === undefined) return undefined;
  if (/[\r\n]/.test(name)) validationError("userName must be one line");
  if (name.length > MAX_USER_NAME_LENGTH) validationError(`userName must be at most ${MAX_USER_NAME_LENGTH} characters`);
  return name;
}

function normalizeProviders(value: unknown): ProvidersConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("providers must be an object");
  for (const key of Object.keys(value)) {
    if (key !== "ado" && key !== "github" && key !== "linear") {
      validationError(`providers key "${key}" is not supported`);
    }
  }

  const normalized: ProvidersConfig = {};
  if (value.ado !== undefined && value.ado !== null) {
    if (!isRecord(value.ado)) validationError("providers.ado must be an object");
    if (typeof value.ado.org !== "string") validationError("providers.ado.org must be a string");
    if (typeof value.ado.project !== "string") validationError("providers.ado.project must be a string");
    normalized.ado = { org: value.ado.org, project: value.ado.project };
  }
  if (value.github !== undefined && value.github !== null) {
    if (!isRecord(value.github)) validationError("providers.github must be an object");
    if (typeof value.github.owner !== "string") validationError("providers.github.owner must be a string");
    if (value.github.defaultRepo !== undefined && typeof value.github.defaultRepo !== "string") {
      validationError("providers.github.defaultRepo must be a string");
    }
    normalized.github = {
      owner: value.github.owner,
      ...(value.github.defaultRepo !== undefined ? { defaultRepo: value.github.defaultRepo } : {}),
    };
  }
  if (value.linear !== undefined && value.linear !== null) {
    if (!isRecord(value.linear)) validationError("providers.linear must be an object");
    if (typeof value.linear.apiKey !== "string") validationError("providers.linear.apiKey must be a string");
    if (typeof value.linear.workspace !== "string") validationError("providers.linear.workspace must be a string");
    normalized.linear = { apiKey: value.linear.apiKey, workspace: value.linear.workspace };
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeTheme(value: unknown): ThemePreference | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value !== "light" && value !== "dark" && value !== "system") {
    validationError("theme must be light, dark, or system");
  }
  return value;
}

function normalizeMotion(value: unknown): MotionPreference | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value !== "system" && value !== "reduce" && value !== "full") {
    validationError("motion must be system, reduce, or full");
  }
  return value;
}

function normalizeOptionalBrowserPath(value: unknown, field: keyof BrowserSettings): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    validationError(`browser.${field} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeOptionalBrowserHeaded(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    validationError("browser.headed must be a boolean");
  }
  return value ? true : undefined;
}

function normalizeBrowserSettings(value: unknown): BrowserSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("browser must be an object");
  const raw = value;
  const executablePath = normalizeOptionalBrowserPath(raw.executablePath, "executablePath");
  const masterProfileDirectory = normalizeOptionalBrowserPath(raw.masterProfileDirectory, "masterProfileDirectory");
  const headed = normalizeOptionalBrowserHeaded(raw.headed);
  if (!executablePath && !masterProfileDirectory && !headed) return undefined;
  return {
    ...(executablePath ? { executablePath } : {}),
    ...(masterProfileDirectory ? { masterProfileDirectory } : {}),
    ...(headed ? { headed } : {}),
  };
}

function normalizeDeferWorkerSettings(value: unknown): DeferWorkerSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("deferWorker must be an object");
  const model = normalizeOptionalString(value.model, "model", {
    trim: true,
    emptyAsUndefined: true,
  });
  const reasoningEffort = normalizeOptionalString(value.reasoningEffort, "reasoningEffort", {
    trim: true,
    emptyAsUndefined: true,
  });
  const contextTier = value.contextTier;
  if (
    contextTier !== undefined
    && contextTier !== null
    && contextTier !== ""
    && !isCopilotContextTier(contextTier)
  ) {
    validationError("deferWorker.contextTier must be default or long_context");
  }
  if (!model && !reasoningEffort && !isCopilotContextTier(contextTier)) return undefined;
  return {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(isCopilotContextTier(contextTier) ? { contextTier } : {}),
  };
}

/** An opt-in feature switch: `{ enabled: true }` when on, unset when off. */
function readEnabledFlag(key: string, value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError(`${key} must be an object`);
  const enabled = value.enabled;
  if (enabled !== undefined && enabled !== null && typeof enabled !== "boolean") {
    validationError(`${key}.enabled must be a boolean`);
  }
  return typeof enabled === "boolean" ? enabled : undefined;
}

/** Off unless turned on; engine and away time are kept while off so turning it on restores them. */
function normalizeComputerUseSettings(value: unknown): ComputerUseSettings | undefined {
  const enabled = readEnabledFlag("computerUse", value);
  if (!isRecord(value)) return undefined;
  const engine = value.engine;
  if (engine !== undefined && engine !== null && engine !== "cua" && engine !== "github") {
    validationError("computerUse.engine must be cua or github");
  }
  const minutes = value.awayAfterMinutes;
  if (minutes !== undefined && minutes !== null && (
    typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_COMPUTER_USE_AWAY_MINUTES
  )) {
    validationError(`computerUse.awayAfterMinutes must be a whole number from 1 to ${MAX_COMPUTER_USE_AWAY_MINUTES}`);
  }
  const normalized: ComputerUseSettings = {
    ...(enabled === true ? { enabled: true } : {}),
    ...(engine === "cua" || engine === "github" ? { engine } : {}),
    ...(typeof minutes === "number" ? { awayAfterMinutes: minutes } : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** On unless turned off, so only `{ enabled: false }` is kept. */
function normalizeImageGenerationSettings(value: unknown): ImageGenerationSettings | undefined {
  return readEnabledFlag("imageGeneration", value) === false ? { enabled: false } : undefined;
}

/** Whether chats get the runtime's image tool: on unless the setting turns it off. */
export function isImageGenerationEnabled(settings: Pick<AppSettings, "imageGeneration"> | undefined): boolean {
  return settings?.imageGeneration?.enabled !== false;
}

function normalizeImageBudgetSettings(value: unknown): ImageBudgetSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("imageBudget must be an object");
  const result: ImageBudgetSettings = {};
  if (value.ceilingsMb !== undefined && value.ceilingsMb !== null) {
    if (!isRecord(value.ceilingsMb)) validationError("imageBudget.ceilingsMb must be an object");
    const ceilings: Record<string, number> = {};
    for (const [pattern, mb] of Object.entries(value.ceilingsMb)) {
      if (!IMAGE_BUDGET_MODEL_PATTERN.test(pattern)) validationError(`imageBudget.ceilingsMb has an invalid model pattern: ${pattern}`);
      if (typeof mb !== "number" || !Number.isFinite(mb) || mb <= 0 || mb > IMAGE_BUDGET_MAX_CEILING_MB) {
        validationError(`imageBudget.ceilingsMb.${pattern} must be a number of MB above 0 and at most ${IMAGE_BUDGET_MAX_CEILING_MB}`);
      }
      ceilings[pattern] = mb;
    }
    result.ceilingsMb = ceilings;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function normalizeDeployGuards(value: unknown): DeployGuardSettings | undefined {
  try {
    return parseDeployGuardSettings(value);
  } catch (error) {
    validationError(error instanceof Error ? error.message : String(error));
  }
}

function normalizeChatMicSettings(value: unknown): ChatMicSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("chatMic must be an object");
  const { speechModel, keepHeldRecordings } = value;
  const normalized: ChatMicSettings = {};
  if (speechModel !== undefined) {
    if (!SPEECH_MODEL_IDS.includes(speechModel as SpeechModelId)) validationError(`chatMic.speechModel must be one of: ${SPEECH_MODEL_IDS.join(", ")}`);
    normalized.speechModel = speechModel as SpeechModelId;
  }
  if (keepHeldRecordings !== undefined) {
    if (typeof keepHeldRecordings !== "boolean") validationError("chatMic.keepHeldRecordings must be true or false");
    if (keepHeldRecordings) normalized.keepHeldRecordings = true;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeHelmSettings(value: unknown): HelmSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("helm must be an object");
  const { voice, speed, patience, bargeIn, announce, echoSafe, transport } = value;
  let extra: Partial<UnifiedHelmSettings>;
  try {
    extra = validateHelmSettingsPatch(Object.fromEntries(Object.entries({ voice, speed, patience, bargeIn, announce, echoSafe, transport })
      .filter(([, item]) => item !== undefined)));
  } catch (error) {
    validationError(error instanceof Error ? error.message : String(error));
  }
  const rawGlossary = value.glossary;
  if (rawGlossary !== undefined && rawGlossary !== null
    && (typeof rawGlossary !== "string" || rawGlossary.length > HELM_GLOSSARY_MAX_LENGTH)) {
    validationError(`helm.glossary must be text of at most ${HELM_GLOSSARY_MAX_LENGTH} characters`);
  }
  const glossary = typeof rawGlossary === "string" ? rawGlossary.trim() || undefined : undefined;
  // Settings saved before these were retired kept the efforts at the top level.
  const legacySource = isRecord(value.legacy) ? value.legacy : {
    ...(value.typedReasoningEffort !== undefined ? { typedReasoningEffort: value.typedReasoningEffort } : {}),
    ...(value.spokenReasoningEffort !== undefined ? { spokenReasoningEffort: value.spokenReasoningEffort } : {}),
  };
  const legacy: HelmLegacySettings = {};
  for (const key of ["model", "typedReasoningEffort", "spokenReasoningEffort"] as const) {
    const raw = legacySource[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string" || raw.length > (key === "model" ? 200 : 32)) validationError(`helm.legacy.${key} must be text`);
    legacy[key] = raw.trim();
  }
  const hasLegacy = Object.keys(legacy).length > 0;
  if (!glossary && !hasLegacy && !Object.keys(extra).length) return undefined;
  return {
    ...extra,
    ...(glossary ? { glossary } : {}),
    ...(hasLegacy ? { legacy } : {}),
  };
}

function normalizeModelFamilyDefault(
  value: unknown,
  family: ModelFamily,
): ModelFamilyDefault | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError(`familyDefaults.${family} must be an object`);
  const raw = value;

  if (raw.model !== undefined && raw.model !== null && typeof raw.model !== "string") {
    validationError(`familyDefaults.${family}.model must be a string`);
  }
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!model) return undefined;

  if (
    raw.reasoningEffort !== undefined
    && raw.reasoningEffort !== null
    && typeof raw.reasoningEffort !== "string"
  ) {
    validationError(`familyDefaults.${family}.reasoningEffort must be a string`);
  }
  const reasoningEffort = typeof raw.reasoningEffort === "string"
    ? raw.reasoningEffort.trim()
    : "";

  const contextTier = raw.contextTier;
  if (
    contextTier !== undefined
    && contextTier !== null
    && contextTier !== ""
    && !isCopilotContextTier(contextTier)
  ) {
    validationError(`familyDefaults.${family}.contextTier must be default or long_context`);
  }

  return {
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(isCopilotContextTier(contextTier) ? { contextTier } : {}),
  };
}

function normalizeModelFamilyDefaults(value: unknown): ModelFamilyDefaults | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("familyDefaults must be an object");
  const normalized: ModelFamilyDefaults = {};
  for (const [family, entry] of Object.entries(value)) {
    if (!isModelFamily(family)) {
      validationError(`familyDefaults key "${family}" is not a known model family`);
    }
    const normalizedEntry = normalizeModelFamilyDefault(entry, family);
    if (normalizedEntry) normalized[family] = normalizedEntry;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeModelPreset(
  value: unknown,
  slot: ModelPresetSlot,
): ModelPreset | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError(`modelPresets.${slot} must be an object`);
  const raw = value;

  if (raw.model !== undefined && raw.model !== null && typeof raw.model !== "string") {
    validationError(`modelPresets.${slot}.model must be a string`);
  }
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!model) return undefined;

  if (
    raw.reasoningEffort !== undefined
    && raw.reasoningEffort !== null
    && typeof raw.reasoningEffort !== "string"
  ) {
    validationError(`modelPresets.${slot}.reasoningEffort must be a string`);
  }
  const reasoningEffort = typeof raw.reasoningEffort === "string"
    ? raw.reasoningEffort.trim()
    : "";
  const contextTier = raw.contextTier;
  if (
    contextTier !== undefined
    && contextTier !== null
    && contextTier !== ""
    && !isCopilotContextTier(contextTier)
  ) {
    validationError(`modelPresets.${slot}.contextTier must be default or long_context`);
  }

  return {
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(isCopilotContextTier(contextTier) ? { contextTier } : {}),
  };
}

function normalizeModelPresets(value: unknown): ModelPresets | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("modelPresets must be an object");
  const normalized: ModelPresets = {};
  for (const [slot, entry] of Object.entries(value)) {
    if (!isModelPresetSlot(slot)) {
      validationError(`modelPresets key "${slot}" is not a known preset slot`);
    }
    const normalizedEntry = normalizeModelPreset(entry, slot);
    if (normalizedEntry) normalized[slot] = normalizedEntry;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function migrateFamilyDefaults(familyDefaults: ModelFamilyDefaults | undefined): ModelPresets | undefined {
  if (!familyDefaults) return undefined;
  const presets: ModelPresets = {};
  for (const [family, value] of Object.entries(familyDefaults)) {
    if (value) presets[getModelPresetSlotForFamily(family as ModelFamily)] = value;
  }
  return Object.keys(presets).length > 0 ? presets : undefined;
}

function normalizeModelRoleChoice(value: unknown, path: string): ModelRoleChoice | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError(`${path} must be an object`);
  const hasTier = "tier" in value && value.tier !== undefined;
  const hasFamily = "family" in value && value.family !== undefined;
  const hasModel = "model" in value && value.model !== undefined;
  if (hasFamily && (hasTier || hasModel)) {
    validationError(`${path} cannot combine family with tier or model`);
  }
  if (hasFamily) {
    if (typeof value.family !== "string") validationError(`${path}.family must be a model family name`);
    const family = value.family.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(family)) {
      validationError(`${path}.family must be a valid model family name`);
    }
    return { family };
  }
  if ("tier" in value) {
    if (!isModelPresetSlot(value.tier)) validationError(`${path}.tier must be preset1, preset2 or preset3`);
    return { tier: value.tier };
  }
  if (typeof value.model !== "string" || !value.model.trim() || value.model.length > 200) {
    validationError(`${path} needs a tier, family, or model`);
  }
  if (value.reasoningEffort !== undefined && value.reasoningEffort !== null
    && (typeof value.reasoningEffort !== "string" || value.reasoningEffort.length > 32)) {
    validationError(`${path}.reasoningEffort must be a reasoning effort name`);
  }
  const effort = typeof value.reasoningEffort === "string" ? value.reasoningEffort.trim() : "";
  const contextTier = value.contextTier;
  if (contextTier !== undefined && contextTier !== null && contextTier !== "" && !isCopilotContextTier(contextTier)) {
    validationError(`${path}.contextTier must be default or long_context`);
  }
  return {
    model: value.model.trim(),
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(isCopilotContextTier(contextTier) ? { contextTier } : {}),
  };
}

function normalizeModelRoles(value: unknown): ModelRoles | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("modelRoles must be an object");
  const roles: ModelRoles = {};
  let legacyVisual: ModelRoleChoice | undefined;
  for (const [role, choice] of Object.entries(value)) {
    // Migrate saved visualReview settings to the broadened visual role.
    if (role === "visualReview") {
      legacyVisual = normalizeModelRoleChoice(choice, "modelRoles.visualReview");
      continue;
    }
    if (!isModelRole(role)) validationError(`modelRoles key "${role}" is not a known role`);
    const normalized = normalizeModelRoleChoice(choice, `modelRoles.${role}`);
    // New chats and background checks keep a custom model in their older fields.
    if (normalized && !isTierChoice(normalized) && (role === "chat" || role === "background")) {
      validationError(`modelRoles.${role} takes a tier; its own model is set with the matching setting`);
    }
    if (normalized) roles[role] = normalized;
  }
  if (legacyVisual && !("visual" in value)) roles.visual = legacyVisual;
  return roles;
}

function sameChoice(a: { model?: string; reasoningEffort?: string; contextTier?: string } | undefined, b: { model?: string; reasoningEffort?: string; contextTier?: string } | undefined): boolean {
  return !!a?.model && !!b?.model && a.model === b.model
    && (a.reasoningEffort ?? "") === (b.reasoningEffort ?? "")
    && (a.contextTier ?? "default") === (b.contextTier ?? "default");
}

// Sync roles and legacy fields: legacy edit makes role custom; tier writes legacy; infer if exact.
function reconcileModelRoles(base: AppSettings, normalized: AppSettings, value: Record<string, unknown>): void {
  const baseRoles = base === DEFAULT_SETTINGS ? undefined : base.modelRoles;
  // A role counts as set by this write only when the write changes it.
  const roleTouched = (role: keyof ModelRoles) => "modelRoles" in value
    && JSON.stringify(normalized.modelRoles?.[role]) !== JSON.stringify(baseRoles?.[role]);
  const presets = normalized.modelPresets ?? {};
  if (!normalized.modelRoles) {
    const inferred: ModelRoles = {};
    const slots = Object.keys(presets) as ModelPresetSlot[];
    const chatSlot = slots.find((slot) => sameChoice(presets[slot], normalized));
    if (chatSlot) inferred.chat = { tier: chatSlot };
    const backgroundSlot = slots.find((slot) => sameChoice(presets[slot], normalized.deferWorker));
    if (backgroundSlot) inferred.background = { tier: backgroundSlot };
    // Nothing to infer leaves no map, so settings rows stay as they were until a role is chosen.
    if (Object.keys(inferred).length) normalized.modelRoles = inferred;
    return;
  }
  const roles = { ...normalized.modelRoles };
  const triple = (entry: { model?: string; reasoningEffort?: string; contextTier?: string } | undefined) =>
    `${entry?.model ?? ""}|${entry?.reasoningEffort ?? ""}|${entry?.contextTier ?? ""}`;
  // Only a real change counts: clients that send unchanged values back leave the role alone.
  const fieldChanged = {
    chat: base !== DEFAULT_SETTINGS && ("model" in value || "reasoningEffort" in value || "contextTier" in value)
      && triple(normalized) !== triple(base),
    background: base !== DEFAULT_SETTINGS && "deferWorker" in value && triple(normalized.deferWorker) !== triple(base.deferWorker),
  };
  for (const role of ["chat", "background"] as const) {
    if (fieldChanged[role] && !roleTouched(role)) delete roles[role];
  }
  // A role on a tier with no model falls back to its older field, or to Automatic.
  for (const role of Object.keys(roles) as Array<keyof ModelRoles>) {
    const choice = roles[role];
    if (isTierChoice(choice) && !presets[choice.tier]?.model) delete roles[role];
  }
  normalized.modelRoles = roles;
  const tierOf = (role: "chat" | "background") => {
    const choice = roles[role];
    return isTierChoice(choice) ? presets[choice.tier] : undefined;
  };
  const chat = tierOf("chat");
  if (chat) {
    normalized.model = chat.model;
    if (chat.reasoningEffort) normalized.reasoningEffort = chat.reasoningEffort; else delete normalized.reasoningEffort;
    if (chat.contextTier) normalized.contextTier = chat.contextTier; else delete normalized.contextTier;
  }
  const background = tierOf("background");
  if (background) normalized.deferWorker = { ...background };
}

function normalizeModelAbTest(value: unknown): ModelAbTestSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("modelAbTest must be an object");
  if (typeof value.enabled !== "boolean") validationError("modelAbTest.enabled must be a boolean");
  // Arms saved as bare tiers belong to the old random test; running both arms needs a new yes.
  const legacy = isModelPresetSlot(value.a) || isModelPresetSlot(value.b);
  const arm = (raw: unknown, name: "a" | "b"): ModelAbTestArmChoice => {
    const choice = isModelPresetSlot(raw) ? { tier: raw } : normalizeModelRoleChoice(raw, `modelAbTest.${name}`);
    if (!choice) validationError(`modelAbTest.${name} needs a tier or a model`);
    if (isFamilyChoice(choice)) validationError(`modelAbTest.${name} takes a tier or a model, not a family`);
    return choice;
  };
  const a = arm(value.a, "a");
  const b = arm(value.b, "b");
  if (JSON.stringify(a) === JSON.stringify(b)) validationError("modelAbTest.a and modelAbTest.b must be different");
  const startedAt = typeof value.startedAt === "string" && Number.isFinite(Date.parse(value.startedAt))
    ? new Date(Date.parse(value.startedAt)).toISOString()
    : undefined;
  const judges = normalizeJudgePins(value.judges);
  return {
    enabled: value.enabled && !legacy, a, b,
    ...(startedAt && !legacy ? { startedAt } : {}),
    ...(judges.length > 0 ? { judges } : {}),
  };
}

function normalizeBestModels(value: unknown): BestModels {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) validationError("bestModels must be an object");
  const best: BestModels = {};
  for (const [maker, raw] of Object.entries(value)) {
    const choice = normalizeModelRoleChoice(raw, `bestModels.${maker}`);
    if (!choice) continue;
    if (isTierChoice(choice) || isFamilyChoice(choice)) {
      validationError(`bestModels.${maker} takes a model, not a ${isTierChoice(choice) ? "tier" : "family"}`);
    }
    if (modelMaker(choice.model) !== maker) validationError(`bestModels.${maker} must be a model of that maker`);
    best[maker] = choice;
  }
  return best;
}

function normalizeJudgePins(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) {
    validationError("modelAbTest.judges must be a list of model ids");
  }
  const ids = [...new Set((value as string[]).map((id) => id.trim()).filter(Boolean))];
  if (ids.length > MODEL_COMPARISON_JUDGE_COUNT) validationError(`modelAbTest.judges takes at most ${MODEL_COMPARISON_JUDGE_COUNT} models`);
  return ids;
}

function armSetupKey(settings: AppSettings, choice: ModelAbTestArmChoice): string {
  const target = isTierChoice(choice) ? settings.modelPresets?.[choice.tier] : choice;
  return target?.model ? `${target.model}|${target.reasoningEffort ?? ""}|${target.contextTier ?? "default"}` : "";
}

/** Server owns startedAt: an arm's model changing starts a new test; one with none ends it. */
function reconcileModelAbTest(base: AppSettings, normalized: AppSettings, value: Record<string, unknown>): void {
  const next = normalized.modelAbTest;
  // Reading the stored row: keep it as saved.
  if (!next || base === DEFAULT_SETTINGS) return;
  const previous = base.modelAbTest;
  const armsMoved = JSON.stringify(previous?.a) !== JSON.stringify(next.a) || JSON.stringify(previous?.b) !== JSON.stringify(next.b);
  let enabled = next.enabled;
  const aKey = armSetupKey(normalized, next.a);
  const bKey = armSetupKey(normalized, next.b);
  const asked = "modelAbTest" in value && (!previous?.enabled || armsMoved);
  if (enabled && (!aKey || !bKey)) {
    const empty = [next.a, next.b].find((choice) => !armSetupKey(normalized, choice));
    if (asked) {
      validationError(empty && isTierChoice(empty) ? `The ${getModelPresetSlotLabel(empty.tier)} tier has no model yet` : "Both arms need a model");
    }
    enabled = false;
  }
  if (enabled && aKey === bKey) {
    if (asked) validationError("A and B run the same model and effort");
    enabled = false;
  }
  const restart = enabled && (
    !previous?.enabled || !previous.startedAt || armsMoved
    || armSetupKey(base, next.a) !== aKey
    || armSetupKey(base, next.b) !== bKey
  );
  const startedAt = restart ? new Date().toISOString() : previous?.startedAt;
  normalized.modelAbTest = {
    enabled, a: next.a, b: next.b,
    ...(startedAt ? { startedAt } : {}),
    ...(next.judges?.length ? { judges: next.judges } : {}),
  };
}

// An Automatic Helm role with a legacy `helm.model` becomes a custom role with that model.
function migrateHelmModel(normalized: AppSettings, value: Record<string, unknown>): void {
  const helm = isRecord(value.helm) ? value.helm : undefined;
  const model = typeof helm?.model === "string" ? helm.model.trim() : "";
  if (!model || normalized.modelRoles?.helm) return;
  const effort = typeof helm?.typedReasoningEffort === "string" ? helm.typedReasoningEffort.trim() : "";
  normalized.modelRoles = { ...normalized.modelRoles, helm: { model, ...(effort ? { reasoningEffort: effort } : {}) } };
}

function normalizeContextTier(value: unknown): CopilotContextTier | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (!isCopilotContextTier(value)) validationError("contextTier must be default or long_context");
  return value;
}

function normalizeLastModelFamily(value: unknown): ModelFamily | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (!isModelFamily(value)) validationError("lastModelFamily must be gpt, claude, or other");
  return value;
}

function normalizeLastModelPreset(value: unknown): ModelPresetSlot | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (!isModelPresetSlot(value)) validationError("lastModelPreset must be preset1, preset2, or preset3");
  return value;
}

function normalizeResponseStyle(value: unknown): ResponseStyleSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("responseStyle must be an object");
  for (const key of Object.keys(value)) {
    if (key !== "detail" && key !== "guidance") validationError(`responseStyle key "${key}" is not supported`);
  }
  const detail = value.detail === undefined ? "adaptive" : value.detail;
  if (!isResponseDetail(detail)) validationError("responseStyle.detail must be adaptive, concise, or detailed");
  const guidance = value.guidance === undefined ? DEFAULT_RESPONSE_STYLE_GUIDANCE : value.guidance;
  if (typeof guidance !== "string") validationError("responseStyle.guidance must be a string");
  const trimmed = guidance.trim();
  if (trimmed.length > MAX_RESPONSE_STYLE_GUIDANCE_LENGTH) {
    validationError(`responseStyle.guidance must be at most ${MAX_RESPONSE_STYLE_GUIDANCE_LENGTH} characters`);
  }
  return resolveResponseStyle({ detail, guidance: trimmed });
}

function normalizeContextHygieneSettings(value: unknown): ContextHygieneSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) validationError("contextHygiene must be an object");
  const normalized: ContextHygieneSettings = {};
  for (const [key, setting] of Object.entries(value)) {
    if (key === "autoCompactAtPhaseBoundaries" || key === "autoCompactOnColdWake") {
      if (typeof setting !== "boolean") validationError(`contextHygiene.${key} must be a boolean`);
      normalized[key] = setting;
    } else if (key === "minTokens") {
      if (typeof setting !== "number" || !Number.isInteger(setting)
        || setting < SMART_COMPACT_MIN_ALLOWED_TOKENS || setting > SMART_COMPACT_MAX_ALLOWED_TOKENS) {
        validationError(`contextHygiene.minTokens must be an integer from ${SMART_COMPACT_MIN_ALLOWED_TOKENS} to ${SMART_COMPACT_MAX_ALLOWED_TOKENS}`);
      }
      normalized.minTokens = setting;
    } else {
      validationError(`contextHygiene key "${key}" is not supported`);
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeSkillPacks(value: unknown): SkillPackConfig[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) validationError("skillPacks must be a list");
  if (value.length > MAX_SKILL_PACKS) validationError(`skillPacks can hold at most ${MAX_SKILL_PACKS} packs`);
  const seen = new Set<string>();
  const packs = value.map((entry, index): SkillPackConfig => {
    const at = `skillPacks[${index}]`;
    if (!isRecord(entry)) validationError(`${at} must be an object`);
    if (!isValidSkillPackId(entry.id)) validationError(`${at}.id must be lower-case letters, digits and hyphens`);
    if (seen.has(entry.id)) validationError(`${at}.id "${entry.id}" is used twice`);
    seen.add(entry.id);
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name || name.length > 80) validationError(`${at}.name must be 1 to 80 characters`);
    const source = entry.source;
    if (!isRecord(source)) validationError(`${at}.source must be an object`);
    let normalizedSource: SkillPackSource;
    if (source.kind === "git") {
      const url = typeof source.url === "string" ? source.url.trim() : "";
      if (!isAcceptableGitUrl(url)) validationError(`${at}.source.url must be an https, ssh or file git URL`);
      const ref = typeof source.ref === "string" ? source.ref.trim() : "";
      if (ref && !isAcceptableGitRef(ref)) validationError(`${at}.source.ref is not a valid branch or tag name`);
      normalizedSource = { kind: "git", url, ...(ref ? { ref } : {}) };
    } else if (source.kind === "folder") {
      const path = typeof source.path === "string" ? source.path.trim() : "";
      if (!path || !isAbsolute(path)) validationError(`${at}.source.path must be an absolute folder path`);
      normalizedSource = { kind: "folder", path };
    } else {
      validationError(`${at}.source.kind must be git or folder`);
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") validationError(`${at}.enabled must be true or false`);
    let tags: string[] | undefined;
    if (entry.tags !== undefined && entry.tags !== null) {
      if (!Array.isArray(entry.tags) || entry.tags.some((tag) => typeof tag !== "string")) {
        validationError(`${at}.tags must be a list of tag names`);
      }
      tags = [...new Set((entry.tags as string[]).map((tag) => tag.trim()).filter(Boolean))].slice(0, 20);
    }
    return {
      id: entry.id,
      name,
      source: normalizedSource,
      ...(entry.enabled === false ? { enabled: false } : {}),
      ...(tags?.length ? { tags } : {}),
    };
  });
  return packs.length > 0 ? packs : undefined;
}

function normalizeAppSettings(base: AppSettings, value: unknown): AppSettings {
  if (!isRecord(value)) validationError("settings must be an object");
  const normalized = structuredClone(base);
  if ("providers" in value) normalized.providers = normalizeProviders(value.providers);
  if ("favicon" in value) normalized.favicon = normalizeOptionalString(value.favicon, "favicon");
  if ("theme" in value) normalized.theme = normalizeTheme(value.theme);
  if ("motion" in value) normalized.motion = normalizeMotion(value.motion);
  if ("helmBriefMode" in value) {
    const mode = value.helmBriefMode;
    if (mode == null || mode === "auto") delete normalized.helmBriefMode;
    else if (mode === "collapsed" || mode === "expanded") normalized.helmBriefMode = mode;
    else validationError("helmBriefMode must be auto, collapsed, or expanded");
  }
  if ("identity" in value) normalized.identity = normalizeOptionalString(value.identity, "identity");
  if ("userName" in value) normalized.userName = normalizeUserName(value.userName);
  if ("customInstructions" in value) {
    normalized.customInstructions = normalizeOptionalString(value.customInstructions, "customInstructions");
  }
  if ("responseStyle" in value) normalized.responseStyle = normalizeResponseStyle(value.responseStyle);
  if ("skillPacks" in value) normalized.skillPacks = normalizeSkillPacks(value.skillPacks);
  if ("model" in value) {
    normalized.model = normalizeOptionalString(value.model, "model", { trim: true, emptyAsUndefined: true });
  }
  if ("reasoningEffort" in value) {
    normalized.reasoningEffort = normalizeOptionalString(
      value.reasoningEffort,
      "reasoningEffort",
      { trim: true, emptyAsUndefined: true },
    );
  }
  if ("contextTier" in value) normalized.contextTier = normalizeContextTier(value.contextTier);
  if ("modelPresets" in value) {
    normalized.modelPresets = normalizeModelPresets(value.modelPresets);
  } else if ("familyDefaults" in value) {
    normalized.modelPresets = migrateFamilyDefaults(normalizeModelFamilyDefaults(value.familyDefaults));
  }
  if ("lastModelPreset" in value) {
    normalized.lastModelPreset = normalizeLastModelPreset(value.lastModelPreset);
  } else if ("lastModelFamily" in value) {
    const family = normalizeLastModelFamily(value.lastModelFamily);
    normalized.lastModelPreset = family ? getModelPresetSlotForFamily(family) : undefined;
  }
  delete normalized.familyDefaults;
  delete normalized.lastModelFamily;
  if ("browser" in value) normalized.browser = normalizeBrowserSettings(value.browser);
  if ("deferWorker" in value) {
    normalized.deferWorker = normalizeDeferWorkerSettings(value.deferWorker);
  }
  if ("computerUse" in value) normalized.computerUse = normalizeComputerUseSettings(value.computerUse);
  if ("imageGeneration" in value) {
    normalized.imageGeneration = normalizeImageGenerationSettings(value.imageGeneration);
  }
  if ("contextHygiene" in value) normalized.contextHygiene = normalizeContextHygieneSettings(value.contextHygiene);
  if ("helm" in value) normalized.helm = normalizeHelmSettings(value.helm);
  if ("chatMic" in value) normalized.chatMic = normalizeChatMicSettings(value.chatMic);
  if ("imageBudget" in value) normalized.imageBudget = normalizeImageBudgetSettings(value.imageBudget);
  if ("deployGuards" in value) normalized.deployGuards = normalizeDeployGuards(value.deployGuards);
  // A write sends the whole role map; a missing role is Automatic.
  if ("modelRoles" in value) normalized.modelRoles = normalizeModelRoles(value.modelRoles) ?? {};
  if ("modelAbTest" in value) normalized.modelAbTest = normalizeModelAbTest(value.modelAbTest);
  // A write sends the whole map; a missing maker uses its default.
  if ("bestModels" in value) normalized.bestModels = normalizeBestModels(value.bestModels);
  reconcileModelRoles(base, normalized, value);
  migrateHelmModel(normalized, value);
  reconcileModelAbTest(base, normalized, value);
  return normalized;
}

// ── Factory ───────────────────────────────────────────────────────

export function createSettingsStore(db: DatabaseSync) {
  const mcpServerStore = createMcpServerStore(db);

  function getDefaultMcpServers(): Record<string, McpServerConfig> {
    return mcpServerStore.resolveMcpServers();
  }

  function persistSettings(settings: AppSettings): void {
    const { mcpServers: _mcpServers, ...persistable } = settings;
    const serialized = JSON.stringify(persistable);
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = ?",
    ).run(serialized, serialized);
  }

  function getSettings(): AppSettings {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value?: unknown } | undefined;
    if (!row) return { ...structuredClone(DEFAULT_SETTINGS), mcpServers: getDefaultMcpServers() };
    let persisted: AppSettings;
    try {
      if (typeof row.value !== "string") validationError("settings value must be JSON text");
      persisted = normalizeAppSettings(DEFAULT_SETTINGS, JSON.parse(row.value) as unknown);
    } catch (error) {
      throw new SettingsReadError(error instanceof Error ? error.message : String(error));
    }
    return { ...persisted, mcpServers: getDefaultMcpServers() };
  }

  function prepareSettingsUpdate(updates: AppSettingsUpdates): PreparedSettingsUpdate {
    if (isRecord(updates) && "focusNotifications" in updates) {
      validationError("Focus delivery policy is retired. Native session notification subscriptions remain available.");
    }
    if (isRecord(updates) && "experimental" in updates) {
      validationError("Experimental settings were removed; drop experimental from the request.");
    }
    if (isRecord(updates) && isRecord(updates.imageBudget) && "enabled" in updates.imageBudget) {
      validationError("imageBudget.enabled was removed; image budgeting is always on, so drop it.");
    }
    const current = getSettings();
    return { current, next: normalizeAppSettings(current, updates) };
  }

  function commitPreparedSettingsUpdate(prepared: PreparedSettingsUpdate): AppSettings {
    persistSettings(prepared.next);
    return prepared.next;
  }

  function updateSettings(updates: AppSettingsUpdates): AppSettings {
    return commitPreparedSettingsUpdate(prepareSettingsUpdate(updates));
  }

  /** Get MCP servers config for session creation/resume */
  function getMcpServers(): Record<string, McpServerConfig> {
    return getDefaultMcpServers();
  }

  function getMcpServerStore() {
    return mcpServerStore;
  }

  return {
    getSettings,
    prepareSettingsUpdate,
    commitPreparedSettingsUpdate,
    updateSettings,
    getMcpServers,
    getMcpServerStore,
  };
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;
