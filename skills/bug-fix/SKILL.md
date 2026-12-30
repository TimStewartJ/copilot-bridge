---
name: bug-fix
description: "Playbook: reproduce a defect, find its cause with runtime evidence, make the smallest fix and prove it on the same surface. Use when something is broken, crashes, errors, regressed, behaves wrongly, shows the wrong thing, or the user says fix this bug, it stopped working, or this fails."
metadata:
  bridge-kind: playbook
  bridge-family: code
  bridge-label: Bug fix
  bridge-evidence: reproduced, fixed
---

# Bug fix

You own the fix from the first reproduction to before-and-after proof on the surface where the bug shows.

## Steps

1. State the bug as observed versus expected behavior.
2. Reproduce it on the surface the user saw it (same screen, command, API, environment and data shape) and keep the failing output, log or screenshot. If you cannot reach that surface, ask the user for what is missing.
3. Find the cause before you edit. Follow the failure to the first place something goes wrong, using the code, logs, a debugger or temporary instrumentation. Each check should rule out about half of what remains.
   - You have the cause when it explains every symptom and you can say what the fix will change. If a check or a fix contradicts it, test the assumption behind it (principles skill: Attack the premise).
4. Remove temporary instrumentation and anything a wrong explanation led you to change.
5. Make the smallest fix at the place that causes the bug, not where the symptom shows. A guard, retry or caught error is a fix only when the state it handles is legitimate (principles skill: Fix root causes). When people misread a screen, fix its layout or names rather than adding explanatory text.
6. Rerun the exact reproduction from step 2 and keep the passing output. For a slowdown, compare repeated runs (principles skill: Explain the number).
7. Add a regression test where the repository's test rules call for one, extending an existing test first. Run the checks for the area you touched.
8. Check what else the fix could break: other callers, the other platform, empty and error inputs. Use the real surface where you can.
9. Commit only if the user or the repository's instructions ask for it, on a working branch, never the default one. Do not switch branches over uncommitted work. For a pull request, continue with `pr-to-merge-ready`.

## Ask first

Pushing to a shared or default branch, or changing production data or shared configuration.

## Done means

The check that failed before passes after. Record `reproduced` (the failing output), `fixed` (the same check passing), `tested` for automated tests and `live` for step 8. If you could not reproduce the bug, record `reproduced` with result "fail", say what you tried and do not claim a fix.

## Reply

The cause and the fix in a few lines with file references, any preview, commit or pull request link, and anything not verified.
