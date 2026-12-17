import { expect, it } from "bun:test";
import { tasksIn } from "./tasks.ts";
import { widgetAlerts } from "./widget-alerts.ts";

it("keeps today's done and open alarms and projects a reserved repeat separately", () => {
  const refs = tasksIn([
    "- [x] Done once @2026-12-17 08:30!",
    "- [ ] Due once @2026-12-17 09:30!",
    '- [x] Repeat @2026-12-17 10:30! every day <!-- notes-repeat {"stamp":"@2026-12-17 10:30","repeat":"day","next":"@2026-12-18 10:30"} -->',
    "- [ ] Notification @2026-12-17 12:00",
    "- [x] Yesterday @2026-12-16 16:00!",
  ].join("\n"), "reminders.md");
  const now = new Date(2026, 11, 17, 11, 0).getTime();
  const { tasks } = widgetAlerts(new Map(), refs, "test/vault@main", now);
  expect(tasks.map(r => [r.title, new Date(r.at).getDate(), r.done])).toEqual([
    ["Done once", 17, true],
    ["Due once", 17, false],
    ["Repeat", 17, true],
    ["Repeat", 18, false],
  ]);
});
