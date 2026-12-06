import { scheduledTask } from "./tasks.ts";
import { isTemplatePath } from "./templates.ts";
// The daily check-in nudges, on a native shell. Everything here is behind
// Capacitor.isNativePlatform(): on the web — PWA included — this module loads
// but does nothing. A closed tab cannot wake a phone, and there is no web API
// that changes that, so attempting it would be worse than silence.
//
// On Android the OS delivers these: offline, app closed, phone locked. Tapping
// one opens the app, and onTap takes it the rest of the way to the dump.
//
// Inexact timing is deliberate. Exact alarms need an extra Play-store-flagged
// permission; a check-in that arrives a few minutes late is still a check-in.
// Dummy-commit anchor 3: versionCode 10 proved the fetch-based download on
// hardware; this no-op 11 proves the whole road end to end.
// Dummy-commit anchor 2: versionCode 8 proved the permission gate on hardware;
// this no-op 9 proves the whole road from banner to installer.
// Dummy-commit anchor 4: versionCode 12 proved the streamed download on
// hardware; this no-op 13 proves the banner goes quiet afterwards.
// Dummy-commit anchor 5: versionCode 14 moved the download into Java, where a
// release asset's missing CORS header cannot refuse it; this no-op 15 is the
// newer release that 14 needs before it will offer to update to anything.
// Dummy-commit anchor 6: 15 still hung on Downloading, which no timeout in the
// native path can explain; this no-op 16 is the target an emulator needs to
// reproduce the hang somewhere logcat can see it.
// Dummy-commit anchor 7: 17 carries the logcat tracing; this no-op 18 is the
// release it fetches while the trace is being read.
// Dummy-commit anchor 8: 19 stops awaiting the plugin proxy, which is the
// hang itself; this no-op 20 is what it finally downloads.
// Dummy-commit anchor 9: 21 is the first clean build after the tracing came
// out; this no-op 22 is what the sideloaded phone proves itself against.
import { Capacitor, registerPlugin } from "@capacitor/core";
import { SLOTS } from "./checkins.ts";
import type { TaskRef } from "./tasks.ts";
import type { NoteRecord } from "./model.ts";
import { taskWaiting } from "./task-meta.ts";
import { nativeTaskLinks } from "./task-links.ts";

export const syncCheckinNotifications = async (): Promise<void> => {
  if (!Capacitor.isNativePlatform()) return;
  const { LocalNotifications } = await import("@capacitor/local-notifications");
  const permission = await LocalNotifications.requestPermissions();
  if (permission.display !== "granted") return;
  // Rescheduled from scratch on every boot. Idempotent, and a changed slot
  // time can never strand a stale alarm firing at the old one.
  const pending = await LocalNotifications.getPending();
  const ours = pending.notifications.filter(
    (n) => n.id >= 1 && n.id <= SLOTS.length,
  );
  if (ours.length > 0) {
    await LocalNotifications.cancel({
      notifications: ours.map((n) => ({ id: n.id })),
    });
  }
  await LocalNotifications.schedule({
    notifications: SLOTS.map((slot, index) => ({
      id: index + 1,
      title: "Email + Slack check-in",
      body: `${slot.label} — inbox zero, then Slack.`,
      schedule: {
        on: { hour: slot.hour, minute: slot.minute },
        allowWhileIdle: true,
      },
      autoCancel: true,
      extra: { checkin: slot.id },
    })),
  });
};

// Task reminders live above the check-ins' id range, so each can be cancelled
// and rebuilt without touching the other. `getPending` is the only way to find
// out what we scheduled in a previous run of the app, and it only reports ids.
// Android hands the set to the OS, which delivers it with the app closed. The
// web arms timers in the page, which delivers it with a tab open and not
// otherwise — see syncWebReminders for why that is the ceiling rather than a
// shortcut. Either way there is something worth computing the set for.
export const remindersDeliverable = (): boolean =>
  Capacitor.isNativePlatform() || typeof Notification === "function";

// Asked for at the moment a reminder is set, which is a gesture, rather than on
// boot — a permission prompt nobody asked for is the fastest way to have it
// denied for good.
export const askToRemind = async (): Promise<boolean> => {
  if (Capacitor.isNativePlatform()) return true;
  if (typeof Notification !== "function") return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
};

const TASK_ID_FLOOR = 1000;
const TASK_ID_CEILING = 2_000_000_000;

// Linked tasks use their durable identity, so two steps with the same title
// keep separate alarms. Ordinary tasks retain the original file/title key.
// The background reader uses exactly the same hash (shared fixture).
export const reminderId = (ref: Pick<TaskRef, "path" | "title" | "link">): number => {
  let h = 2166136261;
  const identity = ref.link ? `\u0000notes-task:${ref.link.id}` : `${ref.path}\u0000${ref.title}`;
  for (const ch of identity) {
    h ^= ch.codePointAt(0) as number;
    h = Math.imul(h, 16777619);
  }
  return TASK_ID_FLOOR + (Math.abs(h) % (TASK_ID_CEILING - TASK_ID_FLOOR));
};

// Which reminders the OS should be holding right now: open tasks, with a time,
// still in the future. A done task is not a reminder, and a time that has
// already passed would be delivered the instant it was scheduled — an alarm for
// something you were reminded about yesterday, every time you open the app.
export const dueReminders = (
  refs: readonly TaskRef[],
  now: number,
): TaskRef[] =>
  refs.map(scheduledTask).filter((r) => !taskWaiting(r) && !r.done && r.remindAt !== null && r.remindAt > now);

// Which of those Android delivers as a plain notification. A task flagged for
// an alarm is left to the alarm, which posts its own ringing notification at
// the same minute: both would be two buzzes for one reminder, and the plain
// one has no Done or Snooze. The web has no alarms, so it keeps them all.
export const notifiedReminders = (
  refs: readonly TaskRef[],
  now: number,
): TaskRef[] => dueReminders(refs, now).filter((r) => !r.alarm);

// Rebuilt from scratch, like the check-ins: cancel every task reminder the OS
// is holding, then schedule the current set. Idempotent, and a task that was
// ticked off or retimed on another device cannot strand an alarm.
// Answers whether it actually rebuilt anything, because the caller caches the
// set it last delivered. Permission is asked for once, by the check-ins, on
// boot — so an early call here lands before the answer and must say so rather
// than let the caller record a set the OS never received.
export const syncTaskReminders = async (
  refs: readonly TaskRef[],
  now: number,
): Promise<boolean> => {
  if (!Capacitor.isNativePlatform()) return false;
  const { LocalNotifications } = await import("@capacitor/local-notifications");
  const permission = await LocalNotifications.checkPermissions();
  if (permission.display !== "granted") return false;

  const pending = await LocalNotifications.getPending();
  const ours = pending.notifications.filter((n) => n.id >= TASK_ID_FLOOR);
  if (ours.length > 0) {
    await LocalNotifications.cancel({
      notifications: ours.map((n) => ({ id: n.id })),
    });
  }

  const due = notifiedReminders(refs, now);
  if (due.length === 0) return true;
  await LocalNotifications.schedule({
    notifications: due.map((ref) => ({
      id: reminderId(ref),
      title: ref.title,
      body: ref.path,
      schedule: { at: new Date(ref.remindAt as number), allowWhileIdle: true },
      autoCancel: true,
      extra: { task: ref.path },
    })),
  });
  return true;
};

// The web half, and the honest shape of it.
//
// There is no server here and none is needed: a page can call
// registration.showNotification whenever it likes. What the web cannot do is
// wake code at a chosen minute with everything closed. Notification Triggers
// (TimestampTrigger) was the API for exactly that and never shipped —
// undefined in Chrome 152, measured, not remembered. periodicSync can wake a
// service worker but at the browser's discretion, hours wide, which is not a
// reminder. Push can wake one at any moment, and that is the part that needs a
// server to do the pushing.
//
// So: timers in the page, which fire while a tab is open. That is a real
// capability worth having on a laptop that sits open all day, and it is
// strictly less than what Android gives. Nothing pretends otherwise.
let timers: ReturnType<typeof setTimeout>[] = [];

// setTimeout tops out at a signed 32-bit millisecond delay — about 24.8 days —
// and silently fires immediately if given more. Anything further out is left
// unarmed rather than fired now; the app will arm it on a later visit, and a
// tab that has been open for 25 days is not the case to design around.
const MAX_DELAY = 2_147_483_647;

// Separated from the arming so the rule can be checked without a clock: a
// delay past MAX_DELAY overflows setTimeout's signed 32-bit argument and fires
// *immediately* rather than late, which would turn a reminder for next year
// into an alarm the moment you open the tab.
export const armableReminders = (
  refs: readonly TaskRef[],
  now: number,
): TaskRef[] =>
  dueReminders(refs, now).filter((r) => (r.remindAt as number) - now <= MAX_DELAY);

const showOne = async (ref: TaskRef): Promise<void> => {
  const reg = await navigator.serviceWorker?.getRegistration();
  const options = { body: ref.path, tag: `task-${reminderId(ref)}`, requireInteraction: false };
  // Through the service worker where there is one: it is the only route that
  // works on Android Chrome, and it is what makes a tap able to focus the tab
  // rather than open a second copy.
  if (reg) await reg.showNotification(ref.title, options);
  else new Notification(ref.title, options);
};

export const clearWebReminders = (): void => {
  for (const t of timers) clearTimeout(t);
  timers = [];
};

export const syncWebReminders = (
  refs: readonly TaskRef[],
  now: number,
): boolean => {
  if (Capacitor.isNativePlatform()) return false;
  if (typeof Notification !== "function") return false;
  // Not granted yet is not a failure to record — say undelivered so the caller
  // asks again once the answer arrives.
  if (Notification.permission !== "granted") return false;

  clearWebReminders();
  for (const ref of armableReminders(refs, now)) {
    timers.push(setTimeout(() => void showOne(ref), (ref.remindAt as number) - now));
  }
  return true;
};

// Where a tap should land.
//
// Every notification this app schedules carries what it is about in `extra`, so
// the one listener can route rather than every notification meaning "open the
// dump" — which is what a task reminder used to do, dropping you on today's
// page with no mention of the note the task lives in.
export interface TapRoutes {
  readonly note: (path: string) => void;
  readonly dump: () => void;
}

export const routeTap = (extra: unknown, routes: TapRoutes): void => {
  const bag = (extra ?? {}) as { task?: unknown; checkin?: unknown };
  if (typeof bag.task === "string" && bag.task !== "") {
    routes.note(bag.task);
    return;
  }
  // A check-in is about the day, and anything with nothing to say about itself
  // keeps the old behaviour rather than doing nothing at all.
  routes.dump();
};

// Registered once, from the composition root, and as early as it can be: a tap
// on a closed app is what launches it, and the event is delivered to whoever is
// listening by the time the web layer comes up.
export const onNotificationTap = async (routes: TapRoutes): Promise<void> => {
  if (!Capacitor.isNativePlatform()) return;
  const { LocalNotifications } = await import("@capacitor/local-notifications");
  await LocalNotifications.addListener(
    "localNotificationActionPerformed",
    (action) => routeTap(action.notification?.extra, routes),
  );
};

// What decides whether the reminder set has changed enough to hand to the OS
// again. Every property that changes what gets scheduled has to be in here,
// or a change to it is silently ignored until the app restarts.
//
// The alarm flag was missing. Typing a reminder sets the time first and the `!`
// last, so the set was recorded the moment the time parsed — with no alarm —
// and adding the `!` produced the same key and was skipped. Alarms only
// appeared after closing and reopening the app, and the dropdown's "Ring an
// alarm" never took effect at all without a restart.
export const reminderSetKey = (refs: readonly TaskRef[]): string =>
  JSON.stringify(nativeTaskLinks(refs)) + "|" + refs.map(scheduledTask)
    .filter((r) => !r.done && r.remindAt !== null)
    .map((r) => `${r.path}\u0000${r.title}\u0000${r.remindAt as number}\u0000${r.alarm ? "alarm" : ""}\u0000${r.repeat ?? ""}`)
    .sort()
    .join("|");

// Alarms, which are a different thing from the notifications above.
//
// A notification is easy to sleep through; an alarm is the point when the
// reminder is a 5:30 surf. The app owns these outright: AlarmManager's
// setAlarmClock wakes the phone at the exact minute and the app's own screen
// rings, with Done and Snooze 10 that write back to the task. The Clock app is
// not involved. It offers no way to read an alarm back, so an alarm handed to
// it could never follow the task, and its intent has no date, which limited
// the old version to the next 24 hours. Neither limit applies now.
export interface AlarmEntry {
  readonly id: number;
  readonly at: number;
  readonly title: string;
  readonly path: string;
  // A repeating task's snooze is held by the phone rather than written into
  // the stamp, which would drag every later occurrence along with it.
  readonly repeat: boolean;
}

// The whole rule: an open task, flagged with `!`, at a time still to come.
// Exported because it is the feature, and deserves testing without a phone.
export const alarmsWanted = (
  refs: readonly TaskRef[],
  now: number,
): AlarmEntry[] =>
  refs.map(scheduledTask)
    .filter((r) => !taskWaiting(r) && r.alarm && !r.done && r.remindAt !== null && r.remindAt > now)
    .map((r) => ({
      id: reminderId(r),
      at: r.remindAt as number,
      title: r.title,
      path: r.path,
      repeat: r.repeat !== null,
    }));

// Every open flagged task's current stamp, past ones included. The phone keeps
// a repeating task's snooze only while the task still reads the way it did
// when the alarm rang: ticked, retimed or rolled on to its next time, and the
// snooze has nothing left to snooze.
export interface AlarmLive {
  readonly id: number;
  readonly stamp: number;
}

export const alarmsLive = (refs: readonly TaskRef[]): AlarmLive[] =>
  refs.map(scheduledTask)
    .filter((r) => !taskWaiting(r) && r.alarm && !r.done && r.remindAt !== null)
    .map((r) => ({ id: reminderId(r), stamp: r.remindAt as number }));

// What the phone said about the settings that decide whether an alarm rings
// properly.
export interface AlarmStatus {
  // Exact timing. Without it the alarm is still set, but Android may hold it
  // back by minutes to batch it with other work.
  readonly exact: boolean;
  // Over the lock screen. Without it the alarm still rings, as a heads-up
  // notification with the same two buttons.
  readonly fullScreen: boolean;
  // Notifications at all. Without these nothing rings.
  readonly notifications: boolean;
}

// Worst first, and only one: the banner is one line, and fixing the worst
// setting is the next thing to do whichever others are also off.
export const alarmWarning = (status: AlarmStatus): string | null => {
  if (!status.notifications) {
    return "notifications are off for Notes, so alarms cannot ring. Turn them on in Android settings → Apps → Notes → Notifications.";
  }
  if (!status.exact) {
    return "Notes may not set exact alarms, so they can ring late. Allow it in Android settings → Apps → Notes → Alarms & reminders.";
  }
  if (!status.fullScreen) {
    return "alarms will ring as a notification, not over the lock screen. Allow full-screen notifications for Notes in Android settings.";
  }
  return null;
};

interface AlarmNative {
  sync(options: {
    alarms: AlarmEntry[];
    live: AlarmLive[];
    shas: Record<string, string>;
    links: ReturnType<typeof nativeTaskLinks>;
  }): Promise<AlarmStatus & { scheduled: number }>;
  watch(options: { owner: string; repo: string; branch: string; token: string }): Promise<void>;
  take(): Promise<{ answers: unknown }>;
  acknowledge(options: { receipts: string[] }): Promise<void>;
  pendingNote(): Promise<{ request?: { id?: unknown; path?: unknown } }>;
  acknowledgeNote(options: { id: string }): Promise<void>;
  addListener(event: "answered" | "noteRequested", listener: () => void): Promise<{ remove(): Promise<void> }>;
}

export const alarmPlugin = registerPlugin<AlarmNative>("Alarm");

// Says what went wrong as well as how many were set. The first clock version
// caught the plugin's rejection and said nothing, so an alarm that never
// reached the clock looked exactly like one that worked until it failed to
// ring.
export interface AlarmSyncResult {
  readonly scheduled: number;
  readonly error: string | null;
}

// The phone gets the whole wanted set every time and works out the difference
// itself — cancelling what is gone, moving what was retimed. Idempotent, so it
// is safe to repeat, and an alarm whose task was ticked off or un-flagged on
// another device is cancelled the next time this phone opens the app.
//
// Unlike the clock version it needs no record of what it already set: an
// alarm is keyed by the task's id, so setting it again replaces it rather than
// adding a second one.
//
// `shas` is what this device already has of the vault — note path to the blob
// it last saw. The phone's background job (VaultWatch) diffs the tree against
// it, so while the app is closed it fetches only notes that changed since.
export const syncAlarms = async (
  refs: readonly TaskRef[],
  now: number,
  shas: Record<string, string> = {},
): Promise<AlarmSyncResult> => {
  if (!Capacitor.isNativePlatform()) return { scheduled: 0, error: null };
  try {
    const status = await alarmPlugin.sync({ alarms: alarmsWanted(refs, now), live: alarmsLive(refs), shas, links: nativeTaskLinks(refs) });
    return { scheduled: status.scheduled, error: alarmWarning(status) };
  } catch (cause) {
    return {
      scheduled: 0,
      error: cause instanceof Error && cause.message !== ""
        ? cause.message
        : "the phone refused to schedule the alarms.",
    };
  }
};

// Hands the phone the vault settings so its background job can keep alarms
// current while the app is closed — a reminder written on the laptop becomes
// an alarm without the phone's app being opened. A failure costs only that.
export const watchVault = async (vault: {
  owner: string;
  repo: string;
  branch: string;
  token: string;
}): Promise<void> => {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await alarmPlugin.watch(vault);
  } catch {
    // An older shell without watch(): alarms still follow the app's own sync.
  }
};

// The notes the background job should treat as already read: text notes this
// device holds, keyed to the remote blob each was last synced with. A note
// never pushed has no blob yet and is left out, so the job reads it if it
// appears remotely.
export const knownShas = (
  notes: Iterable<Pick<NoteRecord, "path" | "baseSha" | "deleted" | "encoding">>,
): Record<string, string> => {
  const shas: Record<string, string> = {};
  for (const n of notes) {
    if (n.deleted || n.baseSha === null || n.encoding !== "utf8" || !n.path.endsWith(".md") || isTemplatePath(n.path)) continue;
    shas[n.path] = n.baseSha;
  }
  return shas;
};

// Answers remain on Android until the app confirms their edits were saved.
export const takeAlarmAnswers = async (): Promise<unknown> => {
  if (!Capacitor.isNativePlatform()) return [];
  try {
    return (await alarmPlugin.take()).answers;
  } catch {
    // An older build without take(), or a bridge hiccup: the answers stay on
    // the phone and are taken next time.
    return [];
  }
};

export const acknowledgeAlarmAnswers = async (receipts: string[]): Promise<void> => {
  if (Capacitor.isNativePlatform() && receipts.length > 0) await alarmPlugin.acknowledge({ receipts });
};

// Raised by the phone when an answer is written while the app is still
// alive, so a press with the app open behind the alarm lands straight away
// instead of on the next resume.
export const onAlarmAnswered = (listener: () => void): void => {
  if (!Capacitor.isNativePlatform()) return;
  void alarmPlugin.addListener("answered", listener);
};
