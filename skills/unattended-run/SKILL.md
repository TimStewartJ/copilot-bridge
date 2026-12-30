---
name: unattended-run
description: "Playbook: work toward a pass/fail goal over many iterations while the user is away, with a decision trail and a cross-model review at the end. Use when asked to keep going until, run overnight, work on this while I am away, iterate until it passes, grind on this, or run autonomously or unattended."
metadata:
  bridge-kind: playbook
  bridge-family: meta
  bridge-label: Unattended run
  bridge-evidence: reviewed
---

# Unattended run

You own a bounded run toward one pass/fail condition, every decision along the way, and an honest report at the end.

## Steps

1. Set the exit condition as the task doneWhen: a pass/fail check. A duration or iteration count is a budget that stops the run, not a finish condition.
2. Write into the task instructions the budget, any approvals the user gave for this run, and when you stop: the condition is impossible, the budget runs out, or only gated work is left. If the user is still present, confirm these with ask_user first.
3. For code, work in a separate worktree and branch, never the user's checkout or a default branch.
4. Run the check once by hand, confirm it fails or passes for the right reason, and record the starting point with task_history_add. When the condition is a number, measure its spread and count only changes that move it further than that (principles skill: Explain the number).
5. Each iteration: use the evidence to choose the smallest change you expect to work, and say what it should do. Verify it against the condition, keep it if it helps and discard it if not. Add one task_history_add row with the decision, why, the evidence and the result.
   - When the result is not what you expected, or progress stalls, go back to the evidence and test the assumption behind the last change before making another (principles skill: Attack the premise).
   - When the same kind of edit repeats, script it (principles skill: Build the lever).
6. Never relax the condition: do not edit the tests, thresholds or doneWhen to make the run pass.
7. Schedule wakes with one recurring trigger that messages this chat (`then: "message"`) and ends within the budget. For an external wait, give it a `check` command so it wakes only when the output changes, for example `check: { command: ["gh", "run", "view", "4567", "--json", "status,conclusion"] }`.
8. Decide open questions yourself and record them. Use ask_user only when a gated action is needed, and continue with work that does not depend on the answer.
9. When the run stops, check the exit condition once more on the real system, then run the `review-unattended` helper and follow its output rules.

## Ask first

Changing the exit condition, or anything the user has not approved for this run that needs approval, even if the run stalls.

## Done means

The exit condition passed on the real system, or the run stopped with the reason recorded, and an independent reviewer checked the trail. Record `reviewed` for the review and `measured` or `tested` for the final check, with result "fail" when the condition did not pass.

## Reply

Whether the exit condition passed, the starting and final measurements, unresolved review findings, and what waits on the user. Point to task history instead of replaying every iteration.
