---
name: pickup
description: "Playbook: resume earlier work by rebuilding its state from the trail it left, then continue with the right playbook. Use when asked to pick up, resume, continue, carry on, where were we, where did we leave off, take over from another chat, or finish what was started."
metadata:
  bridge-kind: playbook
  bridge-family: meta
  bridge-label: Pick up
---

# Pick up

You own rebuilding the state of earlier work accurately enough to continue it without redoing or losing anything.

## Steps

1. Read the trail: task_get_info, task_history_list, the earlier chat with read_session, and any pages the notes link. For code, inspect the branch and worktree: status, recent commits, uncommitted changes, stashes, and whether the branch is pushed.
2. Check what is still in flight: trigger_list, background commands, open pull requests and runs.
3. Reconstruct the goal, the accepted decisions, what is done and on what evidence, and what is pending or was in progress when it stopped.
4. Re-verify an inherited claim only where the outcome depends on it (tests passing before a merge, a branch being pushed, a price still holding). Do not redo work that has evidence.
5. Correct the task notes if they were missing or wrong.
6. Select the playbook that fits the remaining work and follow the steps that are not already done. When the user asked to resume, continue or finish, carry straight on instead of stopping at a summary.

## Ask first

Any irreversible or outward action the earlier work left waiting (a send, a merge, a purchase, a deploy). An approval given in an earlier chat does not carry over unless the task or standing instructions say it does.

## Done means

The state is rebuilt and the work has moved on under its own playbook. When the user only wanted the status, record `live` for the inherited claims you re-verified and list the ones you trusted in `unverified`.

## Reply

What is done and pending, any stale claim you corrected, and the next action.
