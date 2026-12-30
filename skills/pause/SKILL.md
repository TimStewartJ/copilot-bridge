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

1. Stop at a safe boundary: finish or cleanly back out of the current small step, and start nothing new. Let a short running command finish; stop a long one and note it.
2. Commit code in progress as a WIP commit on the current branch, unless the user said not to. Never commit on a default or shared branch; create a working branch first. Never switch branches over uncommitted work you did not make.
   - Push only if the branch already has a remote copy that is yours alone.
3. Keep unfinished drafts, logs and partial results in session files, not Docs.
4. Cancel triggers and background commands that should not run while paused, and note which you kept.
5. Replace what changed in the task notes with what a fresh chat needs: open work, constraints and where the working files are. Set the resume action with task_update_momentum. With no task, save the handoff in a session file and give its path.
6. Leave the task's doneWhen as it is, and do not mark the task done or set it aside unless the user asked.

## Ask first

Pushing to a branch others use, deleting anything, or cancelling automation someone else set up.

## Done means

A fresh chat could resume from what is on disk. Record `delivered` for the handoff and working files you checked, with a summary that says where the work stopped and why.

## Reply

Where the work is saved, automation kept or cancelled, anything not saved and why, and the one resume action.
