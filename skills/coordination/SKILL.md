---
name: coordination
description: "Playbook: coordinate independent deliverables and review how they fit together against one goal. Use for team planning, handoffs and final review."
metadata:
  bridge-kind: playbook
  bridge-family: meta
  bridge-label: Coordination
---

# Coordination

Split a multi-part goal into independent deliverables, run parallel sub-agents (`task`) with non-overlapping ownership, and verify the integrated result before reporting done.

## Steps

1. State the finish line, scope limits, and how to verify the whole result. Clarify anything missing. For a plan-only request, propose the split and stop.
2. Partition the work into independent deliverables with non-overlapping file ownership. Give each sub-agent a short, self-contained brief naming its files, expected result, and local check. Avoid two sub-agents editing the same files.
3. Launch independent sub-agents in parallel with `task`. Keep each brief bounded; when multi-step work needs handoffs, have sub-agents write findings or decisions to files in the session folder for the next fresh agent. Do not add scope beyond the goal.
4. Review each sub-agent's actual diff and output yourself; never accept a summary unverified. Before accepting any material deliverable, run an independent fresh-context checker sub-agent (`task`) that knows nothing about the implementation: tell it only what must hold and how to observe it, never what was built or claimed.
5. Resolve any disagreement between a worker and its checker by inspecting the real code or running the failing check yourself, then re-dispatching targeted fixes and re-checking until the check passes. Dismiss finished or idle sub-agents with `agent_dismiss` once no follow-up is needed.
6. Verify the pieces together against the whole finish line (integration build, combined test run, or end-to-end check).

## Final report

Record the verified outcome with `verify_complete` using evidence from the real checks (including `reviewed` for independent checks and `tested` or `live` for integrated checks), and list any remaining gaps or unchecked requirements in `unverified`. For a plan-only request, report with `reviewed` evidence and note execution items in `unverified`.
