---
name: coordination
description: "Playbook: coordinate independent deliverables and review how they fit together against one goal. Use for team planning, handoffs and final review."
metadata:
  bridge-kind: playbook
  bridge-family: meta
  bridge-label: Coordination
---

# Coordination

Selecting this playbook grants no role or permission. Without an authorized team run, plan or review only; do not start or resume chats. If you own a brief, follow that brief and submit its required proof with `verify_complete.outcome`. Leave coordination to the lead.

## Steps

1. State the finish line, limits and how to check the whole result. Clarify what is missing. For a plan-only request, propose the split and stop.
2. Map independent deliverables to owners, dependencies and proof. Reuse current briefs in `task_outcomes`; specify the build or artifact, method and evidence kind. Without a team, keep this a proposal.
3. Only the designated coordinator may start a run, when the user asks: `task_outcomes start` with the full goal, scope and limits written out. There is no fixed worker, time or iteration cap. Keep the original scope and approvals. While the run is active, `dispatch` missing work or corrections in any of your turns and `continue` for another lead pass. Add workers only when authorized. End your turn when nothing needs you; Bridge returns as jobs finish. No extra reports or generic sends.
4. Inspect each required outcome's current revision and matching owner receipt before acceptance. Check how the pieces work together against the original goal. Missing, stale or mismatched proof is a gap, even if every turn finished.

## Final report

Continue safe work until the goal is proven or only real blockers remain. Give one result with proof, gaps and any decision needed. In a team run, use `task_outcomes conclude` and reply in the coordinator chat. For a standalone final `verify_complete` report, use `reviewed` with references for the outcomes and whole-goal check. List unchecked requirements in `unverified`. A reviewed plan is not proof of execution.
