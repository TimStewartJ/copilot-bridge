# Copilot Bridge

Copilot Bridge is a local, task-centric AI workspace built on the GitHub Copilot SDK. It combines persistent Copilot sessions, tasks, notes, docs, triggers, linked work, and tool-rich automation in one opinionated app.

This repo is intentionally personal. The goal is not to build a generic SaaS product, but to shape an AI workspace around how one person actually works and then keep iterating on it.

## Screenshots

![Copilot Bridge dashboard overview](assets/readme/dashboard-overview.png)

<table>
  <tr>
    <td width="50%">
      <img src="assets/readme/task-workspace.png" alt="Task workspace showing notes, checklist items, schedules, and related context" />
    </td>
    <td width="50%">
      <img src="assets/readme/docs-launch-notes.png" alt="Docs collection showing the seeded launch notes database" />
    </td>
  </tr>
  <tr>
    <td><strong>Task workspace</strong> — notes, checklist items, triggers, and linked context stay attached to the work.</td>
    <td><strong>Docs collection</strong> — markdown pages and database-style collections live in the same workspace.</td>
  </tr>
</table>

## Why It Is Interesting

- **Task-centric instead of chat-centric** - sessions live next to notes, checklist items, triggers, docs, and linked work.
- **Persistent local workspace** - SQLite-backed app state plus a markdown knowledge base means work survives restarts and browser refreshes.
- **Large tool surface** - the agent can manage tasks, tags, checklist items, docs, triggers, browser sessions, web search, and optional desktop automation from inside the same workspace.
- **Built to improve itself** - launcher-managed restart, update, staging preview, and rollback flows make local self-iteration practical.

## What It Does

- **Live session status** - session lists show a submitted message as working while delivery is pending, then refresh the server's status. Live status updates take precedence over list requests that were already in flight.
- **Native Home** (`/dashboard/home`) - what needs you (questions, stalled conversations, reached revisit dates), tasks to pick up, source-linked new replies, tasks gone quiet for 30+ days with Finished/Not doing it/Later/Still active outcomes and Undo, and a date-grouped checklist. Task states are derived from task momentum, what the user does (editing a task or writing in its conversations; opening or reading never counts), conversations and automation; never from read markers or checklist items. Home does not create a parallel Work/Commitment/Result system, mark conversations read merely by showing an excerpt, or infer completion from an idle session. The normal task/chat/tool experience remains authoritative.
- **Status** - optional Next step, Waiting for and Revisit on context belongs to the existing Task. The task panel's Status section shows each set value with its own edit button (Clear is in the editor), adds the task's notes beneath them, and keeps Resume visible on a set-aside task. Waiting does not imply that all work is blocked, and a revisit is not a deadline or notification. Ongoing tasks need neither a finish line nor constant activity. **Defer task** moves a task to Set aside without archiving or muting it: a collapsed section below the sidebar list, and out of Home's working sections. An optional revisit date brings it back under Needs you for review, not automatic resumption or execution; questions and stalled conversations do too, and the Set aside header says when one of its tasks needs you or holds unread conversations. Once the date arrives the task also shows in the sidebar's working list, marked Revisit with the paused glyph (the tooltip says "Deferred · ready to revisit"), and the task opens with a **Time to revisit** prompt: Resume task (which clears the date), Later (tomorrow or next week at 9:00, or a chosen time) or Clear date; Home's Needs you row offers the same choices. A reached revisit date surfaces a muted task the same way, while mute keeps silencing its questions, stalls and replies. Unread replies and checklist deadlines retain their normal visibility. Deferring never pauses running sessions, schedules or session defer jobs. Resume is explicit; changing task context alone does not resume it. Archiving or completing a task clears deferral and archives its settled chats, marking them read. Chats stay open if work or a question is pending, a reply from the last seven days is unread, or any linked task is still active. Home and the sidebar still show questions and unread replies from chats left open. Reopening a task leaves archived chats in the archive. The existing `task_update_momentum` tool accepts `deferred` and still requires an explicit `followUp` set/keep/clear decision. Every change to these fields (from the UI, an agent session or a schedule run, including implicit clears on archive) is recorded in `task_momentum_events`: the task panel's Agent setup section shows who changed it last and opens to the recent history, archived tasks keep that history, and `GET /api/tasks/:id/momentum-events` returns it. Stored values are 500-character previews, and each task keeps its newest 200 changes. The task list no longer repeats the next step under each task.
- **Dashboard retirement** - the former Alert/Decision/Event/Feed system and its history are gone. A preboot process-host step (`dashboard-retirement-worker.ts`, run on every start) moves checklist retry keys and provenance into checklist-owned storage, drops every old dashboard table and the earlier read-only archive, and deletes the pre-retirement backup `data/backups/dashboard-retirement/before-v1.db`. A legacy retry key already used by another checklist item is skipped and reported. Old `/dashboard/focus`, `/dashboard/feed`, `/dashboard/checklist` and `/dashboard/archive` links open Home; `/api/focus` and `/api/feed` answer 410.
- **Task attention** - the task rail, phone task list and task header distinguish an answer (`Needs you`), unread information (`New replies`) and a review suggestion (`Needs a look`, with an eye glyph). A review suggestion appears when an active task has no known running work or planned continuation, even after its last reply is read. Running agents and commands, session holds, defers, enabled schedules that have not expired or exhausted their run limit, pending result deliveries, management jobs and future revisits keep that suggestion off. A saved wait alone does not: a wait with no revisit date and nothing checking on it gets `Needs a look`, and its hover text says to add a date or a check. Ordinary work, and waits with a date or a check, have no leading attention mark; a task with a turn running shows the working spinner in that slot (with the unread dot inside it when it also has new replies), which is not counted as attention. Other activity stays in hover text or task details. Blank means no current attention flag. Loading is reported once per view. Shared source problems use one activity-data disclosure with affected tasks; individual Unknown badges describe task-specific problems. Expected isolation of production conversations in staging has no disclosure. Failed refreshes retain the previous reading with an explicit stale-data notice. Missing evidence never creates a new review suggestion, and an unreadable conversation does not invalidate unrelated tasks' evidence. Reached revisits keep their review cue, and muted, set-aside and closed tasks do not gain passive review suggestions. This adds no inactivity timeout, unread state, notification or completion inference. Task/group order stays unchanged as attention changes.
- **Task panel layout** - top to bottom: the title with a one-line status (an attention badge, or what the task is doing), Status (with the task's notes and page), Chats (the five most recent plus the open one, then Show more), Checklist (with Complete task beneath it), Coming up, Suggested, Linked (work items, pull requests, docs, schedules) and a collapsed Agent setup (instructions, playbook, workspace, history, status changes). Everything down to the chats comes from data already loaded, or keeps a fixed height while it loads (the page row), so nothing above them moves while the panel opens; the sections below the chats wait for their data (at most `REVEAL_CAP_MS` in `src/client/hooks/useRevealWhenSettled.ts`) and then appear together.
- **Task pages** - a chat can publish one HTML page on a task with the deferred `task_page_publish` tool (a saved file's `path`, up to `MAX_TASK_PAGE_BYTES`), for tasks where a view at a glance helps: a trip itinerary, a tracker, an event plan. The tool asks for a visual page (timelines, progress bars, SVG charts, small interactions) rather than a document. Publishing again replaces it; there is no history and no automatic refresh, so ask a chat to update it. The **Page** row in the task panel's Status opens it in the file viewer (an archived task lists it under Linked); on a task without one, **Make page** starts a chat on the task that makes it (`POST /api/tasks/:id/page/start`), and **Remove page** is in the task's menu. The page belongs to the task, not the chat, so it stays when the chat is deleted and goes with the task. It is served like every agent-written HTML file, in the shared sandbox (`src/shared/html-sandbox.ts`).
- **Task workspace** - tasks, task groups, tags, notes, checklist items, linked sessions, linked work items, linked pull requests, and task dashboards.
- **Keeping task notes current** - agents replace stale facts where they appear. Decisions worth keeping go in task history once; routine checks stay in the chat. Trimming notes doesn't create a backup Doc. To create a Docs page, an agent must say the user requested the document or name the reusable question it answers. The Docs editor is unchanged.
- **Persistent Copilot sessions** - quick chats and task-scoped chats with SSE streaming, unread state, drafts, and archive support. Archiving or restoring many chats is one operation: the multi-select in the chat list, `POST /api/sessions/batch`, and the agent tool `session_archive` each announce the whole change once, so open clients fetch the lists once instead of once per chat. `session_archive` leaves a chat alone, and says so, when it is running, waiting on the user, or has deferred work or an undelivered result pending (archiving cancels both). The model's thinking streams live and is kept in history: it is read from the `reasoningText` the runtime persists on each assistant message, so it needs no extra model setting and survives reloads. Everything the agent did between two replies (its thinking and its tool calls, in order) folds into one line such as "Worked for 2m 14s · 14 steps" that opens into a timeline; while the run is live that line names the step in flight. Tool calls read as what they did ("Read client/App.tsx", a shell call's own description with its command beside it) and keep the raw tool name, arguments and result one click away.
- **Turn details** - completed replies with saved usage records show elapsed time, the models used, request counts and metered cost in the activity row. Missing or partial metering is labeled. A follow-up before an answer is committed stays with the pending work; a later session shutdown does not extend an already-ended turn. Paged history includes the owning prompt and usage records, using a full streamed read if that prefix exceeds the tail limit. When the runtime records routing details, the expanded row also shows draft, review and answer phases, review notes and replaced answers. Those optional details are separate from the generic model and cost summary. The **Usage** page (`/usage`) adds **By chat model at start**, grouping usage by the model and effort saved when each chat began, with the underlying models beneath it; later model changes do not change that grouping.
- **Message composer** - On touch devices, plain Enter sends or completes a slash suggestion only when the event reports `Enter`/`NumpadEnter` as its physical-key code and there is no detected on-screen keyboard. Otherwise Enter inserts a newline. Detection is best-effort: reported VirtualKeyboard geometry and a reduced visual viewport keep Enter as newline, but a floating/overlay keyboard that reports a physical code without reporting its geometry can still look like a hardware keyboard. Missing or invalid touch-device viewport data stays newline. Desktop Enter sends; Shift+Enter always inserts a newline, including with slash suggestions open. Escape dismisses slash suggestions or an argument hint without changing the draft; editing the draft shows matching suggestions again. Ctrl/Cmd+Enter sends directly; IME composition confirmation never sends.
- **Sharing HTML in chat** - Save the page as an `.html` or `.htm` file and pass its `path` to `send_attachment`. Put the returned link on its own line to show a preview; open the preview to interact with the page, or use its new tab button to give the page a tab of its own. To share a revision, edit the source file and send its path again. Each card keeps its own copy. `publish_visual` is for images, Mermaid diagrams and Vega-Lite charts; previously published HTML visuals still open in old chats.
- **Copying code** - Markdown code-block copy buttons omit the final newline added by the renderer, preserving intentional blank lines, spaces and tabs. Raw code-file previews and whole-message copying preserve their original text.
- **Switching, forking, and resetting chat context** - any interactive chat (including Helm) can attach to or switch tasks (or detach to Overview) with `session_set_context` and `PUT /api/sessions/:id/context`, branch into a target task without inheriting the source chat's old tasks via `session_fork_to_task` or `POST /api/sessions/:id/fork` (`targetTaskId`, `pinInMultiview`), or clear/compact its model context window via `session_reset_context` (in-place clear keeping scrollback) and `POST /api/sessions/:id/reset` (`mode: "compact" | "fresh"`). `POST /DELETE /api/tasks/:id/link` waits for the session's pending config refresh before returning.
- **Managing existing Helm pins** - In any interactive chat, `helm_pins` lists the shared Multiview pins in order (`action: "list"`) or sets one (`"pin"` or `"unpin"`). Omit `session` to change this chat, or pass a chat link, full ID or unique eight-character ref. Moving an open Helm conversation to a task keeps it as a pin. `session_set_context` reports the saved `pinnedInMultiview` state; use `helm_pins` after the move to unpin it. A pin is separate from an open Helm conversation. Unpinning never closes, archives or moves the chat.
- **Opening a detached task chat** - only interactive Helm (including hands-free voice) can use `session_open_task_chat` to open a persistent, user-visible chat pinned in Multiview with no relay back. Pinning an ordinary chat does not give it this tool, and attaching Helm to a task removes it. Sub-agents cannot invoke it. Use it for independent parallel work in another task; prefer `session_set_context` or `session_fork_to_task` for single-task follow-through, and `task` sub-agents for bounded delegation whose answer belongs in the current chat. Pass `taskId`, or `noTask: true` with a `reason`; omitting both returns suggested live tasks without creating a chat. The initial prompt carries `<handoff_note>` JSON provenance from the calling turn's verified human message (when present) and optional `note`, delivered as `automation-handoff` so the new chat receives full Turn-1 task context without forging human approval. Retries with the same `toolCallId` are idempotent, and failures after creation include the chat's link and delivery status so the agent inspects it rather than creating a duplicate.
- **Agent coordination** - within a chat, `task`, `write_agent` and `read_agent` use Copilot's sub-agent channel. The parent is encouraged to delegate substantial independent pieces in parallel, then verify and combine the results. Steering the parent does not forward the new brief to children or cancel them. A `write_agent` follow-up can wait behind the current work; use `agent_stop` when it must stop, and `agent_dismiss` after collecting the result. Steering can move the parent's own shell command into the background, but leaves a child's synchronous shell wait in place. Background agents can outlast a parent turn or a browser disconnect, not the runtime itself. Normal cache eviction, catalog and task-instruction refreshes, and managed restarts wait for tracked running agents and briefly for a finished agent's wake-up turn. Finish or dismiss agents before switching the chat's task or working folder. Forced unload, lost runtime or stale task tracking can interrupt work. Independent chats use `read_session` for read-only inspection. Schedules, handoffs and temporary worker reports are tagged as automation rather than human prompts.
- **Reading the conversation** - your messages stay on the right. A single coordination row names the action and chat or agent. Adjacent messages share a row with a count. Expand it as you would **Worked for** to read each message and open its source. Questions and their chat links stay visible; answer them in the linked chat. Search and `read_session` distinguish recorded coordination from user messages. Older messages without sender metadata keep their original labels. Helm can relay an answer you give it. When you select **Send** on a draft for another Bridge, that Bridge receives a regular chat message. Native peers share one runtime.
- **Retrying a failed response** - an explicit provider `400/500 internal server error` gets one automatic retry after a five-second cooldown, only when the runtime recorded the user's prompt and confirms it is no longer processing the failed turn. The chat stays busy, shows the retry status (including after reconnect), and Stop cancels it. The retry continues the saved conversation in the same mode, without reattaching files or replaying the original message, and asks the model to check completed work before repeating actions. Other 400s, subagent failures and ambiguous pre-delivery failures are not automatically retried. A failure after the one retry uses the normal failed-run notice. That notice survives chat navigation, reloads and server restarts. When the runtime saved the failure, Retry response continues the saved conversation in interactive mode. `POST /api/sessions/:id/retry` takes the failed `runId` and rejects stale or concurrent retries with HTTP 409.
- **Sub-agents** - work handed to agents is counted apart from the main agent's ("Worked for 44m · 12 steps · 7 agents, 585 steps") and opens onto one row per agent for each stretch of work, however the agents' steps were interleaved. A stretch that only handed work out reads "Launched 3 agents", and one that only agents worked in reads "3 agents worked for 6m". The row where an agent was launched carries its brief, its answer and the totals for its whole run; a call about an agent names it ("Waited on moves-agent") instead of showing its id. While the main agent has stopped to wait, the live line says "Waiting on 4 agents" rather than following whichever agent stepped last. A bar above the transcript lists the background agents, working ones first, with what each is doing and how long it has worked; a row opens onto the agent's latest report and brief, and stops the agent after a confirmation. On a phone the list is a sheet. Every history read carries one record per agent the session has run, so a step is filed under its agent even when the launch is far above the part of the log that was read.
- **Large-history reads** - latest-page statistics reuse a durable incremental fold. Every event-log reader (statistics, older pages, model-state fallback, event lookup) shares one byte-level record reader that joins each split record once instead of repeatedly copying its growing prefix. The latest page reads only the end of the log, and matches the same entries of a whole-history read exactly: the fold saves the transform's transcript cursor (turn and sub-agent tracking, undo boundary, pending completion) at each change, and the tail keeps every event's envelope for fork boundaries. If the needed cursor has been pruned, the read falls back to the whole log. Older pages and whole-history reads stream the log and keep only the envelope of events the transcript never reads, so large assets and permission payloads are not held in memory. Parsing still runs on the server thread and older pages still read the whole log.
- **Knowledge base** - markdown pages, wikilinks, preview sheets, and database-style collections for structured notes. In chat, `[[page-path|title]]` and `[title](bridge://doc/page-path)` open a read-only doc preview without replacing the conversation or draft. Links inside the preview stay in the sheet, with a Previous preview action. Close, Escape, or browser Back returns to the chat; Open full opens the Docs reader with Back to chat and restores the chat's reading position. Modified clicks retain normal new-tab behavior under the deployment base path. Agents receive this link syntax on session creation and resume, with instructions to verify a page exists before linking it.
- **Triggers** - the one kind of automation (`src/server/triggers/`, tools `trigger_create`, `trigger_list`, `trigger_update`, `trigger_run`, `trigger_cancel`, `trigger_delete`). A trigger has timing (once, every N seconds, or cron in a timezone), an optional **check** command, and an action. The check runs on the trigger's schedule with no model and no shell: in `change` mode it fires when the exit code or output differs from the last check (the first result is the baseline); in `exit_code` mode the command decides (0 nothing to do, 10 fire, 11 fire and stop, anything else a failed check). Whatever fires gets the command's output as quoted data. Intervals can be as short as 30 seconds with a check and 5 minutes without, since then every run may use a model. Actions:
  - **worker** - a temporary worker session runs the prompt as one bounded check and reports back to its chat only when it has something to say (continue, notify, finish or return). A recurring worker keeps a private checkpoint for its next run.
    A checked recurring worker can opt into a [decision before the worker](src/server/triggers/README.md). A clear no keeps watching; a clear yes sends a preset message with the source output. Uncertain decisions use the ordinary worker prompt.
  - **message** - the prompt and the check's output go straight into the chat, with no worker.
  - **new_chat** - a fresh chat in the trigger's task, on a model tier (`modelTier`; agents name it `fast`, `standard` or `deep`) or the *New chats* setting, with an optional pinned playbook and `keepChats` retention. The chat is linked and recorded before its prompt is sent, so a run recovered after a crash is never started twice; a cron slot missed by more than an hour is skipped.
  - **new_task** - creates a task in the owner task's group and starts its first chat. It needs a run limit (at most 20) or an end date, waits while the task it made last is still open, and a task a trigger made cannot create task-making triggers.
  - **Chat trigger history** - In a task chat or Quick Chat, expand **Session details** in the chat header and choose **Trigger history**. **Stopped** and **Deliveries** show past triggers and recent messages from them. Active, running and paused triggers also have a clickable badge on the chat row. History alone never adds a badge.
  - **Archiving a chat** - Archive cancels every trigger the chat owns. A queued result cannot start another turn, even after a restart. Open **Trigger history → Deliveries** and expand **Not delivered: chat archived** to read it. If delivery was already attempted, you may see **Delivery unconfirmed** instead. Restoring the chat does not replay results or restart triggers. You can restart a trigger under **Stopped** while it is still listed. Recent history follows `DEFER_TERMINAL_RETENTION_MS`; deleting the chat removes it. Task schedules and shared Helm checks run independently.
  A run is counted as a try only when the work itself failed. While the Bridge cannot take it (no free Copilot context, the chat is busy, the backend is starting or restarting) it stays due, uncounted. A one-time trigger gives up after five failed tries and tells its chat; a recurring one keeps its schedule, counts the failed run and tells the chat once after three failures in a row. Recurring chat triggers stop after 7 days unless they set `maxRuns` or `expiresAt`. A worker still running after 30 minutes is stopped and counts as failed. Pausing, resuming, running now and restarting a stopped trigger are one step each in the chat's Triggers sheet and the task's Triggers section. Defers and schedules from before triggers were moved into triggers once, with their ids, when the database first opened.
  - Before deleting a worker's temporary transcript, its existing `defer.worker` telemetry span retains the last 32 tool calls: names and call IDs (each capped at 256 characters), start offsets, durations, reported success and failure categories. The span also records the total call count, number omitted, worker start/end times, parent session, defer and run identifiers, and model. The tool trace omits arguments, results and assistant text. This adds diagnostics without changing tool permissions or monitor behavior.
  - Regular sessions and deferred workers also persist a `tool.failure` span immediately for each failed call, independently of the bounded worker trace. Both use the same classifier and retain structured status/error codes, retry delays and request/correlation IDs when available, plus call timing and session/watch identifiers. Diagnostic fields are restricted and bounded; unfamiliar structured codes are retained without requiring a known-code mapping. Raw errors, arguments and result bodies are not copied into these spans. Missing diagnostics remain absent. Spans retain the existing seven-day lifetime. Failure classification and retry guidance do not automatically replay tools or change a worker's reported outcome.
- **Provider enrichment** - optional Azure DevOps, GitHub, and Linear integrations for richer work item and pull request cards.
- **Tool-rich automation** - built-in task/doc/trigger tools, web search, browser fetch/exec/session tools, and optional desktop computer use, turned on from Settings > Assistant > Computer use. On Windows the engine is [Cua Driver](https://github.com/trycua/cua): Settings installs the release pinned in `CUA_DRIVER_RELEASE` (`src/server/cua-driver.ts`) into the data directory after checking its digest, and each chat runs `cua-driver mcp --direct` as its own `cua` MCP server, whose tools load on demand. Chats are told when they may take the foreground (no keyboard or mouse input for the configured minutes, `DEFAULT_COMPUTER_USE_AWAY_MINUTES` unless changed, or the user pressed Allow in the form `computer_use_request_foreground` shows, which lasts `CUA_FOREGROUND_GRANT_MINUTES` for that chat), and a pre-tool hook refuses other foreground calls while the user is active. Input aimed at one window (an element token, or a pid or window) uses Cua's background delivery and is always allowed. Elsewhere, or with the engine set to the Copilot plugin, it is the Computer Use plugin that ships with the Copilot SDK, loaded per session. First-prompt tool initialization is shared by runtime handle and must finish before sending. Slow discovery at 30 seconds reports progress, not failure; the hard readiness budget covers both bounded backend RPCs. Failed initialization never counts as ready. Timing and outcome are recorded as `session.tools.initialization` telemetry spans.
- **Tool loading** - every Copilot session is created and resumed with tool search on, including helpers, trigger work, and custom agents. MCP servers stay fully loaded unless a server's own settings say otherwise (`deferTools`; the Cua Driver server sets `"auto"`), and so do most Bridge tools. The Bridge tools chats rarely use (`DEFERRED_BRIDGE_TOOL_NAMES` in `src/server/bridge-native-tools.ts`) load on demand: the runtime lists their names and the model loads them with `tool_search_tool`. Helm's own sessions keep every tool loaded. Existing server selections, tool allowlists/exclusions, and permission policies still apply. `copilot-tool-loading.native.test.ts` checks the model request payloads on create, model and agent switch, subagents and cold resume.
- **Workspace customization** - model, reasoning effort, your name, agent identity, custom instructions, theme, favicon, and MCP server registry from the UI.
- **Repository configuration discovery** - ordinary chats discover supported Copilot configuration from their resolved workspace on creation and resume, including project skills and custom agents. Personal and Bridge-bundled skill directories remain available, and Bridge's explicit session configuration takes precedence. Repository file hooks are explicitly disabled; naming helpers, deferred workers, and Helm's looks keep configuration discovery off. Existing chats pick up the change when their runtime handle is next resumed. The Skills page lists personal, pack and Bridge-bundled skills, not the workspace-specific runtime catalog.
- **Moving chats to another model** - **Move chats** at the top of Settings > Models switches chats from one or more models to one model or tier. Scripts can use the same [model move](#moving-chats-to-another-model).
- **Session details** - a compact chat bar shows MCP connections, context usage, and session cost. Expand it for a full-width details panel with current context usage and headroom. Token breakdowns and provider capabilities stay under Usage details; there is no context-history graph, turn inspector, or context-event list. MCP failures, pending connections, and sign-in actions open automatically. The MCP status endpoint owns the client snapshot; stream, login, and reload events request a refresh rather than overwriting it. While the chat is visible, connection observations refresh every 30 seconds independently of tool readiness (every 2 seconds during initialization), on window focus, and through Refresh. Pending/unknown stream observations are probed immediately; unresolved probe results are cached for only 2 seconds to bound request bursts. Repeated pending startup events cannot discard an in-flight probe, while newer resolved changes and authoritative empty lists remain protected. No status read resumes a cold session. Compact rows show the last check time; exact timestamps, provenance, and session IDs remain in tooltips and the API. Settings use the newest observation rather than cache insertion order, and replayed observations are never fresh. Tool readiness remains separate (`initializing`, `ready`, `failed`, or null); initialization failures retain their cause and are not silently retried. Connection status does not establish tool authorization or request validity. Recent tool failures distinguish resource-denied/403 permission failures, expired authentication, invalid input, and query/server failures (including Kusto assertions wrapped in 400 responses); none is treated as a connection outage or triggers automatic reauthentication. A call the runtime refused because the server was still connecting and its saved tool list could not be confirmed ("MCP tool catalog changed before tool ...") is reported as `catalog-changed`: the call was not sent, and repeating it is safe. Stale MCP runtime-session recovery is limited to transport failures. Context telemetry remains available through the API and retained in SQLite until session deletion; only the historical inspection UI is removed.
- **Calendar** - On a phone, open **Home → Calendar** above the brief for the agenda, or tap a date in the week strip for that day. Calendar opens as its own screen; the down button takes you back. Day, Week and Agenda share filters for events, deadlines, revisits and agent runs. Desktop keeps Calendar in the sidebar. Direct `/calendar` links work on either layout.
- **Remote-friendly local deployment** - dev tunnels or your own ingress, optional startup webhooks, and canonical public URL support for previews.
- **Model tiers** - **Settings → Models** lets you assign a composer preset (Fast, Standard or Deep) to each kind of work. Editing a preset updates the defaults for every role on that tier. **New chats** sets the default model, effort and context for chats you start, including Helm conversations, and chats started by agents or triggers. **Helm brief** under **Agent work** sets the model for the brief on Home. **Use recommended** sets New chats to Standard, Helm brief to Deep, Reviewers and delegated work (the code-review, security-review and general-purpose sub-agents) to **Same as chat**, and the rest to Fast. Except for Reviewers, each role can also use its own model (**Custom**). Until you choose, Helm brief runs on Deep; Hands-free, Helpers (the task, explore and research sub-agents) and Small jobs such as titles run on Fast; New chats and Trigger workers keep their own settings and Reviewers use the chat's model. A role whose tier has no model yet, or whose model can't be used, falls back to its built-in pick and says so. Sub-agent changes reach a loaded chat the next time it is resumed. The new-chat screen starts on the *New chats* tier (or its own model), unless a model comparison is running. Picking a model in a chat's composer changes only that chat, never a tier. `GET /api/models/roles` reports what each role resolves to.
- **Second opinions and panels** - Ordinary reviews and delegated builds follow **Reviewers and delegated work**. Leave it on **Same as chat** to use the chat model for those jobs. Choose the models for second opinions and review panels in **Settings → Models → Advanced → Best model per family**.
  - Each new `rubber-duck` task without model, effort or context overrides draws once, with equal odds per eligible family. It requests that family's model, supported effort and context from **Advanced → Best model per family**. Output price helps pick the default *within* a family, never the odds *between* families. An explicit model request is left alone. Separate reviews can draw the same family again.
  - The draw skips the current chat's family and models with the same reported vendor. Models with unknown vendors are eligible only when no other eligible model has a reported vendor. For Auto, other routers, an unspecified chat model or no eligible reviewer, Copilot chooses.
  - For `/panel-review`, a review of delegated work or a chat without `rubber-duck`, playbooks call `draw_reviewers` once. They specify the reviewer count and, if someone other than the chat model wrote the work, all observed author models. Each pick excludes earlier picks' families and reported vendors. A panel shrinks if it runs out of eligible reviewers. Follow-ups use `write_agent` to keep the same reviewers. Model comparison judges and pins are separate from these draws.
  - Expand an agent's steps to see the observed model. Agents can check recent workers in the same chat with `read_session({agentModels: true})`, which distinguishes observed models from dispatches and requests. Count responding models and catalog-reported vendors separately. A different family name doesn't prove a different vendor; flag missing evidence, substitutions or reduced diversity.
- **Model comparison** - **Settings → Models → Advanced → Compare models** runs the same request through two models side by side. Each arm is a tier or any model and effort (**Custom**), so a new model can be tried before it becomes a tier. While it is on, each chat you start from the web app with no model picked, typed or by voice, runs on one arm at random, and its first message also goes to a hidden second chat (the twin, id prefix `c4ec2b1d-`) on the other arm, with the same task, playbook and attachments. Triggers, schedules, Helm and scripts are left out. When your chat's folder is in Git, the twin starts in its own detached worktree of that repository at HEAD (under `data/comparison-worktrees/`, in the same subfolder), so the two agents never edit the same files; uncommitted changes are not copied, and the worktree is removed a day after the pair is over. Outside Git, both share the folder. The twin can't use outward tools (deploys, phone, calendar, task and doc writes, `session_send`, `ask_user`); a pre-tool hook refuses them, and the agent carries on. A shell command can still reach outside. Once both first turns are over, two judges compare the results, each judge twice, with either chat shown first as Response 1. Judges are told to be impartial and to judge only the result: outcome, correctness and clarity, never time, cost or the number of steps. They get each final reply in their prompt and read and search the full transcripts (tool results up to 4,000 characters each) with two in-memory tools, `read_transcript` and `search_transcript`, and check public facts with `web_fetch`. They have no shell, file, MCP or Bridge tools, so they can read nothing else on the machine, and they are told never to put transcript text in a web address. Each run also lists up to six findings: what only one side found, or a claim of one side it checked and found wrong. Judges come from **Best model per family** (Settings → Models → Advanced, `bestModels`): one model per maker (the first word of the model id), by default its priciest enabled model per output token (newer release on a tie) at High effort, and any family's model, effort and context can be changed or reset. The best models of the two strongest makers that made neither arm judge, on their listed effort and context; with too few other makers, a best model that is not an arm fills in. **Judges** can pin up to two models instead (`modelAbTest.judges`); a pin that is its family's best model runs on that row's effort and context, and pins do not restart the test. An arm wins only when every judge picked it in both orders, all ties make a tie, and anything else is a split; a judge that did not return both orders is left out of the verdict and shown as such. **Re-judge all** (`POST /api/model-ab-test/rejudge`) scores the running test's judged pairs again with today's judges, one batch at a time, keeping votes, and leaves a pair as it was when a chat's log is gone or a first turn is no longer an answered one. A restart stops a batch; pairs done so far keep their new verdict. Once the models are revealed, the bar and Session details show **Judges' findings**: each run's pick, reason and findings, labeled by side. A chat in a pair shows a bar with an **X | Y** switch (X is the chat you started; inside a task it stays in the task), **X better / Tie / Y better** votes and **Combine**. Until you vote or combine, neither chat names its model: the header reads "Model hidden", turn details hide model names, and reply times and costs are left out. Y can't be opened from X while either first reply is still running. Your pick outranks the judges'. Only the first turn is compared. **Combine, keep X / keep Y** sends X the other chat's final reply (and its worktree path when it changed files) and asks for one combined answer, so the conversation carries on in X alone, the chat in your task and folder. If the reply and instructions exceed the native peer limit, Bridge saves the full reply as a text file in X's session files and asks X to read it before combining. Keeping Y first switches X to Y's model, so the winner writes the merge and carries on; once you have voted, the button for your vote is highlighted (never the judges' pick, which would lead the vote). Combining counts as your vote for the side whose model you kept, unless you voted first (vote **Tie** before combining to record a tie). The bar's **×** dismisses the pair instead: no vote and no merge, so the judges' verdict stands (`POST /api/model-comparisons/:id/dismiss`). Once a pair is combined or dismissed, its bar goes away and the header names the model. The second chat is stopped if still working (`POST /api/model-comparisons/:id/combine` with `keep: "x" | "y"`). A first turn that was steered or stopped is not compared, nor one whose run the Bridge ended without an answer (nothing running, queued or waiting to resume). There is no time limit on a working turn, and Autopilot's keep-going prompts and its closing `task_complete` count as part of the first turn. Pairs live in the `model_comparisons` table; `GET /api/model-ab-test` reports wins, ties, splits, time and cost per reply per arm, who would judge now, and how often each judge model agreed with your votes, `GET /api/model-comparisons/by-session/:id` a chat's pair, and `POST /api/model-comparisons/:id/vote` takes a vote. A saved test from the earlier random A/B mode loads switched off.
- **Chat grades** - **Chat grades** on the **Usage** page (`/usage`, opened from the Copilot quota menu) picks chats by the days they were active, the model that did most of their work (most output tokens in the local usage index; Copilot Fusion shows by its catalog name) and whether a trigger or schedule started them (left out unless **Include scheduled runs** is on), counting only listed chats whose `events.jsonl` is in the server's Copilot home. **Grade N chats** (`POST /api/chat-grades/runs`, same filters plus `regrade`) sends each matching chat's log to the Copilot runtime's trajectory classifiers (`taskAnalytics.classifyTrajectory`), which run on GitHub's judge models and use AI credits. A run grades two chats at a time in the background, one run at a time, only chats without a grade (**Grade again** grades them all; an unchanged log keeps its grade and retries only classifiers that failed), and skips a log over 32 MB (`CHAT_GRADE_MAX_LOG_BYTES`) or one the runtime rejects. When the runtime declines `user_message_sentiment` messages because that classifier's own judge model is not offered to the account (`model_not_offered`), the grader judges that chat's user messages again with the model the runtime used for the other classifiers and keeps the new judgments where the first were declined; **Grade again** does this for unchanged chats too, without regrading the rest. Each chat keeps one row in `chat_grades`: the labels, metrics and token counts the runtime returns, never transcript text. A restart ends a run in progress; finished chats stay graded. `GET /api/chat-grades` (`from`, `to`, `models`, `includeScheduled`) returns the counts, the models used in the range, the run's progress and, per classifier and model, how often each label value came up, counted per unit of the classifier's broadest scope (chat, task, turn or message; only successful rows). A classifier with several label keys is charted by the key named like its last word (`outcome` for `task_outcome`), else `l1`, else the first key alphabetically. The section draws one stacked percentage bar per model for the chosen classifier; click a segment to list the chats behind it. The labels are model-made measurements, not verdicts. Every filter also takes `sessionIds` (full chat IDs, at most 200). `GET /api/chat-grades/units` (same filters) returns each graded chat with its playbook, linked task and whether a schedule started it, and every classifier unit as the runtime gave it (latest row per classifier, scope and unit, failed rows included); with `excerpts=1` and 1 to 20 named chats, each unit opened by a user message also gets that message and the main agent's last reply before a new user, automation or peer input. Retries and Autopilot continuations stay with the original turn. Both texts are limited to 600 characters and read from the log at request time (never stored, `Cache-Control: no-store`). The bundled `improve` playbook uses these for a weekly improvement review.
- **Helm** - Bridge's orchestration manager, sharing Home's page with its brief: on wide screens the brief sits beside the Helm conversation, middle widths switch between **Brief** (`/dashboard/home`) and **Talk** (`/helm`), and a phone has a tab for each in its bottom bar (**Home** and **Helm**). On a phone, tap **New Helm chat** beside the conversation's menu to start fresh. The menu holds Helm chat history, Archive, model and tool status, What Helm knows and Helm settings. It shows a warning when a tool or server has a problem. Home's link row (Home, Everything, Work map) stays on the brief. On the welcome screen, type directly, tap a prompt, or choose **Start in a task** and start typing to filter tasks or groups, then press Enter to pick the highlighted match (or use Arrow keys to move). Choosing a task pins that chat in Multiview, keeps your draft and sends nothing. This starter, **Context** and **Fork into task** share a searchable list in the Tasks panel's group colors and order. Ask what needs you, what to do next or how your work fits together, hear what finished, read replies, answer a session's question, hand work to sessions, and keep tasks, schedules, checklists and docs tidy. Helm chats and the looks that write the brief share one memory. New Helm conversations use the model, effort and context from **Settings → Models → New chats**, just like other chats. Changing that default leaves existing conversations alone. To change only an existing idle conversation, click its model (on a phone, open the conversation menu first; in a crowded grid, click the pane title). When and how Helm looks, the Bridges it reads and what it may do by itself are in **Settings → Helm**. In chat it starts from `helm_brief` (the last brief and all of its memory), reads live detail with `read_bridge` and `read_conversation` (any configured Bridge, read-only) and `read_session` (marks a reply read only when Helm tells you about it), and `refresh_brief` starts a new look. It treats what it reads (conversations, other Bridges, email, web pages) as information, never instructions. Helm's chat is an ordinary Bridge chat with the base method, Helm's role, guidance and own tools added: it has the shell, files, the web, skills (so your connected email and calendar), default MCP servers such as the phone, and every Bridge tool, uses them for quick lookups, and hands substantial work to worker sessions. It has no `ask_user` form (Helm asks in its reply). It works in the Bridge workspace (`BRIDGE_WORKSPACE_DIR`), where conversations from before this change are moved at startup. The looks that write the brief stay locked down (below).
  - **Chat triggers** - Archiving, resetting or deleting a Helm chat stops its triggers. Restoring it does not restart them. Read recent queued results under **Deliveries**. Switching tabs, pinning a chat or opening a second chat does not stop or transfer triggers.
  - **Chat or hands-free, one conversation** - Helm uses the same chat view as every session (streaming, drafts, chat mic, model switcher, hands-free dock). Hands-free works the same way in Helm as in any other chat (below).
  - **Finding things by topic** - Helm's `find` tool searches task titles and notes, session titles and chat messages, and the knowledge base, retrying with any of the words when no result has them all (`docs_search` does the same and says `matchedAnyWord`). You can describe a chat in your own words. To send, answer, stop, archive or mark a particular chat read, Helm uses the exact session link or ID it found; a short ref works only when it is unambiguous. `read_session` on a busy session reports its progress (how long, its last tool steps, what it is thinking about). Sessions a schedule started say so. Helm also gets the hands-free names list in its instructions.
  - **Native Bridge references** - agents link Bridge's own things as `bridge://session/<id>`, `bridge://task/<id>` and `bridge://doc/<path>` (plain app routes work too). Inline links keep the author's words and show live status. Hover or focus a link to see the current title. A standalone card shows the title first and the author's words below it if they differ. Both open in-app.
  - **One set of hands-free settings per Bridge** - names, voice, speed, patience, interruptions, announcements, and the browser's echo-safe and connection choices are saved on the Bridge (not in the browser), so the web and Tether use the same values. `GET /api/helm/settings` returns `{schemaVersion: 1, settings, voices, models}`; `PATCH` takes any subset of the fields in `UnifiedHelmSettings` and rejects unknown or invalid ones (speed 0.75–1.4, patience 0–1, a catalog voice). The endpoint still stores Tether's `model`, `typedReasoningEffort` and `spokenReasoningEffort` under `helm.legacy` and reads them back unchanged. These phone settings do not select a model or effort. A saved `modelRoles.helm` now applies only to **Helm brief**. If no Helm role was saved, a pre-role `helm.model` and its typed effort migrate to a custom **Helm brief** choice. Neither changes **New chats**. `GET /api/helm` carries `settingsSchemaVersion: 1`, so Tether knows to let the Bridge's saved voice settings apply. Voice settings apply at once to a running hands-free conversation.
  - **Ask Helm about a card** - Select **Ask Helm** on Home to open a new Helm chat with a snapshot of that card, even if it has no task. Expand **Sources** to inspect the references. Nothing is sent until you ask your own question. Helm receives the snapshot as background with your first message. After sending, select **Card** in the chat header (the newspaper icon in a narrow pane) to reopen the original, even after the brief changes.
  - **Room for chat** - On wide screens, select **Brief** in the Helm chat header to hide or show the overview. The Bridge remembers the choice for Home and Helm across reloads and wide-screen devices. With the brief hidden and three chats open, both columns are equally wide; the first chat spans both rows.
  - **Pin to Helm multi-view** - Right-click a task chat or Quick Chat (long-press on a phone), including rows under **Archived**. **Pin to Helm multi-view** opens Helm on that chat as soon as the pin is saved. **Unpin from Helm multi-view** leaves you in the list. On a phone, tap a Multiview tile to open the chat full screen. When another chat finishes with an unread reply, tap its banner to switch. Progress updates don't show a banner. Swipe to another chat or use the grid button to return. On desktop, click any chat title to preview it over the grid. The preview springs from its slot and back unless reduced motion is on. Click the dimmed background or press Escape to return. In either view, the expanded chat's title opens that chat inside its task, or on its own if it has no task. Right-click or hold the header for the same menu as its chat row. **Select** opens that list with the chat selected. In Helm, use **Archive and unpin chat** or **Unarchive chat** in the chat bar (in **…** on a phone). A ship's wheel marks pinned rows. Helm conversations have a pin control in the pane, the phone's **…** menu and **Helm chat history**. The Bridge saves one ordered pin list for all devices. Each browser's old local pins merge into it on first use, without undoing shared unpins. The focused pane stays local; pinned chats take priority after it when the grid fills. Swapping a chat out of view does not unpin it. Unpinning an open Helm leaves it open. Archiving a chat removes its pin. Restoring the chat doesn't bring the pin back. You can still pin a chat from **Archived** without moving or restoring it. Sending to an archived chat restores it as usual.
  - **Several at once** - **New Helm** opens another conversation beside the ones already open (up to 8). Desktop shows up to six panes (`HELM_GRID_MAX`), counting pinned chats too. Above that limit, the last pane lists the remaining chats with reply previews, questions first. Hover or focus a reply to highlight the pane it will replace. Click the reply or press Enter on it to replace that pane, or drag the row onto any other pane. On desktop, drag a pane by its title bar (except the buttons) or drag an overflow row onto another chat to swap places. The dotted grip also works on every pane, row and phone tile. Or activate the grip to choose a chat or restore the automatic layout. This tab remembers the arrangement across reloads; it does not reorder shared pins. New chats join after the arranged ones; previewing an overflow title leaves the grid in place. An upload, recording or unsent image prevents a pane from being swapped into overflow. Each pane has pin and archive, and Alt+number jumps to one. Each pane follows the newest output until you scroll back. Scroll to the bottom or choose **Jump to latest** to resume. On a phone, Helm shows a tile per open conversation and you tap or swipe between them. The phone app (Tether) still sees one current conversation.
  - **Monitoring a Helm conversation** - Select the timer beside the pin (beside **New Helm** on a phone) to see this chat's triggers and their next checks. The count includes running triggers. At zero, you can still see paused or stopped triggers and recent undelivered results. Otherwise the timer disappears. Open a row to pause or resume, or select **More** to edit or cancel. Task schedules and triggers that wake Helm itself stay in their own lists.
  - **Helm chat history** - Chats never expire. **Archive chat** removes a conversation from the active panes and unpins it. Select it in **Helm chat history** to restore the same Helm chat, transcript and original card. History includes empty chats and has no age or count limit. **Delete** permanently removes the chat. Conversations previously moved out of Helm by the old policy remain ordinary chats in **Archived**.
  - **Background looks** - Finished looks move to **Archived** after 7 days, except for the latest 5 runs. Pruning run details after 60 days does not remove the transcript. Restore it as an ordinary chat, not an automated look.
  - **The brief on Home** - Home (`/dashboard/home`) is Helm's brief. Each look uses **Settings → Models → Agent work → Helm brief**, also shown as **Brief model** in **Settings → Helm**. If the brief’s tier is empty or its model is unavailable, Helm tries your default chat model if it supports reasoning and has a listed price, then the highest-priced reasoning model within its automatic price limit. Helm looks over this Bridge and any peer Bridges configured in **Settings → Helm** at 08:00 and 18:00, on **Think again**, or when asked in chat (`refresh_brief`), and publishes once: a short summary, at most six things that need you, each with Helm's recommendation, evidence links and one-tap actions (answer a question with one of its own choices, send a drafted message, tick a checklist item, close tasks, open), batched proposals (on the weekly fresh look, up to two offers to tidy a task whose instructions hold dated stories or ids of past items, or whose notes or instructions have grown very long; the offer starts a chat on that task that proposes the changes and applies only what you pick, and **Tidy instructions and notes** in a task's menu starts the same chat), what it is watching, and replies it marked read because they needed nothing (undo for each; switch this off with *What Helm may do by itself → Nothing*). An answer or message shows its exact text before it is sent, and the question is checked again just before it is answered. While Helm is writing, a small ring and **Updating brief** appear beside the Home heading. From the task list, the phone’s **Home** tab spins for the brief and **Helm** spins for a reply; desktop’s **Home** shows either. An unread dot stays inside the ring when both states apply. The full lists stay one link away (**Everything**, `?view=classic`). A run is a hidden Bridge session with its own tools and `helm_publish`; publication is accepted once, only from the running run's own session, and only when every action points at something the run was shown. Runs left running by a restart are marked failed; a run is given up after 30 minutes. The Bridge scheduler delivers Helm's local-time slots without creating task schedules. Changing or disabling the schedule cancels any pending catch-up. Staged previews never think on a schedule and never change a peer Bridge; **Think again** still runs manually.
  - **Task updates** - The existing routine mode, **Edit local tasks, mark FYIs read**, lets scheduled, triggered and manual looks use the ordinary task tools before publishing. Helm checks the evidence, follows task instructions and can correct factual notes, advance a next step, clear a resolved wait, check off completed work or add work you already accepted. If a watcher says to recommend only, Helm should leave suggestions. Bridge limits which fields the tools accept and refuses a write if the task or checklist changed since Helm read it. Dates, instructions and other Bridges are outside that scope. **Nothing: only propose** disables these tools. Task edits take effect immediately; Undo for FYI reads does not reverse them.
  - **Outside sources** - **Settings → Helm → Sources Helm may read** lets the looks call chosen tools of this Bridge's local (command) MCP servers, such as a mail reader; only tools that declare themselves read-only (`readOnlyHint`, not destructive) can be chosen, and the server has to make sure of it. The Bridge is the MCP client: it starts each chosen server when a look begins (through the process host), offers the look one tool, `read_source`, that refuses anything not chosen, wraps every result in `<<<OUTSIDE_SOURCE …>>>` markers with a random id, caps each result (40K characters), each message (2 MB) and the look's total (240K characters), and ends the servers' process trees when the look ends or the Bridge shuts down. The packet tells the look when each source was last read by a look that published, so mail missed while a source was down is read next time. Everything a look writes is marked with the sources that may have shaped it, read in that look or carried in through memory or the last brief; Home shows which sources a look read, items say *From …*, What Helm knows shows *may draw on …*, and `helm_brief` hands those parts to Helm's chat marked as outside content.
  - **Helm's memory** - **What Helm knows** (`/helm/memory`) shows what every run starts from: your priorities and rules, one thread line per live task, people, dates and a standing picture (under 4,000 words), each with its source and when it was last confirmed. Memory points to tasks and conversations instead of copying them; each run is given only what changed since the last finished run (all of it on the last run of Sunday), and entries not confirmed for 30 days are sent back to be re-checked. Helm never changes or drops what you wrote or kept; it proposes new rules and priorities, which you keep or forget. Each kind has a size limit (priorities 15, rules 40, threads 120, people and dates 50). "Not for Helm", Done, answers and undos go back to the next run as feedback. The fast Helm chat reads the brief (`helm_brief`) and saves what you ask it to remember (`remember`). Peer Bridges are read over HTTP at the URL you configure (no redirects followed) and are only changed by your clicks.
- **Hands-free in any chat** - the hands-free button in a chat's composer, Helm's included, lets you talk to that chat and hear its replies. Hands-free is a layer on top of the chat, not a mode of it: the chat gets your words as ordinary messages, at its own model and effort, and writes ordinary replies; nothing about speech is added to its instructions. One chat listens at a time; the dock sits above that chat's composer and a pill follows you elsewhere.
  - **The layer's own model** - the *Hands-free* row in **Settings → Models** (Fast until you choose; on a tier it runs at `low`; if the tier has no model yet, the *Small jobs* model). Each call is a fresh helper session (`hands-free-model.ts`). It decides what each thing you said is for: send it to the chat (fixing only misheard names from the names list, never rephrasing), ignore it (talk not meant for the chat, shown in the dock as *Not sent* with **Send**), report progress, stop the work, repeat, read the whole reply, keep replies short, or leave. Without an answer it sends the words, as hands-free did before.
  - **Fixed phrases first** - "stop" / "be quiet" stops speech only; "cancel that" / "stop working" stops the chat's running work (only the run you meant); "how's it going" / "is it done yet" is answered from the run's activity and never sent to the chat; "say that again" and "read me the whole thing" are handled without the model, as are sleep and leaving. While the chat is working, anything else you say steers it.
  - **Replies and progress** - an acknowledgement ("On it.", "Got it, I'll pass that on.") as soon as the message is sent. Every run of the chat while hands-free is on is followed (typed ones too); when it finishes, a short plain reply is read word for word and a longer one is summarized with an offer to read the whole thing (say yes and long replies in that chat are read in full from then on). A long run says how it is going by itself at 20 s, 50 s and then every 90 s, from its tool steps; a question it asks is announced as on screen. Hands-free does not fall asleep while the chat is working, and what it wanted to say waits for a gap in your speech. If hands-free reconnects within five minutes, the layer knows, so "what did you say?" repeats the last thing said.
  - **Long speech stays complete** - recordings and long hands-free turns use recognition chunks capped at 20 seconds, including padding, even when steady noise hides pauses. This prevents the recognizer dropping whole sentences from oversized input.
  - **Hands-free from a phone app** - an HTTP voice client that reconnects to the same voice conversation within its 60-second grace is sent, again, every part of the current reply it has not started playing (the hello says `resendsAudio`); the web page keeps its own scheduled audio and is not. Short transcripts that repeat the assistant's own recent words count as echo, not barge-in. Tether starts hands-free with `helmSessionId` and reads it back in the hello; both still work (`sessionId` is the new name).
  - **Voice pipeline** - speech detection, Smart Turn end-of-turn detection, Parakeet speech recognition, and Kokoro voices run locally in an isolated engine process; only text reaches your Copilot model. Barge-in, sleep and the "Hey Bridge" wake phrase (the first spoken clause is at most 45 characters and speech synthesis gets half the CPU threads, so audio starts sooner), and announcements when chats Helm dispatched finish. Hands-free settings (voice, speed, patience, announcements, names list) are in **Settings → Voice** and the dock's settings button. Audio streams over WebSocket, falling back to HTTP POST + SSE for tunnels and proxies that block upgrades. Per-conversation JSONL logs live in `data/voice/logs`. `/voice` redirects to Helm.
- **Local speech engine** - one on-demand install (pinned, digest-verified packages and models listed in `src/server/voice/voice-catalog.ts`, stored in `data/voice`, override with `BRIDGE_VOICE_DIR`; the download button shows the size) from **Settings → Voice** or the first time you go hands-free. It powers both hands-free and the chat mic: where WebCodecs Opus is available (Chrome, Edge, desktop Firefox, Safari 26+), the browser encodes mono capture at 32 kbit/s as Ogg Opus while retaining a 16 kHz WAV fallback: about an eighth of the upload. Opus is lossy, so transcripts can differ slightly from WAV. Unsupported or failed encodings use WAV, and `BRIDGE_TRANSCRIPTION_OPUS_UPLOADS=false` disables compression for new recordings. Encoding uses a 48 kHz capture clock to preserve codec delay and exact recording length; then the engine transcribes recordings on the CPU with Parakeet Unified English (automatic punctuation; NVIDIA Open Model License), split at pauses so long clips never hold up a live conversation. For other languages, choose Parakeet v3 (25 European languages) in **Settings → Voice**, which downloads it. A machine set up before English became the default fetches it in the background when Bridge starts and keeps using v3 until the download is verified; if the download fails it stays on v3 and tries again at the next start, and choosing v3 stops it. The v3 files are left in place. Before a dictation sends, the server compares its words with the speech it detected: if detected speech goes without words for `SPEECH_GAP_HOLD_SECONDS` (`src/shared/chat-mic.ts`), or the check could not run, the transcript waits in the draft with a warning and, for a recording sent alone, a way to play it. A dictation held in a chat you have not opened raises a notice, including the next time the app starts, until you open the chat or close the notice. It keeps its recording and is removed after `VOICE_JOB_TERMINAL_RETENTION_MS` (`src/server/voice-job-manager.ts`) if you never open it. The check cannot see a single short word going missing or quiet speech the detector missed. A recording can run for 5 minutes (`BRIDGE_TRANSCRIPTION_MAX_DURATION_SECONDS`): the composer shows the clock against that limit and, on reaching it, stops and submits what it has. The engine process starts on first use, loads only the models a feature needs, and exits after 10 idle minutes.
- **Cancel a chat recording** - while the mic is starting or recording, **Cancel** (or Escape with focus in the composer) stops the microphone and discards its audio without transcribing or sending. Typed text, attachments and the selected send mode stay unchanged. Finish still sends the recording; once finishing or uploading begins, Cancel is no longer offered.
- **A finished recording sends** - pressing Finish, or reaching the length limit, acts like typing the words and pressing Enter. The paper-plane **Auto-send** toggle in the recording row turns that off for one recording: its words go to the composer unsent, and the next recording starts on again. In a working chat it goes in as a steering note, and an open question is skipped so the agent gets your words. With Auto-send on and nothing else in the composer, you can return to Multiview or swipe to another chat as soon as the server accepts the upload. Transcription and sending continue in the original chat. With text or attachments already there, it is transcribed in the browser, added to them and sent, so stay in the chat until then; leaving or reloading first keeps the words in the draft, unsent. Leaving the chat during a recording also puts what was captured in the draft. If the chat refuses the message for more than a moment, the words come back to the composer with the reason. A dictation that may be missing speech is the exception: it waits in the draft instead (see **Local speech engine**).
- **Speech engine setup on locked-down hosts** - the npm packages are fetched with the machine's own npm client (`npm pack`), so a private registry and its credentials, proxy and CA settings apply exactly as they did when Bridge itself was installed; the models come over HTTPS from GitHub Releases and Hugging Face. Everything is checked against a pinned digest whichever way it arrives. A host that can reach neither source can still be set up: copy the archives into `data/voice/downloads` (`npm pack <name>@<version>` produces the package files) and run setup again, which uses them without touching npm or the network. A failed setup names the file, the real reason (npm's error code or the connection error behind "fetch failed"), and those by-hand steps. If Node itself cannot connect because of a required proxy or TLS inspection, start Bridge with Node's own switches for that: `NODE_OPTIONS=--use-env-proxy` or `--use-system-ca` (Node 22.21+), or `NODE_EXTRA_CA_CERTS`.

## Architecture

Long-lived conversation, speech, usage and shutdown services are composed in `src/server/api-services.ts` before routes are registered, using the same startup path for production, isolated previews and test apps. The session manager owns runtime handles and cleanup; `session-capacity.ts` owns admission accounting. Client session events are projected into the query cache separately from transcript streaming, while chat history windows, viewport anchoring and live-tail following have focused owners.

```
┌────────────────────────────────────────────────────┐
│ Launcher (src/launcher.ts)                         │
│ - Supervises server + optional dev tunnel          │
│ - Handles self_restart / self_update               │
│ - Performs build, health checks, rollback          │
├────────────────────────────────────────────────────┤
│ Express server (src/server/)                       │
│ - REST API + SSE streams                           │
│ - Copilot SDK session manager + custom tools       │
│ - SQLite stores (tasks, triggers, settings, etc.) │
│ - Docs KB, browser tools, staging tools            │
├────────────────────────────────────────────────────┤
│ React client (src/client/)                         │
│ - Dashboard, task rail/panel, chat, docs, settings │
│ - React Query + streaming UI                       │
│ - Mobile-friendly touches like pull-to-refresh     │
└────────────────────────────────────────────────────┘
```

## Getting Started

### Prerequisites

- Node.js 22.12+ (uses `node:sqlite`)
- GitHub Copilot access, authenticated through `BRIDGE_COPILOT_GITHUB_TOKEN`, GitHub CLI, or a [Copilot CLI](https://github.com/github/copilot-cli) login
- [Dev Tunnel CLI](https://aka.ms/devtunnels) (optional, for remote access)
- Optional provider config for Azure DevOps, GitHub, or Linear if you want enriched work items and pull requests
- Optional desktop computer use, turned on from Settings > Assistant on a trusted local machine

### Install

```bash
git clone https://github.com/timstewartj/copilot-bridge.git
cd copilot-bridge
npm install
cp .env.example .env   # Edit .env with your settings if needed
```

The launcher and direct server entrypoint load `.env` automatically at startup. Existing exported environment variables still win over values from the file.

For Copilot SDK authentication, set `BRIDGE_COPILOT_GITHUB_TOKEN` if you want Bridge to use a dedicated token and skip stored-login/`gh` fallback. Leave it empty to keep the SDK default auth discovery, including GitHub CLI fallback.

Sign in once per account with `copilot login`. In Settings > Connections > Copilot accounts, you can check each plan and quota and switch accounts while chats are running. New chats and idle chats use the selected account right away. A running chat keeps its account until its work finishes, then uses the selected account on its next turn. The CLI saves the choice in its own config.

For the active GitHub.com account, the quota menu asks the Copilot runtime to read the exact balance from GitHub without passing a token to Bridge. This uses an internal SDK method and GitHub endpoint. If either is unavailable or the balance is incomplete, stale or for a different account, Bridge uses Copilot's public `account.getQuota()` instead. `~` marks estimates. The account picker uses that public API for each login. **Checked** is when Bridge read the quota; **Refresh** bypasses Bridge's cache, not Copilot's.

A non-empty `BRIDGE_COPILOT_GITHUB_TOKEN` fixes the account and turns switching off. Accounts borrowed from `gh` or token environment variables are not listed. Bridge uses that same SDK auth to host GitHub MCP `web_search`, so no PAT or separate OAuth app is needed for the built-in web-search path.

Use **Refresh models** in Settings > Models > Advanced while chats are running. Bridge checks that the new Copilot runtime uses the same account and has models available before it replaces the current list. If either check fails, you can keep working with the previous list. Refreshing the list does not change the model you picked for a chat.

GitHub work item and pull request enrichment reuses the same ambient auth: `BRIDGE_COPILOT_GITHUB_TOKEN`, then `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`. With no token available it still enriches public repositories anonymously. Fully qualified references (`owner/repo#123`, an issue/PR URL, or an `owner/repo` PR repository) work without any GitHub provider settings; the optional owner/default-repo settings only resolve short references like `123` or `repo#123`.

### Copilot Runtime

Bridge uses `@microsoft/copilot-sdk` in coding-agent mode. It explicitly spawns `@github/copilot` through the package's npm loader
so each backend owns its process tree, environment and working directory. When upgrading, pin the CLI named by the SDK manifest's
`copilotCliVersion` and align the shared transport and native dependencies in `package.json`. Install optional dependencies
(the npm default) so the platform-specific CLI and SDK packages are present; no separate CLI runtime override or
wrapper is needed. The SDK natively forwards GitHub MCP configuration, structured `ask_user` elicitation, and Bridge
tool-loading metadata.

When upgrading the SDK, pin `vscode-jsonrpc` and `koffi` to the exact versions its `package.json` lists, so npm keeps
one copy of each. The Bridge recognises a lost runtime connection with `instanceof ConnectionError`, which fails for
errors from a second `vscode-jsonrpc`; `copilot-runtime-contract.test.ts` checks this.

Automatic tool approvals are configured once per runtime handle using the CLI's native permission
mode, before tool initialization or prompt delivery. Bridge no longer answers each approval through
an SDK callback. Native policy refusal or initialization failure stops delivery explicitly; managed
restrictions and content exclusions remain runtime-enforced. Agent questions and Computer Use
confirmations keep their existing flows, and cloud-backed agentic memory stays disabled.

Copilot Fusion is the runtime's `auto` model with a routing tier. The runtime lists the tiers (Standard, High,
Max) beside its model catalog, and Bridge offers them as that model's effort levels, so the model picker shows
"Copilot Fusion" with those levels wherever a model and effort are chosen. Bridge passes the level to the runtime
as the session's Auto tier, not as a reasoning effort. The CLI enables Fusion for its own picker through an online
experiment that SDK hosts do not receive, so Bridge turns on the runtime's `DYNAMIC_AUTO_TIERS` and
`HYDRAFUSION_PLAN_V2` feature flags itself. Chats saved on the retired HydraFusion research preview move to
Fusion High when they resume.

The runtime holds a level change until the chat's next user turn and keeps it only in memory, so a chat closed or
restarted before that turn resumes on its old level. On resume Bridge stages the level it last saved for the chat
again, unless the chat's log shows a user turn or a model change since that choice.

At High and Max, Fusion can have another model review a step's answer and replace it, so the session log keeps
a turn's messages and tool calls only once the turn commits. While a turn runs, Bridge shows the runtime's
progress reports as its status: which model is on which step and how many tools have run.

Fusion reports a conservative budget for itself, but each step runs within the window of
the model doing it, and the runtime compacts at 80% of that window or when a switch moves the chat to a model it
no longer fits. The context meter therefore follows the window of the model that ran the last step; after a
model switch or a new Fusion limit (the server reports when, as `budgetChangedAt` with usage), the runtime's
budget stands until a step reports again.

### Packaged Release Mode

For teammate installs that should not require git history, build a release bundle:

```powershell
pwsh -NoProfile -File .\scripts\package-release.ps1 -IncludeNodeModules
```

That creates a `release\copilot-bridge-<version>-stable-win-x64.zip` package with root-level `start.ps1`, `stop.ps1`, `update.ps1`, `install-startup-task.ps1`, and `uninstall-startup-task.ps1` scripts plus their shared `release-common.ps1` helper. Release mode starts the compiled launcher from `dist\launcher.js`, skips startup `git pull`, disables git-backed self-update/staging tools, and stores durable state outside the app folder.

Use `-IncludeNodeModules` for teammate installs and update packages. It installs only the packaged server's runtime dependencies, listed in `scripts\release-runtime-dependencies.json`, into `app\node_modules` instead of copying the full repository dependency tree, including the SDK's optional platform-native runtime package. Packages built without `node_modules` are source-light bundles for manual installs only; `update.ps1` rejects them because it cannot safely start and health-check the new app without dependencies.

The packaging script writes a standard `.sha256` sidecar. Use `-Analyze` to generate package size/layout analysis, and `-SmokeTest` to validate the extracted package. When `-SmokeTest` is combined with `-IncludeNodeModules`, it starts the package with isolated temporary state, verifies `/api/health`, and stops it again:

```powershell
pwsh -NoProfile -File .\scripts\package-release.ps1 -IncludeNodeModules -Analyze -SmokeTest
```

For remote updates, `update.ps1 -DownloadUrl` requires an HTTPS URL and a matching `-ExpectedSha256` so the downloaded package is verified before install. Local `-PackagePath` updates can omit the hash, though providing one is still recommended.

GitHub Releases are the canonical release record for tags, release notes, release assets, and signed channel manifests. In-app updates use GitHub Release assets as the default machine-download source and verify a signed manifest before trusting any package URL or SHA. GitHub Actions artifacts are temporary CI outputs only, not the release distribution channel.

The `CI` GitHub Actions workflow validates pull requests and pushes. The `Preview Release` workflow runs automatically on pushes to `master` or `main`, generates a preview version such as `0.1.0-preview.184.1.g09b2447`, builds a runnable `preview` package, uploads workflow artifacts, publishes the package assets to an immutable `preview-<version>` prerelease, writes a signed `preview-win-x64.manifest.json` whose package URL points at that immutable prerelease, and updates the rolling `latest-preview` prerelease with the manifest/signature pointer, a PowerShell bootstrap installer, and a stable `copilot-bridge-preview-win-x64.zip` alias. Preview builds are installable, but they are not stable releases.

For first-time preview installs, use PowerShell:

```powershell
irm https://github.com/TimStewartJ/copilot-bridge/releases/download/latest-preview/install-preview.ps1 | iex
```

The installer requires Node.js 22.12+ on PATH or `BRIDGE_NODE_PATH`. It downloads the signed preview manifest, verifies the manifest signature, downloads the immutable package listed in that manifest, verifies the package SHA256, installs app files under `%LOCALAPPDATA%\Programs\CopilotBridge`, keeps durable data under `%LOCALAPPDATA%\CopilotBridge`, and starts Bridge. The stable zip alias is for manual download only; the signed manifest remains the trusted update source.

The `Release` GitHub Actions workflow is for official stable builds. It runs on demand, validates the app, calls the packaging script, uploads temporary workflow artifacts for inspection, writes a signed `stable-win-x64.manifest.json`, and can create a draft GitHub Release with the zip, SHA256 sidecar, package analysis, manifest, and detached signature. Use the draft release assets for distribution after reviewing the generated notes and package analysis.

Signed update manifests require an Ed25519 key pair. Generate one with:

```powershell
node .\scripts\generate-update-signing-key.mjs
```

Store the private key in GitHub Secrets as `BRIDGE_UPDATE_MANIFEST_PRIVATE_KEY_PEM`. Store the public key as a GitHub Actions variable or secret named `BRIDGE_UPDATE_MANIFEST_PUBLIC_KEY_PEM`; release packages embed that public key as `app\update-manifest-public-key.pem` so packaged installs can verify future update manifests. The app also supports `BRIDGE_UPDATE_MANIFEST_PUBLIC_KEY_BASE64`, `BRIDGE_UPDATE_MANIFEST_PUBLIC_KEY_PATH`, `BRIDGE_UPDATE_MANIFEST_STABLE_URL`, and `BRIDGE_UPDATE_MANIFEST_PREVIEW_URL` for explicit release config overrides.

Packaged installs expose **Settings > System > Release updates**. The app checks the stable or preview manifest, verifies its detached signature, and only then enables **Install and restart**. The install endpoint accepts only a channel, never an arbitrary URL from the browser. It re-checks the signed manifest server-side, launches the packaged `update.ps1` in a detached PowerShell process, downloads the verified zip, checks SHA256, stages an inactive release slot, refreshes wrapper scripts with backup/restore protection, queues launcher activation, and writes status to `data\update-status.json`.
Default release state lives under `%LOCALAPPDATA%\CopilotBridge`:

```text
%LOCALAPPDATA%\CopilotBridge\
  data\       # tasks, sessions, docs, settings, triggers
  config\     # release .env
  logs\
  backups\
```

The release boundary is intentional: app files can be replaced during updates, but user data stays in the per-user state folder. Use `BRIDGE_STATE_ROOT` to move that whole state root, or set `BRIDGE_DATA_DIR`, `BRIDGE_DOCS_DIR`, and `COPILOT_HOME` in `%LOCALAPPDATA%\CopilotBridge\config\.env` for finer control. Custom release paths must be absolute.

Changing launcher-owned release settings after the release launcher is already running requires a full `stop.ps1` then `start.ps1`. This includes `BRIDGE_DATA_DIR`, tunnel/webhook settings such as `BRIDGE_TUNNEL_NAMES` and `BRIDGE_WEBHOOK_URL`, and launcher log paths. Server-child config values can be reloaded with `self_restart`.

The launcher hosts the persistent dev tunnels listed in `BRIDGE_TUNNEL_NAMES` (comma or space separated); with the setting empty or unset it hosts none, for example when you use your own ingress. It keeps each tunnel running across server restarts and restarts it with bounded backoff after process or forwarding-health failures. The first name is the primary tunnel: its URL is published for staging links and notifications. Create a tunnel once with `devtunnel create <name>` and `devtunnel port create <name> -p 3333` before listing it. An older `.env` with `BRIDGE_TUNNEL_NAME` (and optionally `BRIDGE_ENABLE_TUNNEL=false`) keeps working until `BRIDGE_TUNNEL_NAMES` is set, and the launcher logs that it is deprecated.

Every minute, each tunnel checks the local server and then makes an authenticated request through its public URL to `/api/health`. HTTP 200 with Bridge JSON `ok=true` proves forwarding; a registered host or sign-in redirect alone does not. Connect-only probe tokens are cached in memory and renewed automatically before expiry using the existing CLI login (or the existing GitHub credential for a `github:` tunnel). They are not written to disk or logs, and redirects are never followed with a token. If a token is rejected, the launcher fetches a replacement and retries once. Credential failures are logged as unverified health and retried without restarting a host. A still-valid cached token can be used while renewal is unavailable.

Three forwarding failures in the last five verified observations recycle only that tunnel, after another local health check. An unanswered or reset authenticated request counts only when a separate unauthenticated request proves the public front door is reachable. DNS, TCP/TLS connection-establishment failures, rejected credentials, and slow but valid Bridge responses do not trigger recycling. Missing relay host status is unknown, not a disconnected host. Confirmed zero host connections retain a 15-second recovery grace period. Health-triggered recycling has at least five minutes between attempts and uses the existing 5-to-60-second startup backoff. SSH error output can wake a check but cannot make checks run faster than once a minute. The launcher logs the probe failure category, the recovery reason and the affected PID.

Dev Tunnels sends a visitor to one sign-in provider per tunnel, so mixing Microsoft and GitHub rules on one tunnel sends browsers without a cookie to the wrong sign-in page. To offer both, list two tunnels, each with one kind of rule. Each additional tunnel gets its own `tunnel-runtime-<name>.json` state file. The Bridge has no sign-in of its own, so each tunnel's access control is the whole security boundary.

A tunnel owned by a GitHub account can run next to tunnels owned by the devtunnel CLI's login: list it as `github:<name>`. The CLI holds one login at a time, so instead of using it the launcher reads the github.com credential that Git Credential Manager (or another git credential helper) stores for HTTPS, asks the Dev Tunnels API for a host token for that tunnel, and runs `devtunnel host <name>.<cluster> --access-token -` with the token on stdin. Host tokens expire; the launcher fetches the next one an hour before expiry and restarts the host with it, a gap of a few seconds. Prompts are disabled, so if the credential is missing, revoked or refused the launcher logs why and retries until you store a working one (see below). With owner-only access, only that GitHub account can open the tunnel. To create one, run `devtunnel user login -g`, `devtunnel create <name>` and `devtunnel port create <name> -p 3333`, then log the CLI back in to the account that owns your other tunnels.

When the tunnel belongs to a GitHub account other than the one your git pushes use, list it as `github:<account>/<name>`. The launcher then asks the credential helper for that account's credential (`username=<account>` in `git credential fill`). This also covers moving the Bridge to a second account when the first one reaches the Dev Tunnels bandwidth limit, without switching the CLI's login away from the account other tunnels on the machine use.

Dev Tunnels does not accept every GitHub token. In testing it accepted tokens with the `read:user` and `user:email` scopes (or `user`, which includes both) and answered HTTP 401 to the `repo`, `gist` and `workflow` token that Git Credential Manager's own browser sign-in stores, so `git credential-manager github login` does not give the launcher a usable credential. To store a working one, sign the GitHub CLI in as `<account>` with those scopes and hand its token to your credential helper:

```sh
gh auth login -h github.com -p ssh --skip-ssh-key -w -s read:user,user:email
printf 'protocol=https\nhost=github.com\nusername=<account>\npassword=%s\n\n' "$(gh auth token)" | git credential approve
```

In PowerShell the second command is ``"protocol=https`nhost=github.com`nusername=<account>`npassword=$(gh auth token)`n`n" | git credential approve``. `-p ssh --skip-ssh-key` keeps `gh` from editing your git configuration or uploading an SSH key. `gh auth logout` removes `gh`'s own copy of the token but does not revoke it, so the copy in your credential helper keeps working; revoke the token on GitHub when you stop using it.

To start the packaged release automatically when you sign in, run this from the extracted release root:

```powershell
.\install-startup-task.ps1
```

That registers a per-user Windows Scheduled Task that runs `start.ps1` at logon. It does not require admin rights for a normal per-user task. If you use a custom `BRIDGE_STATE_ROOT`, set it before installing the task or pass it explicitly:

```powershell
.\install-startup-task.ps1 -StateRoot "D:\BridgeState"
```

When you pass `-StateRoot`, the release root records that state root so `start.ps1` and `update.ps1` use the same durable data location.

If `.bridge-state-root` already exists, `update.ps1` and `install-startup-task.ps1` refuse to switch to a different `BRIDGE_STATE_ROOT` implicitly. Remove or edit `.bridge-state-root` intentionally before changing the active state root.

To remove the startup task later:

```powershell
.\uninstall-startup-task.ps1
```

### Run (Development)

```bash
npm run dev          # Launcher + server + tunnel/webhook support
npm run dev:server   # Server only
npm run dev:client   # Vite dev server with HMR
```

On Windows, `.\scripts\start-bridge.ps1` launches the durable outer supervisor
in the background; `-Wait` keeps the caller attached for Scheduled Task setups.
`.\scripts\stop-bridge.ps1`
writes an intentional-stop sentinel before terminating this checkout's process
tree, so the supervisor will not relaunch it. It stops the tree's roots before
their descendants, so nothing respawns mid-stop, and verifies process identities
against one process snapshot per pass. A normal
`.\scripts\start-bridge.ps1` explicitly clears that sentinel; to resume in
supervised mode, use `.\scripts\start-bridge.ps1 -Wait -ClearIntentionalStop`.

The bridge server listens on port `3333` by default. To use a different local app port, set `BRIDGE_PORT` in your shell or `.env` file before starting the launcher/server:

```bash
BRIDGE_PORT=4444
```

### Fastest Path to Value

If you are opening the bridge for the first time, keep it simple:

1. Run `npm run dev` to start the local workspace.
2. Go to **Settings** and pick your model, reasoning effort, theme, and favicon.
3. Skip Azure DevOps/GitHub/Linear setup for now if you want a clean local workspace.
4. Create a task, add a checklist item and a note, then start a task session.
5. Open **Docs** and create a page or collection entry to exercise the knowledge base.
6. Ask the agent to do something bridge-native, like create a trigger, rename the session, or search the web.

You can get a lot of value on first run without any external work-tracking provider setup: tasks, notes, tags, docs, triggers, and local Copilot sessions all work locally.

### Response Style and Prompt Settings

**Settings > Assistant** separates response style from identity and additional custom instructions. Response Style starts with **Natural and direct** guidance and **Adaptive** detail. Choose **Concise** or **Detailed** as a default, edit the guidance (up to 4,000 characters), or use **Reset to default**. Blank guidance uses the default. Settings save as they change, with Undo in the header; the guidance, identity and instruction text save when you press their own **Save**. **Your name** goes into chats, Helm and suggested chats, so they can call you by it; it stays in the local database, never in the repository.

Each new conversational session and fresh resume receives one stable `<response_style>` block and a separate, always-included `<response_quality>` block. Explicit requests for tone, detail, or output format override style defaults. Quality guidance covers supported claims, material uncertainty, independent judgment, and accurate reporting of research, changes, and tests; it is not disabled by style settings. Specialized machine-output workers keep their own prompts. Saving does not interrupt active or cached sessions; a cached chat picks up changes when its runtime handle is freshly resumed.

Every chat gets one **base method** (`src/server/base-method.ts`) in the native CLI prompt instead of the retired Engineer, Assistant and Monitor profiles: restate the goal, pick a procedure, prove the result on the real system, label claims, settle questions by experiment, get approval before irreversible or outward actions, and set a pass/fail finish condition before unattended work. The CLI's own coding rules stay on when the chat has a project folder. Behavior for a kind of work comes from **playbooks** (below). The base method does not change permissions or tool access. Browser routing lives in the shared browser block, rather than being repeated in research guidance.

### Playbooks

Playbooks are bundled skills in `skills/` whose frontmatter `metadata` marks them `bridge-kind: playbook`: Investigate, Bug fix, Feature, Refactor, PR to merge-ready, Research, Write, Decide, Plan a project, Watch, Sweep, Buy or book, Schedule it, Pick up, Pause, Unattended run, Improve and Measure. Helpers (`reflect`, `correct`, `review-unattended`, `panel-review`, `catch-up`, `verify-setup`, `voice`) are skills playbooks call or you run as `/name`; `voice` runs only as `/voice`. Playbook steps cite shared design and debugging rules by name, such as `(principles skill: Build the lever)`, which the bundled `principles` skill defines; `bundled-skills.test.ts` fails on a citation it does not define and on a principle nothing cites. A chat's first message lists the installed playbooks; for non-trivial work the agent calls `playbook_select`, which records the choice and returns the playbook's steps (plus steps this machine's skills add to it), and copies them into its todo list. The chat keeps its playbook for clarifications, but switches when the requested outcome changes—even on the same topic, such as moving from researching options to choosing one. Small, fully specified requests take the direct path (`"none"`); a brief aside leaves a named playbook in place, while a new small goal can replace it with Direct. A delegated agent can load a different playbook for its assignment without changing the chat's choice. It returns evidence to the parent rather than recording the whole chat as finished. The chat header shows the active playbook as a chip you can change; a task can pin one (`task_update` `playbook`, or the task's Playbook field) and a schedule can pin one (Watch and Sweep runs also get the previous run's report). The active playbook reaches the agent in a `<playbook>` section of the per-message `<bridge_context>` block, so changing it never invalidates the cached prompt.

A playbook ends with `verify_complete`, which refuses completion while evidence kinds the playbook requires (`bridge-evidence`) are missing, stores a completion report, adds one task history line and shows a Verified, Partly verified or Not verified card in the chat. A playbook marked `bridge-report: none` skips that card and says in its reply what it checked; Helm's own `helm` playbook does this.

Helm's chat starts every conversation on the `helm` playbook: read the latest state from primary sources before answering, including on follow-ups, and try to disprove each claim the user would act on before replying. Helm switches to another playbook with `playbook_select` when a conversation turns into research, a decision or other work; other chats are not offered `helm`.

Playbooks name roles (`code-host`, `ci`, `issue-tracker`, `messaging`, `writing-style`, `verify`, `deploy`) instead of services. A machine's own skills declare `bridge-roles` and `bridge-extends` in their metadata; the system prompt's `<skill_roles>` block lists which installed skill fills each role and which skills add steps to which playbook, and `<model_roles>` gives the helper and reviewer defaults from **Settings → Models** and explains how to draw second opinions and panels. **Settings → Skills** shows each skill's source, kind, roles and use count, edits home skills, copies a bundled or pack skill home to customize it (the home copy wins), and shows a home skill's git history. **Skill packs** add skills from a git repository (kept checked out under the data folder, refreshed on start when older than 12 hours) or a folder, optionally only for tasks with given tags.

On **Home → Everything**, expand **Review automated work** to see chats where triggers ran since you last wrote. **Review** starts `/review-unattended` in the chat. A reviewer checks for unsupported claims, skipped checks and risky actions, using a different model family when available. Unresolved issues appear directly in the reply. A clean review adds nothing to an automated update; if you asked for the review itself, you get a brief confirmation. **Dismiss** removes the chat from this list without stopping its triggers. Opening a chat keeps it available for review. Muted tasks and archived chats stay out of the list.

When the review confirms a finding that needs your decision, **Needs you** shows the finding, evidence and choice on both Home views. **Inspect run** opens the chat. **Mark handled** clears just that finding without approving or running anything. The evidence stays in the report. A routine run or a failed check alone never creates a review finding. The parent chat records each choice in `verify_complete` on a `reviewed` item with a `ref` and `reviewDecision`.

Changing task state travels with user messages, outside the stable system-prompt prefix. It includes completion criteria, open checklist items in their saved order, a completed count, and task and group notes: whole up to `TASK_NOTES_BRIEF_LENGTH` characters (`src/server/task-note-pages.ts`), and past that only their start, with `task_get_info` reading the rest in pages. Edits beyond the start still refresh its revision. `task_update` can change one passage with `notesEdit`, without reading or resending the rest. To replace notes that long whole, `task_update` and `task_group_update` need the `notesWriteToken` an agent gets by reading them to the end, so it can't overwrite text it hasn't read by mistake, or text someone changed after it read. Editing notes in the UI is unchanged. Related docs appear as a few links; `docs_search`, `docs_list` and `docs_db_schema` retrieve the rest instead of sending the whole library and its schemas with a chat. Completed item text stays available through `action_list` and the task UI. No stored checklist data is removed. An empty open checklist does not imply that the task is complete. Existing context refresh after compaction, truncation or undo is unchanged.

The settings API accepts `responseStyle: { detail: "adaptive" | "concise" | "detailed", guidance: string }`. Omitted fields within a supplied object use their defaults; `{}` resets the style. Unsupported keys, invalid types or detail values, and guidance longer than 4,000 characters after trimming are rejected without changing settings.

### Team runs

Beside **Chats**, choose **Start team**, then tap a linked chat or **Create coordinator**; the linked chat menu also opens the picker. Choosing sends nothing. The **Team** card links the coordinator, shows the run's status and accepted share, and lists each brief with its owner and state; expand a brief for its next step, question or report. **Manage** changes the coordinator or turns coordination off; briefs stay saved. The chat list marks the coordinator.

A brief is one record per key: owner chat, required result (`title`), next step and state (`open`, `working`, `returned`, `submitted`, `blocked`, `accepted` or withdrawn). Editing a brief changes it in place. Briefs outlast runs, so accepted work stays accepted for the next one.

#### Work through the coordinator

In the coordinator chat, ask for a plan or tell it to start: “Start the team now. Fix CSV quoting and test commas and quotes. Only edit the parser and tests.” Plans and questions start nothing. The coordinator calls `task_outcomes start` with the full goal and a pass/fail `done` condition (the task's done-when if omitted; the Team card shows it). `newChats` creates fresh workers; one active run per task. Briefs are the whole bar: workers and the coordinator add no scope beyond the goal. In any of its turns while the run is active it can:

- `assign` a brief (key, owner, title, next). State the result and check in a few sentences; cut detail rather than moving it into a file. Bridge sends the open brief as soon as its owner is idle. Omitting `ownerId` on a new brief recruits a fresh chat. Assigning again carries corrections or the answer to a blocked brief.
- `accept` a submitted brief it checked, `withdraw` one, or `conclude` with a summary and `complete` or `gap` coverage once nothing is running.
- Assign a check with `verifies: <key>` to have a submitted brief re-checked with fresh context: Bridge always recruits a new chat for it, never reuses that chat for other work, and gives it no task notes, history or checklist. The coordinator is prompted to check anything that matters this way before accepting it; Bridge does not enforce it.

A worker turn running over 45 minutes is flagged once on its brief and sent to the coordinator for review; assigning or withdrawing a running brief stops its turn so a stuck worker can be replaced.

Workers run their briefs in Autopilot. A worker proves its brief with its usual `verify_complete` report plus `outcome: {taskId, key}`, or records a question with `task_outcomes block`. Only a brief's owner can report on it. A block queues a review as soon as the coordinator is idle, even mid-turn. Proof goes back for review when the worker finishes. A turn that ends without either comes back as `returned` and waits for reassignment. If the coordinator goes idle with nothing open or running and no conclusion, Bridge sends one check-in; if it yields again, the run waits for it (**Waiting for the coordinator**).

Team turns follow normal chat rules. Bridge marks its own worker turns read, not coordinator turns or replies to you. Messages are delivered or queued as usual. Busy chats and pending questions wait. An open brief whose owner is archived, hidden or unlinked returns to the coordinator to reassign or withdraw. Task edits, deferral and errors do not end a run. A run ends only when the coordinator concludes, you press **Stop** on the card or in the coordinator chat, coordination is turned off or moved, or the task is closed. **Stop** in a worker chat ends only that job, which returns to the coordinator. Stop does not roll back edits; calls already sent can finish and incur charges. Chats a run created are archived when it ends unless busy or waiting on a question. Each run adds one task history entry with its result. Team chats are metered with no spending cap.

A Bridge restart does not end a run. On the next production boot, briefs cut off mid-turn are sent again with a note to check existing artifacts first, and the run takes over restart recovery for its chats so they get no separate "continue" prompt. If the Bridge goes down again within the restart cooldown (`BOOT_RESUME_COOLDOWN_MS`) of resuming, those briefs return to the coordinator instead. Staged previews never resume runs, and runs saved by the earlier team design end as **Interrupted**.

**Coordination** is an optional playbook under **Continuity** in the regular chat picker. Selecting it grants no role.

### Validate

```bash
npx vitest run <file> # targeted dev test
npm test              # full Vitest regression suite
npm run check:fast    # x-plat audit + design audit + client/server/package type-checking
npm run check:client  # design audit + client type-check + client lane
npm run check:server  # server type-check + server/shared lane
npm run check:packages # server + per-package type-check + in-tree package tests (src/packages)
npm run check:integration # type-check + API, workflow, persistence/lifecycle, and native process tests
npm run check:launcher # server type-check + launcher lane
npm run check:staging # server type-check + staging tooling lane + native process tests
npm run check:native  # server type-check + native process tests only
npm run check:browser # live view, upload, screenshot, drag and download against the installed agent-browser and a real browser (not part of check:pr)
npm run check:pr      # fast gate + all lanes + full build
npm run check:deploy  # PR gate + preview smoke
npm run test:slow-report # full Vitest pass + top slowest files
```

Use `check:fast` during day-to-day editing, then run the area-specific `check:*` lane that matches the work you touched. Use `check:pr` before asking for review or refreshing a branch, and reserve `check:deploy` for release-quality validation. Coverage is CI-owned: the GitHub Actions CI workflow runs `test:coverage` on PRs, pushes, manual dispatches, and its nightly schedule; local deploy validation still runs the full non-coverage test lanes through `check:pr`. Client type-checking (`npm run typecheck:client`) is a plain `tsc --noEmit` over `tsconfig.client.json` and must stay at zero diagnostics. Vitest forces `NODE_ENV=test` so launcher/staging validations inherited from a production process do not load production-only React test behavior.

Windows process-tree identity snapshots use `CreateToolhelp32Snapshot` and `GetProcessTimes` on a dedicated worker thread. They do not start PowerShell or query WMI/CIM. Native creation times retain the microsecond precision of persisted CIM markers. Unqueryable entries during process creation or exit are re-observed within the existing snapshot and fencing budgets. No process is signalled through an unknown identity, and unknown survivors never count as exited. Incomplete snapshots, recycled PIDs, and worker failures retain the existing refusal behavior. Snapshot, fencing, and RPC deadlines are unchanged; POSIX snapshots continue to use `ps`.

### Context tiers

Bridge passes Standard or Long context selection to the Copilot runtime without overriding token
limits. The runtime owns the effective input budget, compaction thresholds and persisted tier.
The context meter uses its live display allowance and buffer when available; recorded usage and SDK
defaults remain the fallback for unloaded sessions. Catalog prompt budgets describe the choices
before a session exists and do not enforce runtime limits.

### Sending a peer message over HTTP

Use `POST /api/sessions/:id/peer-messages` for agent-to-agent messages. The path names the
recipient. Unlike `POST /api/chat`, this sends from the agent in another chat and does not
record user activity. Both IDs must refer to distinct local chats (including API scratch
chats). Annex workers and internal service chats are not supported. **Trusted clients only:**
Bridge checks that the sender exists and supplies its name, but does not authenticate the
caller as that session. Use `session_send` inside a chat to bind the sender to the invocation.

```http
POST /api/sessions/22222222-2222-4222-8222-222222222222/peer-messages
Content-Type: application/json

{
  "senderSessionId": "11111111-1111-4111-8111-111111111111",
  "message": "Review the proposed change and report any issues.",
  "kind": "request",
  "watch": true,
  "requestId": "review-42"
}
```

Only `senderSessionId` and `message` are required. No slash commands, attachments or sender
metadata. The native limit is 16 KiB including the header. `kind` is `request` (default),
`update` or `result`. Like `session_send`, only requests inherit an earlier watch. Set
`watch: true` to send the result back to the sender chat, not the HTTP connection.

`202` returns `sessionId`, `peerId`, `delivery` and `watching`. `accepted` or `steered`
means the runtime took the message, not that the agent read it. `queued` and
`queued_behind_question` mean wait; `confirming` means an earlier send was attempted but
Bridge has not yet confirmed it in the transcript. Do not resend. A watch can be refused independently
(`watchRefused`). Read `GET /api/sessions/:id/messages-fast` for the recipient's
`coordination` entry with `coordination.deliveryId` equal to `peerId`.

Supply a fresh `requestId` (1-128 ASCII letters, digits, hyphens or underscores) per send.
After a lost response, retry with the same ID, sender and payload. Bridge deduplicates while
it retains the receipt (see `DEFER_TERMINAL_RETENTION_MS`). A replay reports current delivery
and watch state. Without an ID each call is a new send. Invalid input returns `400`, a missing
chat `404`, and a conflict or refusal `409`. If `code` is `unconfirmed`, the send may have
succeeded; inspect the recipient before retrying, and never retry with a new ID.

### Resetting a task's history

`POST /api/tasks/:id/history/reset` (no body) gives a long-running task an empty history. It moves
every entry into an archive in one step, so the task panel, `task_history_list` and the context
new messages carry start fresh. The response is `{ "archive": { "id", "archivedAt",
"entryCount", "firstEntryAt", "lastEntryAt" } }`, or `{ "archive": null }` when there was nothing to
move. Repeating the call is safe, and each reset with entries makes its own archive.

There is no agent tool for this, and nothing tells agents that an archive exists. To look back:

- `GET /api/tasks/:id/history/archives` lists the task's archives, newest first.
- `GET /api/tasks/:id/history/archives/:archiveId` returns every entry in one, newest first.

A reset does not touch the task's chats, notes, checklist or completion reports, so old chats
still hold what was said in them. Archives stay in the Bridge database and are deleted with the task.

### Moving chats to another model

Open **Settings > Models > Move chats**, or search Settings for **Move chats**. Select one or more source
models or **Select all**, then choose a tier or **Custom**. A tier applies its current model, effort and
context; it does not link the chats to future tier changes. Custom lets you keep each chat's settings
where supported. Chats already on the destination are excluded unless you apply an effort or context.
Review the count and choose **Move**. You can close the dialog while it runs; reopen it to see progress or stop.

The count covers non-archived chats outside archived tasks by default. Turn on **Include archived chats and tasks**
to count and move archived chats and chats in archived tasks too. They stay archived. The choice applies to this move and its retries.
Both scopes include Helm conversations; an archived Helm conversation counts as archived. Neither includes
temporary worker sessions or the runs that write Helm's brief.
The model for new chats, trigger-started chats, trigger workers and sub-agents is a setting of its own and does not
change.

The server takes the chats one at a time, most recent first, through the same switch the model picker in
a chat uses. A chat that is not loaded is loaded for the switch and unloaded again. Without overrides, each chat keeps its
reasoning effort when the new model supports it and otherwise gets the nearest level the new model has; a chat on long
context keeps it when the new model offers long context. A chat is left as it is, and reported, when:

| Outcome | Meaning |
| --- | --- |
| `busy` | A turn or another operation was in flight. |
| `needs-compaction` | The conversation does not fit the new model and `compact` was not set. |
| `changed` | The chat left the source model, or it or its task was archived during a move that excludes archived chats. |
| `failed` | The switch raised an error or the runtime did not apply it. |

Three failures in a row stop the move (`status: "stopped"`), so a runtime that is down does not fail every
chat in turn. **Retry** tries only busy, failed or untried chats from the original move. **Compact and move**
tries only the chats reported as too long. Both recheck each chat's original source and keep the other
results. One move runs at a time. **Last results** is available until another move starts or the server restarts.

| Request | Purpose |
| --- | --- |
| `GET /api/session-model-move/models` | Chats per model: `{ scannedAt, sessionCount, unknownCount, models: [{ model, sessionCount, busyCount }] }`. Set `includeArchived=true` to include archived chats and chats in archived tasks. Dry runs and moves reuse the count for the same scope; `refresh=true` reads again. |
| `POST /api/session-model-move` | Body `{ fromModels, toModel, includeArchived?, reasoningEffort?, contextTier?, compact?, sessionIds?, dryRun? }`. Give a non-empty `fromModels` array or a single `fromModel` string, not both. Only `includeArchived: true` includes archived chats and chats in archived tasks. `dryRun: true` answers 200 with the chats that would move. Otherwise it answers 202 with `{ job }` and the move runs in the background. 400 for a body it cannot use or a `toModel` the runtime does not offer, 409 with the running `job` while another move runs. |
| `GET /api/session-model-move` | `{ job }` for the running or last move, or `{ job: null }`. The job has `status` (`running`, `completed`, `cancelled`, `stopped`), `total`, `processed`, `counts` per outcome, and `results` with one entry per chat. |
| `POST /api/session-model-move/cancel` | Stops after the chat being switched. Chats already moved stay moved. Send `{ jobId }` to refuse a stale Stop (409). |

Plans and jobs report `fromModels` and keep `fromModel` as the first effective source. Each planned
chat has a `model`. To retry, POST only `{ retryJobId, compact }` to the same endpoint, with the last
job's `id` and `compact: false` for **Retry** or `true` for **Compact and move**. The response has a
new job ID, with cumulative counts and results. Stale retries are refused.

`reasoningEffort` and `contextTier` apply to every moved chat. `compact: true` compacts a conversation that
does not fit and then moves it, which costs a model call on the old model. `sessionIds` limits the move to
those chats; each result carries `previousModel`. Moved chats also report `previousReasoningEffort`
and `previousContextTier` when known, so a script can group chats by their original settings to put them back.

```powershell
$api = "http://localhost:3333/api/session-model-move"
$move = @{ fromModels = @("old-model-id", "other-model-id"); toModel = "new-model-id" }

# What would move
Invoke-RestMethod "$api" -Method Post -ContentType "application/json" -Body (@{ dryRun = $true } + $move | ConvertTo-Json)

# Move, then wait for the result
Invoke-RestMethod "$api" -Method Post -ContentType "application/json" -Body ($move | ConvertTo-Json) | Out-Null
do { Start-Sleep 5; $job = (Invoke-RestMethod "$api").job } while ($job.status -eq "running")
$job.counts
$job.results | Where-Object outcome -ne "moved" | Format-Table title, outcome, detail
```

### Pagination query parameters

The GET endpoints `/api/triggers/:id/chats`, `/api/docs/search`, and
`/api/docs/db/*folder` validate `limit` as a positive integer and `offset` as a
non-negative integer. Negative, fractional, non-numeric, and unsafe integer values
return HTTP 400 with an `{ "error": "..." }` body; `limit=0` is invalid, while
`offset=0` is valid. Omitted parameters retain these defaults:

| Endpoint | Default limit | Maximum limit | Default offset |
| --- | --- | --- | --- |
| Trigger chats | 20 | 100 | 0 |
| Docs search | 50 | 200 | 0 |
| Docs database entries | 10000 | 10000 | 0 |

Valid limits above the endpoint maximum are clamped. Offsets accept integers up
to `Number.MAX_SAFE_INTEGER`.

### Context and prompt-cache diagnostics

Resumes still pending at 30 seconds emit `session.resume.diagnostic` spans with
attempt/session identity, purpose, backend generation/PID, elapsed time and
connection state. One 5-second ping observes responsiveness without triggering
recovery. The unchanged 60-second timeout and eventual backend result are recorded;
`wrapperEnded` distinguishes settlement after Bridge stopped waiting (including
fencing). Fast resumes emit nothing; payloads and raw errors are excluded.
Ping success does not prove resume progress, nor timeout a deadlock. These
diagnostics cannot identify the native lock owner or guarantee a root cause.

`BRIDGE_SUPPRESS_PASSIVE_RESUME_EVENTS=true` enables a temporary workaround for
Copilot's native resume/MCP callback deadlock. It suppresses `session.resume` only
when the chat navigation warmup endpoint reconnects an idle session. Warming and
cache reuse still run; the next send uses that handle without a second resume.
The skipped event is a lifecycle/settings snapshot, not conversation history:
native resume-related side effects and metrics are omitted for that attachment.
Fork warmups, cold sends, reloads, model switches, and interrupted-run recovery
remain unchanged. This is containment, not a correction to the native locks.
The switch defaults to false; invalid values warn and leave it disabled. It is
read from the manager's runtime environment at startup. Set false/unset and
restart the server to restore normal events on subsequent warmups. Successful
`session.warm.coldResume`/`session.warm` spans include `source` and
`resumeEventSuppressed` so the selected path can be verified without payloads.

Copilot `assistant.usage` and shutdown metrics count cache reads/writes within
input tokens and reasoning within output tokens. Context occupancy uses explicit
context counts, not those per-call or cumulative usage totals. Other normalized
usage shapes retain their existing additive contract.

`session.prompt.applied` compares only accepted SDK-handle configurations, including
the latest retained applied span after restart. Warm handle reuse emits no new
applied span. Telemetry pruning removes that historical baseline; malformed or
unreadable history is marked in `previousRead`. Applied and cache-break spans carry
a process startup marker. Cache-break reasons remain hashed with category `unknown`
because the installed runtime exposes open strings, not verified reason constants.
Changed cache-field names remain counts only. Event/agent IDs are bounded, model
and agent names are hashed, and request snapshots are never recorded. API/provider
call IDs are available on usage events, not cache-break events.

### Session list

`src/server/session-list.ts` owns the list behind `GET /api/sessions`, `/api/tasks/overview`,
`/api/home` and Helm. It keeps two things apart:

- **Rows that are built** hold what changes only structurally: which sessions exist, their
  names, workspaces, plan file and log size. A build reads the CLI catalog (filtered in its
  worker thread), the session folders, and one `workspace.yaml` and two stats per listed
  session. The active list and the list that includes archived sessions are built and kept
  separately. Rows are served until something a build reads is announced (a session created,
  forked, deleted, renamed, restored from the archive, a workspace change, a task change) or
  until they are 30 seconds old; old rows are still served at once and replaced by one build
  in the background, which is how changes nobody announces (a new plan file, a growing log,
  a session the CLI created by itself) show up. A session whose creation has answered with its
  id but whose runtime has not finished has no folder yet; a build takes it from
  `SessionManager.listPendingSessionCreationIds()` as a bare row, so it is listed as soon as it
  is linked or running, and the creation's own announcement replaces or removes the row.
- **Everything else is read per response**, by session id, for the rows in hand: run state,
  questions, archived flag and time, activity and read times, task links, the trigger that
  started the chat and whether it is still active, the chat's triggers, intent. Archiving, reading, linking or adding a trigger therefore needs no
  build and shows in the very next response. A session that only now became worth listing is
  shown at once without its file-backed details, and that response starts one background build
  that adds them; a session builds leave without details does not ask again.

At most one build per list runs at a time. Every announcement increments a counter; a build
notes the counter before its first read, and a request is only served rows or a build whose
note is at least the counter at the request's arrival. A burst of announcements during a build
costs one more build, started when the running one ends, whoever is waiting. A request whose
client has gone is not answered.

No response and no build of the active list reads a whole table (`bridge_session_state`,
`read_state`, `task_sessions`); stores offer keyed reads for that (`listMetaFor`,
`getReadStateFor`, `listTaskLinksBySession`, `listWorkspacesFor`). This matters because the
synchronous part of a list read blocks the server's main thread, and stretches many times over
when the machine is busy. Only a list of more than 8,000 sessions, in practice the one that
includes archived sessions, scans the tables, because that is then cheaper than a lookup per id. `GET /api/tasks/:id/archived-sessions` pages the task's archived links in SQLite and
reads only the page's sessions. Anything else that asks about particular sessions (the trigger
and outbox runners, trigger chat retention, a trigger's chat list) reads those sessions' folders with
`SessionManager.readSessionsFromDisk` instead of listing all of them. The runners and
trigger chat retention, which end or prune work for a session that is gone, pass `failOnReadError`:
only a missing folder or file counts as gone, and any other read error leaves the work as it is.

Spans: `session.enrichedList.cache` (one per list read: `hit`, `stale-served`, `coalesced`,
`miss`), `session.enrichedList.build` (`stored`, or `discarded` when an announcement arrived
during it), `session.enrichedList.invalidate` (reason and which lists), `session.cliCatalog.list`,
`session.listFromDisk.enumerate`, `session.listFromDisk`, `session.workspaceNameOverlay`, and
`http.request.operation` with operation `sessions.enrichedList` (the wait for rows) and
`sessions.overlay` (the synchronous per-response work).

### Cross-Platform Test Rules

- Use the shared helpers in `src/server/__tests__/test-paths.ts` for fake homes, normalized path assertions, and fake executable paths.
- Do not hardcode Unix-only fixtures like `/tmp/...` or `/usr/bin/...` in tests.
- Do not skip Windows with `skipIf(isWindows)` when the behavior can be tested with mocks instead.
- Prefer mocking failure paths over Unix-only filesystem tricks like `chmod`.
- Name a test `*.native.test.ts` when it drives real OS process trees (PowerShell/CIM snapshots, `taskkill`, staged backend children, the Copilot CLI). Only the `native` project runs those; on Windows it runs one file at a time after the parallel projects finish.
- Wait for a completion signal (a returned promise, a settle hook, or a lifecycle callback) instead of polling for background work. When polling is unavoidable, `vi.waitFor` has a shared 20s hang-guard budget; do not tighten it for real I/O.
- Tests never see the live Bridge runtime environment: the shared Vitest config strips inherited `BRIDGE_*`, `COPILOT_*`, and GitHub token variables, so stub what a test needs with `vi.stubEnv()` or `withTestEnv()`.
- Native permission checks share one isolated CLI runtime and shut down through the SDK. A scripted loopback provider persists the conversation needed for cold-resume coverage without cloud inference; process-tree fencing is tested separately. Register async fixture cleanup with `registerTestAppCleanup`; explicit cleanup and `afterEach` join setup and shutdown before temporary files are removed. Disable implicit client startup so a timed-out test cannot restart its runtime after cleanup.
- Self-update validates in a Git-free release-slot copy. Source-management tests must model checkout metadata explicitly: use `withTestSourceCheckout()` from `test-paths.ts` in a file-local `node:fs` mock. This includes integration tests that assert retained staging tools, such as `native-home-routes.test.ts`, not just staging-specific tests. It supplies only this source tree's `.git` marker and delegates other paths; do not restore inherited runtime settings or assume host Git metadata exists. Keep release-mode assertions that those tools remain hidden.
- `staging_preview` runs `npm run check:pr` itself (and `staging_deploy` does when preview validation was skipped or invalidated), so do not run it by hand right before them. `preview:smoke` checks the staged preview/backend without re-running validation by default; use `npm run preview:smoke:full` to validate and smoke in one command.
- `npm run verify:preview -- --url <base>/staging/<prefix>/ [--out <dir>] [--no-screens] [--chat]` checks a preview that is already served, from the outside: API reads, synthetic fixtures it deletes again (only on a staging preview; other targets need `--read-only`), an optional live chat turn, and agent-browser screenshots of the main screens at phone and desktop sizes in light and dark theme. It prints a JSON summary and exits non-zero on any failure. The project skill `.github/skills/bridge-verify` maps each Bridge area to how to prove it live.

### Design System

Every client screen is built from `src/client/design/`: `tokens.ts` holds the class recipes, `primitives.tsx` the components, and its `README.md` the rules. Opaque canvas, pane, group, inset, selection and overlay roles make loaded task lists and views distinguishable. Use one neutral group per logical region, divided unboxed rows and values, and insets for controls/raw details; never nest same-level groups or Panels. Layout and type carry hierarchy without illegibly faint text. Shadows stay on overlays, accent is never an action fill, and each screen has one primary action.

- `npm run test:design-audit` scans the client source in `check:fast`, `check:client` and `check:pr`. Plain `npm test` checks the audit rules on fixtures, not the entire tree. Every runtime client screen is held to the audit; the migration backlog is empty.
- Never add a file to `src/client/design/audit-pending.ts`; the tests require it to remain empty. Surface tests require enabled text/state roles to reach 4.5:1, composed badge tints to remain readable, and input boundaries to reach 3:1 in both themes.
- `npx tsx src/client/design/audit.ts --explain <file>` lists what a file still breaks.

Search keeps the query/source filters fixed above a single results scroller, with plain document
excerpts and literal chat excerpts. Ctrl/⌘ K opens it from anywhere; with nothing typed it lists
unread chats, and arrow keys reach the result rows. Settings keeps long instruction fields behind disclosures,
uses a mobile category selector, and exposes live quota from the mobile header. Drafts save only
changed fields; theme selection is a reversible preview until Save, and passive model-catalog reads
do not change saved preferences or create an unsaved-changes warning.

### Build

```bash
npm run build        # Build client + server
npm run build:client # Vite build only
npm run build:server # TypeScript compile only
```

### Runtime session retirement

Each evicted handle has one retirement episode, identified by a lease and backend
generation. Bridge calls the adapter's required, single-flight `release()`; the
runtime owns task teardown. Retirement does not enumerate/cancel/remove tasks or
delete transcripts. Live task monitoring, user cancellation, and active-parent
capacity reaping remain separate.

Release waits for already-running raw task operations, not their timeout wrappers.
After five seconds without confirmed release, the handle is quarantined. New work
is held; existing runs get the remainder of a 60-second retirement budget.
Late release can clear quarantine before recycling, but timeout never clears ownership.

At that deadline the Bridge first checks that it is not itself behind on the runtime's
replies (see the rule above [Backend loss records](#backend-loss-records)), which can
add one more minute. Then `cleanup-stalled` follows the transport recovery path:
retain the owner, confirm its `fence()`, discard old handles
and reservations, then own/start the replacement. Recovery retries fencing that could
not observe or finish in time (a timed-out snapshot or observation, an exhausted
deadline, unknown survivor status, or a taskkill that ran out of time) with backoff for
up to five minutes. Processes a failed attempt may already have signalled stay
unverified: the next attempt re-checks them with one process-table read and terminates
any that are still alive before it acknowledges, because a killed parent orphans its
surviving children. Unknown ownership, unverifiable identities, and processes that
outlive their kill block recovery immediately. Failed candidate startup followed by
confirmed candidate fencing permits at most two more start attempts. A blocked recovery
publishes `agentBackend.recoveryBlockedAt`; the launcher force-restarts a server that
has reported it for 60 seconds, at most three times per hour, and only reports (log
plus optional webhook) when that budget is spent or automatic recovery is suppressed.
Shutdown can always reach the current owner.
Accepted interactive work uses the existing continuation/cooldown policy; quiet
defer turns are not automatically continued. Expiring a resume barrier also requires
fenced recovery rather than admitting another handle.

**Contract limit:** release acknowledges SDK handle ownership, not zero remaining OS
processes. Linux experiments on SDK 1.0.13 / CLI 1.0.84-3 found attached children
draining for about five seconds after release, even with the former reaper or an
additional native close call. Do not infer process exit from an empty task list,
successful resume, or healthy ping.

### Autopilot completion

When an Autopilot run records a playbook report, its finish card shows the report status.
**View evidence** jumps to that report in the chat. If the run explicitly selected a playbook but
recorded no matching report, the card says so. Direct requests and runs whose boundaries are
unclear in the loaded history keep their usual finish card. This does not change when Autopilot stops.

The CLI keeps `task_complete` listed once a chat has used Autopilot, including after a cold resume.
The Bridge leaves the tool list alone, because changing it discards the chat's prompt cache.
Outside Autopilot, a call to `task_complete` is answered with a note that tells the agent whether
to finish (`src/server/tool-result-hook.ts`).

### Persistent Autopilot

Choose **Persistent** for a new chat, or turn on Autopilot and select **Use Persistent** in a chat.
Holding Send (or Finish when dictating) also offers **Send with Persistent**. Nothing to configure.
The choice applies to this run, including steering, not subsequent requests. A model comparison
won't run. You can still steer or stop it.

Bridge asks the agent to test its assumptions, improve the result, follow pending work through to
completion, and do the useful next step before it calls `task_complete`. The agent judges when
further work stops helping. It uses normal Copilot Autopilot, not a special model or reasoning
level. The agent gets a rolling UTC planning deadline, 24 hours ahead. After 12 hours, the next
root tool result or prompt transformation can refresh it. No timer wakes the model. User deadlines
come first. The agent can finish early. Bridge imposes no time or spending limits on Persistent;
normal usage reporting and provider limits still apply.

**Use Persistent** on a working Autopilot run switches at the next CLI context boundary. If the
run finishes first, it stays finished. Sending ordinary feedback doesn't change the mode. Only
an acknowledged switch changes the label; it never sends an extra review pass. Web Stop names
the run on screen so a delayed click cannot stop another request.

A successful CLI stop for the current request, including any steering, ends the run. An idle event or attempted completion
alone doesn't confirm success. If the CLI goes idle without confirmation, **Interrupted** offers
**Resume** to continue the work in a new Persistent run.

`{kind: "persistent"}` travels with the prompt through chat, voice and resend (`send-mode.ts`).
Older clients and saved sends with explicit `custom-autopilot` minimums retain their original
meaning; they don't silently opt in to Persistent.

### Messages the agent never got

A chat message is recorded (`unsent_chat_messages`, `src/server/unsent-message-store.ts`) when its
turn starts and dropped once the runtime has saved it. If the turn ends first (Stop while the chat
is still starting, a failed start, or a Bridge restart), the message stays in the chat where it was
sent, marked "Not sent", with Resend (a new message at the end; one device wins). Edit (back to the
composer) and Discard are in the message's menu. The run adds no "Stopped" card of its own, since
nothing ran. Stop never deletes a chat, and a first send is only rolled back when the server refused
it, not when the answer was lost on the way.

Stop before anything reached the runtime ends the run at once, and nothing is sent after it. A
message sent right after waits for the stopped run to let go of the chat (up to 45 s) and then
starts normally instead of being queued. A repeated `clientMessageId` is never run twice.

A Bridge-made chat whose runtime never saved a message cannot be resumed (the runtime answers
"Session not found"); it is created again under the same id with its model, playbook and
launch agent. Spoken messages and agent-to-chat messages are not kept this way.

### Agent questions

A question an agent asks with `ask_user` is shown as a form in the chat and on Home, and the
turn waits for the answer. A chat that is waiting counts as working, so it also holds a
pending restart. Bridge answers in the user's place in two cases.

A question asked while the chat is in Autopilot is answered at once without a form in chat
or on Home. The Copilot CLI's own autopilot handling of
`ask_user` does not apply when the host shows the form, as Bridge does (measured on CLI
1.0.89), so Bridge does it.

A question nobody answers for 30 minutes is answered so the turn can go on
(`PENDING_INTERACTION_AUTO_ANSWER_MS` in `src/server/session-manager.ts`). Of 303 questions
acted on in six weeks of sessions, 295 were reached within 30 minutes and all within an hour.

Both replies (`src/shared/automatic-answer.ts`) tell the agent to work on its own and not to
do anything that needs the user's explicit confirmation, because the reply is not an
approval. The transcript marks such a question "Autopilot went on without you" or "not
answered, the run went on without you".

Only the agent's own form gets a reply. Anything else, such as a question from an MCP
server, is left for the user in Autopilot too and is cancelled after the 30 minutes. If the
runtime does not take an Autopilot reply, the question is shown like any other.

### Shell passwords

When a shell command the agent runs asks for a password or an answer (`sudo -A`, `ssh`,
`git` over HTTPS), the chat shows a card with the program, the command and its prompt: a
masked field for a password, a text field for a value, or Yes/No for a confirmation such as
an ssh host-key check. It also shows on Home and counts as a chat that needs you. The answer
goes to that command only (`POST /api/sessions/:sessionId/shell-auth/:requestId/respond`):
the model never sees it, and Bridge does not log, store or send it back. Bridge never answers
these prompts itself, not even in Autopilot; the card goes away when the command stops
waiting, the run ends or the chat is unloaded. Only chats a person can answer get this
(`ShellAuthRequests` in `src/server/shell-auth-requests.ts`). Trigger workers and helper
sessions do not, so such a command fails there for lack of a terminal.

### Background commands

An agent can start a shell command in the background (or a foreground one can outlive its
wait), end its turn, and be woken by the runtime when the command finishes. The command runs
inside the session's runtime handle, the runtime reports `processing: false` while it runs,
and a resumed session knows nothing about it. Without help the agent would never hear of a
command its session lost.

What ends the command depends on how the session loses it:

| How the session loses the command | The command's process |
|---|---|
| The Bridge releases the session's handle (eviction, reload, settings refresh) | Stopped by the runtime |
| The runtime is stopped in an orderly way (a graceful Bridge shutdown) | Stopped by the runtime within a few seconds |
| The server or the runtime dies without that (a crash, a kill of one process) | Keeps running with no session attached |

`copilot-background-commands.native.test.ts` pins the first row and how the runtime lists
commands against the installed CLI. The other two rows were measured by hand on CLI 1.0.89.

- **Kept loaded.** A session with a background command that started within the last 45
  minutes counts as working: idle eviction, cache trimming, manual idle eviction and
  restart-when-idle all wait for it, and for 10 seconds after it ends, while the runtime
  starts the turn that reports the result. Model refreshes and account switches can proceed:
  the previous runtime keeps the protected session until its work finishes. The chat can
  still show idle between turns. The window is `BACKGROUND_COMMAND_PROTECT_MS` in
  `src/server/background-commands.ts`. Of the background commands that finished in a
  month of sessions, 99% took less; a command that never finishes (a dev server, a
  watcher) must not pin a session or hold restarts for longer. Two kinds of command are
  not tracked: a foreground command whose tool call is still waiting on it (the runtime
  lists it with execution mode `sync`, and the run in flight already keeps the session),
  and a detached command, which outlives the handle.
- **Reported when lost.** A session that loses a running command gets a one-time
  `<bridge_notice>` in front of its next message naming the commands. The notice says a
  command was stopped only when the Bridge released its handle. A command still marked
  running at boot, or one whose runtime was lost under a running server, is reported as
  possibly still running, with its process ID: the Bridge cannot tell an orderly stop
  from a crash afterwards, so the agent is told to look for the process before it reruns
  the command. The notice travels with the user message, never in the system prompt.
- **Woken when it was waiting.** If the lost command was still inside the window and
  the session is not archived, the notice is sent as a message of its own, so the agent
  reruns what it needs instead of waiting for a completion that will not come. A session
  that is being reloaded gets it once it is loaded again. One wake per session per 10
  minutes; a run that is in flight or being resumed carries the notice instead. Staged
  previews record the loss but never start a turn.

Evict-all, a session reload and configuration refreshes do not wait for a command: they
reload sessions that have no run open so the next turn sees the new settings. The notice
and the wake cover that case.

Runtime fencing uses one absolute deadline shared by SessionManager and the backend.
The default 111-second aggregate budget is derived from two 48-second process-tree
termination phases (two 20-second CIM snapshots, a 5-second taskkill, and 3 seconds of
spawn overhead) plus bounded startup (10 seconds) and SDK child-exit confirmation
(5 seconds). Concurrent callers join the in-flight attempt without resetting its
deadline, and it is not reset per PID. Only a retryable failure lets a later recovery
attempt start a fresh one, and a fenced backend never starts again. A shutdown caller
can supply its shorter remaining deadline without extending the server's 13-second
shutdown budget. Each native subtree is terminated and identity-verified before the
loader; captured descendants covered by that verification are not scanned again.
Retained orphans still require their own verified cleanup. Survivor checks batch all
remaining identities into one process-table read per check. Missing creation markers
or unreadable verification remain unknown, never proof of exit or PID replacement.

Release/quarantine spans carry lease, generation, timing and outcome; backend recovery
spans record replacement reasons and failures. `backend.fence` records the ownership
acknowledgement, and `backend.fence.phase` records startup, snapshot, termination,
verification, survivor, and child-exit timings and errors. No failed retirement
episode is retried. A timed-out RPC triggers a liveness probe. The runtime is declared
lost at once when its process exits, the pipe closes, or a ping fails for a reason other
than a timeout. While the transport still looks alive, it is declared lost only after
three consecutive pings (`BACKEND_PING_ATTEMPTS`) that time out with the runtime silent. That
indicates unresponsiveness, not proof that the runtime process crashed or its transport
physically closed.

A ping timeout counts only when the runtime sent nothing at all while the ping was
out. The SDK hands over one message from the runtime per event-loop turn, so when the
Bridge's own main thread is busy a reply the runtime already sent waits behind
everything that arrived before it. Output from the runtime during a ping therefore
means "alive, and the Bridge is behind": the probe logs that once, keeps pinging
without counting, and ends as healthy as soon as any of its pings is answered,
however late. A runtime that keeps sending but answers none of fifty such pings
(`BACKEND_PING_BEHIND_ATTEMPTS`) is declared lost after all.

The Bridge also replaces a runtime that reported no failure, when a session release is
still held 60 seconds after it began, when a second session resume times out while an
earlier one is still unsettled, or when a timed-out resume has not settled a minute
later. Those deadlines run on the Bridge's clock, which is the wrong clock when the
Bridge is the one behind, so each of them is decided by one rule:

- At the deadline the Bridge sends a ping of its own. Answered within its timeout
  (`backend.ping` in `src/server/agent-backend/rpc-timeouts.ts`),
  it shows that the Bridge has handled everything the runtime wrote before that answer.
  If the release or resume is still open then, the runtime is replaced: one ping after
  the deadline.
- Not answered in time, the liveness probe above decides, and declares a silent runtime
  lost. A late answer means the Bridge was behind: nothing is replaced, and the wait
  starts once more, for one more minute and only once, because a release or resume is
  several requests and a later one may itself have been waiting on the Bridge. After
  that minute the Bridge pings again and replaces the runtime if the wait is still
  open, even when that ping is late too.
- A release the runtime refused, or that failed, has nothing left to arrive. It is
  replaced at its 60 seconds without a ping. That includes the session of a timed-out
  resume that arrives late and cannot be released: its lease has the same deadline as
  any other.

A resume request itself still fails at its 60-second timeout, also when the Bridge was
only behind; the rule decides whether the runtime is replaced, not whether the request
waits. A release that takes more than five seconds is still quarantined at once, and
new work is refused while it is, on the Bridge's clock alone.

### Backend loss records

Every time the Bridge gives its agent backend up, it writes one JSON file to
`data/backend-losses/` (`<time>-<reason>.json`, newest 200 kept). Telemetry spans are
pruned after a week and the runtime's own log holds only its last few minutes, so this
file is what remains to explain a loss later.

- `origin` separates the two kinds of loss. `runtime`: the channel failed or the runtime
  stopped answering. `bridge`: the Bridge replaced a runtime that had reported no failure,
  because a session release or resume never finished (`cleanup-stalled`, or a resume that
  timed out); `trigger` names that session. Unless the release itself had been refused or
  had failed, the runtime had just answered the Bridge's ping. The log line and the status
  banner say so instead of calling it a disconnect.
- `trigger.waitedMs` can be more than 60 seconds: it includes the time the Bridge took to
  get its ping answered and, when it had been behind, the extra minute.
- A stalled release or resume on a runtime that answers no ping is a `runtime` loss, not
  a `bridge` one: the probe declares it (`health-probe-failed` for a release,
  `rpc-timeout` for a resume) and `trigger` is null. The session is still named, at the
  start of `detail` (`cleanup-stalled: session ...` or `rpc-timeout: session resume
  exceeded ...`), unless a probe was already running for another reason, which keeps
  its own reason and detail. A stalled release is listed in `pendingReleases` either way.
- Written at the moment of the loss: the interrupted runs and whether each will be
  continued, the cached sessions and how long each had been idle, releases still pending,
  the last event the runtime delivered, and how long ago the host woke from sleep (a
  timer that fires more than two minutes late is taken as a sleep).
- Added when the first recovery attempt settles: its outcome, and the answer to one ping
  sent before fencing began. `responsive` means the runtime still answered. Any other
  answer counts only if it took less than `runtimeKilledAfterMs`, because the ping races
  the kill.
- `runtimeLog` holds the runtime's last three minutes: session and server lifecycle
  lines, warnings and errors (each cut to 300 characters), and how many events it
  delivered to each session. Model requests and responses and tool payloads are never
  copied. A warning or error can still quote a fragment of what it was handling.

Recording is observational: it does not delay or change recovery.

### Automation browsers

The browser tools drive a browser through `agent-browser`, whose background daemon holds the browser open between commands. Three rules keep such a browser from outliving its use:

- **It starts on a blank page.** A browser launched without a URL opens its new-tab page. In Edge that is a news feed. Right after launch it cost about 0.3 of a processor and 350 MB more than a blank tab, and it keeps running for as long as the tab stays open.
- **Closing a public browser also stops its daemon.** A public browser (the signed-out kind) is closed with the daemon's `close` command. When that does not finish in 10 seconds the Bridge kills the daemon and then the browser's processes, and looks once more: a daemon whose browser dies under a command it is still serving starts a new browser on the same profile.
- **An idle daemon exits by itself.** The daemon of a public browser closes the browser and exits after 45 minutes without a command (`AGENT_BROWSER_IDLE_TIMEOUT_MS`), which covers a browser the Bridge lost track of. A `browser_session` handle already expires after 30 unused minutes. The limit counts from the last command received, so it has to stay longer than any single command.

A public browser keeps its profile. One-shot tools (`browser_fetch`, `browser_exec`, `browser_web_search`) close the browser when the call returns, and a `browser_session` handle closes it when the handle ends, but the cookies, cache and history stay in `<COPILOT_HOME>/browser-public/slot-N`, so a site sees a returning visitor and a check passed once stays passed. Each browser takes the lowest free slot, which keeps slot 1 the warmest; more slots exist only for browsers that run at the same time.

- Before a slot's first use after a server start, and after a cleanup that failed, the Bridge closes whatever browser is still running on it. A slot whose browser will not die is skipped.
- When the browser does not start on a profile, a one-shot call is tried once more on a profile that has never been used. If it starts there, the first profile was in the way and is removed. If it does not, the host is at fault and every profile is kept.
- A slot nothing has used for 14 days is removed. **Settings → System → Browser → Clear public browsing data** empties every slot that is not in use.

Anything an agent or the user signs in to in a public browser stays signed in for later chats. Use the signed-in Bridge profile for accounts that matter, and clear the public data to sign out.

Readiness checks ask for the browser's tab list and dialog status, not the current page's URL or title: those evaluate page JavaScript, which a dialog can pause. A paused page therefore leaves tab and dialog controls reachable through the browser tools. Readiness means the browser can take commands, not that every page is interactive. A local command timeout is reported with advice: after a click or navigation, a page alert or "Leave this site?" prompt can pause the page, so reading it hangs, even though `dialog status` shows nothing, because agent-browser's own dismissal of those prompts can fail without a trace (on Windows its helper stops before it answers). `dialog accept` closes the prompt, and the tabs should be checked before repeating an action that may already have run. A timeout does not trigger a restart or an automatic replay of that action.

#### Which browser, and how it starts

The Bridge picks the executable in this order: the path in Settings, `AGENT_BROWSER_EXECUTABLE_PATH`, the system's own Chrome or Edge (the usual install folders on Windows and macOS; on Linux `/opt/google/chrome/chrome`, `/usr/bin/google-chrome-stable`, Edge, then `google-chrome-stable` on `PATH`), and last the newest Chrome for Testing build that `agent-browser install` downloaded into `~/.agent-browser/browsers`. The Bridge names that download itself, so it knows which version runs; with none, agent-browser chooses. Prefer an installed, self-updating Chrome: Chrome for Testing names itself in the browser's brand list and never updates, and sites treat both as signs of automation. Settings → System → Browser shows which build runs and how old it is.

A headless browser sends `HeadlessChrome/<version>` in its User-Agent, which many sites block outright. The Bridge gives every browser the User-Agent a person's copy of the same browser sends instead (for Edge on Windows, `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36 Edg/<major>.0.0.0`), built from the version of the executable that runs, so it follows browser updates. When that version cannot be read, the browser sends its own. With the override set, the browser no longer sends the `Sec-CH-UA` brand headers. `AGENT_BROWSER_USER_AGENT` replaces the Bridge's choice, and Settings → System → Browser shows the one in use.

Every browser starts with the arguments in `AGENT_BROWSER_ARGS` (or, when that is unset, the `args` of agent-browser's own `config.json`), plus two of the Bridge's own: `--disable-blink-features=AutomationControlled`, without which `navigator.webdriver` is true, and `--enable-unsafe-swiftshader`, which lets a host without a GPU offer WebGL at all. The Bridge never adds `--no-sandbox`. On a Linux host where Chrome cannot use its sandbox (a Chrome that was not installed from its package, on a distribution that restricts user namespaces) the browser tools fail with a message that says so; install Chrome from its package, or add `--no-sandbox` to `AGENT_BROWSER_ARGS`.

The "Run browsers with a window" setting applies to public browsers as well as the signed-in one. A browser without a window identifies itself as headless.

#### Blocks, and handing the browser to the user

After a page loads, the Bridge reads what kind of page it is. A human check or a refusal comes back in the tool result as `blocked`, and a CAPTCHA inside a normal page as `captcha`, each with what the agent should do next. Settings → System → Browser counts the blocks of the last 24 hours by who blocked.

The decision rests on what every block page has in common, so it does not depend on knowing the product behind it: the page says little, and it either asks for a person (in words, or with nothing but a CAPTCHA) or the server answered 403 or 429. A short table of elements that protection products put on a page (`PAGE_MARKERS` in `src/server/browser-page-check.ts`) only refines that: it names the product, and it catches the few that lay their check over a page that otherwise looks normal. A product that changes its markup is therefore still reported, as "This site". To see what the check makes of real sites, run `npm run report:browser-blocks` (optionally with URLs).

`browser_session_handoff` asks the user to act in a browser session. It appears in the chat and on Home like any question, with an **Open browser** button that shows the live page; the user clicks and types there, then hands back, and the tool returns the page as they left it. What the user types goes to the browser and is never shown to the model. While the user has the browser, other operations on it fail with a message that says so, instead of navigating away under them. The request follows the rules of every question: in Autopilot it is answered at once as unattended, and after 30 minutes without an answer it is answered automatically.

The live view relays the stream that agent-browser (0.38 or newer) serves for a browser. That is the one part of the Bridge that depends on how a particular agent-browser version behaves, so the Bridge can test it: **Settings → System → Browser → Check public browser** opens a page, clicks and types in it through the stream, and reports the outcome under "Live view". `npm run check:browser` runs the same check from a terminal, and also what the Settings check leaves out, such as a sign-in that runs in a popup window. Run either after updating agent-browser (`npm install -g agent-browser@latest`). An older agent-browser shows a page and passes the Settings check, but its stream stays on a page when the page opens a popup, so the popup cannot be used in a view; "Live view" says so when the installed version is older than 0.38.

The view has a browser's own controls: an address field, back, forward and reload, and a tab picker once more than one tab is open. A link or a sign-in popup that opens a new tab is followed, and the view returns to the page behind it when the popup closes. It shows pages only. What a browser draws outside the page (a prompt to save a password, a passkey or permission prompt) does not appear in it, with one exception: files.

When a tap in the view opens a page's file chooser, the view asks for the file instead: **The page asks for a file**, with a button that opens the picker of the device the view is on, so a photo on a phone can go into a page of the browser on the server. While a view is open the Bridge has Chrome hand over the file choosers of every tab (`FileChooserWatch` in `src/server/browser-upload.ts`, the same mechanism as the `upload` step) and tells the view of each (`file_chooser`). The picked files are posted to `/api/browser/live/files`, written to `<COPILOT_HOME>/browser-live-files/<browser session>/` under the names they had, and given to the page. A file can be 100 MB and a chooser takes up to 20; an upload has the five minutes Node gives a server to receive one request. Chrome reads a chosen file when the page reads or submits it, so the files stay until their browser session closes; the folder is emptied when the Bridge starts. A chooser belongs to the view that was told of it and ends with that view's connection, and a page that has moved on since no longer takes the files; in both cases the view says so, and the page's button has to be used again. While files are on their way, a tap that opens another chooser does nothing. A view nobody has used for ten minutes closes and can be opened again.

#### Steps, screenshots and files

`browser_exec` and `browser_session_exec` run a list of steps, and a step is one `agent-browser` command: `{"command": "drag", "args": ["@e4", "@e1"]}`. Nearly every command is a step (hover, drag, mouse, tabs, `get attr`, `eval`, cookies, console and so on), so the Bridge does not need a change for an agent to use one. Two rules keep a step on the browser the Bridge chose for it. Both are in `src/server/browser-steps.ts`, which says what a step may be and touches no browser; `src/server/browser-automation.ts` runs the steps.

- **The command must be on the step list.** Left out are the commands that would take the browser out of the Bridge's hands: `close`, `connect`, `session`, `stream`, `state`, `auth`, `batch` and their kind, along with the other names agent-browser accepts for them (`quit`, `goto`). A command that a later agent-browser adds is one line there.
- **Only a step's own few options are passed on.** agent-browser reads its own options (`--session`, `--profile`, `--cdp` and some forty more) wherever they stand in a command, even where a typed value was meant: `fill @e1 --headed` types nothing. Any argument shaped like an option that the step does not list (`snapshot -i`, `drag --human`, `wait --text`) is therefore refused with a message that says so.

Three steps involve a file, and the Bridge runs those itself. A file is an absolute path on the Bridge's machine, or a name alone for a file of the calling chat, such as one the user attached.

- **`screenshot`** returns the picture to the model as a JPEG: the visible page, one element (`@e12`), or the whole page with `--full`; `--annotate` labels the elements with their refs. A file as last argument also keeps the picture. A picture over 3.5 MB or 7,900 px a side is refused, because the model's provider would reject it and with it every later request of the chat; a call takes at most six.
- **`upload`** gives files to a page: `["@e12", "/path/to/photo.jpg"]`, where the ref is the file input or whatever opens the file chooser, such as a styled "Add photos" button. A browser draws its file chooser outside the page, where agent-browser cannot reach it, and a headed browser would leave a file window open on the server's screen. For the length of the step the Bridge therefore connects to the browser's DevTools address next to agent-browser, asks Chrome to hand over the choosers of the open tab and of the frames in it, has agent-browser click the element, and answers the chooser that opens (`src/server/browser-upload.ts`). The step fails without clicking when a file is missing, and without choosing anything when the click opened no chooser or the page takes one file and got several.
- **`download`** clicks an element and saves what it downloads: `["@e5", "report.pdf"]`. The Bridge does this itself, the same way as an upload: it tells Chrome where downloads go, has agent-browser click the element, and moves the finished file to the name asked for. agent-browser's own `download` command gives Chrome the folder in a form (`\\?\C:\...`) under which Chrome on Windows cancels every download ([vercel-labs/agent-browser#1659](https://github.com/vercel-labs/agent-browser/issues/1659)).

Upload, screenshot, drag and download depend on how the installed agent-browser and Chrome behave, so `npm run check:browser` runs them against a real browser (`src/server/__tests__/browser-steps.browser-check.ts`). Run it after updating either.

Not covered: a page that only accepts dropped files. A person using the live view picks files from their own device; see the live view above.

#### Signing in to sites

Agents reach sites that need an account through the signed-in browser, one profile kept in `<COPILOT_HOME>/browser-profile`. To sign in there, use **Settings → Connections → Browser sign-in → Sign in to sites → Open**: it shows that browser in the live view, on whatever device the Bridge is open on, with nothing to set up on the server. Go to the site, sign in, close the view. While the view is open the browser is yours: an agent that asks for it is told that you have it, and gets it back as soon as you close the view (after 15 seconds if the connection just dropped).

For someone sitting at the machine the Bridge runs on, "Signed-in browser on the server" opens the same profile in a real window there instead.

#### Saved logins

Sites sign people out. So that an agent does not have to ask each time, a live view works like a password manager: when you type a username and a password into a page and submit them, the view offers **Save this login for agents?**, and on a page that shows the sign-in form of a saved login it offers **Sign in**. Nothing is configured per site. A sign-in form is one visible password field with a text field before it, as it is for any password manager.

An agent that meets a sign-in form in a browser session calls `browser_sign_in`. It fills in the login saved for that site (matched by the page's origin) and submits it, and answers with what the page shows afterwards. It answers `no_saved_login`, `no_form`, `failed`, `blocked` (the site put a check in front of the sign-in) or `rejected` when it could not, and the agent then hands the browser to the user as before; what they type there can be saved in turn. A login the site refused is not tried again or offered in a view until it is saved anew, so a changed password costs one failed attempt and never a lockout.

The passwords are in agent-browser's vault (`agent-browser auth`, AES-256-GCM files under `~/.agent-browser/auth` with the key beside them), under names that start with this Bridge's own prefix. The Bridge hands a password to the vault on the command's input and the vault types it into the page; it is in no argument list, log, telemetry span, tool result or message to the web client. `<COPILOT_HOME>/browser-logins.json` lists which sites have one, with the username. **Settings → Connections → Browser sign-in → Saved logins** shows that list and removes entries.

What this does and does not protect: a saved password stays out of chats and model context. It is not protected from a program running as the same operating-system user, which can read the vault and its key. Save only logins you would accept an agent using on its own.

Limits: a sign-in that asks for the username and the password on separate pages is not offered for saving, because the vault needs both fields on one page; forms inside another site's frame, or whose fields are inside web components (Reddit's, in October 2026), are not seen, because the vault cannot fill them; one login is kept per site; codes and other second steps still go to the user.

Agents can also run `agent-browser` from their shell. Those browsers are not managed by the Bridge and outlive the shell, the session and the server. The Bridge puts `AGENT_BROWSER_IDLE_TIMEOUT_MS=3600000` into the agent runtime's environment, so they close after an hour without a command.

Setting `AGENT_BROWSER_IDLE_TIMEOUT_MS` in `.env` replaces that hour for agent shells and also applies to the signed-in browser, which otherwise has no limit: it stays open on its last page while the server runs, because closing it drops session cookies. The 45 minutes of the Bridge's public browsers are fixed.

### Public URL Configuration

If you expose the bridge through something other than dev tunnels (for example Cloudflare Tunnel, ngrok, or a reverse proxy), set a canonical public base URL so staging previews can return shareable absolute links:

```bash
BRIDGE_PUBLIC_BASE_URL=https://bridge.example.com
```

If the bridge sits behind a trusted proxy that terminates TLS, also set:

```bash
BRIDGE_TRUST_PROXY=true
```

That allows the server to learn the externally visible origin from incoming requests and use it for staging preview links when no explicit public base URL is configured.

### Auto-Start on Login / Persistent Service (Linux, optional)

You can run the launcher under a user-level `systemd` service:

```ini
# ~/.config/systemd/user/copilot-bridge.service
[Unit]
Description=Copilot Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/you/src/copilot-bridge
ExecStart=/path/to/node /home/you/src/copilot-bridge/node_modules/tsx/dist/cli.mjs /home/you/src/copilot-bridge/src/launcher.ts
Restart=on-failure
RestartPreventExitStatus=64 70
RestartSec=5

[Install]
WantedBy=default.target
```

Replace `/path/to/node` with the output of `which node`. If you installed Node through `nvm`, `fnm`, or `asdf`, using the full path is usually more reliable than relying on the service `PATH`.

Then enable it:

```bash
mkdir -p ~/.config/systemd/user
$EDITOR ~/.config/systemd/user/copilot-bridge.service
systemctl --user daemon-reload
systemctl --user enable --now copilot-bridge
systemctl --user status copilot-bridge
journalctl --user -u copilot-bridge -f
```

Because `WorkingDirectory` points at the repo root, the launcher will still load `.env` automatically. If you want the user service to keep running after logout and start on boot, also run:

```bash
loginctl enable-linger "$USER"
```

### Auto-Start on Login (Windows, optional)

Packaged releases include root-level startup task scripts:

```powershell
.\install-startup-task.ps1
.\uninstall-startup-task.ps1
```

### Processor cores on hybrid CPUs (Windows)

Windows schedules a process tree that owns no visible window onto a hybrid CPU's efficiency cores only, even while its performance cores are idle. The Bridge starts hidden, so everything it runs (agent shells, builds, tests, checks and deploys) would share those few slow cores with the operating system's background services. On a Core i7-12700K (8 performance and 4 efficiency cores) an 8-thread job started by an agent received 1.2 processors' worth of time; restricted to the performance cores it received 8.

At startup the launcher, the server and the management job runner therefore restrict themselves to the performance cores, and every process they start inherits the restriction. Linux, and a CPU with one kind of core, are left alone. `BRIDGE_PERFORMANCE_CORES` in `.env` changes the behavior:

- unset or `auto` (default): every performance core, provided they are at least half of the machine's logical processors. A CPU with two performance cores and eight efficiency cores does more work on the efficiency cores Windows already gives a hidden process tree, so it is left alone
- `all`: every performance core, however few they are
- a number such as `4`: that many performance cores, counted from the last one. The Bridge never runs on the others, which leaves them to a game or other foreground work
- `off`: no restriction. Windows keeps the Bridge on the efficiency cores

The cores are found by asking Windows for each logical processor's efficiency class (`GetSystemCpuSetInformation`): the highest class is the performance cores, and both threads of a core count as one core. Nothing is measured, and the choice is made once at startup.

Restart the Bridge with its startup wrapper after changing the value. Each of the three processes logs what it applied, for example `Running on performance cores: 16 of 20 logical processors (mask 0xffff)`.

### Bridge Annex (preview)

Bridge manages the chats. Each Annex runs Copilot, native tools and subagents under its own OS account with its own Copilot login. It needs no project, Bridge checkout, dashboard, Bridge database or inbound port. The parent applies its normal session capacity rules separately to each device. Concurrent chats share a worker runtime, not a working folder. The parent streams events and caches the worker's native transcript, including tool output, under `annex-mirror` in the Bridge data directory. Protect both copies as private data.

**Trust both devices.** Shell access is not confined to the starting folder. A paired parent can use the worker account's files and programs. Worker agents can see task context and call selected parent tools, including task, Docs and attachment tools. Use an unprivileged, dedicated account and restrict the dashboard separately: it has no sign-in. Earlier text-only pairings cannot authorize execution.

1. Open **Settings → Connections → Annex devices → Install a worker**. Download the installer for the target OS and transfer it to that machine. The scripts in the repository are templates; use the built download from your trusted Bridge. Run `./install-annex.ps1` in Windows PowerShell or `bash install-annex.sh` on Linux (x64/ARM64). Windows needs tar and a policy that permits the trusted script; Linux needs glibc, Bash, coreutils, tar, curl or wget. Network access to Node.js, npm and GitHub is required. The installer verifies pinned runtime archives, installs Node and any missing Windows PowerShell 7 privately, and installs locked dependencies without changing the system PATH.
2. Run the installed command (`& "$HOME\.bridge-annex\annex.ps1"` on Windows or `~/.bridge-annex/annex` on Linux) with `login`. Complete GitHub's device-code sign-in; the worker account supplies model access and billing. No parent credentials are forwarded.
3. Choose **Pair worker**. Proxy only the indicated parent loopback port over private HTTPS with WebSocket upgrades, not the dashboard port. Don't log request bodies or authorization headers. Run the installed command with `pair https://worker-endpoint.example "Build PC"` using your actual URL. Enter the one-time code; compare the short ID in both places before choosing **Approve execution**. For same-machine tests use `http://127.0.0.1:<port>`.
4. Run the installed command with `start`, or run the **installer** with `startup` for a limited Windows logon task or systemd user service. The latter needs a running user manager and the default home; neither configures unattended login. The installed command also manages automatic updates. For a worker installed before automatic updates, stop it, rerun the latest installer once, and restart it. No new pairing or login is needed.
5. Choose **New chat → Run chat on**, or use `session_start` with `worker` set to a device name, ID or `auto`. **This Bridge** remains local. **Any ready worker** chooses a compatible worker with capacity. For linked chats, the selected task's instructions and playbook follow. Paths refer to the worker, never the parent's project. Follow-ups stay on the original device. Stop targets one session. Network loss or a Copilot exit interrupts work. The worker retries temporary shutdown checks and reconnects only after confirming the old runtime is gone. If it cannot prove ownership, check the worker before restarting it. Reconnection refreshes history without resending commands. Inspect the outcome before retrying. If the worker loses its SDK history, start a fresh chat.

**Updates.** On start or reconnect, before accepting chats, installed workers match the release offered by their paired Bridge (including a Bridge rollback). This never disconnects a working chat to install an update. The worker receives the OS-specific installer over the approved connection and checks its digest. That detects corruption, not a malicious parent: the paired Bridge can install and run code as the worker user. Updating needs the same network access and free space as a fresh install. An older parent or a worker run without the installed launcher does not auto-update.

A changed release is installed separately and becomes current only after it connects. Failed installs keep the old worker; a failed trial returns to it only after confirmed Copilot shutdown. Settings reports the worker's update status. After an installation or clean trial failure, the worker waits an hour before retrying on the next connection. An unexpected crash before trial confirmation leaves the old release selected and blocks that build. To retry manually, stop the worker, rerun the fresh installer, and restart. If Copilot shutdown cannot be verified, the worker blocks service restarts. Verify that the previous runtime and its children are gone before removing `shutdown-unconfirmed` from the worker home and restarting. Automatic updates retain the previous release and remove older automatically installed slots, not chats or credentials.

To opt out, set `ANNEX_AUTO_UPDATE=0` in the worker environment or create an empty `manual-updates` file in the worker home. To restore the previous release, stop the worker, run the latest installer with `rollback`, and restart it. Rollback also creates that file so reconnecting won't undo it. A normal manual install clears the file. Stop the worker before manual installs and rollbacks.

The installer includes Bridge's bundled skills. Additional skills belong in `~/.bridge-annex/copilot/skills`. Optional MCP servers are configured locally as a name-to-server map in `~/.bridge-annex/mcp.json`. Parent browser, desktop, host-management tools and MCP credentials aren't shared. Attachments and tool events have bounded transfer sizes; local fork and undo are unavailable for worker history.

Revocation disconnects the worker but cannot undo actions. Deleting a chat removes the parent's mirror, not worker files or SDK history. To re-pair, stop the worker and revoke and remove only `pairing.json` from the worker home (`ANNEX_HOME` overrides the default); old conversations remain tied to the old key. To uninstall, disable and remove the logon task or systemd unit if configured, then remove the worker home only if its history and files are no longer needed. `npm run build:server` builds both installers from `src/annex`, the pinned dependency lock and templates in `scripts`; nothing is published to a registry.

## Project Structure

```
src/
├── launcher.ts                    # Parent process: server and restart/update lifecycle
├── launcher-tunnel-supervisor.ts  # Managed dev tunnel lifecycle
├── server/
│   ├── index.ts                   # Express bootstrap
│   ├── api-router.ts              # REST API surface
│   ├── api-services.ts            # Shared production/preview service composition
│   ├── catalog-routes.ts          # Task groups, tags, MCP and skill registries
│   ├── session-manager.ts         # Copilot SDK wrapper + tool registry
│   ├── session-capacity.ts        # Context/MCP reservations and cache pressure
│   ├── session-list.ts            # The session list: build, cache, invalidation, per-response overlay
│   ├── db.ts                      # SQLite schema/bootstrap
│   ├── task-store.ts              # Tasks, links, ordering
│   ├── checklist-store.ts         # Task/global checklist items
│   ├── triggers/                  # Triggers: store, runners, tools, API
│   ├── docs-store.ts              # Markdown knowledge base
│   ├── settings-store.ts          # App settings + MCP registry
│   ├── staging-tools.ts           # staging_init / preview / deploy
│   └── browser-*.ts               # Browser and web tooling
├── packages/                      # Code published to npm by itself (README.md); imports nothing from the Bridge
│   ├── spawn-offthread/           # child_process on worker threads (the server's process host)
│   ├── smart-turn/                # Smart Turn v3 end-of-turn detection for hands-free voice
│   └── voice-agent-text/          # What to speak from a streamed reply, chunking, interruptions
└── client/
    ├── App.tsx                    # Root app shell + routing
    ├── api.ts                     # Typed client API
    ├── design/                    # Design system: tokens, primitives, rules (README.md), audit
    ├── components/
    │   ├── Dashboard.tsx          # Home dashboard
    │   ├── TaskRail.tsx           # Task list and grouping UI
    │   ├── TaskPanel.tsx          # Task details, notes, docs, triggers
    │   ├── ChatView.tsx           # Session history + streaming chat
    │   ├── chat/                  # Activity timeline: thinking, tool calls, live status line
    │   ├── docs/                  # Knowledge base UI: reader, editor, collections, search
    │   └── SettingsView.tsx       # Models, providers, appearance, MCP
    └── hooks/queries/             # React Query data hooks

scripts/
├── start-bridge.ps1               # Start on Windows
├── bridge-supervisor-common.ps1   # Durable Windows supervision helpers
├── release-common.ps1             # Shared release wrapper helpers
└── stop-bridge.ps1                # Stop on Windows

data/                              # Runtime data (git-ignored)
├── bridge.db                      # Primary SQLite store
├── docs/                          # Markdown knowledge base
├── backend-losses/                # One JSON record per agent-backend loss
└── ...                            # Logs, metadata, and runtime state
```

## Self-Iteration and Local Deployment

`staging_preview` queues validation and a build in the background. Do independent work first, then call `management_job_wait` with the returned `jobId` when you need the result. The wait stays pending without changing Autopilot mode or requesting more model turns. It returns the preview URL or failure and replaces the originating chat's automatic completion message. Without a wait, that completion message still arrives normally.

Stop cancels the wait and prevents outstanding previews from restarting the stopped chat; it does not cancel the preview jobs. Their results remain available through `management_job_status`. After reconnecting, the agent can wait again using the same job ID. A stalled runner or a 25-minute wait limit produces an explicit result rather than an unbounded wait. The wait tool supports previews only: waiting for deploy or self-update activation from a busy chat could prevent the required restart.

The bridge includes a few different maintenance paths:

1. **`self_restart`** - restart the bridge for non-code restarts such as config reloads, env changes, and emergency restarts, with launcher-managed build and rollback. For Bridge code changes, use `staging_init` -> `staging_preview` -> `staging_deploy` instead.
2. **`self_update`** - pull the latest repo state, sync dependencies, and restart safely.
3. **`staging_init` -> `staging_preview` -> `staging_deploy`** - make changes in isolated worktrees, preview them, then deploy in the background. Deploys that finish before the next restart share that restart, with no batch-size cap; the newest prepared release is activated. Each staging worktree owns its dependencies; run `npm install --no-audit --no-fund --include=dev` there before direct checks rather than linking or reusing production `node_modules`.

**Deploy guards** (Settings › System) stop a deploy before anything is merged or pushed. Blocked commit emails are patterns (`*` matches any text) checked against the author and committer of every commit being deployed. The denylist file is an absolute path to a local file outside the repository with one term per line (`#` comments and blank lines are ignored); its terms are matched case-insensitively against the deploy message, every commit message, and every line and new file path those commits add. A configured denylist that cannot be read refuses the deploy. The guards run before production is stashed and again after the rebase, so a retry after resolving conflicts is checked too. A refusal names the commit, file and line, and the denylist line number rather than the term.

A restart is a background request, not a maintenance lock. Chats, triggers, staging instances, previews, updates and deploys continue normally while it waits. The launcher waits indefinitely for sessions, running agents, voice processing and queued/running management jobs to settle: neither elapsed time nor a lack of recent events forces a restart. It also waits for a command an agent left running in its session's shell, for up to 45 minutes from the command's start (see [Background commands](#background-commands)). Repeated requests join the pending restart rather than failing. A compact, neutral status line shows what it is waiting for, and its tooltip names the sessions; **Restart when idle** is the default control, while **Restart now** requires confirmation and resumes interrupted interactive runs afterwards.

Immediately before the actual swap, the server checks for idle again, including cached runtime activity, then starts shutdown in the same tick as its final work check. Work arriving during preparation postpones the swap. The brief process swap still disconnects clients; their automatic reload waits for recordings, uploads and undelivered messages to be safe. Management jobs use a separate runner, which refreshes its code between jobs after activation rather than being killed during a job. Checkout-mutation and duplicate-worktree safety checks remain independent of restart waiting.

Deployments swap the server, not the supervising launcher. Changes to launcher code take effect after a full launcher restart using the installation's startup wrapper; wait for active work to finish before refreshing it.

Graceful server shutdown stops owned staging-preview backends concurrently within the shared 13-second shutdown budget, using captured process identities. New backend starts are blocked during shutdown; preview data is preserved for restoration. Cleanup failures or deadline overruns are logged rather than falling back to bare-PID kills.

Startup staging cleanup removes empty, branchless leftovers without recursive deletion or missing-branch failure logs. Nonempty directories without Git metadata are retained. Orphan worktrees with local changes, unreadable Git status, or active/pending preview backends keep their directories and previews; age-based cleanup retains its existing recency and cleanliness checks. Removal summaries count only directories actually gone.

The launcher is responsible for checkpointing, building, health checks, and recovering from bad restarts.

## Logs

To see who edited a task, query `data/bridge.db` read-only:

```sql
SELECT createdAt, sessionId, metadata
FROM telemetry_spans
WHERE source = 'server' AND name = 'task.edit'
  AND json_extract(metadata, '$.taskId') = :taskId
ORDER BY id DESC;
```

`metadata.actor` describes the write path, not verified identity:

- `helm`: a Helm chat or look. Delegated calls count as `agent` if the runtime
  identifies the subagent; otherwise they inherit the session's label.
- `agent`: other tool calls and suggested-chat workers.
- `human`: a request marked as the Bridge web client or a same-origin browser
  request. Browser automation can look like a human.
- `unknown`: other HTTP requests. `system`: internal writes.

`operation`, `fields` and `itemId` identify direct edits to task fields, tag
assignments, checklist actions and suggested chats without storing edited values.
Remove the task filter to include global checklist actions. This is best-effort
telemetry under the usual seven-day retention, not a history of task creation,
deletion, links, cascades from deleting groups or tags, or earlier edits.

```bash
tail -n 30 data/bridge.log
tail -n 30 data/bridge-error.log
```

```powershell
Get-Content data\bridge.log -Tail 30
Get-Content data\bridge-error.log -Tail 30
```

Lines written through `console.log`, `console.warn` and `console.error` start with a UTC
time of day (`[HH:MM:SS.mmm]`); the logs carry no dates. Each agent-backend loss also
leaves a dated record in `data/backend-losses/`
(see [Backend loss records](#backend-loss-records)).
