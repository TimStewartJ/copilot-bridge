// Cached skill catalog; synchronous session setup reads the last background scan.

import {
  resolveEffectiveSkills,
  scanSkillSources,
  type SkillPackRoot,
  type SkillSummary,
} from "./skills-registry.js";
import { SKILL_ROLES, SKILL_ROLE_DESCRIPTIONS } from "../shared/workflow-vocabulary.js";

export const SKILL_CATALOG_REFRESH_MS = 5 * 60_000;

/** Cold-start fallback kept in sync with bundled metadata by session-config-builder.test.ts. */
export const BUNDLED_PLAYBOOK_IDS = [
  "bug-fix", "buy-or-book", "coordination", "decide", "feature", "helm", "improve", "investigate",
  "measure", "pause", "pickup", "plan-project", "pr-to-merge-ready", "refactor", "research",
  "schedule-it", "sweep", "unattended-run", "watch", "write",
] as const;

export interface SkillCatalogOptions {
  getCopilotHome(): string;
  repoRoot?: string;
  /** Every enabled pack, whatever its tags: the catalog lists them all. */
  listPackRoots?(): readonly SkillPackRoot[];
  onRefreshed?(skills: readonly SkillSummary[]): void;
}

export function createSkillCatalog(options: SkillCatalogOptions) {
  let sources: SkillSummary[] = [];
  let snapshot: SkillSummary[] = [];
  let scannedAt: string | undefined;
  let inflight: Promise<SkillSummary[]> | undefined;
  let rerun = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function scan(): Promise<SkillSummary[]> {
    sources = await scanSkillSources({
      copilotHome: options.getCopilotHome(),
      ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
      packs: options.listPackRoots?.() ?? [],
    });
    snapshot = resolveEffectiveSkills(sources);
    scannedAt = new Date().toISOString();
    options.onRefreshed?.(snapshot);
    return snapshot;
  }

  /** Rescans now; calls during a scan share it, and one more scan follows to catch late changes. */
  function refresh(): Promise<SkillSummary[]> {
    if (inflight) {
      rerun = true;
      return inflight;
    }
    inflight = scan().finally(() => {
      inflight = undefined;
      if (rerun) {
        rerun = false;
        void refresh().catch(() => undefined);
      }
    });
    return inflight;
  }

  function start(intervalMs = SKILL_CATALOG_REFRESH_MS): void {
    void refresh().catch((error) => console.warn("[skills] Catalog scan failed:", error instanceof Error ? error.message : error));
    if (timer) return;
    timer = setInterval(() => {
      void refresh().catch((error) => console.warn("[skills] Catalog scan failed:", error instanceof Error ? error.message : error));
    }, intervalMs);
    timer.unref?.();
  }

  function stop(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  /** With pack IDs, resolve the skills a chat actually loads rather than the global list. */
  function current(activePackIds?: ReadonlySet<string>): readonly SkillSummary[] {
    return activePackIds ? resolveEffectiveSkills(sources, activePackIds) : snapshot;
  }

  function packSkillsDir(packId: string): string | undefined {
    return sources.find((skill) => skill.packId === packId)?.skillsDir;
  }

  function playbooks(): SkillSummary[] {
    return snapshot.filter((skill) => skill.kind === "playbook");
  }

  function findPlaybook(name: string | undefined): SkillSummary | undefined {
    if (!name) return undefined;
    return snapshot.find((skill) => skill.kind === "playbook" && skill.id === name);
  }

  return {
    refresh,
    start,
    stop,
    current,
    packSkillsDir,
    playbooks,
    findPlaybook,
    get scannedAt() { return scannedAt; },
  };
}

export type SkillCatalog = ReturnType<typeof createSkillCatalog>;

/** Which effective skills fill each playbook role or add steps. */
export function formatSkillRolesBlock(loaded: readonly SkillSummary[]): string | undefined {
  const roleLines: string[] = [];
  for (const role of SKILL_ROLES) {
    const fillers = loaded.filter((skill) => skill.roles.includes(role)).map((skill) => skill.id);
    roleLines.push(`- ${role} (${SKILL_ROLE_DESCRIPTIONS[role]}): ${fillers.length > 0 ? fillers.join(", ") : "none installed"}`);
  }
  const extensionLines = new Map<string, string[]>();
  for (const skill of loaded) {
    for (const playbook of skill.extends) {
      extensionLines.set(playbook, [...extensionLines.get(playbook) ?? [], skill.id]);
    }
  }
  const anyFilled = loaded.some((skill) => skill.roles.length > 0);
  if (!anyFilled && extensionLines.size === 0) {
    return `<skill_roles>
Playbooks name roles instead of services. No installed skill fills a role on this machine, so use the tools and CLIs available and say which you used.
</skill_roles>`;
  }
  return [
    "<skill_roles>",
    "Playbooks name roles instead of services. On this machine, load the skill that fills a role when a step needs it; with none, use the tools and CLIs available and say which you used.",
    ...roleLines,
    ...(extensionLines.size > 0
      ? [
          "Skills that add steps to a playbook (load them together with it and follow both):",
          ...[...extensionLines.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([playbook, ids]) => `- ${playbook}: ${ids.join(", ")}`),
        ]
      : []),
    "</skill_roles>",
  ].join("\n");
}

/** Static sub-agent routing policy; live role models live in tail <subagent_model_preferences>. */
export const MODEL_ROLES_GUIDANCE = [
  "<model_roles>",
  "Route delegated work by picking the matching agent_type in task (built-in or custom) rather than passing model; the runtime applies configured defaults from <subagent_model_preferences> automatically when present. Never pass an explicit model override unless the user explicitly asks for one or a panel draw returns one.",
  "For one second opinion on your own work, launch rubber-duck without overrides; Bridge inserts a random eligible cross-family pick when the author model is known and an eligible candidate exists (otherwise the runtime default runs), and the runtime shows those fields as overrides too.",
  "For a panel, another author or no rubber-duck, call draw_reviewers once (count: 1–4; authorModels: all observed author IDs if different). Never guess. Pass each returned task's model, reasoning_effort if present and context_tier exactly to an overridable role. Do not redraw; use write_agent for follow-ups.",
  "Check read_session(agentModels: true). Count only observedModel and reported vendors for those IDs. Flag shortfalls, unknowns, fallbacks and shared makers or vendors.",
  "</model_roles>",
].join("\n");

/** Static across Settings and catalog updates so systemMessage.content stays cache-stable. */
export function formatModelRolesBlock(): string {
  return MODEL_ROLES_GUIDANCE;
}
