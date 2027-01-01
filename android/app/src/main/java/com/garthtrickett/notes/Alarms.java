package com.garthtrickett.notes;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.HashSet;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

// The app's own alarms, end to end: scheduling, ringing, and remembering what
// was pressed.
//
// The notes decide what the alarms should be; the app hands over the whole set
// whenever it changes and this works out the difference. What it has to keep
// for itself is only what must survive the app not running: the set (so a
// reboot can put it back), a snooze not yet written into the note (so a stale
// set from the app cannot cancel it), and the Done and Snooze presses the app
// has not yet read.
final class Alarms {
    static final String ACTION_FIRE = "com.garthtrickett.notes.alarm.FIRE";
    static final String ACTION_DONE = "com.garthtrickett.notes.alarm.DONE";
    static final String ACTION_SNOOZE = "com.garthtrickett.notes.alarm.SNOOZE";

    static final long SNOOZE_MS = 10 * 60 * 1000L;
    // An alarm nobody answers stops on its own rather than ringing until the
    // battery dies. The task is left as it was.
    static final long RING_MS = 10 * 60 * 1000L;

    // How long a repeat's alarm may be overdue from Android before it is given
    // up as lost and the next occurrence is set instead. Without exact
    // alarms, a sleeping phone may deliver a quarter of an hour late.
    private static final long LATE_MS = 30 * 60 * 1000L;

    private static final String CHANNEL = "alarms";
    private static final String INSTANT_CHANNEL = "instant-alerts";
    private static final String TAG = "notes-alarm";
    private static final String PREFS = "notes.alarms";
    private static final String ALARMS = "alarms";
    private static final String SNOOZES = "snoozes";
    private static final String ANSWERS = "answers";
    private static final String LINKS = "links";
    private static final String NEXT_LINKS = "links-after-ack";
    private static final Object LOCK = new Object();

    private Alarms() {}

    static void links(Context context, JSONArray nodes) {
        synchronized (LOCK) {
            // A queued release belongs to the native snapshot until the app
            // has collected it. A stale foreground paint must not undo it.
            String key = readArray(context, ANSWERS).length() == 0 ? LINKS : NEXT_LINKS;
            prefs(context).edit().putString(key, nodes.toString()).commit();
        }
    }

    static final class Entry {
        final int id;
        // When it rings.
        final long at;
        final String title;
        final String path;
        // The stamp on the task's line, which is how the app finds the line
        // again. The same as `at` except for a repeating task that was snoozed
        // or missed, which rings later while the line keeps its time.
        final long stamp;
        final boolean repeat;
        // The repeat itself, "" for a one-off or an entry stored before this
        // was kept. With it the phone sets the next alarm as this one rings.
        final String every;
        // `~` rather than `!`: sounds once instead of until answered.
        final boolean chime;

        Entry(int id, long at, String title, String path, long stamp, boolean repeat) {
            this(id, at, title, path, stamp, repeat, "", false);
        }

        Entry(int id, long at, String title, String path, long stamp, String every, boolean chime) {
            this(id, at, title, path, stamp, !every.isEmpty(), every, chime);
        }

        private Entry(int id, long at, String title, String path, long stamp, boolean repeat, String every, boolean chime) {
            this.id = id;
            this.at = at;
            this.title = title;
            this.path = path;
            this.stamp = stamp;
            this.repeat = repeat;
            this.every = every;
            this.chime = chime;
        }

        // This task ringing at another time, its line reading `line`.
        Entry moved(long to, long line) { return new Entry(id, to, title, path, line, repeat, every, chime); }

        // Itself if still to come, a repeat's next occurrence if that has
        // passed, or null when there is nothing left to ring.
        Entry upcoming(long now) {
            if (at > now) return this;
            Long next = AlarmLines.nextOccurrence(stamp, every, now);
            return next == null ? null : moved(next, stamp);
        }

        boolean instant() { return id < 0 && path.isEmpty(); }

        static Entry fromJson(JSONObject o) throws JSONException {
            long at = o.getLong("at");
            return new Entry(
                o.getInt("id"), at, o.optString("title", ""), o.optString("path", ""),
                o.optLong("stamp", at), o.optBoolean("repeat", false),
                o.optString("every", ""), o.optBoolean("chime", false));
        }

        JSONObject toJson() throws JSONException {
            return new JSONObject().put("id", id).put("at", at).put("title", title).put("path", path)
                .put("stamp", stamp).put("repeat", repeat).put("every", every).put("chime", chime);
        }

        Intent into(Intent intent) {
            return intent.putExtra("id", id).putExtra("at", at).putExtra("title", title).putExtra("path", path)
                .putExtra("stamp", stamp).putExtra("repeat", repeat).putExtra("every", every).putExtra("chime", chime);
        }

        static Entry from(Intent intent) {
            if (intent == null || !intent.hasExtra("id") || !intent.hasExtra("at")) return null;
            String title = intent.getStringExtra("title");
            String path = intent.getStringExtra("path");
            String every = intent.getStringExtra("every");
            long at = intent.getLongExtra("at", 0L);
            return new Entry(
                intent.getIntExtra("id", 0),
                at,
                title == null ? "" : title,
                path == null ? "" : path,
                intent.getLongExtra("stamp", at),
                intent.getBooleanExtra("repeat", false),
                every == null ? "" : every,
                intent.getBooleanExtra("chime", false)
            );
        }
    }

    // ---- what the app asks for ----

    // Replaces the whole set. Anything held that the app no longer wants is
    // cancelled; everything it does want is (re)scheduled, which replaces any
    // earlier alarm with the same id rather than adding a second.
    static int sync(Context context, JSONArray incoming, JSONArray live, long now) throws JSONException {
        synchronized (LOCK) {
            Map<Integer, Entry> wanted = new LinkedHashMap<>();
            for (int i = 0; i < incoming.length(); i++) {
                Entry e = Entry.fromJson(incoming.getJSONObject(i)).upcoming(now);
                if (e != null) wanted.put(e.id, e);
            }
            Map<Integer, Long> stamps = new HashMap<>();
            for (int i = 0; i < live.length(); i++) {
                JSONObject o = live.getJSONObject(i);
                stamps.put(o.getInt("id"), o.getLong("stamp"));
            }
            return apply(context, wanted, stamps, now);
        }
    }

    // From the background job (VaultWatch): the notes it re-read have their
    // alarms replaced by what it found, notes that are gone lose theirs, and
    // every other alarm is left exactly as it was.
    static int replacePaths(Context context, Map<String, List<Entry>> read, Set<String> gone, long now) {
        synchronized (LOCK) {
            // A remotely changed/deleted note invalidates its cached links.
            // Reopening Notes installs the current graph. Never execute a stale
            // dependency just because its old alarm snapshot still exists.
            JSONArray nodes = readArray(context, LINKS), keptNodes = new JSONArray();
            for (int i = 0; i < nodes.length(); i++) {
                JSONObject n = nodes.optJSONObject(i);
                if (n != null && !read.containsKey(n.optString("path")) && !gone.contains(n.optString("path"))) keptNodes.put(n);
            }
            prefs(context).edit().putString(LINKS, keptNodes.toString()).apply();
            Map<Integer, Entry> wanted = new LinkedHashMap<>();
            for (Entry e : read(context, ALARMS)) {
                if (read.containsKey(e.path) || gone.contains(e.path)) continue;
                Entry next = e.upcoming(now);
                if (next != null) wanted.put(e.id, next);
            }
            for (List<Entry> entries : read.values()) {
                for (Entry e : entries) {
                    Entry next = e.upcoming(now);
                    if (next != null) wanted.put(e.id, next);
                }
            }
            return apply(context, wanted, null, now);
        }
    }

    // Schedules exactly `wanted`, plus any snooze still owed, and cancels
    // everything else held. Caller holds LOCK.
    //
    // A snooze wins over whatever was asked for that task. Until the app has
    // read the press and moved the stamp, the note still says the old time,
    // and obeying that would silently drop the snooze.
    //
    // A repeating task's snooze never moves the stamp, so it is kept for
    // exactly as long as the task still carries the stamp it rang for —
    // ticked, retimed or rolled on, and it is dropped. It cannot collide with
    // the task's own next alarm, which is always later than a stamp that has
    // already rung. `stamps` is null when the caller cannot know (the
    // background job reads notes, not the app's state), and then every snooze
    // still to ring is kept until the app's next sync decides.
    private static int apply(Context context, Map<Integer, Entry> wanted, Map<Integer, Long> stamps, long now) {
        // Like a snooze, a freshly released step is newer than the Markdown
        // snapshot until the app has replayed its activation receipt. A vault
        // poll must not silently cancel it in that interval.
        JSONArray answers = readArray(context, ANSWERS);
        for (Entry held : read(context, ALARMS)) {
            if (held.at <= now) continue;
            for (int i = 0; i < answers.length(); i++) {
                JSONObject a = answers.optJSONObject(i);
                if (a != null && "activate".equals(a.optString("kind")) && a.optBoolean("alarm")
                    && held.path.equals(a.optString("path")) && held.title.equals(a.optString("title"))
                    && held.stamp == a.optLong("at")) wanted.put(held.id, held);
            }
        }
        // Ringing takes an entry off this list, so a repeat still on it just
        // past its minute is one Android has yet to deliver. Moving it on to
        // the next occurrence now would replace that alarm and lose the ring.
        Set<Integer> arriving = new HashSet<>();
        for (Entry held : read(context, ALARMS)) {
            Entry next = wanted.get(held.id);
            if (held.at > now || now - held.at > LATE_MS || next == null) continue;
            if (held.every.isEmpty() || held.stamp != next.stamp || !held.every.equals(next.every)) continue;
            wanted.put(held.id, held.chime == next.chime ? held : next.moved(held.at, held.stamp));
            arriving.add(held.id);
        }
        List<Entry> snoozes = new ArrayList<>();
        for (Entry s : read(context, SNOOZES)) {
            boolean held;
            if (!s.repeat || stamps == null) {
                held = true;
            } else {
                Long stamp = stamps.get(s.id);
                held = stamp != null && stamp == s.stamp;
            }
            if (s.at > now && held) {
                wanted.put(s.id, s);
                arriving.remove(s.id);
                snoozes.add(s);
            }
        }
        write(context, SNOOZES, snoozes);
        for (Entry old : read(context, ALARMS)) {
            if (!wanted.containsKey(old.id)) cancel(context, old.id);
        }
        List<Entry> kept = new ArrayList<>(wanted.values());
        for (Entry e : kept) if (!arriving.contains(e.id)) schedule(context, e);
        write(context, ALARMS, kept);
        return kept.size();
    }

    // Reading is not acknowledgement: a killed WebView must not lose a Done
    // between the bridge reply and IndexedDB commit. Legacy queued presses get
    // receipt IDs here, before the app sees them.
    static boolean hasPendingAnswers(Context context) {
        synchronized (LOCK) { return readArray(context, ANSWERS).length() > 0; }
    }

    static JSONArray widgetAnswers(Context context) {
        synchronized (LOCK) { return readArray(context, ANSWERS); }
    }

    static JSONArray take(Context context) {
        synchronized (LOCK) {
            JSONArray stored = readArray(context, ANSWERS), answers = new JSONArray();
            for (int i = 0; i < stored.length(); i++) {
                JSONObject answer = stored.optJSONObject(i);
                if (answer == null) continue;
                try {
                    if (!answer.has("receipt")) answer.put("receipt", UUID.randomUUID().toString());
                    answers.put(answer);
                } catch (JSONException impossible) { /* finite strings */ }
            }
            prefs(context).edit().putString(ANSWERS, answers.toString()).commit();
            return answers;
        }
    }

    static void acknowledge(Context context, JSONArray receipts) {
        synchronized (LOCK) {
            Set<String> ids = new HashSet<>();
            for (int i = 0; i < receipts.length(); i++) ids.add(receipts.optString(i));
            JSONArray kept = new JSONArray(), answers = readArray(context, ANSWERS);
            for (int i = 0; i < answers.length(); i++) {
                JSONObject a = answers.optJSONObject(i);
                if (a != null && !ids.contains(a.optString("receipt"))) kept.put(a);
            }
            SharedPreferences.Editor edit = prefs(context).edit().putString(ANSWERS, kept.toString());
            if (kept.length() == 0 && prefs(context).contains(NEXT_LINKS))
                edit.putString(LINKS, prefs(context).getString(NEXT_LINKS, "[]")).remove(NEXT_LINKS);
            edit.commit();
            // Non-repeating snoozes are now represented by saved Markdown.
            // Keep all snoozes while any newer press is still waiting.
            if (kept.length() == 0) {
                List<Entry> held = new ArrayList<>();
                for (Entry s : read(context, SNOOZES)) if (s.repeat || s.instant()) held.add(s);
                write(context, SNOOZES, held);
            }
        }
        UrgeWidget.refresh(context);
    }

    // After a reboot, an app update, or exact alarms being allowed: AlarmManager
    // forgot or downgraded what it held, and the app may not run for days.
    static void restore(Context context) {
        synchronized (LOCK) {
            long now = System.currentTimeMillis();
            List<Entry> kept = new ArrayList<>();
            for (Entry held : read(context, ALARMS)) {
                // A repeat that came and went while the phone was off still
                // has its next one.
                Entry e = held.upcoming(now);
                if (e != null) {
                    schedule(context, e);
                    kept.add(e);
                }
            }
            write(context, ALARMS, kept);
        }
    }

    static boolean canExact(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        AlarmManager am = context.getSystemService(AlarmManager.class);
        return am != null && am.canScheduleExactAlarms();
    }

    static boolean canFullScreen(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return true;
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        return nm != null && nm.canUseFullScreenIntent();
    }

    static boolean canInstant(Context context) {
        if (!canNotify(context)) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel channel = manager.getNotificationChannel(INSTANT_CHANNEL);
        return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    static boolean canNotify(Context context) {
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    // ---- AlarmManager ----

    private static PendingIntent firing(Context context, Entry e, int flags) {
        Intent intent = new Intent(context, AlarmReceiver.class).setAction(ACTION_FIRE);
        if (e != null) e.into(intent);
        return PendingIntent.getBroadcast(context, e == null ? 0 : e.id, intent, flags | PendingIntent.FLAG_IMMUTABLE);
    }

    private static void schedule(Context context, Entry e) {
        AlarmManager am = context.getSystemService(AlarmManager.class);
        if (am == null) return;
        PendingIntent fire = firing(context, e, PendingIntent.FLAG_UPDATE_CURRENT);
        if (canExact(context)) {
            try {
                // The alarm-clock kind: exact, allowed to wake the phone from
                // doze, and shown in the status bar as the next alarm.
                Intent open = new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                PendingIntent show = PendingIntent.getActivity(
                    context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                am.setAlarmClock(new AlarmManager.AlarmClockInfo(e.at, show), fire);
                return;
            } catch (SecurityException revoked) {
                // Exact alarms were turned off between the check and the call.
            }
        }
        // Late is better than never. The app says so, from status().
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, e.at, fire);
    }

    private static void cancel(Context context, int id) {
        AlarmManager am = context.getSystemService(AlarmManager.class);
        Intent intent = new Intent(context, AlarmReceiver.class).setAction(ACTION_FIRE);
        PendingIntent fire = PendingIntent.getBroadcast(
            context, id, intent, PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE);
        if (fire == null) return;
        if (am != null) am.cancel(fire);
        fire.cancel();
    }

    // ---- ringing ----

    static void fire(Context context, Entry e) {
        AudioRuntime.pauseExisting();
        synchronized (LOCK) {
            remove(context, ALARMS, e.id);
            remove(context, SNOOZES, e.id);
            // Set the next one before this one is answered, because it may
            // never be. A repeat used to wait for its tick, so one missed day
            // was the last it was heard of. The line keeps its stamp.
            arm(context, e.instant() ? null : e.upcoming(Math.max(e.at, System.currentTimeMillis())));
        }
        if (e.instant()) WidgetAlarms.instant(context, e, false, System.currentTimeMillis());
        ring(context, e);
        if (e.instant()) UrgeWidget.refresh(context);
    }

    // Caller holds LOCK.
    private static void arm(Context context, Entry e) {
        if (e == null) return;
        add(context, ALARMS, e);
        schedule(context, e);
    }

    private static Uri sound() {
        Uri uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
        if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        return uri;
    }

    private static final long[] BUZZ = {0, 800, 600};

    private static void channel(NotificationManager nm, String id, boolean instant, Uri tone) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (nm.getNotificationChannel(id) != null) return;
        NotificationChannel c = new NotificationChannel(id, instant ? "Instant alerts" : "Alarms",
            NotificationManager.IMPORTANCE_HIGH);
        c.setDescription(instant ? "Chimes once: Paseo alerts, selected Beeper chats and tasks marked ~."
            : "Tasks flagged with ! ring here until Done or Snooze.");
        // USAGE_ALARM is what puts this on the alarm volume, rings through
        // silent mode, and lets Do Not Disturb treat it as an alarm.
        c.setSound(tone, new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build());
        c.enableVibration(true);
        c.setVibrationPattern(BUZZ);
        c.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        c.setBypassDnd(true);
        nm.createNotificationChannel(c);
    }

    private static PendingIntent answering(Context context, Entry e, String action) {
        Intent intent = e.into(new Intent(context, AlarmReceiver.class).setAction(action));
        return PendingIntent.getBroadcast(
            context, e.id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    // One notification does all the ringing. Its full-screen intent raises the
    // alarm screen over the lock screen; with the phone in use Android shows it
    // as a heads-up instead, with the same two buttons. The sound belongs to the
    // notification rather than the screen so it rings either way. Only
    // scheduled `!` alarms repeat until answered or timed out.
    @SuppressWarnings("deprecation")
    private static void ring(Context context, Entry e) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        boolean instant = e.instant(), once = instant || e.chime;
        String channelId = once ? INSTANT_CHANNEL : CHANNEL;
        Uri tone = once ? AlarmSoundProvider.instantChime(context) : sound();
        channel(nm, channelId, once, tone);
        Intent screen = e.into(new Intent(context, AlarmActivity.class))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_USER_ACTION);
        PendingIntent show = PendingIntent.getActivity(
            context, e.id, screen, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channelId)
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle(e.title.isEmpty() ? "Notes alarm" : e.title)
            .setContentText(instant ? "Instant reminder" : e.path)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setTimeoutAfter(RING_MS)
            .setContentIntent(show)
            .setFullScreenIntent(show, true)
            // Below Android 8 there are no channels, so the sound goes here.
            .setSound(tone, AudioManager.STREAM_ALARM)
            .setVibrate(BUZZ)
            .addAction(0, "Done", answering(context, e, ACTION_DONE))
            .addAction(0, "Snooze 10", answering(context, e, ACTION_SNOOZE));
        if (!instant) {
            PendingIntent note = PendingIntent.getActivity(context, e.id, AlarmNote.intent(context, e),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            builder.addAction(0, "Open note", note);
        }
        Notification n = builder.build();
        if (!once) n.flags |= Notification.FLAG_INSISTENT;
        try {
            nm.notify(TAG, e.id, n);
        } catch (SecurityException denied) {
            // Notification permission refused. Nothing can ring; status()
            // reports it to the app, which says so.
        }
    }

    // ---- answering ----

    // Done or Snooze, from the screen or the notification. Stops the ringing,
    // writes the press down for the app, and for a snooze sets the next alarm
    // here and now, so it rings again in ten minutes even if the app never runs.
    static void answer(Context context, Entry e, String kind, long now) {
        NotificationManagerCompat.from(context).cancel(TAG, e.id);
        synchronized (LOCK) {
            remove(context, ALARMS, e.id);
            remove(context, SNOOZES, e.id);
            if (e.instant()) {
                cancel(context, e.id);
                // Instant reminders have no Markdown line to update. Their snoozes
                // stay native across vault sync, app restarts and device reboots.
                if ("snooze".equals(kind)) {
                    long to = now + SNOOZE_MS;
                    Entry snoozed = new Entry(e.id, to, e.title, e.path, e.stamp, false);
                    add(context, SNOOZES, snoozed);
                    add(context, ALARMS, snoozed);
                    schedule(context, snoozed);
                }
                if ("done".equals(kind)) WidgetAlarms.instant(context, e, true, now);
                AlarmActivity.close(e.id);
                UrgeWidget.refresh(context);
                return;
            }
            try {
                JSONObject press = new JSONObject()
                    .put("kind", kind)
                    .put("id", e.id)
                    .put("path", e.path)
                    .put("title", e.title)
                    .put("at", e.stamp)
                    .put("answeredAt", now);
                if ("snooze".equals(kind)) {
                    // Whole minutes, because the note's stamp is whole minutes.
                    // The app writes exactly this instant back, so the alarm
                    // set here and the one the note asks for agree.
                    long to = ((now + SNOOZE_MS) / 60_000L) * 60_000L;
                    // A repeat's following alarm gives way to the snooze, and is
                    // set again when the snooze rings.
                    Entry snoozed = e.moved(to, e.repeat ? e.stamp : to);
                    add(context, SNOOZES, snoozed);
                    add(context, ALARMS, snoozed);
                    schedule(context, snoozed);
                    press.put("snoozeTo", to);
                }
                if ("done".equals(kind) && !e.every.isEmpty()) {
                    // completeRepeat (src/tasks.ts): done covers the rest of
                    // today, and the line will carry the next time once the
                    // app has applied this press.
                    Calendar end = Calendar.getInstance();
                    end.setTimeInMillis(now);
                    end.set(Calendar.HOUR_OF_DAY, 23);
                    end.set(Calendar.MINUTE, 59);
                    end.set(Calendar.SECOND, 59);
                    end.set(Calendar.MILLISECOND, 999);
                    cancel(context, e.id);
                    Long next = AlarmLines.nextOccurrence(e.stamp, e.every, end.getTimeInMillis());
                    if (next != null) arm(context, e.moved(next, next));
                }
                JSONArray answers = readArray(context, ANSWERS);
                answers.put(press);
                JSONArray nodes = readArray(context, LINKS);
                JSONArray releases = new JSONArray();
                try {
                    if ("done".equals(kind)) {
                        TaskLinks.Advanced advanced = TaskLinks.complete(nodes, e.id, e.path, e.title, e.stamp, now);
                        nodes = advanced.nodes;
                        releases = advanced.releases;
                        if (advanced.sourceId != null) press.put("taskId", advanced.sourceId).put("token", advanced.token);
                        for (int i = 0; i < releases.length(); i++) answers.put(releases.getJSONObject(i));
                    } else if (!e.repeat) {
                        nodes = TaskLinks.snooze(nodes, e.path, e.title, e.stamp, press.getLong("snoozeTo"));
                    }
                } catch (JSONException invalidLinks) {
                    // Optional task ordering cannot swallow an ordinary Done
                    // or Snooze if a stored snapshot became unreadable.
                    nodes = new JSONArray();
                    releases = new JSONArray();
                }
                // The press and its follow-ups are one durable handoff. The
                // WebView can later replay the entire sequence in order.
                prefs(context).edit().putString(ANSWERS, answers.toString()).putString(LINKS, nodes.toString()).commit();
                for (int i = 0; i < releases.length(); i++) {
                    JSONObject r = releases.getJSONObject(i);
                    if (!r.optBoolean("alarm")) continue;
                    long at = r.getLong("at");
                    String path = r.getString("path"), title = r.getString("title");
                    Entry followup = new Entry(AlarmLines.linkId(r.getString("taskId")), at, title, path, at, false);
                    add(context, ALARMS, followup);
                    schedule(context, followup);
                }
            } catch (JSONException impossible) {
                // put() only throws for non-finite doubles; there are none here.
            }
        }
        AlarmActivity.close(e.id);
        UrgeWidget.refresh(context);
        AlarmPlugin.announce();
    }

    // ---- storage ----

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static JSONArray readArray(Context context, String key) {
        try {
            return new JSONArray(prefs(context).getString(key, "[]"));
        } catch (JSONException corrupt) {
            return new JSONArray();
        }
    }

    private static List<Entry> read(Context context, String key) {
        List<Entry> entries = new ArrayList<>();
        JSONArray raw = readArray(context, key);
        for (int i = 0; i < raw.length(); i++) {
            try {
                entries.add(Entry.fromJson(raw.getJSONObject(i)));
            } catch (JSONException corrupt) {
                // One bad entry costs one alarm, not the set.
            }
        }
        return entries;
    }

    private static void write(Context context, String key, List<Entry> entries) {
        JSONArray raw = new JSONArray();
        for (Entry e : entries) {
            try {
                raw.put(e.toJson());
            } catch (JSONException impossible) {
                // See answer().
            }
        }
        prefs(context).edit().putString(key, raw.toString()).apply();
    }

    private static void remove(Context context, String key, int id) {
        List<Entry> entries = read(context, key);
        List<Entry> kept = new ArrayList<>();
        for (Entry e : entries) if (e.id != id) kept.add(e);
        if (kept.size() != entries.size()) write(context, key, kept);
    }

    private static void add(Context context, String key, Entry entry) {
        List<Entry> entries = read(context, key);
        List<Entry> kept = new ArrayList<>();
        for (Entry e : entries) if (e.id != entry.id) kept.add(e);
        kept.add(entry);
        write(context, key, kept);
    }
}
