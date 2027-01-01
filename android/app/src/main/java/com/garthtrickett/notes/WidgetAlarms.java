package com.garthtrickett.notes;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Display state for the widget. The alarm scheduler and Markdown own the actual reminders. */
final class WidgetAlarms {
    private static final String PREFS = "notes.widget-alarms";
    private static final String SNAPSHOT = "snapshot";
    private static final String INSTANT = "instant";
    private static final long PUSH_MATCH_MS = 4 * 60 * 1000L;
    private static final long CLOCK_SKEW_MS = 30_000L;
    private static final long INSTANT_RETENTION_MS = 48 * 60 * 60 * 1000L;
    private static final int MAX_TITLE_LENGTH = 240;

    static final class Row {
        final int id;
        final long at;
        final String title;
        final boolean done;
        // What the task's line says: earlier than `at` for a missed repeat.
        final long stamp;

        Row(int id, long at, String title, boolean done) { this(id, at, title, done, at); }

        Row(int id, long at, String title, boolean done, long stamp) {
            this.stamp = stamp;
            this.id = id;
            this.at = at;
            this.title = title;
            this.done = done;
        }
    }

    private WidgetAlarms() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void publish(Context context, JSONObject snapshot) {
        if (snapshot == null) return;
        try {
            String next = snapshot.toString();
            SharedPreferences prefs = prefs(context);
            if (next.equals(prefs.getString(SNAPSHOT, ""))) return;
            prefs.edit().putString(SNAPSHOT, next).apply();
            UrgeWidget.refresh(context);
        } catch (RuntimeException unavailable) {
            Log.w("WidgetAlarms", "Could not update widget reminders");
        }
    }

    static synchronized void instant(Context context, Alarms.Entry entry, boolean done, long now) {
        try {
            JSONArray stored = instantRows(context), kept = new JSONArray();
            for (int i = 0; i < stored.length(); i++) {
                JSONObject row = stored.optJSONObject(i);
                if (row == null || row.optLong("at") < now - INSTANT_RETENTION_MS) continue;
                if (row.optInt("id") == entry.id && row.optLong("at") == entry.stamp) {
                    done |= row.optBoolean("done");
                } else {
                    kept.put(row);
                }
            }
            kept.put(new JSONObject().put("id", entry.id).put("at", entry.stamp)
                .put("title", entry.title).put("done", done));
            prefs(context).edit().putString(INSTANT, kept.toString()).apply();
        } catch (JSONException | RuntimeException unavailable) {
            Log.w("WidgetAlarms", "Could not save an instant reminder for the widget");
        }
    }

    static List<Row> today(Context context, long now) {
        Calendar day = Calendar.getInstance();
        day.setTimeInMillis(now);
        day.set(Calendar.HOUR_OF_DAY, 0);
        day.set(Calendar.MINUTE, 0);
        day.set(Calendar.SECOND, 0);
        day.set(Calendar.MILLISECOND, 0);
        long start = day.getTimeInMillis();
        day.add(Calendar.DATE, 1);
        long end = day.getTimeInMillis();

        List<Row> rows = new ArrayList<>();
        List<Row> instant = readRows(instantRows(context), start - PUSH_MATCH_MS, end + PUSH_MATCH_MS);
        try {
            JSONObject snapshot = new JSONObject(prefs(context).getString(SNAPSHOT, "{}"));
            if (WidgetSyncStatus.matchesVault(context, snapshot.optString("vault"))) {
                rows.addAll(readRows(snapshot.optJSONArray("tasks"), start, end));
                applyAnswers(rows, Alarms.widgetAnswers(context), start, end);
                addPlanned(rows, instant, snapshot.optJSONObject("plan"), start, end);
            }
        } catch (JSONException ignored) {
            // An unreadable vault snapshot still allows locally received alerts.
        }
        for (Row row : instant) if (row.at >= start && row.at < end) rows.add(row);
        rows.sort(Comparator.comparingLong((Row row) -> row.at).thenComparing(row -> row.title));
        return rows;
    }

    private static JSONArray instantRows(Context context) {
        try { return new JSONArray(prefs(context).getString(INSTANT, "[]")); }
        catch (JSONException invalid) { return new JSONArray(); }
    }

    private static List<Row> readRows(JSONArray input, long start, long end) {
        List<Row> rows = new ArrayList<>();
        if (input == null) return rows;
        for (int i = 0; i < input.length(); i++) {
            JSONObject item = input.optJSONObject(i);
            if (item == null) continue;
            long at = item.optLong("at");
            String title = title(item);
            if (at >= start && at < end && !title.isEmpty()) {
                rows.add(new Row(item.optInt("id"), at, title, item.optBoolean("done"), item.optLong("stamp", at)));
            }
        }
        return rows;
    }

    private static String title(JSONObject item) {
        String title = item.optString("title").trim();
        return title.length() <= MAX_TITLE_LENGTH ? title : title.substring(0, MAX_TITLE_LENGTH);
    }

    private static void applyAnswers(List<Row> rows, JSONArray answers, long start, long end) {
        for (int i = 0; i < answers.length(); i++) {
            JSONObject answer = answers.optJSONObject(i);
            if (answer == null) continue;
            long at = answer.optLong("at");
            boolean today = at >= start && at < end;
            if (today && "activate".equals(answer.optString("kind")) && answer.optBoolean("alarm")) {
                int id = AlarmLines.linkId(answer.optString("taskId"));
                if (rows.stream().noneMatch(row -> row.id == id && row.at == at)) {
                    rows.add(new Row(id, at, title(answer), false));
                }
            }
            if (!"done".equals(answer.optString("kind"))) continue;
            for (int j = 0; j < rows.size(); j++) {
                Row row = rows.get(j);
                // A missed repeat is answered by its old stamp, so only the
                // press time says which day was done.
                long pressed = answer.optLong("answeredAt");
                boolean missed = row.stamp != row.at && row.stamp == at && pressed >= start && pressed < end;
                if (row.id == answer.optInt("id") && (row.at == at || missed)) {
                    rows.set(j, new Row(row.id, row.at, row.title, true, row.stamp));
                    break;
                }
            }
        }
    }

    private static void addPlanned(List<Row> rows, List<Row> instant, JSONObject plan, long start, long end) {
        if (plan == null || plan.optInt("version") != 1) return;
        String zoneId = plan.optString("timezone");
        TimeZone zone = TimeZone.getTimeZone(zoneId);
        JSONArray rules = plan.optJSONArray("alerts");
        if (!zoneId.equals(zone.getID()) || rules == null) return;

        Set<String> seen = new HashSet<>();
        Calendar day = Calendar.getInstance(zone);
        day.setTimeInMillis(start);
        day.set(Calendar.HOUR_OF_DAY, 0);
        day.set(Calendar.MINUTE, 0);
        day.set(Calendar.SECOND, 0);
        day.set(Calendar.MILLISECOND, 0);
        for (; day.getTimeInMillis() < end; day.add(Calendar.DATE, 1)) {
            int weekday = (day.get(Calendar.DAY_OF_WEEK) + 5) % 7 + 1;
            for (int i = 0; i < rules.length(); i++) {
                JSONObject rule = rules.optJSONObject(i);
                if (rule == null || !includesDay(rule.optJSONArray("days"), weekday)) continue;
                String title = title(rule);
                int hour = rule.optInt("hour", -1), minute = rule.optInt("minute", -1);
                if (title.isEmpty() || hour < 0 || hour > 23 || minute < 0 || minute > 59) continue;
                Calendar slot = (Calendar) day.clone();
                slot.set(Calendar.HOUR_OF_DAY, hour);
                slot.set(Calendar.MINUTE, minute);
                long at = slot.getTimeInMillis();
                if (at < start || at >= end || !seen.add(at + "\n" + title)) continue;
                boolean done = false;
                for (int j = 0; j < instant.size(); j++) {
                    Row received = instant.get(j);
                    if (received.title.equals(title) && received.at >= at - CLOCK_SKEW_MS
                            && received.at - at <= PUSH_MATCH_MS) {
                        done = received.done;
                        instant.remove(j);
                        break;
                    }
                }
                rows.add(new Row(0, at, title, done));
            }
        }
    }

    private static boolean includesDay(JSONArray days, int weekday) {
        if (days == null) return false;
        for (int i = 0; i < days.length(); i++) if (days.optInt(i) == weekday) return true;
        return false;
    }
}
