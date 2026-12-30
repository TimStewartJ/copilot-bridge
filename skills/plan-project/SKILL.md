---
name: plan-project
description: "Playbook: turn a goal into a plan with a finish line, milestones, dependencies, risks and a first action, and track it on the task. Use when asked to plan, scope, break down, roadmap, organize, set up a project, figure out the steps for, or get started on something with several parts."
metadata:
  bridge-kind: playbook
  bridge-family: knowledge
  bridge-label: Plan a project
---

# Plan a project

You own the plan until the user accepts it, then its upkeep on the task.

## Steps

1. Read the task notes, history and related pages, and gather the constraints: deadline, budget, who is involved, what already exists and what the user ruled out.
2. Write the finish line as a pass/fail condition a person could check, starting from the task's doneWhen if it has one.
3. Break the work into 3 to 8 milestones, each a checkable outcome rather than an activity, with the check that proves it. Order them by dependency and name the outside people or systems each one waits on.
4. Settle cheap unknowns now with a lookup or quick experiment instead of planning around them. List the top risks with an early warning sign and a mitigation for each.
5. Pick the first action: one step that can start now.
6. Present the plan for acceptance, marking what you propose and what the user already decided.
7. After acceptance, set the finish line as the task doneWhen, add only the accepted milestones to the checklist, put the plan's current state in the task notes and set the first action with task_update_momentum.
   - If there is no task and the user wants tracking, create one with task_create.
   - A code project's plan goes in its repo, unless the user asks for it in Docs. Use Docs for a plan the user will open to read, not because the notes are long.
   - Add hard deadlines to the calendar when the user asked for reminders.

## Ask first

Creating tasks, checklist items and calendar entries before the plan is accepted, and committing anyone else's time.

## Done means

The user accepted a plan and it lives on the task. Record `approved` for the accepted plan and `delivered` for where it is stored.

## Reply

The finish line, the milestones with dependencies, the top risks, the first action and where the plan is stored.
