---
name: coordination
description: "Playbook: coordinate independent deliverables and review how they fit together against one goal. Use for team planning, handoffs and final review."
metadata:
  bridge-kind: playbook
  bridge-family: meta
  bridge-label: Coordination
---

# Coordination

Selecting this playbook grants no role or permission. Only the task's coordinator runs a team. If you own a brief, do that brief and prove it with `verify_complete` and `outcome: {taskId, key}`.

## Steps

1. State the finish line, limits and how to check the whole result. Clarify what is missing. For a plan-only request, propose the split and stop.
2. Split the work into independent briefs with an owner, a required result and how it is checked. Avoid two owners editing the same files. Without a run, keep this a proposal.
3. When the user asks, `task_outcomes start` with their full goal, then `assign` briefs. Bridge sends each open brief when its owner is free and returns to you as work comes back. End your turn when nothing needs you.
4. Check each submitted report before you `accept` it; assign again with corrections otherwise. Answer a blocked brief by assigning it with the answer. Assign or withdraw returned briefs. Check how the pieces work together against the goal.

## Final report

Continue until the goal is proven or only real blockers remain. Then `task_outcomes conclude` (complete only when every brief is accepted, otherwise gap) and reply in the coordinator chat with the result, proof and gaps. Outside a run, report with `verify_complete` using `reviewed` evidence and list unchecked requirements in `unverified`. A reviewed plan is not proof of execution.
