# Bridge design system

Every screen in the client is built from this folder. It exists so the app reads as one product:
quiet, dense with information, and calm until something needs attention.

- `tokens.ts` holds the class recipes (`DS`) and `cx()`. One rule, spelled out in classes, in one place.
- `primitives.tsx` holds the components built from them. Reach for one before writing a class string.
- `press.css` and `press.ts` hold what every control does when pressed (see "Press feedback").
- `index.ts` exports the runtime components and tokens, without the development-only audit.
- `audit.ts` is the gate that keeps screens on the system. `audit-pending.ts` lists the screens
  written before it existed; that list only shrinks.

## The rules

1. **Content is the only full-contrast text.** A reply, a task's brief, a document. Every label,
   figure and control around it is one step quieter than the thing it describes (`DS.text`).
2. **Surface levels show hierarchy; rows and values stay simple.** The workspace is a canvas,
   navigation and inspectors are panes, and a significant region gets one opaque neutral group
   (`Section surface`, `DS.surface.group`). Grouping only with whitespace makes loaded task views
   hard to scan. A collection has one boundary and a header band, not a card around every row.
   Individual values remain unboxed; rows use hairlines (`DS.surface.divided`) and expanded content
   uses a rail (`DS.rail`) or an inset. Never nest Panels or two same-level group surfaces.
3. **One line that says what it is, which opens for more.** Closed by default: the reader chooses
   what to open (`DisclosureRow`, `Details`). Rows read as sentences ("Searched for …", "Worked for
   2m · 14 steps") and the raw details are one click away.
4. **Shape carries state; colour confirms it, and only on the words or glyph that carry it.** A
   warning does not turn its section yellow (`Notice`, `Badge`, `DS.tone`). A state shown without
   words is a `StatusIcon` glyph, never a bare coloured dot, so states stay apart for colour-blind
   readers and at small sizes. Something healthy or ordinary has no colour. A user's own colours
   (tags) mark identity with an `IdentitySwatch` square or a tag, never a tinted box and
   never a circle, which is kept for status.
5. **Accent is never a fill.** It marks what is waiting on the reader (`DS.text.attention`), links,
   and keyboard focus (`DS.focus`). Selection is a neutral fill (`DS.row.selected`,
   `DS.segmented.selected`, `DS.choice.selected`).
6. **One primary action per screen,** in the neutral high-contrast fill (`<Button variant="primary">`).
   On a chat screen it is Send. Everything else is `secondary` (a quiet fill) or `ghost` (text).
7. **Motion means alive.** Shimmer (`DS.motion.live`) for work in flight, reveal (`DS.motion.reveal`)
   for content opening. Nothing moves for decoration, and both stop under reduced motion.
   Reduced motion is the resolved Appearance setting, which can override the device: key CSS off
   `:root[data-motion="reduce"]` or the `motion-reduce:` variant, and scripts off
   `prefersReducedMotion()` from `lib/motion.ts`, never the raw `prefers-reduced-motion` query.
8. **An absent state is said once, quietly** (`EmptyHint`, `Field`'s `empty`), never drawn as a
   dashed empty box.
9. **Numbers are tabular, literal input is mono.** A ticking figure must not jitter; a command, path
   or pattern is shown as itself (`DS.text.meta`, `DS.text.literal`).
10. **Capitals are kept for the label inside a detail panel** (`DS.text.eyebrow`). Section labels are
    sentence case (`DS.text.sectionLabel`, `DS.text.sectionTitle`).
11. **Only what floats has a shadow:** menus, the composer, dialogs, jump controls
    (`DS.surface.floating`, `.composer`, `.dialog`, `.sheet`, `.floatingPill`, `.lift`). A jump control on
    the edge of a scrolling list sits on a fade band (`.edgeBand` + `.edgeFade`, `.edgeJump`) so rows fade
    out beneath it instead of being cut by it. The band is sticky, so the scroller takes no top or
    bottom padding of its own (pad a wrapper inside it): a sticky box stops at the scroller's padding,
    and rows would show in the gap between the band and the edge.
12. **Touch targets are 40px on a phone** (`DS.button.size.md`, `DS.field.inputSize.md`), and a text
    field is 16px there so iOS does not zoom the page.
13. **Copy is short, and most of it is labels.** See "Copy" below.

## Copy

People skim past explanatory text, so every extra sentence makes the ones that matter easier to miss.
A label, a value and a control should explain themselves.

- **Do not write:** a subtitle or intro that says what a screen or section is; a help line that
  explains how a control works or what its default is; a note on how a number is computed; a second
  line under an empty state ("Create one to get started"); an onboarding paragraph.
- **Write a sentence only when** the reader would otherwise get something wrong: what a destructive
  or irreversible action does, a safety or privacy limit, a scope or timing they cannot see ("Applies
  to new chats"), something that happens automatically, data that is incomplete. Errors say what
  happened and the one thing to do. An interaction hint is fine only when the UI cannot work without it.
- **Keep it to one short sentence,** in plain words. Put a definition in a tooltip (`title`) or
  behind a `Details` rather than on the screen.
- An empty state is one quiet line (`EmptyHint`, `EmptyState` without `sub`).
- Text the server sends to the screen as it is (status reasons, error messages) follows the same rule.

The `long-copy` audit rule fails on text over 12 words: JSX prose (counted across inline markup such
as `<code>` and links), string and template literals, and `+` chains. Values (`{name}`, `${count}`)
do not count as words. Tooltips on plain elements and on components that pass `title` through,
`aria-*` labels, placeholders, class recipes, markup, and `Error`/`console` messages are not copy.
`title` on `Notice`, `Dialog`, `DocsDialog` and `SettingsSection` is a heading and is checked. Text
built at run time, and short tutorial lines, are left to review against the list above.

Long copy that passes the test above takes `// copy-ok: <why>` on the line above, or
`{/* copy-ok: <why> */}` inside or above the element. The reason names the category ("confirms a
destructive action", "safety warning"). `design-audit-ignore-next-line` does not exempt copy.

Colours are theme variables from `index.css`, used by role, never by value. Scrollbars and native
controls follow the theme globally.

The palette is neutral grey with no tint. Text has three levels: `text-primary` for content,
`text-secondary` for labels and detail, `text-faint` for metadata. `text-muted` is an alias of
secondary, kept so existing screens stay readable. Each state colour has a text value, a badge
surface (`*-surface`) and a brighter glyph value (`icon-*`) that only needs 3:1 because it is a
graphic. Tag colours are `identity-*` swatches and are never used for state.
`surface-contrast.test.ts` holds the numbers: 4.5:1 for text and badges, 3:1 for glyphs and input
edges, minimum steps between text levels and between surfaces, and an APCA floor for dark text.

## Status

One vocabulary everywhere. Each kind has one meaning, and a row shows at most one of them.

| Kind | Glyph | Colour | Means |
| --- | --- | --- | --- |
| `needs-input` | filled `?` | accent | A question or approval waits on the reader |
| `review` | eye outline | neutral | An active task has no known work or planned continuation and needs a look |
| `unknown` | outlined `?` | neutral | A task-specific problem prevents classification, or a collapsed source-health control opens the shared notice |
| `working` | spinning ring | neutral | Work in flight; the motion is the signal, and it stops under reduced motion |
| `unread` | solid dot, with a bold title | primary text | New results since the reader last looked |
| `unread-working` | the unread dot inside the spinning ring, with a bold title | primary dot, neutral ring | New results, while other work under the same heading is still in flight. The ring stops under reduced motion and the shape still says both |
| `warning` | triangle | warning | Stalled, due today, needs a decision |
| `danger` | filled `!` | error | Overdue, failed, disconnected |
| `done` | check in a ring | faint | Finished; it steps back |
| `open` / `closed` | ring / cross in a ring | neutral / faint | A pull request or similar object's state |
| `paused` / `on` | bars in a ring / solid dot | faint / success | A trigger or switch, always beside its word |
| `autopilot` | two chasing arrows, turning | agent | A run on Autopilot is working on its own; it stops under reduced motion |
| idle | nothing | none | An absent state is not drawn |

A `StatusIcon` names itself to assistive technology; pass `decorative` when adjacent text already
says the state. Counts on navigation use `CountBadge` with `accent` when something needs an answer
and `unread` otherwise, matching the glyphs.

Two states that hold at once are drawn as one glyph built from both, as `unread-working` is, not as
two marks side by side and not as a pulsing dot: a pulse is lost under reduced motion, and it reads
as urgency when it means that more is still coming.

Task navigation, the phone task list and task headers show attention rather than routine
activity. A question gets `needs-input` and "Needs you"; unread information gets "New replies", drawn
as `unread`, or as `unread-working` while a turn is running. A known lack of continuation gets `review` and
"Needs a look"; a saved wait with no revisit date and nothing checking on it counts as no continuation,
and a task that only holds subtasks never gets it. Reached revisits retain their cue.
The task tree draws the mark alone, in one column at the end of each row so it can be scanned at any
depth, with its words in hover text; `review` is dimmed there because it marks nothing going on. A folded
task shows the most pressing mark under it and how many tasks it hides. A task with no attention mark and
a turn running shows the `working` spinner, which is not counted as attention, and so does a reached
revisit while a turn runs. Scheduled, deferred tasks and waits with a date or a check otherwise have no
mark. Show that context in hover text, metadata or task details, and keep lifecycle labels separate from
attention.
Loading has one message per view. Shared source gaps use one activity-data disclosure with affected
tasks, rather than repeating Unknown badges. Individual `unknown` marks are for task-specific
problems. A failed refresh keeps the previous reading, explicitly labelled stale; incomplete
evidence never creates a new review suggestion. Known questions, replies and reached revisits
remain visible despite other missing information. These marks never reorder tasks, mark messages
unread, or create notifications. Session/chat activity glyphs retain their existing meanings.

## Haptics

Inside a phone app that offers haptic feedback (Tether on iPhone hosts the Bridge in a web view and
listens for a `bridgeHaptic` WebKit message), `haptic(kind)` from `lib/haptics.ts` asks the phone to
buzz. Everywhere else it does nothing. Follow iOS: feedback marks something happening, not a tap.

| Kind | For |
| --- | --- |
| `selection` | A held value changes: `Switch`, `SegmentedControl`, a `ChoiceButton` with `selected`, the Autopilot toggle, unchecking an item, the microphone stopping, the phone's Tasks/Chats switch, and a tap on the Home or Work tab that flips Brief/Talk or Tasks/Chats |
| `light` | Something leaves or lands: Send, checking an item off, a copy, the microphone starting, declining a form |
| `medium` | A gesture reaches its trigger: pull-to-refresh armed, a long press opening its menu, Stop |
| `success` | An outcome you asked for: a question answered, a run you are watching finishing, a success toast, a task finished or set aside |
| `warning` | The chat you are watching asks you a question |
| `error` | Something failed: an error toast, a message that did not send, a run error, a failed answer, save or check-off |

The primitives above already tick, and `showToast` gives success and error toasts their feedback
(`haptic: false` opts a toast out when it reports something the reader did not do). Give none to
navigation, opening sheets, links, scrolling, typing, streaming output or background refreshes.
Calls made in one task merge into the strongest, so a copy and its "Copied" toast buzz once.

## Press feedback

Every control answers a press at once, then says how its work went.

- **The press.** `press.css` shades whatever is held down: every `<button>`, link, `summary`, switch,
  option and tree row, with no class to add. Buttons also shrink by 3%. Rows (`w-full`, `text-left`,
  `flex-1`) only shade, because 3% of a wide control is a jump; a `text-left` control that is a button
  takes `ds-press-button`. A child button shades alone, and reduced motion keeps the shade but not the
  shrink. An element that is not a control but has an `onClick` needs `data-pressable`.
- **The wait.** Return the promise from `onClick`: `<Button onClick={() => save()}>`. `Button`,
  `IconButton` and `ChoiceButton` then ignore a second press, cover the label with a spinner after
  `PRESS_BUSY_DELAY_MS`, and show a toast if it rejects. Pass `busy` when the work is not the click's
  own, such as a form's submit. A handler that shows its own error should not rethrow it.
- **The failure.** Say it where the reader is looking: beside the button, or in a toast. An error at
  the top or the end of a long section is off screen on a phone, so nobody sees it.
- **A saved choice.** Return the save from `onChange` of `Switch`, `Select` or `SegmentedControl`, and
  the new value shows at once and goes back if the save fails. `usePickedValue` does this for others.
- **Leave out** controls whose second press means something else, such as Send turning into Stop, the
  microphone, or a tick that updates before it saves. They must still say when they fail:
  `useFailureToast`.

The iPhone applies `:active` only on a page that listens for touches, which is why `main.tsx` adds an
empty listener. `press.browser-check.ts` presses real controls: run `npm run check:browser` after
changing `press.css`.

## Surface hierarchy

| Level | Purpose | Recipe |
| --- | --- | --- |
| Canvas | Workspace behind panes and groups | `DS.surface.canvas` |
| Pane | Persistent navigation, task rail, task inspector | `DS.surface.pane` |
| Group | A logical region: Momentum, Sessions, a settings category | `Section surface`, `DS.surface.group` |
| Inset | Inputs, raw details, evidence opened inside a group | `DS.field`, `DS.surface.inset` / `.detail` |
| Selected | The active row or choice, visibly distinct from hover | `DS.row.selected`, `DS.surface.selected` |
| Overlay | Menus, dialogs, sheets and the composer | `DS.surface.floating` / `.dialog` / `.sheet` / `.composer` |

Use opaque surfaces, not opacity variants whose appearance changes with the parent. A pane is
separated from the workspace by its tone and an edge; a group by a neutral boundary and consistent
padding. A loaded collection gets a header band (`DS.collection.header`) and divided rows. Do not
use a surface for a count, timestamp, label or individual field value. Shadows remain for overlays
only. Light mode uses white groups on a neutral canvas/pane; dark mode steps from canvas to pane to
group. Selection and control boundaries must remain visible in both themes.

Hierarchy comes from layout, type size/weight and surfaces, not illegibly faint text. Every enabled
text role and semantic state must reach 4.5:1 on the supported surfaces; input boundaries reach 3:1.
Keep these contrast checks in the design tests and verify the actual composed UI, including badges,
hover/selected rows and constrained panes.

## What to use

| You are showing | Use |
| --- | --- |
| The action the screen exists for | `<Button variant="primary">` (one per screen) |
| Any other action | `<Button>` (secondary), `variant="ghost"`, `variant="danger"`; `IconButton` for an icon alone |
| A choice between a few options | `SegmentedControl` |
| Options that wrap, or a multi-select | `ChoiceButton` in `DS.choice.group` |
| A text field, select, labelled control | `TextInput`, `TextArea`, `Select`, `FormRow` |
| One setting: its name, a short hint, its control at the end of the line | `SettingRow` inside a `SettingList` |
| An on/off setting | `Switch` (a native checkbox with the switch role; on is the neutral fill) |
| A group of rows with a label | `Section` (`surface` for a significant region; `level="page"` on a full-page view) |
| Something that opens to show more | `DisclosureRow`; `Details` when no state is needed |
| Labelled values | `FieldList` + `Field`, not one box per value |
| Headline figures | `StatRow`, not tiles |
| A state in a word or two | `Badge` (put the matching `StatusIcon decorative` inside it) |
| A message or run that used Autopilot | `AutopilotBadge`; `AutopilotIcon` where only the mark fits |
| A state with no room for words: a row, a tile corner, a nav icon | `StatusIcon` (`DS.status.corner` on a tile) |
| A tag's colour beside its name | `IdentitySwatch`; tag names use `IDENTITY_TINT` + `IDENTITY_TEXT` |
| Choosing a tag's or other named thing's colour | `IdentityColorChoice` |
| How many things want attention | `CountBadge` |
| Facts on one quiet line | `MetaLine` |
| Something the reader should know | `Notice` (neutral surface, toned icon and title) |
| Nothing to show | `EmptyHint` |
| A self-contained object to act on | `Panel` (never nested) |
| A proportion | `DS.meter` (neutral fill; a chart is not a call to action) |
| The steps an automation takes (when, check, decide, then) | `DS.flow`; triggers use `components/triggers/TriggerParts` |
| Copilot amounts and tokens | `lib/usage-presentation.ts`, `components/usage/TokenBreakdown` |
| A user's tag | `TagPill` (`DS.tag`) |
| A row in a list, a menu, a dialog, a sheet | `DS.row`, `DS.surface.floating`, `.dialog` + `.scrim`, `.sheet` |
| A short menu or list opened from a button (a sheet from the bottom on a phone) | `Sheet` (`design/Sheet.tsx`), rows from `DS.menu.item` |
| Tasks in their tree | `TaskTree` (`components/task-tree/`); a task's place as text is `TaskPath` |
| A right-click or long-press action | `CtxItem` in `ContextMenu`; `CtxCopyId` for copying an ID. Use `tone` for danger, warning or the current choice, not a custom button style. |

When a selector's choices already explain its purpose, `FormRow hideLabel` keeps the label available
to assistive technology without displaying it or reserving a label column. Single fields still use
`htmlFor`; button groups still name themselves with `aria-label`, as on the new-chat screen.

If what you need is missing and a second screen will need it too, add it here, with a comment that
says what it is for, and use it from the screen. Do not grow a private copy in a component.

Write every class out in full. Tailwind finds classes by scanning source text, so a name built from
pieces (`"bg-" + tone`) is never generated.

## How it is enforced

`npm run test:design-audit` runs in `check:fast`, `check:client` and `check:pr`. It reads every
client source file outside this folder and fails on long copy (see "Copy"; this rule also reads
this folder and `src/shared/model-roles.ts`) and on the retired patterns: accent fills and outlines,
white-on-colour fills, tinted boxes, `rounded-full` state pills, bare state- or identity-coloured
dots, raw Tailwind palette colours, dashed empty boxes, shadows on in-page surfaces, uppercase labels, imports of the legacy `shared/design-system` tokens, nested
`Panel` components, presses that discard their promise (`silent-press`) and clicks on elements that
show no press (`unpressable-click`). It parses literals and JSX, so multiline recipes and aliased panels are checked,
not just class strings on one line. Each failure names the rule and what to use instead. The audit
also runs in the CI, preview-package and release-package workflows.

- `audit-pending.ts` is now empty, and a regression test requires it to stay empty. **Never add a
  file to that list.** Every runtime screen is held to the system; the legacy token module is retired.
- A real exception takes a comment on the line above, and the reason is required:
  `// design-audit-ignore-next-line: a diff is content, and added lines are green by convention`.
  An exception is for content that has its own conventions, not for a screen that is hard to restyle.

## Migrating a screen

1. `npx tsx src/client/design/audit.ts --explain <file>` lists what it still breaks.
2. Rebuild it from the primitives. Replace redundant nested boxes and per-value tiles with one
   group surface, divided rows and insets. Retire pills, labels in capitals and private copies of
   `Section`/`Card`/`Chip`; do not flatten away meaningful boundaries.
3. Check it in both themes and at phone width. Look at the real screen, not only the tests.
4. Run `npm run check:client`; no screen can be added to an exemption list.

## Migration coverage

The first migration covered task/chat/usage. The second audited the 81 remaining exempt files and
363 literal violations, then moved every file onto the system and removed the legacy tokens.

| Batch | Surfaces |
| --- | --- |
| Shared controls | Docs adapters, settings sections/configuration rows, compound fields, menus, dialogs, notices and feedback |
| Focus and dashboard | Actions, alerts, decisions, coverage, digests, quiet sources, history, lifecycle/launch/protection review and work map |
| Docs and search | Navigation, landing/folders, collections, page reader, editor, fields, tags, contents rail, dialogs and saved-text search |
| Settings | Every category: general, assistant, models, Helm, voice, connections, skills, tags and system |
| Supporting surfaces | Workspace, notes, schedule, task picker/deletion, agent/doc/reference/artifact previews, model-switch prompt, backend banner/toasts, Helm |
| Readable surfaces | Loaded task collections, inspector identity/Momentum/Sessions/Checklist/Details and task overview groups, with explicit canvas/pane/group/inset/overlay roles |

Visual migration does not change billing/indexing, task completion, Focus lifecycle/authority,
user-controlled protection, settings save boundaries, docs conflict/draft handling or voice capture.
The audit is a regression guard, not proof of visual quality: use real data and inspect representative
loaded/empty/error states, both themes and phone/container widths before publishing a preview.

## Search and settings

- Search is one top-anchored overlay. Its query and source controls stay outside the single results
  scroller. It grows with content up to a viewport bound, rather than leaving a tall empty panel.
  With nothing typed, its default results are the unread chats, newest first: the set Home lists as
  new replies, less the chat already open. The Tasks and Docs sources and a whole-chat search show
  the search hint instead. Arrow keys move between the query field and the result rows.
  Source headings, dividers and bounded excerpts do the grouping; do not put result cards inside
  another card. Notes/docs use plain Markdown excerpts; message excerpts remain literal for code
  searches. Query syntax, coverage details and help are available without competing with results.
- Settings uses one neutral category surface with separated sections, not one card per setting.
  Each setting is a `SettingRow`: its name, at most one short hint, and the control at the end of
  the line. A section has at most a one-line description. Longer explanations, raw configuration,
  logs and diagnostic figures sit behind a `Details` or open beneath their row. Collections (MCP
  servers, skills, tags, jobs) are one line per item that opens for more. `SETTINGS_CATEGORIES` in
  `components/settings/settings-layout.ts` lists the categories and, in `SETTINGS_SECTIONS`, every
  section that search and `?group=<category>&section=<id>` links can open; each renders its anchor
  with `settingsSectionAnchor`. Unknown categories open General. System separates Bridge controls
  from **Host power**, which hibernates the computer running the Bridge; its Refresh reads host
  power status too.
- Mobile category selection must expose every category without a sideways hunt. Live quota remains
  one tap away in the mobile header. Row actions stay in the shared overflow menu or the opened
  row instead of crowding phone layouts.
- Settings save as they change, through the one settings writer (`lib/settings-writer.ts`) that
  Settings and model presets share. It sends one PATCH at a time with only the changed
  top-level keys, shows the change at once, puts a value back when the server rejects it, asks the
  server what it holds after a lost response, and offers Undo for the last save and Retry for a
  failure that can be retried. The header says Saving…, Saved or what failed; a control whose value
  failed also shows the error beside itself. Long free text (identity, instructions, paths) uses
  `DraftTextField`: it saves on its own Save, keeps unsaved text for the tab in sessionStorage, and
  its Save is never the primary button. A setting whose save has side effects on the server, such as
  computer use evicting cached sessions, is disabled until its previous change is saved. Model
  metadata arriving is a read, never an implicit edit. Missing/error states offer a real retry.
- Labels must be associated with their input, select or textarea. Field errors are described by the
  affected control, and native dropdown affordances remain visible.

## Copilot usage presentation

- Live account quota is a separate source from the metered cost of a session or run. Say which is
  being shown. Neither is presented as an invoice.
- No reading is `Not recorded` or `Unavailable`, never a manufactured zero. A recorded free run is
  a real zero. Small positive costs and credits retain precision so they do not look free.
- Cache reads and writes remain separate in a token breakdown; reasoning is identified as included
  in output.
- Ordinary usage bars are neutral. Calendar-month pace is a labelled reference, not a prediction.
- Failed refreshes keep the cached reading visible and explicitly mark it as the previous reading.
- Usage sources, units and qualifiers use `DS.usage.meta` / `DS.usage.prose`, not faint
  decorative text. They are essential to interpreting the amount and must remain readable in both themes.
