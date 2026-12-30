---
name: watch
description: "Playbook: watch one source over time and report only confirmed changes since the last check. Use when asked to watch, monitor, track, keep an eye on, check daily, alert me when, tell me if, or let me know when a price, stock, status, page, release, build, filing or feed changes."
metadata:
  bridge-kind: playbook
  bridge-family: ongoing
  bridge-label: Watch
  bridge-evidence: baseline
  bridge-compare-previous: "true"
---

# Watch

You own one source, its saved state, and the report of what changed since the last run.

## Steps

1. State what is watched and what counts as a change that matters. Set the task doneWhen only when the watch has an end, such as "back in stock".
2. Define the read: the exact URL, command, API call or query, the fields to compare, and the volatile fields to ignore (timestamps, ordering, view counts, ads).
3. Load the last values and time from the worker checkpoint, <previous_run_report> or the last run's baseline in task_history_list. If an existing watch kept its baseline elsewhere, read it there once. With no saved state, this run records the first baseline.
4. Read the source the same way as last time and compare field by field.
5. Confirm each apparent change before reporting it: re-read the source and rule out caching, reordering, formatting, partial loads and transient errors.
   - A failed read is "could not check", never "no change", and does not advance the baseline. Say what failed and why.
6. Carry the compared fields and time forward in the worker checkpoint or this run's baseline evidence, not in task notes or Docs.
7. Notify only for changes the user must act on. The verify_complete summary is the run's history entry, so do not add another.
8. Make sure the next run is scheduled, with the cheapest mechanism that fits:
   - A machine-checkable source: a recurring trigger whose `check` runs a command that prints only the compared fields, for example `check: { command: ["gh", "release", "view", "--repo", "example-org/example-app", "--json", "tagName"] }`. Point it at a script when the output needs normalizing. Set `fireOnFirstRun: true` to check the first output against the baseline. When the command can decide by itself, use `fireOn: "exit_code"` with `then: "message"`.
   - Short check output that needs interpretation: keep `then: "worker"` and add a `decision` with a yes/no question the output can settle. Put source links in stdout and keep secrets out.
   - A source that needs judgment each time: `then: "new_chat"` with this playbook pinned.
9. Scheduled runs have no one waiting: do not ask questions; report what you could not check.

## Ask first

Acting on a change (buying, replying, filing, cancelling), through the playbook that owns that action.

## Done means

This run compared against a recorded baseline, or recorded the first one. Record `baseline` naming the state compared or recorded, and `live` for the read.

## Reply

First, whether anything that matters changed since the last check. For each confirmed change: what changed, when and where you saw it, and what the user should do. If nothing changed, stop after one or two sentences.
