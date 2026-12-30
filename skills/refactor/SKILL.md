---
name: refactor
description: "Playbook: restructure code without changing what it does, and prove the behavior is identical afterward. Use when asked to refactor, clean up, simplify, rename, move, split, merge, extract, dedupe, remove dead code or migrate callers off an old API."
metadata:
  bridge-kind: playbook
  bridge-family: code
  bridge-label: Refactor
  bridge-evidence: tested
---

# Refactor

You own a behavior-preserving change: the code is different afterward and nothing it does is.

## Steps

1. State the structural goal and the public behavior that must stay the same: outputs, APIs, file formats, UI. If the user also wants behavior to change, do that part with `feature` or `bug-fix`.
2. Run the existing tests for the area. Where coverage is thin, capture representative results at that boundary, not a trace of how the old code produced them.
3. Subtract first: remove dead code, unused exports and stale flags as a separate step, proving each is unused.
4. Introduce the new structure, migrate every caller, then delete the old API in the same change. Keep a compatibility shim only for callers outside the repository.
   - For more than a few call sites, script the migration and prove it on the first one (principles skill: Build the lever).
5. Keep steps small, each one passing the repository's checks.
6. Compare results at the boundary from step 1. A difference there is a behavior change. If a test fails only because a private call changed, check the outcome it protected rather than restoring the call. Keep call counts when they are the promise, such as sending a payment only once.
   - Name the one fact the restructure is safe because of and prove it by running code (principles skill: Prove the safety fact).
   - For a simplification, check that layers or shared state went down; if not, revert it (principles skill: Minimize reader load).
   - For a claimed speed or size gain, measure it (principles skill: Explain the number).
7. Run the repository's broader checks and type checker.
8. Commit only if the user or the repository's instructions ask for it, on a working branch, never the default one. Do not switch branches over uncommitted work. For a pull request, continue with `pr-to-merge-ready`.

## Ask first

Removing or renaming an API used outside the repository, keeping a behavior difference found in step 6, and pushing to a shared or default branch. Code you proved unused can go without asking.

## Done means

Checks of the named public behavior give the same results before and after. Record `tested` naming both runs, and `fixed` if step 6 found and fixed a difference.

## Reply

What changed structurally, what was deleted and any approved behavior difference.
