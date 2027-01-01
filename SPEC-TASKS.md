# Tasks aggregate — spec

## Open an alarm's note (October 2026)

Android's ringing notification and full-screen alarm both offer **Open note**
alongside Done and Snooze 10. It opens the note containing that task in Notes,
silencing only that ringing alarm. It does not complete, snooze or edit the
task, and does not release a dependent task. Private note contents stay inside
the ordinary app behind the device lock; the alarm does not display the body.

The explicit, immutable activity intent targets the existing MainActivity.
Cold launches and warm intents persist one pending destination until the web
app has hydrated and the note body is available. A note first discovered by the
background reader may still need a vault pull in the WebView. Offline requests
wait; a newer tap supersedes an older one, and acknowledgement of the older tap
cannot remove the newer request. Retry of a lost acknowledgement within the
same app session does not repeatedly pull the user away from another note.
Opening an alarm note retains edits already made in other notes. No external
source app is opened and no new Android permission is required.
Plain-text fenced quotations wrap to the available width in preview, so long
message/email paragraphs remain readable on a phone.

Host tests cover both native entry paths, notification PendingIntent identity,
stopping one of two ringing alarms without an answer, full-screen button taps,
acknowledgement races, delayed vault pulls and preservation of other edits.
Physical phone notification/lock-screen qualification remains separate.

## After completing another task (October 2026)

Tasks → New task → **After completing** selects one unfinished predecessor
from any live note. The follow-up waits visibly in Tasks; its checkbox and
ordinary reminder picker are disabled until release. It has no independent due
date or calendar repeat. Optional **Ring an alarm after completion** rings at
the next whole minute; without it, the follow-up simply becomes available.
**Unlink** removes the dependency and leaves an ordinary task. To choose a
different predecessor, unlink and create the replacement follow-up.

Ticking the predecessor in Tasks, the Markdown editor, or Android's alarm Done
releases the follow-up. Snooze never means completion. A repeating predecessor
releases it once per completed occurrence, and retains its original schedule.
A completed follow-up reopens on the next occurrence; an unfinished one stays
as a single task without moving its existing reminder or accumulating copies.
Missing, archived, duplicate or circular task links wait with an explanation.
Unchecking a completed one-off predecessor rearms it for a new occurrence.

Only linked tasks receive durable IDs, in a trailing HTML comment:

```md
- [ ] Flashcards @2026-10-23 08:00! every day <!-- notes-task {"id":"flashcards"} -->
- [ ] Today review <!-- notes-task {"id":"today","after":"flashcards","alarm":true,"ready":false} -->
```

The app maintains completion/consumption tokens in the same comment. Stable
IDs survive title and note renames; copying an ID is ambiguous and blocks the
affected links rather than choosing a copy. Comments are hidden in rendered
Markdown and task titles, but remain editable text in the source. The original
offset identity still applies to ordinary tasks. No new task database, network
service, manifest permission or package is introduced.
Linked alarm IDs use the durable task ID too: equally named steps keep separate
alarms, and Done identifies the exact step even if its label matches another.

`task-links.ts` owns validation, identity assignment and completion processing.
The loop advances links before rolling calendar repeats, persisting or
scheduling. Related note edits are presented together and use the existing
multi-note IndexedDB transaction. Synced completed tasks use their scheduled
occurrence rather than the observing device's clock, avoiding duplicate release
when a second device sees the same completion. The latest completed occurrence
is retained; missed days are not replayed as a backlog.

Android receives a validated snapshot whenever the app syncs alarms. Alarm Done
can schedule the next step offline with the WebView closed. Native presses and
activation receipts are queued in order and reconciled into Markdown on the
next opening; completed follow-ups are not reopened by replaying a receipt.
Reading that queue does not consume it: receipts are acknowledged only after
local persistence settles successfully. A failed save or interrupted bridge
handoff leaves them on Android for retry. Cached graph updates wait for that
acknowledgement too, and pending native activations survive stale vault polls.
Reboot/update restoration uses the existing alarm storage. Android permissions
still determine delivery; this feature does not grant them.

Closed-app execution requires the graph to have reached that phone first.
Remote edits to a note invalidate its cached dependency snapshot; open Notes
to sync and install the new graph. A completion on another device is processed
when this app syncs; a closed browser cannot deliver alarms. These are not
instant cross-device push notifications. Physical phone qualification remains
separate from host browser and native JVM tests.

Tests cover the form and offline persistence/reload, repeat rollover and
rearming, chains across notes, missing/copy/cycle guards, Markdown/native alarm
reader parity, native Done and Snooze, closed-app chained alarms and ordered
receipt replay. Existing audio, widget, image and updater regression checks
remain required.

## Task creation form (October 2026)

The Tasks page now offers **New task**, including in an empty vault. Its dialog
collects a title, optional description, optional due date and local time, an
alarm checkbox (`!`), a repeat choice, and a destination note (default
`reminders.md`). A date without a time means 9am. Alarm and repeat controls
require a date. Cancel writes nothing.

Creating a task generates the existing `- [ ] title @date time! every rule`
syntax, with description lines indented beneath it. It appends to the note's
current body, or creates the selected Markdown note, then returns to Tasks.
Ordinary note persistence, the outbox, sync, task scanning, and alarm scheduling
handle the result. The form introduces no separate task storage. Invalid
fields or destinations retain the draft and explain the refusal; appending
inside an unfinished code block is refused rather than hiding the new task.

`task-draft.test.ts` covers serialization and the existing task/alarm readers;
`task-form.test.ts` exercises the dialog through the real loop and IndexedDB,
including offline creation, existing text, validation, cancellation, and ticks.
The original aggregate specification below records the earlier v1 scope;
its creation/reminder non-goals do not limit this later extension.

One place that lists every open checkbox in the vault, grouped by note.
Tapping a box ticks it in the file it came from. No new state, no new sync,
no notifications — those are later specs. This one ends at: see everything,
tick anything.

## 0. Problem

Open `- [ ]` boxes scatter across notes and dump days and go stale there
invisibly. The vault just proved it: 29 open boxes across 215 dump days,
found only by reading every file. Check-ins solve *reminders* for three
fixed slots; nothing shows *all* open work in one place.

Non-goals for this spec: due dates, recurrence, snooze, notifications,
assignment, priorities, a task store. Any of those is a second spec that
builds on this one's scanner.

## 1. Definitions

- A **task** is what the renderer already calls one: a lezer `Task` node in
  the `markdownLanguage` tree (`decorate.ts` styles its `TaskMarker`). Not a
  regex, not a convention — the scanner parses with the same parser, so
  something is a task here exactly when it renders as one there. Code blocks,
  blockquotes and mid-line `[ ]` follow the grammar, not this spec.
- A task is **open** when its marker's middle character is a space
  (`- [ ]`), **done** otherwise (`- [x]`, `- [X]` — same rule as
  `decorate.ts`: `doc[node.from + 1] !== " "`).
- A task's **identity** is `(path, from)` — byte offset of the `Task` node
  in its file body. Offsets die on every keystroke, so identity is only ever
  used within a single paint: scan, render, propose, forget. Nothing is
  stored, nothing crosses renders. (This is why the loop can stay untouched.)

## 2. Scanner — `src/tasks.ts` (new, pure, no DOM)

```ts
export interface TaskRef {
  readonly path: string; // vault path of the file holding it
  readonly from: number; // offset of the Task node in that file's body
  readonly marker: number; // offset of the character to flip (" " <-> "x")
  readonly done: boolean;
  readonly title: string; // first line of the item, marker stripped, trimmed
}
```

- `tasksIn(body: string, path: string): TaskRef[]` — parse `body` with
  `markdownLanguage.parser.parse`, walk top-level `Task` nodes, record refs.
  The checkbox character lives at a fixed position inside the marker; the
  flip target is that offset, found structurally, never by string search.
- `title` is display-only: the item's first line with the marker removed.
  Multi-line items show their first line; the toggle still flips the one box.
- Nested tasks: each `Task` node is its own ref, including children. Tapping
  a child flips only the child — same as editing the character by hand.
- Dump mode needs no special case: every day file scans as its own note
  through `tasksInVault`, and the toggle rewrites that file's stored body
  directly — never the editor's composite document. (An earlier draft mapped
  composed offsets back through `DumpSection`s; per-file scanning made it
  unnecessary, and it was deleted rather than kept.)
- Memoize per path on body identity (`Map<path, { body, refs }>`); the vault
  is hundreds of files and paints happen per keystroke. Bodies are immutable
  strings, so identity comparison is the invalidation — no version counter,
  no model change.
- Trash (`.trash/`), archive (`.archive/`) and tombstones (`deleted`) are not
  triage and are never scanned: ticking a box in a deleted file is editing
  nowhere, and dot-paths would sort above everything live. (An earlier draft
  scanned everything; a vault with a busy bin proved that wrong — deleted
  files sat on the first screen.) Deleting a live file still deletes its
  tasks, by virtue of there being no other record of them.

## 3. Toggle — no model change, no loop change

Toggling is string surgery plus the existing `edited` proposal:

1. Take the file body, replace the single character at `marker`
   (`" "` → `"x"`, anything else → `" "` — done boxes of any flavor reopen).
2. Propose `{ kind: "edited", path, body: newBody }`.

Everything downstream — dirty/pending flags, IndexedDB persist, push,
conflict copies, CodeMirror echo, undo (the flip is a normal edit and
reports through `onEdit`) — already handles `edited`. `present()` gains no
case, `propose()` gains no branch. If this spec ever asks for a new proposal
kind, it has stopped being this spec.

## 4. View — a sixth mode, `tasks`

- `Mode` gains `"tasks"`. It renders like dump/archive/trash in `view()`:
  tabs, list, modal, status, update banner, error. `urlFor`/`titleFor` need
  no change — non-note modes are all root `/` titled `notes` already.
- Tab order: Notes, Dump, **Tasks**, Archive, Trash, Vault. Triage pairs
  with capture, so it sits next to Dump. The modes row already wraps on
  narrow phones; a sixth tab wraps, it does not squeeze.
- Shortcut: `K` (mnemonic: tasKs; `T` is Trash). Same rules as the rest —
  dead while typing, dead behind a modal, added to `keys.ts` + its tests.
- Row layout, per group: group header is the note path as plain text with its
  count (`inbox.md — 2/5`); under it one row per open task.
- Done work lives behind one toggle, default off: a header row (`12 open` +
  `Show done`) sits above the list, and `doneVisibilityToggled` flips a
  `showDone` boolean — the spec's only model addition, mirroring
  `previewToggled`. Hidden means hidden: done rows and done-only groups
  leave the page entirely until asked for. The header stays even when
  everything is ticked off, so the way back never strands; session state,
  so a fresh boot opens clean. (First shipped as always-visible collapsed
  sections; a vault with a busy history proved that a wall.)
- Groups sort open-first, done-only notes last — alphabetical history must
  never bury live work — alphabetical inside each band. Tasks within a group
  sort by file offset (document order). No undated/dated split — v1 has no
  dates.
- Done tasks are not listed. Each group header carries `open/total`
  (`inbox.md — 2/5`), so completed work is counted, not shown. A done-only
  note contributes no group.
- Empty vault-wide state: `No open tasks.` — same voice as `No note open.`
  / `Nothing captured yet.`
- The checkbox is a native `<input type="checkbox">`, not a styled span:
  thumb-sized hit target, free accessibility, no new CSS language. It does
  not steal focus on tap (the list must not yank the caret out of an
  editing session elsewhere — there is no editor on this screen, but the
  rule is stated so a later layout keeps it).
- The list scrolls internally: `main.single` is `overflow: hidden`, so an
  unbounded list clips past one page with no way to reach it. The height comes
  from `main.single` being a flex column and the list taking `flex: 1;
  min-height: 0` — not from subtracting a guessed tab-bar height, which is
  wrong by a whole row once the tabs wrap on a phone.
- Each group is `flex: none`. A height-bounded flex column shrinks its items,
  and the sheet's `section { min-height: 0 }` (there for the two-pane grid)
  turns off the automatic minimum that would otherwise stop it — so groups
  collapsed to slivers and painted their rows over the groups below.
- Phone and desktop render the same list from the same bodies. No
  `isNativePlatform` branch anywhere in this spec.

## 5. Refresh semantics

The list is computed at paint time from `model.notes` — it cannot go stale,
because there is nothing to go stale. Memoization (§2) is performance only
and keyed on body identity, so a sync pull that rewrites bodies shows up on
the next paint with no invalidation protocol.

## 6. Explicitly unchanged — and the complete touch list

Unchanged:

- `loop.ts`: no new branch, no editor calls. (Caret-precise jump would need
  the loop — that is v1.1, §9.)
- Sync, persist, conflicts, outbox: untouched — toggle traffic is `edited`
  traffic.
- `checkins.ts` / `notify.ts`: untouched. Reminders are the check-ins
  generalization spec, which consumes this scanner but changes nothing here.
- `keys.ts` gains one case; everything else about input stays.
- `url.ts`: untouched — like dump/archive/trash, tasks mode is root `/`.

Changed, minimally and only this:

- `model.ts`: `showDone` boolean + `doneVisibilityToggled` case — the one
  exception to "no model change", taken because the alternative (DOM-kept
  toggle state) wipes on every mode switch.

Touched, exhaustively (verified: these are the only sites that switch on
`Mode` or render tabs):

- `model.ts:57` — `Mode` union gains `"tasks"`.
- `view.ts` `tabs()` — sixth tab after Dump (`modeChanged: tasks`).
- `view.ts` `view()` — new branch rendering tabs + task list + modal +
  status + update banner + error, mirroring the dump branch.
- `src/tasks.ts` — new file: scanner, flip helper, per-path memo.
- `keys.ts` — `case "k"` proposing `modeChanged: tasks`.
- `style.css` — task list, rows, native-checkbox sizing, empty state.
- Tests: `tasks.test.ts` (new), `loop.test.ts`, `vault.test.ts`,
  `keys.test.ts`, `model.test.ts` (toggle starts hidden and flips).

## 7. Edge cases (decided, not deferred)

- A task edited in the note editor while Tasks is open: the next paint
  re-scans; the row follows the text. No live sync between screens beyond
  the paint both already share.
- Toggling the same box twice fast: two `edited` proposals, second is a
  no-change (`present()` returns null on identical bodies — the existing
  rule), so flapping is impossible.
- Task text containing `[[links]]`, images, `#tags`: title shows them raw,
  exactly as the editor row would. No rendering inside rows in v1.
- CRLF files: bodies are stored/compared as-is everywhere else in the app;
  offsets are computed on the same string that gets rewritten, so line
  endings cannot desync the flip. (If the vault ever normalizes endings,
  this inherits it.)
- Unicode boxes (`☐`/`☑`): not tasks. The grammar says no, the renderer
  agrees, this spec follows both.
- 10,000 tasks: the memoize-per-path rule keeps steady-state paints at the
  cost of changed files only; first paint of the mode parses everything
  once. If profiling ever blames this, the fix is a worker, not a store.
- Dump conflict copies (`(conflict …).md`): ordinary files, scanned like
  any other. Their tasks are real until the conflict resolves.

## 8. Tests

- `src/tasks.test.ts` (new): scanner finds `- [ ]`, `- [x]`, `- [X]`,
  `*`/`+` markers, numbered items, nested items, indented items; ignores
  code blocks, inline `[ ]`, `☐`; title strips marker, keeps first line;
  flip helper toggles both directions at the recorded offset and touches
  nothing else; **parity test**: every `Task` node the parser yields gets
  spans from `spansFor`, and every `cm-md-task-open/done` span traces to a
  `Task` node — the two can never disagree about what a task is.
- `dump` mapping test (in `tasks.test.ts`): `tasksInVault` over two day
  files groups per path with file-local offsets; the flip lands in the file
  body, where the `edited` proposal expects it.
- `loop.test.ts`: open note, propose `edited` flipping a box by hand (the
  exact proposal the button will send) — model, persist and echo behave;
  this pins the contract §3 relies on without testing the button through it.
- DOM test (`vault.test.ts`, beside "check-ins on screen"): hydrate notes
  with boxes, go to tasks mode, assert open groups/counts with done hidden
  and done-only notes absent; toggle on, assert done rows and done-only
  groups appear; tick a box and it leaves the page until toggled; reopen it
  from the done list; click a title, assert the note opened; assert both
  empty states (nothing at all, and everything ticked off with the header
  still offering the way back).
- `keys.test.ts`: `K` proposes `modeChanged: tasks` outside inputs, silent
  while typing or behind a modal.
- Full suite + typecheck + build stay green; no new dependencies.

## 9. Deliberately v1.1 (named so they don't leak in)

- **Caret-precise jump**: row text already opens the note; landing the caret
  on the box needs loop support (`opened` + editor `focusAt`
  choreography) — which is exactly the loop change v1 refuses.
- **Done section**: collapsible recently-done list. Needs a definition of
  "recently" (mtime? the model has none — files carry no timestamps).
- **Due micro-syntax** (`@fri`, `@2026-09-15`): parser extension + sorting
  + overdue styling. The scanner is built to grow it (title already
  isolates display text), but v1 ships without reading it.
- **Tree badges**: open counts beside note rows (`badgesFor` precedent).
- **Notifications**: consume the scanner from the check-ins generalization;
  scheduling stays device-local.

## 10. Acceptance

- Phone, airplane mode, 500-note vault: Tasks tab lists open boxes grouped
  by note with correct counts and no done anywhere; Show done reveals per-group
  collapsed done rows and done-only groups; tapping a box ticks it off the
  page; tapping a title opens its note; reopening the source note shows the
  tick; killing and relaunching loses nothing and reopens clean.
- Desktop: `K` opens the mode; boxes tick; ticking the last open box leaves
  the header offering Show done rather than stranding; empty vault says
  `No open tasks.`
- A box ticked in the note editor vanishes from the list on next paint.
- `bun test`, `tsc --noEmit`, `bun run build`, `git diff --check` green.

## 8. Reminders

### How to use it

**Type it**, anywhere on the task line:

```
- [ ] call the bank @2026-09-11 14:30      notification at 14:30
- [ ] ask Simon about dinner @2026-09-12   bare date means 09:00
- [ ] surf, bring the 6'0 @2026-09-24 05:30!   the ! rings an alarm instead
- [ ] surf @2026-10-06 05:30! every day        comes back every morning
- [ ] check inboxes @2026-10-06 08:30~ every weekday   the ~ chimes once
```

**Repeats** go straight after the stamp (and after the `!` or `~` if there is one):

| Write | Comes back |
| --- | --- |
| `every day` / `every week` / `every month` / `every year` | one step on, same time |
| `every 3 days` / `every 2 weeks` / `every 6 months` | that many steps on |
| `every weekday` | the next Monday–Friday |
| `every mon,wed,fri` (or `every tuesday`) | the next named day; commas, no spaces |

Ticking a repeating task — in Tasks, the editor or an alarm's Done — keeps
its real checkbox checked and its row visible. Daily tasks reopen at local
midnight on the next day; weekly/monthly/named-day tasks reopen at the start
of their next scheduled day. Its original time and repeat rule are retained.
An overdue completion counts for today, so it cannot ring again later the
same day. Undo removes that completion and restores the current occurrence.

A trailing `<!-- notes-repeat {"stamp":"@2026-10-06 05:30","repeat":"day","next":"@2026-10-07 05:30"} -->`
reserves the next occurrence while the checkbox remains checked. It travels
with the note and is hidden from task titles. The original stamp identifies
today's completion for dependencies; alarms and the native dependency graph
project the reserved future occurrence. Both Android's closed-app Markdown
reader and the web reader use that future time without reopening the visible
row early. Metadata sits before any existing `notes-task` comment.

Rollover retains one reserved overdue occurrence after a long absence so a
queued native Done still matches it. Its next completion skips missed days;
there is no duplicate-task backlog. Native answers include their actual press
time, so an answer replayed days later does not falsely mark the current day
done. Repeated replays cannot consume the following occurrence. Visible clock
polls, resume and hydration all reconcile the day boundary, including offline.

**Missed is not finished.** A repeating task left unticked stays one overdue
row, and still rings at its next time, and the one after, until it is ticked
or `every …` is removed. Done on a later ring counts for the day it was
pressed.

To stop repeating, delete `every …`. Unreadable rules stay as plain text.

**Or use the Tasks tab.** Every row has a dropdown on the right:

| It says | It does |
| --- | --- |
| `remind` | nothing set yet |
| This evening | today 18:00 |
| Tomorrow 9am | tomorrow 09:00 |
| Next week | +7 days, 09:00 |
| Ring an alarm | marks the time already set with `!` |
| Chime once | marks it with `~` |
| Notification only | takes either mark off again |
| Clear reminder | removes the stamp |

Once set, the dropdown shows the time instead of `remind` — `14:30`,
`tomorrow 09:00`, `Sun 09:00`, or `overdue 09:00` if it has been missed. A
clock icon in front of it means the alarm is on, a bell that it chimes once.

**When the alarm rings** the phone shows the app's own alarm screen — over the
lock screen if it is locked, as a heads-up notification if you are using it.
Both have the same two buttons:

| Button | What happens to the task |
| --- | --- |
| Done | ticked off |
| Snooze 10 | the stamp moves to ten minutes from now, and it rings again then |

On a repeating task Snooze leaves the stamp alone and the phone just rings
again in ten minutes. Moving the stamp would move every later occurrence too:
snooze the 05:30 surf once and it would be 05:40 every day after.

Unanswered, it stops by itself after ten minutes and the task is left as it
was. The Clock app is not involved and the alarm does not appear there.

**Four things that will catch you out:**

1. **Alarms follow the vault with the app closed — eventually.** A
   background job checks the vault about every half hour when Android
   allows (less often overnight while the phone is idle), so a `!` or `~` reminder
   written on the laptop or straight into the vault becomes an alarm without
   opening the phone's app. For one due within the hour, open the app to be
   sure. Plain notifications still need the app to have run.
2. **Done and Snooze reach the note the next time the app opens.** The alarm
   is answered with the app closed, so the tick or new time is written down on
   the phone and applied — and synced — on the next launch. Snooze still
   rings again on time without that.
3. **Alarms are Android only.** The web treats a `!` reminder as an ordinary
   one.
4. **On the web, notifications only fire while a tab is open.** See *What
   actually rings* below.

### The format

A task can carry a time, written into its own line:

```
- [ ] call the bank @2026-09-11 14:30
- [ ] ask Simon about dinner @2026-09-12
```

`@YYYY-MM-DD`, optionally followed by `HH:MM` in 24-hour local time. A bare
date means 09:00 — midnight would fire while you are asleep, which is the same
as not firing. The stamp is anchored to whitespace at both ends, so
`simon@example.com`, `@simon` and `@2026-09-11.md` are not reminders.

- One per task. Setting a second replaces the first rather than leaving both
  to argue about which is meant.
- The Tasks tab carries a `select` per row that writes the stamp for you —
  this evening, tomorrow 9am, next week, or clear. Exact times are typed.
- Nothing is stored beside the note. The reminder is read out of the text on
  every paint and written back as an ordinary edit, which is the whole reason
  one set on the laptop arrives on the phone at all.

### Alarms

A trailing `!` asks for an alarm instead of a plain notification:

```
- [ ] Surf, bring the 6'0 @2026-09-24 05:30!
```

A notification is easy to sleep through; an alarm is the point when the
reminder is a dawn patrol. The flag rides in the text with the time, so the
intent travels with the task, and the web reads it as an ordinary reminder.

`~` in its place is the same alarm, sounding once: same minute, same Done and
Snooze, same screen, but the short chime Paseo alerts use (their
"Instant alerts" channel) instead of ringing until answered. An app older than
this mark reads the whole stamp as plain text, so it stays silent there.

**The app owns the alarm.** `AlarmManager.setAlarmClock` (`Alarms.java`) wakes
the phone at the exact minute, on any date, and shows in the status bar as the
next alarm. When it fires, one notification on an alarm-usage channel does the
ringing — alarm volume, through silent mode, treated as an alarm by Do Not
Disturb — and its full-screen intent raises `AlarmActivity` over the lock
screen. The sound belongs to the notification rather than the screen, so it
rings the same when Android shows a heads-up instead.

It used to hand the alarm to the Clock app with `ACTION_SET_ALARM`. That had
two limits that could not be worked around: the intent has an hour and a
minute but no date, so it could only be used inside 24 hours, and the Clock
app offers no way to read, move or cancel an alarm once set (checked against
AOSP's `AlarmClock.java`), so the alarm could never follow the task.

**It follows the task both ways.**

- *Task → alarm.* The app hands the phone the whole wanted set — open, flagged,
  still to come — every time it changes, and `Alarms.sync` works out the
  difference: retimed tasks move, ticked or un-flagged ones are cancelled.
  Keyed by the task's id, so setting one again replaces it.
- *Alarm → task.* Done and Snooze are written down natively
  (SharedPreferences) because the app is usually not running. The next launch
  or resume takes them and applies them as ordinary edits through the
  `alarmAnswered` proposal (`src/alarms.ts`), so they persist and sync like a
  tap. Each answer finds its line by title and the stamp it rang at, and is
  applied in the order pressed — two snoozes with the app closed only work
  because the second finds the stamp the first wrote. A line that changed in
  the meantime is left alone.
- *Alarm → next alarm.* A repeat's rule travels with its alarm, so the phone
  sets the following one as each rings, answered or not, app running or not
  (`Alarms.fire`, `AlarmLines.nextOccurrence`). The line keeps its overdue
  stamp, and that is what a later Done is matched by. Done moves the alarm past
  today, a snooze takes the following one's place until it rings, and a reboot
  moves on whatever passed while the phone was off.
- *Snooze* schedules the next alarm natively, there and then, for a whole
  minute (the stamp's resolution), and the app writes that exact minute back.
  Until the app has taken the press, the snooze overrides whatever stale time
  the app sends for that task.

Reboots, app updates and exact alarms being re-allowed put the held set back
(`AlarmReceiver`). Missing settings are reported in the banner, worst first:
notifications off (nothing can ring), exact alarms off (may ring late),
full-screen off (rings as a heads-up only).

A flagged task gets no separate plain notification on Android — the alarm's
own notification replaces it.

### Background check (Android)

`VaultWatch.java` is a periodic JobScheduler job (30 min, network required,
persisted across reboots) that keeps alarms current while the app is closed.
It asks for the branch head and stops if nothing moved; otherwise it lists the
tree, fetches only the notes whose blob changed, reads their alarm lines, and
replaces those notes' alarms (`Alarms.replacePaths`). Notes it did not re-read
keep theirs; notes gone from the tree lose theirs.

- It cannot run this app's JavaScript, so `AlarmLines.java` is a second copy
  of the alarm-line rule. `src/alarm-lines.fixture.json` holds both to the
  same answers: `alarm-lines.test.ts` pins the app's, `AlarmLinesTest.java`
  asserts the phone's match — ids included — and CI runs it before every APK.
- The app is still the last word: its sync replaces the whole set whenever it
  runs, so a line the job reads differently is corrected then.
- Every sync also hands the job what the app already has (`knownShas`: path to
  blob sha), so its first run does not fetch the whole vault (~400 notes).
- The token is stored in the app's private SharedPreferences, the same sandbox
  the WebView already keeps it in.
- Snoozes the job cannot judge (a repeating task's) are kept until the app's
  next sync decides.

### What actually rings

**Android:** the set is handed to the OS, which delivers it with the app
closed, the phone locked and no network.

**Web:** timers in the page, which deliver while a tab is open and not
otherwise. No server is involved — a page may call `showNotification` whenever
it likes. What the web cannot do is wake code at a chosen minute with
everything closed:

- `TimestampTrigger` / Notification Triggers was exactly that API and never
  shipped — `undefined` in Chrome 152, measured rather than remembered.
- `periodicSync` can wake a service worker, but at the browser's discretion
  and hours wide, which is not a reminder.
- Push can wake one at any moment, and *that* is the part that would need a
  server to do the pushing.

A timer is capped at `setTimeout`'s signed 32-bit delay, about 24.8 days.
Beyond that it does not fire late, it fires *immediately*, so anything further
out is left unarmed and picked up on a later visit.

Notification permission is asked for on the gesture that sets a reminder, not
on boot: an unprompted permission dialog is the fastest way to be denied
permanently. Both paths report whether they took the set, so the calls that
happen before the answer arrives are retried rather than recorded.

The OS holds the alarms; the notes decide what they should be. The set is
rebuilt from scratch whenever it changes: open tasks, with a time, still in the
future — for a missed repeat, its next one (`upcomingTask`). A done task is not a reminder, and a past time would be delivered the
instant it was scheduled — an alarm about yesterday every time the app opens.

Ids are `TASK_ID_FLOOR + hash(path, title)`, above the check-ins' 1..3 so the
two can be cancelled independently. Renaming a task cancels the old alarm and
schedules a new one, which is the honest reading of "it is a different task
now".

The limit worth knowing: a plain notification set on the laptop reaches the
phone only when the app next runs there. Alarms, `!` and `~`, follow sooner
through the background check above, and repeat without the app.

### Repeats

`every <rule>` after the stamp (`repeatIn`, `src/reminders.ts`). A ticked
repeating task reserves its `nextOccurrence` and stays ticked until that day
starts; then `rollRepeats` (`src/tasks.ts`) reopens it, and the loop runs that
first in every nap (`napRepeats`) — so the same thing happens however the box was ticked,
including an `x` typed on another device. The rewrite is an ordinary edit, so
it saves, syncs and moves the alarm like a tap.

- The next time is always at least one step past the stamp (ticking early
  means this one is done), then stepped on until it is past now (missed ones
  are skipped, not piled up).
- Calendar arithmetic, not milliseconds, so 05:30 stays 05:30 across a
  daylight saving change.
- A month from the 31st lands on the last day of a shorter month, and later
  months then follow from that day.
- Moving the time keeps the repeat; clearing the reminder removes it.

Snooze on a repeating task is held by the phone, not written into the
stamp. The phone keeps it for as long as the task still carries the stamp
that rang (the app sends every open flagged task's stamp as `live`), so
ticking, retiming or rolling the task drops it. The snooze keeps the
original stamp, so Done on the snoozed ring still finds the line.
