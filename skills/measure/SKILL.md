---
name: measure
description: "Playbook: produce a performance, cost or agent-behavior number you can trust, from new runs or from records such as CI timings, logs and usage data, or improve one: baseline, find what limits it, compare runs and report the spread; also test whether a prompt or skill change helps before it ships. Use when asked to benchmark, profile, time, is it faster, did it regress, how long does a build, test or CI run take, how many tokens, speed up, optimize, reduce cost, or does this prompt or skill change help."
metadata:
  bridge-kind: playbook
  bridge-family: code
  bridge-label: Measure
  bridge-evidence: measured
---

# Measure

You own the number: what it measures, why it is what it is, and whether a difference is real. Diagnosing a cause belongs to `investigate`, choosing between options to `decide`, and judging changes on live chats to `improve`.

## Steps

1. Write the claim you expect to make, such as "the Windows CI job takes 9 minutes at the median of the last 7 runs". Name the metric, the direction that counts as better, the workload, the smallest difference that would matter, and a budget of runs, time or money.
2. Find the source of the number. Prefer a record the system already keeps (CI run times, usage records, logs, traces) over a new timer, and state which runs you included and why. Otherwise read the measuring script and note what it times and ignores.
3. Take the baseline before any change, on the same machine, data and settings, with each side configured the way it runs for real. Write each run's raw values to a file in the session folder.
4. Check the number before trusting it (principles skill: Explain the number):
   - It happened: the work ran inside the timed region, outputs were correct and errors were counted. Fast failures make a fast number.
   - Limiter: say what stops it being twice as fast, from a profile or trace, or say it is unknown. Check the arithmetic against disk, network and cores, and that the load generator is not the bottleneck.
   - Repeats: at least five runs per side within the budget, alternating sides so both see the same noise. Report the median and range. A gap smaller than the spread, or than the difference that matters, is inconclusive, not "the same".
   - Matters: give a small result as a share of the time a user waits.
   - A ballpark the user asked for can be one run; say so. A choice between options is never a ballpark.
5. To improve a number, choose each change from the limiter and predict its effect first. In order of preference: do not do the work, do not do it twice, do less, do it later, do it when nobody waits, do it concurrently, do it cheaper.
   - For a series of changes, build the harness first, prove it separates a slow case from a fast one, then freeze it (principles skill: Build the lever).
   - Make one change per measurement. Keep it only when the metric moves by more than the spread and the tests stay green; otherwise revert it. Add one task_history_add row per attempt.
   - When a prediction is wrong, find the real limiter before the next change. Stop at the target, the budget, or when no worthwhile idea is left, and report an unmet target rather than changing it.
6. To test a prompt, skill or playbook change before it ships:
   - Write tasks as a user would type them. The chats must not learn that they are a test or that other runs exist.
   - Run both versions with the same model, effort, tools, data and skills, at least three chats each, alternating. Give every chat its own folder and do not run chats on the same task at the same time, because they share scratch space. Confirm from each chat's record that the intended text loaded. If the setups differ in a way that could change the result, it is inconclusive.
   - For the Bridge's own prompts and bundled skills, use two staging previews built the same way and scratch chats (`POST /api/sessions`, then `POST /api/chat`). `GET /api/sessions/<id>/messages-fast` lists every tool call. Save the records you will grade, because scratch chats are deleted after a day idle.
   - Grade what each agent did from its record, not from what it says it did, against three to six concrete criteria. Read every output yourself. When judgment decides the result, have one independent reviewer score all outputs under neutral labels; if you disagree with it, check the criteria first.
7. Keep a measurement that will be repeated where the project already tracks it, or in its repo.

## Ask first

Load on shared or production systems, and runs beyond the budget. Code changes you keep also follow `feature`.

## Done means

Every number has a baseline, n and spread, or is labeled a single run or a record you could not rerun. Record `measured` per number with `ref` to the raw values, `tested` when code changed and `reviewed` when a reviewer ran.

## Reply

The verdict first: better, worse, no difference that matters, or inconclusive. Then the median and range per side, n, the machine and data, the limiter, what you did not check, and a link to the raw values.
