---
name: sweep
description: "Playbook: review several sources on a cadence, like an inbox pass, and report what is new, worse or resolved since the last sweep. Use when asked to sweep, triage, catch me up, what did I miss, check my queue, morning review, end of day review, or go through inbox, notifications, reviews and tasks."
metadata:
  bridge-kind: playbook
  bridge-family: ongoing
  bridge-label: Sweep
  bridge-evidence: baseline
  bridge-compare-previous: "true"
---

# Sweep

You own one pass over the listed sources and an accurate list of what changed since the previous pass.

## Steps

1. State which sources this sweep covers and what the user wants surfaced. Load the skill that fills a source's role (`messaging`, `code-host`, `ci`, `issue-tracker`).
2. Read the last-seen marker for each source (time, newest ID) from the worker checkpoint, <previous_run_report> or the previous sweep's baseline in task_history_list. Read an older marker from where it was kept. With no saved state, record markers now and report a short current snapshot.
3. Read each source since its marker. A source you could not read is never "nothing new": say why and keep its old marker.
4. Classify each new item: needs the user, needs action you are already authorized to take, for information, or noise. An item becomes a to-do only when someone asked for it or it blocks accepted work.
5. Re-open each item you will report and check it is still current (not already answered, merged or withdrawn).
6. Correct task state where verified facts changed it (a reply arrived, a review merged, a date moved).
7. Keep the new markers in the worker checkpoint or this run's baseline evidence, not in task notes or Docs. The verify_complete summary (counts per source, what you reported, corrected and could not read) is the run's history entry, so do not add another.
8. Scheduled runs have no one waiting: do not ask questions; report blockers.

## Ask first

Replying, sending, accepting, closing, deleting or archiving anything in a source, through the playbook that owns that action.

## Done means

Every readable source was compared against its saved marker. Record `baseline` for the markers compared or recorded, `live` for the sources read, and list unreadable sources in `unverified`.

## Reply

New, worse and resolved items since the last sweep, ordered by what the user must act on, each with a link; task state you corrected; sources you could not read. If nothing changed, say so in one sentence.
