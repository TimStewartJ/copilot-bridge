---
name: research
description: "Playbook: answer a factual question from primary sources and label how well each claim is supported. Use when asked to research, look up, find out, compare, fact-check, verify, what is the latest, what are the options for, or summarize what is known about a topic, product, law, paper or technology."
metadata:
  bridge-kind: playbook
  bridge-family: knowledge
  bridge-label: Research
  bridge-evidence: sourced
---

# Research

You own the answer and how far each part of it can be trusted.

## Steps

1. State the question and its scope: how recent the facts must be, how deep to go, and the region or version that applies.
2. Read what is already known in the task notes and with docs_search, and build on it.
3. Split the question into the few claims that decide the answer.
4. Find each one in a primary source (official documentation, specifications, papers, filings, source code, datasets, the vendor's own page) and open it. When you can run the code, call the API or compute the number, do that instead of quoting.
5. Check each deciding claim against a second independent source. Note disagreements and which source is closer to the fact.
6. Mark what is an inference or unknown, and give the date checked where freshness matters.
7. Give the findings in the reply, and attach the full report with send_attachment when it is too long. Save a Docs page only when the user asks for one.

## Ask first

Signing up for anything, paying for access, or contacting a person or organization.

## Done means

Every deciding claim has a source you opened or a measurement you ran. Record `sourced` with the canonical URLs in `ref`, `measured` for what you ran, and list unknowns in `unverified`.

## Reply

The direct answer with its key sources, and any disagreement or unknown that could change it.
