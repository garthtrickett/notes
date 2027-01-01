package com.garthtrickett.notes;

import static org.junit.Assert.*;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import java.util.Calendar;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlarmManager;

// A repeating alarm keeps coming back whether or not anybody answers it, with
// the app never running in between.
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 36)
public class RepeatAlarmTest {
    private final Context app = RuntimeEnvironment.getApplication();
    private final long now = System.currentTimeMillis();
    // Just rang: today's minute, or the last one before midnight.
    private final long rang = now / 60_000L * 60_000L;

    private Alarms.Entry daily(long at, long stamp, boolean chime) {
        return new Alarms.Entry(77, at, "Check inboxes", "a.md", stamp, "day", chime);
    }

    private static long days(long at, int n) {
        Calendar c = Calendar.getInstance();
        c.setTimeInMillis(at);
        c.add(Calendar.DATE, n);
        return c.getTimeInMillis();
    }

    // What Android holds, as the receiver would get it.
    private Alarms.Entry only() {
        List<ShadowAlarmManager.ScheduledAlarm> held =
            Shadows.shadowOf(app.getSystemService(AlarmManager.class)).getScheduledAlarms();
        assertEquals(1, held.size());
        Intent intent = Shadows.shadowOf(held.get(0).operation).getSavedIntent();
        Alarms.Entry e = Alarms.Entry.from(intent);
        assertEquals(held.get(0).triggerAtTime, e.at);
        return e;
    }

    private Notification shown() {
        return Shadows.shadowOf(app.getSystemService(NotificationManager.class)).getNotification("notes-alarm", 77);
    }

    @Test public void ringingUnansweredSetsTheNextOneAndKeepsTheLinesStamp() {
        long stamp = days(rang, -3);
        Alarms.fire(app, daily(rang, stamp, false));
        Alarms.Entry next = only();
        assertEquals(days(rang, 1), next.at);
        assertEquals(stamp, next.stamp);
        assertEquals("day", next.every);
        assertTrue((shown().flags & Notification.FLAG_INSISTENT) != 0);
        Alarms.fire(app, new Alarms.Entry(78, rang, "Once", "a.md", rang, false));
        only(); // A one-off adds nothing.
    }

    @Test public void chimesOnceWithDoneSnoozeAndOpenNote() {
        Alarms.fire(app, daily(rang, rang, true));
        assertEquals("instant-alerts", shown().getChannelId());
        assertEquals(0, shown().flags & Notification.FLAG_INSISTENT);
        assertEquals(3, shown().actions.length);
        assertTrue(only().chime);
    }

    @Test public void doneSkipsTheRestOfTodayAndNamesTheLineByItsOldStamp() throws Exception {
        long stamp = days(rang, -3);
        Alarms.fire(app, daily(rang, stamp, true));
        Alarms.answer(app, daily(rang, stamp, true), "done", now);
        Alarms.Entry next = only();
        assertEquals(days(rang, 1), next.at);
        assertEquals("the app will have moved the line on", next.at, next.stamp);
        JSONObject press = Alarms.take(app).getJSONObject(0);
        assertEquals(stamp, press.getLong("at"));
        assertEquals(now, press.getLong("answeredAt"));
    }

    @Test public void snoozeRingsInTenMinutesThenTheRepeatCarriesOn() {
        Alarms.fire(app, daily(rang, rang, true));
        Alarms.answer(app, daily(rang, rang, true), "snooze", now);
        Alarms.Entry snoozed = only();
        assertEquals(rang + Alarms.SNOOZE_MS, snoozed.at);
        assertEquals(rang, snoozed.stamp);
        assertTrue(snoozed.chime);
        Alarms.fire(app, snoozed);
        assertEquals(days(rang, 1), only().at);
        assertEquals(rang, only().stamp);
    }

    @Test public void aRebootOrQuietVaultCheckMovesAPassedRepeatOnAndDropsAPassedOneOff() throws Exception {
        long soon = now + 60_000L;
        JSONArray wanted = new JSONArray().put(daily(soon, days(soon, -3), true).toJson())
            .put(new Alarms.Entry(78, soon, "Once", "a.md", soon, false).toJson());
        assertEquals(2, Alarms.sync(app, wanted, new JSONArray(), now));
        // An hour on, with neither having been delivered.
        assertEquals(1, Alarms.replacePaths(app, Map.of(), Collections.emptySet(), soon + 3_600_000L));
        assertEquals(days(soon, 1), only().at);
        assertEquals(days(soon, -3), only().stamp);
        Alarms.restore(app);
        assertEquals(days(soon, 1), only().at);
    }

    @Test public void aSyncInTheSameMinuteDoesNotSwallowTheRingStillArriving() throws Exception {
        long soon = now + 60_000L, late = soon + 20_000L;
        Alarms.sync(app, new JSONArray().put(daily(soon, soon, false).toJson()), new JSONArray(), now);
        JSONArray moved = new JSONArray().put(daily(days(soon, 1), soon, false).toJson());
        assertEquals(1, Alarms.sync(app, moved, new JSONArray(), late));
        assertEquals("left for Android to deliver", soon, only().at);
        // Unticking, retiming or deleting it still takes effect at once.
        Alarms.sync(app, new JSONArray(), new JSONArray(), late);
        assertTrue(Shadows.shadowOf(app.getSystemService(AlarmManager.class)).getScheduledAlarms().isEmpty());
    }

    @Test public void readsEntriesStoredByTheVersionBefore() throws Exception {
        Alarms.Entry old = Alarms.Entry.fromJson(new JSONObject().put("id", 5).put("at", now + 1000).put("title", "t")
            .put("path", "a.md").put("stamp", now).put("repeat", true));
        assertTrue(old.repeat);
        assertEquals("", old.every);
        assertFalse(old.chime);
        assertNull(old.upcoming(now + 2000));
    }
}
