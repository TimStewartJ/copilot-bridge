---
name: coordination
description: "Playbook: coordinate independent deliverables and review how they fit together against one goal. Use for team planning, handoffs and final review."
metadata:
  bridge-kind: playbook
  bridge-family: meta
  bridge-label: Coordination
---

# Coordination

You own several independent deliverables and how they fit together against one goal.

## Steps

1. State the finish line, the scope limits and how the whole result will be verified. For a plan-only request, propose the split and stop.
2. Split the work into independent deliverables with non-overlapping file ownership. Do small or tightly coupled parts yourself.
3. Launch the independent sub-agents in parallel with `task`. Give each a self-contained brief: its files, the expected result and its local check. When work passes from one agent to the next, have it write findings and decisions to a file in the session folder.
4. Review each sub-agent's diff and output yourself. For a deliverable where a mistake would be costly, have a fresh sub-agent check it, told only what must hold and how to observe it, never what was built or claimed.
5. Settle a disagreement between a worker and its checker by looking at the real code or running the check yourself, then send back a targeted fix.
6. Verify the pieces together against the whole finish line: an integration build, a combined test run or an end-to-end check.

## Done means

The integrated result was checked, not only its parts. Record `tested` or `live` for the integrated check, `reviewed` for independent checks, and list gaps in `unverified`. For a plan-only request, record `reviewed` and say nothing was built.

## Reply

What was delivered against the finish line, and any remaining gaps.
