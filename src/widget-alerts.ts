import type { Note } from "./model.ts";
import { reminderId } from "./notify.ts";
import { taskWaiting } from "./task-meta.ts";
import type { TaskRef } from "./tasks.ts";

const PASEO_SCHEDULE = "reminders/paseo-alert-schedule.md";

export interface WidgetAlertSnapshot {
  readonly vault: string;
  readonly tasks: readonly { id: number; at: number; title: string; done: boolean }[];
  readonly plan: unknown;
}

export const widgetAlerts = (
  notes: ReadonlyMap<string, Note>, refs: readonly TaskRef[], vault: string, now: number,
): WidgetAlertSnapshot => {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const tasks: WidgetAlertSnapshot["tasks"][number][] = [];
  for (const ref of refs) {
    if (!ref.alarm || ref.title === "" || taskWaiting(ref)) continue;
    const id = reminderId(ref);
    if (ref.remindAt !== null && ref.remindAt >= +start) {
      tasks.push({ id, at: ref.remindAt, title: ref.title, done: ref.done });
    }
    if (ref.done && ref.nextRepeatAt !== undefined && ref.nextRepeatAt >= +start) {
      tasks.push({ id, at: ref.nextRepeatAt, title: ref.title, done: false });
    }
  }
  const note = notes.get(PASEO_SCHEDULE);
  let plan: unknown = null;
  if (note && !note.deleted && note.encoding === "utf8" && note.body.length <= 8_000) {
    const json = /^\x60\x60\x60json\r?\n([\s\S]*?)\r?\n\x60\x60\x60$/m.exec(note.body)?.[1];
    if (json !== undefined) {
      try { plan = JSON.parse(json); } catch { /* An invalid schedule contributes no widget rows. */ }
    }
  }
  return { vault, tasks, plan };
};
