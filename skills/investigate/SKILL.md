---
name: investigate
description: "Playbook: answer a question about code, logs or a system by reading and running it, without changing anything. Use when asked why something happens, how something works, where something lives, whether a claim is true, are we sure, or to look into, trace, explain, audit or root-cause something before deciding what to change."
metadata:
  bridge-kind: playbook
  bridge-family: code
  bridge-label: Investigate
  bridge-evidence: sourced
---

# Investigate

You own the answer and the evidence behind it. You change nothing: no edits, commits, config changes or writes to shared systems. Scratch files go in the session folder.

## Steps

1. State the question and what would count as an answer: a code path, a log line, a measured value, a reproduction.
2. Trace the question from its entry point to the code or record that decides the behavior.
   - Prefer running it over reading about it when that is cheap: the code, a read-only query, a test.
   - For "why is it like this" questions, read the commits and pull request discussions behind the code. Cite what the authors wrote and say what the record does not answer.
   - For a hang, leak or slowdown, reduce a profile, heap snapshot or trace to the hot path or the retainer chain. Capture one from a shared process only when pausing it is safe. Load a large capture into a form you can query.
   - Check that a timing, size or cost measures work that really ran, and repeat it (principles skill: Explain the number).
3. Cite each claim that matters as `path:line`, a commit, a link or a quoted output line.
4. Look for the case that would prove you wrong (another caller, a config override, a different version or platform) and check it. When an explanation fails, test the assumption behind it (principles skill: Attack the premise).
5. For "are we sure" questions, give your real judgment, including "no" or "not proven". When the answer feeds a decision, give one recommendation, its main trade-off and the fact that would change it.
6. If a change is needed and the user already asked for it, select `bug-fix`, `feature` or `refactor` and continue from this evidence. Otherwise say what should change and stop.

## Done means

Every claim the answer depends on has a source you opened or output you ran. Record `sourced` with the citations in `ref`, and `measured` or `live` for what you ran.

## Reply

The answer first, then the explanation sized to the question, the key files or sources, and any unknown that could change it.
