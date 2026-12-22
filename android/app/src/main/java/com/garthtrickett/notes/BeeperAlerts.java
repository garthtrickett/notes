package com.garthtrickett.notes;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.CancellationSignal;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

/** One opt-in per Beeper room. No preview, unread state or message body is needed. */
final class BeeperAlerts {
    private static final int WINDOW = 100;
    private static final String[] COLUMNS = {
        "roomId", "originalId", "timestamp", "isSentByMe", "isDeleted", "type"
    };

    private static AtomicFile file(Context context) {
        return new AtomicFile(new File(context.getNoBackupFilesDir(), "beeper-alerts.json"));
    }

    private static JSONObject read(Context context) throws Exception {
        AtomicFile file = file(context);
        if (!file.getBaseFile().exists()) return new JSONObject();
        return new JSONObject(new String(file.readFully(), StandardCharsets.UTF_8));
    }

    private static void save(Context context, JSONObject all) throws IOException {
        AtomicFile file = file(context);
        if (all.length() == 0) {
            file.delete();
            if (file.getBaseFile().exists()) throw new IOException();
            return;
        }
        FileOutputStream stream = file.startWrite();
        try {
            stream.write(all.toString().getBytes(StandardCharsets.UTF_8));
            file.finishWrite(stream);
        } catch (IOException failure) {
            file.failWrite(stream);
            throw failure;
        }
    }

    static synchronized Set<String> enabled(Context context) throws Exception {
        Set<String> rooms = new HashSet<>();
        for (var names = read(context).keys(); names.hasNext();) rooms.add(names.next());
        return rooms;
    }

    static synchronized boolean active(Context context) {
        return file(context).getBaseFile().exists();
    }

    // Install the trigger before the initial snapshot, so a change between
    // the snapshot and saving the opt-in is picked up by the next job.
    static void set(Context context, String room, String title, boolean enable) throws Exception {
        if (room == null || room.trim().isEmpty() || room.contains(",")) throw new IllegalArgumentException();
        JSONObject all;
        synchronized (BeeperAlerts.class) {
            all = read(context);
            if (enable == all.has(room)) return;
            if (!enable) {
                all.remove(room);
                save(context, all);
                if (all.length() == 0) BeeperAlertJob.cancel(context);
                return;
            }
        }
        try {
            BeeperAlertJob.ensure(context, false);
            String label = title == null ? "" : title.replaceAll("\\p{Cntrl}", " ").trim();
            if (label.length() > 100) label = label.substring(0, 100);
            JSONObject state = new JSONObject().put("title", label).put("since", System.currentTimeMillis())
                .put("token", UUID.randomUUID().toString()).put("seen", new JSONArray());
            scan(context, room, state, null); // Establish the baseline without firing.
            synchronized (BeeperAlerts.class) {
                all = read(context);
                all.put(room, state);
                save(context, all);
            }
        } catch (Exception failure) {
            if (!active(context)) BeeperAlertJob.cancel(context);
            throw failure;
        }
    }

    // Some providers expose booleans as text. Treat unknown values as
    // inconclusive rather than assuming the message came from someone else.
    private static boolean explicitlyFalse(String value) {
        return "0".equals(value) || "false".equalsIgnoreCase(value);
    }

    // Overlap the last page on every pass. A later outgoing message must not
    // hide a preceding incoming message, including one in the same millisecond.
    private static boolean scan(Context context, String room, JSONObject state, CancellationSignal stop) throws Exception {
        Uri uri = Uri.parse("content://com.beeper.api/messages").buildUpon()
            .appendQueryParameter("roomIds", room).appendQueryParameter("limit", String.valueOf(WINDOW)).build();
        long since = state.getLong("since");
        JSONArray previous = state.getJSONArray("seen");
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < previous.length(); i++) seen.add(previous.getString(i));
        JSONArray current = new JSONArray();
        boolean incoming = false;
        long oldest = Long.MAX_VALUE;
        try (Cursor rows = context.getContentResolver().query(uri, COLUMNS, null, null, null, stop)) {
            if (rows == null) throw new IOException();
            int chat = rows.getColumnIndexOrThrow("roomId");
            int id = rows.getColumnIndexOrThrow("originalId");
            int at = rows.getColumnIndexOrThrow("timestamp");
            int mine = rows.getColumnIndexOrThrow("isSentByMe");
            int deleted = rows.getColumnIndexOrThrow("isDeleted");
            int type = rows.getColumnIndexOrThrow("type");
            while (rows.moveToNext()) {
                if (!room.equals(rows.getString(chat))) continue;
                String key = rows.getString(id);
                long time = rows.getLong(at);
                if (time > 0 && time < 100_000_000_000L) time *= 1000;
                if (key == null || key.isEmpty() || time <= 0) continue;
                oldest = Math.min(oldest, time);
                current.put(key);
                if (time <= since || seen.contains(key) || !explicitlyFalse(rows.getString(mine))
                        || !explicitlyFalse(rows.getString(deleted))) continue;
                String kind = rows.getString(type);
                if (kind != null && kind.toLowerCase(Locale.ROOT).contains("reaction")) continue;
                incoming = true;
            }
        }
        if (current.length() >= WINDOW) state.put("since", Math.max(since, oldest));
        // A transient empty/partial page must not turn the next refresh into
        // a replay. Keep a bounded overlap with the previous page.
        Set<String> kept = new HashSet<>();
        for (int i = 0; i < current.length(); i++) kept.add(current.getString(i));
        for (int i = 0; i < previous.length() && current.length() < 2 * WINDOW; i++) {
            String key = previous.getString(i);
            if (kept.add(key)) current.put(key);
        }
        state.put("seen", current);
        return incoming;
    }

    static void check(Context context, CancellationSignal stop) throws Exception {
        if (!Alarms.canInstant(context)) return;
        JSONObject snapshot;
        synchronized (BeeperAlerts.class) { snapshot = read(context); }
        for (var names = snapshot.keys(); names.hasNext();) {
            String room = names.next();
            stop.throwIfCanceled();
            JSONObject state = snapshot.getJSONObject(room);
            String before = state.toString();
            try {
                boolean incoming = scan(context, room, state, stop);
                if (before.equals(state.toString())) continue;
                synchronized (BeeperAlerts.class) {
                    stop.throwIfCanceled();
                    JSONObject all = read(context);
                    // Ignore a late provider response after disable, re-enable
                    // or a competing pass that already claimed this batch.
                    JSONObject live = all.optJSONObject(room);
                    if (live == null || !before.equals(live.toString())) continue;
                    all.put(room, state);
                    save(context, all);
                    if (incoming) {
                        String title = state.getString("title");
                        String label = title.isEmpty() ? "New Beeper message" : "Beeper · " + title;
                        long now = System.currentTimeMillis();
                        int id = UUID.randomUUID().hashCode() | Integer.MIN_VALUE;
                        Alarms.fire(context, new Alarms.Entry(id, now, label, "", now, false));
                    }
                }
            } catch (Exception unavailable) {
                // Keep the last durable cursor and let other rooms proceed.
                stop.throwIfCanceled();
            }
        }
    }
}
