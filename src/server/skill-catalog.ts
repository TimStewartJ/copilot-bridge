// Cached skill catalog; synchronous session setup reads the last background scan.

import { scanSkills, type SkillSummary } from "./skills-registry.js";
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
  onRefreshed?(skills: readonly SkillSummary[]): void;
}

export function createSkillCatalog(options: SkillCatalogOptions) {
  let snapshot: SkillSummary[] = [];
  let scannedAt: string | undefined;
  let inflight: Promise<SkillSummary[]> | undefined;
  let rerun = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function scan(): Promise<SkillSummary[]> {
    snapshot = await scanSkills({
      copilotHome: options.getCopilotHome(),
      ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
    });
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

  function current(): readonly SkillSummary[] {
    return snapshot;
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
  "Delegate to the most specific agent_type that fits, custom agents first. Use general-purpose only when none fits, because it runs on this chat's own model. Leave model unset, unless the user asks for a model or draw_reviewers returns one.",
  "For one opinion on your own work, launch rubber-duck without overrides; the Bridge picks a reviewer from another model family when it can. Without that agent, for a panel, or for work by another author, call draw_reviewers once and pass each returned task's model, reasoning_effort and context_tier exactly.",
  "Afterwards check read_session(agentModels: true) and report missing, unknown or duplicate reviewers.",
  "</model_roles>",
].join("\n");

/** Static across Settings and catalog updates so systemMessage.content stays cache-stable. */
export function formatModelRolesBlock(): string {
  return MODEL_ROLES_GUIDANCE;
}
