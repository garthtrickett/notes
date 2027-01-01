package com.garthtrickett.notes;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.GregorianCalendar;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONObject;
import org.json.JSONException;

// Which lines of a note want an alarm, read on the phone while the app is
// closed (VaultWatch). The app's own reader is src/tasks.ts + src/reminders.ts
// + alarmsWanted in src/notify.ts; this is a second copy of that rule, because
// a background job cannot run the app's JavaScript.
//
// A copy is a liability, so it is held to the app's answers by a shared
// fixture (src/alarm-lines.fixture.json): the app's test pins what the app
// decides, AlarmLinesTest asserts this decides the same — ids included. And it
// is never the last word: the next time the app runs, its sync replaces the
// whole set, so any line read differently here is corrected then.
//
// Plain Java with no Android imports, so it runs as an ordinary unit test.
final class AlarmLines {
    private AlarmLines() {}

    static final class Found {
        final int id;
        final long at;
        final String title;
        final String path;
        // What the line says: earlier than `at` for a missed repeating task.
        final long stamp;
        // The repeat as the app writes it ("day", "sat,sun"), or "".
        final String every;
        final boolean chime;

        Found(int id, long at, String title, String path, long stamp, String every, boolean chime) {
            this.id = id;
            this.at = at;
            this.title = title;
            this.path = path;
            this.stamp = stamp;
            this.every = every;
            this.chime = chime;
        }
    }

    private static final String DAY =
        "(?:mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)";
    private static final String RULE =
        "day|weekday|week|month|year|\\d+\\s+(?:days?|weeks?|months?)|" + DAY + "(?:," + DAY + ")*";

    // reminders.ts PATTERN, character for character.
    private static final Pattern STAMP = Pattern.compile(
        "(?:^|\\s)@(\\d{4})-(\\d{2})-(\\d{2})(?:\\s+(\\d{2}):(\\d{2}))?([!~]?)(?:\\s+every\\s+(" + RULE + "))?(?=\\s|$)",
        Pattern.CASE_INSENSITIVE);

    // A GFM task: a list marker, then a box. What follows the box is the line
    // the app reads the stamp and title out of.
    private static final Pattern TASK =
        Pattern.compile("^\\s*(?:[-*+]|\\d{1,9}[.)])\\s+\\[([ xX])\\](.*)$");

    private static final Pattern FENCE = Pattern.compile("^ {0,3}(```|~~~)");
    private static final Pattern META = Pattern.compile("\\s*<!-- notes-task (\\{[^\\r\\n]*\\}) -->\\s*$");

    private static final Pattern REPEAT_META = Pattern.compile("\\s*<!-- notes-repeat (\\{[^\\r\\n]*\\}) -->\\s*$");

    // Six digits is two thousand years of days; anything longer is not a rule.
    private static final Pattern COUNTED = Pattern.compile("(\\d{1,6}) (day|week|month)s?");
    private static final String DAYS = "sunmontuewedthufrisat";

    private static final int DEFAULT_HOUR = 9;
    private static final int TASK_ID_FLOOR = 1000;
    private static final long TASK_ID_CEILING = 2_000_000_000L;

    // alarmsWanted: open, flagged, and still to come — for a missed repeating
    // task, its next occurrence.
    static List<Found> wanted(String body, String path, long now) {
        List<Found> found = new ArrayList<>();
        String fence = null;
        for (String line : body.split("\n", -1)) {
            Matcher f = FENCE.matcher(line);
            if (f.find()) {
                String mark = f.group(1);
                if (fence == null) fence = mark;
                else if (fence.equals(mark)) fence = null;
                continue;
            }
            if (fence != null) continue;
            Matcher task = TASK.matcher(line);
            if (!task.matches()) continue;
            String raw = task.group(2);
            String linkedId = null;
            Matcher metadata = META.matcher(raw);
            if (metadata.find()) {
                try {
                    JSONObject link = new JSONObject(metadata.group(1));
                    if (!(link.opt("id") instanceof String) || !link.getString("id").matches("[a-zA-Z0-9_-]{1,64}")) continue;
                    if (link.has("after") && (!(link.opt("after") instanceof String) || !link.getString("after").matches("[a-zA-Z0-9_-]{1,64}"))) continue;
                    boolean malformed = false;
                    for (String key : new String[]{"ready", "alarm"}) if (link.has(key) && !(link.opt(key) instanceof Boolean)) malformed = true;
                    for (String key : new String[]{"seen", "completed"}) if (link.has(key) && (!(link.opt(key) instanceof String) || !link.getString(key).matches("[a-zA-Z0-9:._-]{1,128}"))) malformed = true;
                    if (link.has("round") && (!(link.opt("round") instanceof Number) || link.optDouble("round") < 0 || link.optDouble("round") != Math.floor(link.optDouble("round")) || link.optDouble("round") > 9007199254740991d)) malformed = true;
                    if (malformed) continue;
                    linkedId = link.getString("id");
                    if (link.has("after") && !link.optBoolean("ready")) continue;
                } catch (JSONException invalid) { continue; }
                raw = raw.substring(0, metadata.start());
            } else if (raw.contains("<!-- notes-task")) continue;
            Matcher completion = REPEAT_META.matcher(raw);
            String completionJson = null;
            if (completion.find()) { completionJson = completion.group(1); raw = raw.substring(0, completion.start()); }
            Matcher stamp = STAMP.matcher(raw);
            if (!stamp.find()) continue;
            if (stamp.group(6).isEmpty()) continue;
            String every = stamp.group(7) == null ? ""
                : stamp.group(7).toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ");
            Long at = instant(stamp);
            if (at == null) continue;
            if (!" ".equals(task.group(1))) {
                if (completionJson == null || stamp.group(7) == null) continue;
                try {
                    JSONObject done = new JSONObject(completionJson);
                    if (!(done.opt("stamp") instanceof String) || !(done.opt("next") instanceof String) || !(done.opt("repeat") instanceof String)) continue;
                    if (!done.getString("next").matches("@\\d{4}-\\d{2}-\\d{2}(?: \\d{2}:\\d{2})?")) continue;
                    Matcher original = STAMP.matcher(done.getString("stamp")), next = STAMP.matcher(done.getString("next"));
                    if (!done.getString("stamp").equals(stampOf(at)) || !original.matches() || !next.matches() || !at.equals(instant(original)) ||
                        !every.equals(done.getString("repeat"))) continue;
                    Long future = instant(next);
                    if (future == null || future <= at) continue;
                    at = future;
                } catch (JSONException invalid) { continue; }
            }
            long written = at;
            if (at <= now) at = nextOccurrence(written, every, now);
            if (at == null) continue;
            String title = (raw.substring(0, stamp.start()) + raw.substring(stamp.end()))
                .replaceAll("\\s{2,}", " ").trim();
            found.add(new Found(linkedId == null ? id(path, title) : linkId(linkedId), at, title, path,
                written, every, "~".equals(stamp.group(6))));
        }
        return found;
    }

    // reminders.ts nextOccurrence: at least one step past the stamp, then on
    // past now. Null for a one-off or a rule this cannot read. Calendar steps,
    // not milliseconds, so the wall-clock time survives a daylight change.
    static Long nextOccurrence(long stamp, String every, long now) {
        int field = Calendar.DATE, step = 1;
        Set<Integer> days = null;
        Matcher counted = COUNTED.matcher(every);
        if (every.isEmpty()) return null;
        else if (every.equals("day")) step = 1;
        else if (every.equals("week")) step = 7;
        else if (every.equals("month")) field = Calendar.MONTH;
        else if (every.equals("year")) { field = Calendar.MONTH; step = 12; }
        else if (counted.matches()) {
            step = Integer.parseInt(counted.group(1));
            if (step < 1) return null;
            if (counted.group(2).equals("week")) step *= 7;
            else if (counted.group(2).equals("month")) field = Calendar.MONTH;
        } else {
            days = new HashSet<>();
            for (String name : (every.equals("weekday") ? "mon,tue,wed,thu,fri" : every).split(",")) {
                int index = name.length() < 3 ? -1 : DAYS.indexOf(name.substring(0, 3));
                if (index < 0 || index % 3 != 0) return null;
                days.add(index / 3 + 1); // Calendar.SUNDAY is 1.
            }
        }
        Calendar at = Calendar.getInstance();
        at.setTimeInMillis(stamp);
        for (int i = 0; i < 100_000; i++) {
            at.add(field, step);
            while (days != null && !days.contains(at.get(Calendar.DAY_OF_WEEK))) at.add(Calendar.DATE, 1);
            if (at.getTimeInMillis() > now) return at.getTimeInMillis();
        }
        return null;
    }

    private static String stampOf(long at) {
        Calendar c = Calendar.getInstance(); c.setTimeInMillis(at);
        String date = String.format(java.util.Locale.ROOT,"@%04d-%02d-%02d",c.get(Calendar.YEAR),c.get(Calendar.MONTH)+1,c.get(Calendar.DAY_OF_MONTH));
        return c.get(Calendar.HOUR_OF_DAY)==9 && c.get(Calendar.MINUTE)==0 ? date : date +
            String.format(java.util.Locale.ROOT," %02d:%02d",c.get(Calendar.HOUR_OF_DAY),c.get(Calendar.MINUTE));
    }

    // Local time, and an impossible date is no date — the app asks Date what
    // it made of 2026-02-31 for the same reason this turns leniency off.
    private static Long instant(Matcher m) {
        int y = Integer.parseInt(m.group(1));
        int mo = Integer.parseInt(m.group(2));
        int d = Integer.parseInt(m.group(3));
        int hh = m.group(4) == null ? DEFAULT_HOUR : Integer.parseInt(m.group(4));
        int mm = m.group(5) == null ? 0 : Integer.parseInt(m.group(5));
        Calendar c = new GregorianCalendar();
        c.setLenient(false);
        c.clear();
        c.set(y, mo - 1, d, hh, mm, 0);
        try {
            return c.getTimeInMillis();
        } catch (IllegalArgumentException impossible) {
            return null;
        }
    }

    // notify.ts reminderId: FNV-1a over the code points of path, NUL, title,
    // in 32-bit arithmetic. The abs is taken in long because Java's
    // Math.abs(Integer.MIN_VALUE) stays negative where JavaScript's does not.
    static int id(String path, String title) {
        int h = (int) 2166136261L;
        int[] points = (path + "\u0000" + title).codePoints().toArray();
        for (int cp : points) {
            h ^= cp;
            h *= 16777619;
        }
        return (int) (TASK_ID_FLOOR + (Math.abs((long) h) % (TASK_ID_CEILING - TASK_ID_FLOOR)));
    }

    static int linkId(String taskId) { return id("", "notes-task:" + taskId); }
}
