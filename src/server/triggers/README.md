# Trigger decision contract

Use `decision` when a recurring worker's check can fetch the facts but cannot decide from a status or exit code alone. Leave it out if the worker has to fetch more evidence on every fire. When code alone can decide, use a check and `then: "message"`.

Example `trigger_create` arguments for a watch that should report a request for review:

```json
{
  "name": "Review requests",
  "intervalSeconds": 300,
  "then": "worker",
  "check": { "command": ["review-feed", "latest", "--format", "summary-and-link"] },
  "decision": {
    "question": "Does the new comment explicitly request the user's review?",
    "notifyMessage": "A reviewer requested your input. See the comment in the check output."
  },
  "prompt": "Read the linked thread if the comment is ambiguous. Notify this chat only if the user needs to review it; otherwise continue.",
  "maxRuns": 100
}
```

`review-feed` stands for the author's own read-only command. Return only the evidence needed to answer the question, including a source link if available. The tool uses the calling chat. For `POST /api/triggers`, also supply its `sessionId`.

## Authoring

- `decision` is optional and requires a check, recurring timing, and `then: "worker"`, `"new_chat"`, `"new_task"`, or `"helm"`. `question` and `notifyMessage` are required non-empty strings. The question asks whether to notify; the message is fixed when the trigger is authored. The model cannot write a message or choose a tool.
- `trigger_update` and `PATCH /api/triggers/:id` replace the whole `decision` object. Omitting it preserves it; `decision: null` removes it. To remove the check, remove its decision in the same update. The original `prompt` remains the fallback worker's instructions.
- The model receives the question and the current and previous check stdout and exit codes. Do not put credentials, private records unrelated to the watch, or directions for the model in check output. Command arguments, working directory, stderr, worker checkpoint and parent conversation are not inputs to the decision call.

## Dispatch

| Result | What happens |
|---|---|
| Check does not fire | No decision call and no worker. |
| Clear `continue` | Save the check baseline and keep watching. No worker or message. |
| Clear `notify` | Save the baseline and queue the fixed message and quoted current stdout for the owning chat. No worker. The parent still takes a turn. |
| `worker`, weak or tied answer, refusal, missing evidence, unavailable model or error | Pass the saved firing check to the ordinary worker, without rerunning the decision while it waits for capacity. |

Decision calls use the account's default decision model, not its chat model. A shortcut requires the selected option's probability to meet `MIN_ROUTE_PROBABILITY` in `decision.ts`. There is a per-runner concurrency limit and a short RPC deadline. Neither a score nor a notification grants approval for a subsequent action.

Bridge enables `DECISIONS_API` in the spawned SDK runtime unless its environment already sets the flag. An installation with the flag disabled, or without an eligible decision model, still runs the ordinary worker.

Manual **Run now** bypasses both the check and the decision. A check that fires on the final occurrence, including exit code 11, goes to the worker so it can return a final result. Check failures keep the existing retry and notification rules. A shortcut counts as a firing check and does not change the worker's private checkpoint.

Use `trigger_list` or `GET /api/triggers/:id` to inspect `decision` and the most recent check's `decision.route`. A fallback also has a `reason`; the route is absent when no decision was attempted. The decision result is attached to the check, not counted as a worker run.
