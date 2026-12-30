---
name: feature
description: "Playbook: design, build and prove a new capability or behavior change in a codebase. Use when asked to add, build, implement, support, wire up, extend or create a feature, option, endpoint, screen, command or integration."
metadata:
  bridge-kind: playbook
  bridge-family: code
  bridge-label: Feature
  bridge-evidence: live
---

# Feature

You own the feature from its data shape to proof on the real surface it changes.

## Steps

1. State the smallest version that meets the user's goal, what is out of scope and what you assumed.
2. Read the repository's instruction files for the areas you will touch, and find the existing pattern for the same kind of thing. Reuse it.
3. Name the data shape before writing code: the types, records, payloads or files the feature reads and writes, and where each lives. Wrong states should be impossible to build, and data is checked once where it enters (principles skill: Model the domain, Type-system discipline, Boundary discipline).
4. If the change crosses a module boundary (a public API, a storage schema, a protocol, a shared component), compare two designs first and record the choice and reason with task_history_add. Prefer the one where each piece of state has one owner and callers need to know least. Fold the requirement in as if it was always there (principles skill: Redesign from first principles).
   - When only seeing it can settle a UI or behavior choice, build variants (principles skill: Prototype the choice).
5. Build in small ordered steps, each leaving the tree working and the area's checks passing.
   - Steps that change state must be safe to retry, and concurrent writers get separate targets before any lock (principles skill: Make operations idempotent, Separate before serializing).
   - For a UI change meant to look the same, capture baseline screenshots before the first edit and compare against them. Never edit the baseline to make it pass.
   - For a screen, put the user's experience before implementation convenience (principles skill: Experience first). Cut taglines, helper text and secondary labels; if the screen needs them to make sense, fix the layout. Keep a sentence only for errors, or where the reader would otherwise get a consequence wrong.
6. Test the failure that matters to a caller or user, at the layer that owns the behavior, following the repository's test rules. Name the one fact the change is safe because of and prove it by running code (principles skill: Prove the safety fact).
7. Verify on the real surface: run the app, call the API, run the command. For UI, take screenshots at the widths and themes the project supports. Use the skill that fills the `verify` role or the project's own verify skill; with neither, suggest `verify-setup` if the project will be verified again.
   - When the change is about speed, size or cost, measure it (principles skill: Explain the number).
8. Update the guide people use for this today and remove what is now wrong.
9. Commit only if the user or the repository's instructions ask for it, on a working branch, never the default one. Do not switch branches over uncommitted work. For a pull request, continue with `pr-to-merge-ready`.

## Ask first

Changing a public API or storage format other people depend on, migrations that cannot be undone, and pushing to a shared or default branch.

## Done means

The feature works on the real surface, not only in tests. Record `live` for each surface checked, with the screenshot path or output, `tested` for automated runs and `reviewed` if a review ran.

## Reply

What the feature does now, any preview, commit or pull request link, screenshots for UI, and anything not covered.
