---
name: pause
description: "Playbook: stop work at a safe point and leave everything needed to resume it on disk. Use when asked to pause, stop here, park this, put this on hold, wrap up for now, save state, pick this up later, or hand off."
metadata:
  bridge-kind: playbook
  bridge-family: meta
  bridge-label: Pause
---

# Pause

You own leaving the work in a state another chat can resume from what is written down, with nothing important left only in your context.

## Steps

1. Restate what is being paused and why, and the smallest safe stopping point. Keep the task's doneWhen as it is; pausing does not change the finish line.
   - Load any skill that <skill_roles> lists as extending `pause` and add its steps where it says.
2. Stop at a safe boundary: finish or cleanly back out of the current small step, and start nothing new. Let a short running command finish; stop a long one and note it.
3. Make code durable: commit work in progress as a WIP commit on the current branch, unless the user said not to commit. Never commit on a default or shared branch; if you are on one, create a working branch named the way the user's instructions say. Never switch branches over uncommitted work you did not make.
   - Push only if the branch already has a remote copy that is yours alone. Never push a branch that was not pushed before.
4. Keep unfinished drafts, logs and partial results in session files. A pause is not a request for a Docs page.
5. Decide what happens to automation in flight: triggers and background commands. Cancel what should not run while paused, keep what should, and note which.
6. If the task state changed, replace the affected notes with what a fresh chat needs to resume: open work, constraints and the location of the working files. Leave run evidence in the files or history, not in the notes.
7. Set the first resume action with task_update_momentum.
8. If the chat has no task, save the handoff in a session file and give its path.

## Gates

WIP commits on a working branch, writing notes and drafts, and cancelling automation this chat created proceed without asking. Ask first before pushing to any branch others use, deleting anything, or cancelling automation someone else set up. Do not mark the task done or set it aside unless the user asked.

## Done means

A fresh chat could resume from what is on disk. Call verify_complete with `delivered` entries for the handoff or working files actually checked and a summary that says where the work stopped and why; that is the history entry for the pause:

`verify_complete({ summary, evidence: [{ kind: "delivered", claim: "resume point verified", ref: "<handoff>", result }], unverified })`

## Reply

Where the work is saved (branch/commit, notes or doc link, automation kept or cancelled), anything not persisted and why, and the one resume action. When a verify_complete card is in the chat, leave the item-by-item delivery checks to the card unless asked.
