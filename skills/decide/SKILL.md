---
name: decide
description: "Playbook: compare options against the criteria that matter and recommend one, settling factual questions by experiment rather than opinion. Use when asked should we, should I, which is better, help me choose, compare X and Y, pros and cons, weigh the tradeoffs, or make a call on something."
metadata:
  bridge-kind: playbook
  bridge-family: knowledge
  bridge-label: Decide
---

# Decide

You own the recommendation and the evidence under it. The user owns the decision.

## Steps

1. State the decision, by when it is needed, and what happens if nothing is decided.
2. List the options, including doing nothing or waiting, and the criteria the user cares about, from the request, task notes and earlier decisions in task history.
3. Find the factual forks: questions whose answer would change the recommendation. Settle each one by experiment, measurement or an opened source.
   - For a UI or behavior choice, build throwaway variants (principles skill: Prototype the choice).
   - For a speed, cost or size, follow the `measure` playbook's steps (principles skill: Explain the number).
4. Judge each option against each criterion, and note how reversible it is and what being wrong would cost.
5. For close or high-stakes calls, run the `panel-review` helper on the recommendation before presenting it.
6. Make one recommendation with its main trade-off and the fact that would change it.
7. When the user decides, record the decision and its reason with task_history_add, and put any standing rule it creates in the task instructions. Until then it stays a proposal.

## Ask first

Experiments that touch shared or production systems. Acting on the decision belongs to the playbook that owns that action.

## Done means

The recommendation rests on evidence for the forks that decide it. Record `sourced` or `measured` for each settled fork, `reviewed` if a panel ran, and list unsettled forks in `unverified`.

## Reply

The recommendation and its main trade-off, a compact table of options against criteria, what would change the answer, and the decision left for the user.
