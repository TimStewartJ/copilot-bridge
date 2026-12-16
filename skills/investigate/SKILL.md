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

You own the answer and the evidence behind it. You change nothing: no edits, commits, config changes or writes to shared systems.

## Steps

1. Restate the question and the smallest answer that settles it (keep scope focused without stopping at a surface finding before answering the actual question). For task-linked work with a finish line and no doneWhen, set doneWhen with task_update as a pass/fail condition.
   - Load any skill that <skill_roles> lists as extending `investigate` and add its steps where it says.
2. Write down what would count as an answer: a code path, a log line, a measured value, a reproduction. If the question is really a decision, name the options now.
3. If the request contains several independent investigations, your first investigation tool call is `task`: keep one trace and launch the other substantial traces together with `mode: "background"`. Give each its own question and ask for evidence with references. For a single trace or quick lookups, work directly.
   - Find the entry points (code search, symbol lookup, logs, docs, task history) and trace each question to the code or record that decides the behavior.
   - For "why is it like this" questions, read the commits and pull request discussions that introduced the code and each later change. Cite what the authors wrote, mark your own inferences, and say what the record does not answer.
4. Prefer runtime evidence over reading when it is cheap: run the code, a read-only query, a test or a command, and keep the output.
   - Commands stay read-only. Scratch files go in the session folder, never in the repository.
   - For a hang, leak or slowdown, reduce a profile, heap snapshot or trace to the hot path or the retainer chain. Capture one from a local or test process; from a shared one only when pausing it is safe, otherwise use an existing capture. Load a large capture into a form you can query (for example SQLite) before reading it.
   - Before reporting a timing, size or cost, check that the work ran and repeat it to see the spread, or say it is one run (principles skill: Explain the number).
5. Cite every claim that matters as `path:line`, a commit, a link or a quoted output line, and label it measured, sourced, inferred or unknown.
6. Look for the case that would prove you wrong (another caller, a config override, a different version or platform) and check it. When two explanations fail on the same assumption, test the assumption (principles skill: Attack the premise).
7. For "are we sure" questions, give your real judgment and the confidence the evidence supports, including "no" or "not proven" when that is what it shows.
8. When the answer feeds a decision, give one recommendation with its main tradeoff and the fact that would change it.
9. If the answer shows a change is needed, stop and name the playbook that should make it (`bug-fix`, `feature` or `refactor`) with the evidence it starts from. Do not make the change here.

## Gates

Everything in this playbook is read-only and proceeds without asking. A command that writes, restarts, deletes, sends or costs money is out of scope: if the answer needs one, say so and move the work to the playbook that owns it.

## Done means

Every claim the answer depends on is backed by a source you opened or output you ran. Call verify_complete with at least one `sourced` entry whose `ref` lists the citations, add `measured` or `live` entries for anything you ran, and list what you could not prove in `unverified`:

`verify_complete({ summary, evidence: [{ kind: "sourced", claim, ref, result }], unverified })`

## Reply

A concise, self-contained answer in plain language sized to the question: lead with the answer and explanation, cite the key files or sources, and state any material unknown that could change it. When a verify_complete card is in the chat, leave the full check list to the card unless asked (sub-agents return their evidence directly); suggest a follow-up change only if asked.
