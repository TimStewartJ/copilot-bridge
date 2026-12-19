export type CategoryId =
  | "general"
  | "assistant"
  | "models"
  | "helm"
  | "voice"
  | "connections"
  | "skills"
  | "tags"
  | "system";

export interface CategoryMeta {
  id: CategoryId;
  label: string;
  /** Categories in one nav group are listed together; a hairline separates the groups. */
  group: "you" | "connections" | "host";
}

export const SETTINGS_CATEGORIES: CategoryMeta[] = [
  { id: "general", label: "General", group: "you" },
  { id: "assistant", label: "Assistant", group: "you" },
  { id: "models", label: "Models", group: "you" },
  { id: "helm", label: "Helm", group: "you" },
  { id: "voice", label: "Voice", group: "you" },
  { id: "connections", label: "Connections", group: "connections" },
  { id: "skills", label: "Skills & playbooks", group: "connections" },
  { id: "tags", label: "Tags", group: "connections" },
  { id: "system", label: "System", group: "host" },
];

export const DEFAULT_CATEGORY: CategoryId = "general";

/** A section a link or a search result can open with `?group=<category>&section=<id>`. */
export interface SettingsSectionMeta {
  id: string;
  category: CategoryId;
  title: string;
  /** Row labels and other words someone might search for. */
  keywords: readonly string[];
}

export const SETTINGS_SECTIONS = [
  { id: "profile", category: "general", title: "Profile", keywords: ["your name", "name"] },
  { id: "appearance", category: "general", title: "Appearance", keywords: ["theme", "dark", "light", "motion", "app icon", "favicon"] },
  { id: "response-style", category: "assistant", title: "Response style", keywords: ["detail", "concise", "detailed", "adaptive", "style guidance", "tone"] },
  { id: "instructions", category: "assistant", title: "Instructions", keywords: ["identity", "custom instructions", "system prompt"] },
  { id: "image-generation", category: "assistant", title: "Image generation", keywords: ["images", "generate", "edit"] },
  { id: "computer-use", category: "assistant", title: "Computer use", keywords: ["desktop", "control apps", "cua"] },
  { id: "models", category: "models", title: "Models", keywords: ["tiers", "fast", "standard", "deep", "effort", "context", "what runs on which tier", "new chats", "helm brief", "home brief", "hands-free", "trigger workers", "helpers", "reviewers", "small jobs"] },
  { id: "models-move", category: "models", title: "Move chats", keywords: ["switch model", "change tier", "all existing chats", "bulk", "migrate", "archived"] },
  { id: "models-advanced", category: "models", title: "Advanced models", keywords: ["best model per family", "second opinions", "review panels", "rubber-duck", "compare models", "side by side", "a/b test", "judges", "refresh models", "model list"] },
  { id: "helm", category: "helm", title: "How Helm thinks", keywords: ["schedule", "times", "autonomy", "other bridges", "sources", "event watchers", "briefs", "mcp", "mcp servers"] },
  { id: "hands-free", category: "voice", title: "Hands-free", keywords: ["voice", "speaking speed", "patience", "interrupt", "announce", "echo-safe", "connection", "names to know"] },
  { id: "speech-engine", category: "voice", title: "Speech engine", keywords: ["microphone", "mic", "dictation", "speech model", "parakeet", "recordings"] },
  { id: "annex", category: "connections", title: "Annex devices", keywords: ["worker", "remote", "pair", "device"] },
  { id: "accounts", category: "connections", title: "Copilot accounts", keywords: ["account", "switch", "github", "quota"] },
  { id: "providers", category: "connections", title: "Providers", keywords: ["azure devops", "ado", "github", "linear"] },
  { id: "mcp-servers", category: "connections", title: "MCP servers", keywords: ["mcp", "tools", "server", "helm"] },
  { id: "browser-sign-in", category: "connections", title: "Browser sign-in", keywords: ["sign in to sites", "saved logins", "passwords", "cookies"] },
  { id: "skill-packs", category: "skills", title: "Skill packs", keywords: ["pack", "git", "folder"] },
  { id: "skills", category: "skills", title: "Skills", keywords: ["playbooks", "helpers", "skill"] },
  { id: "tags", category: "tags", title: "Tags", keywords: ["tag", "labels", "tag instructions"] },
  { id: "status", category: "system", title: "Status", keywords: ["activity", "capacity", "agent backend", "restart", "self-update", "idle session cache", "evict"] },
  { id: "power", category: "system", title: "Host power", keywords: ["hibernate", "sleep", "idle"] },
  { id: "jobs", category: "system", title: "Management jobs", keywords: ["jobs", "deploy", "preview", "self update"] },
  { id: "browser", category: "system", title: "Browser", keywords: ["browser runtime", "chrome", "live view", "public browser", "authenticated browser", "headed", "launch arguments"] },
  { id: "version", category: "system", title: "Version", keywords: ["commit", "source version", "release updates", "launcher log"] },
  { id: "developer", category: "system", title: "Developer", keywords: ["deploy guards", "blocked commit emails", "denylist"] },
] as const satisfies readonly SettingsSectionMeta[];

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

/** The DOM id of a section's heading block; plain `settings-*` ids already name single controls. */
export function settingsSectionAnchor(id: SettingsSectionId): string {
  return `settings-section-${id}`;
}

const SECTIONS_BY_ID = new Map<string, SettingsSectionMeta>(SETTINGS_SECTIONS.map((section) => [section.id, section]));

/** The section a `?section=` value names, when it belongs to the given category. */
export function normalizeSection(value: string | null | undefined, category: CategoryId): SettingsSectionId | undefined {
  const section = value ? SECTIONS_BY_ID.get(value) : undefined;
  return section && section.category === category ? (section.id as SettingsSectionId) : undefined;
}

/** Sections whose title or keywords contain every word of the query, title matches first. */
export function searchSettings(query: string): SettingsSectionMeta[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const scored: { section: SettingsSectionMeta; score: number }[] = [];
  for (const section of SETTINGS_SECTIONS) {
    const title = section.title.toLowerCase();
    const category = getCategoryMeta(section.category)?.label.toLowerCase() ?? "";
    const haystack = [title, category, ...section.keywords].join(" \u0000 ");
    if (!words.every((word) => haystack.includes(word))) continue;
    scored.push({ section, score: words.every((word) => title.includes(word)) ? 0 : 1 });
  }
  return scored.sort((a, b) => a.score - b.score).map((entry) => entry.section);
}

const VALID_CATEGORY_IDS = new Set<string>(SETTINGS_CATEGORIES.map((c) => c.id));

/** Normalizes an unknown/invalid group search param value to the default category. */
export function normalizeCategory(value: string | null | undefined): CategoryId {
  return value && VALID_CATEGORY_IDS.has(value) ? (value as CategoryId) : DEFAULT_CATEGORY;
}

/** Returns the CategoryMeta for a given id, or undefined if not found. */
export function getCategoryMeta(id: CategoryId): CategoryMeta | undefined {
  return SETTINGS_CATEGORIES.find((c) => c.id === id);
}
