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
2. Give each owner an independent brief. State the result and check in a few sentences; cut detail rather than moving it into a file. Avoid two owners editing the same files. Without a run, keep this a proposal.
3. When the user asks, `task_outcomes start` with their full goal and a pass/fail `done` condition, then `assign` briefs. Add no scope beyond the goal. Bridge sends each when its owner is free. Questions can reach you before the worker finishes. End your turn when nothing needs you.
4. Check each submitted report before you `accept` it. Workers grade their own work: before accepting anything that matters, assign a check with `verifies`. It runs in a fresh chat that knows nothing of the work, so tell it what must hold and how to observe it, never what was built or claimed. A disagreeing checker wins until you resolve it. Assign again with corrections otherwise. Reassign blocked briefs with the answer in `next`. Reassign or withdraw returned briefs; choose another `ownerId` if the chat is unavailable. A turn running 45+ minutes comes back flagged: check it with `read_session`, and reassign or withdraw it to stop the turn. Check the pieces together against the done condition.

## Final report

Continue until the goal is proven or only real blockers remain. Then `task_outcomes conclude` (complete only when every brief is accepted, otherwise gap) and reply in the coordinator chat with the result, proof and gaps. Outside a run, report with `verify_complete` using `reviewed` evidence and list unchecked requirements in `unverified`. A reviewed plan is not proof of execution.
