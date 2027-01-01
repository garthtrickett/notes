package com.garthtrickett.notes;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.TextView;
import java.util.Calendar;
import java.util.List;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 36)
public class WidgetAlarmsTest {
    private static final String VAULT = "test/vault@main";
    private final Context context = RuntimeEnvironment.getApplication();

    @Test public void showsScheduledAlertsAndLocalDoneThenResetsOnTheNextDay() throws Exception {
        TimeZone original = TimeZone.getDefault();
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("Asia/Makassar"));
            long morning = bali(17, 8, 30), now = bali(17, 12, 0);
            WidgetSyncStatus.update(context, VAULT, "unknown", null, null, now);
            JSONObject plan = new JSONObject().put("version", 1).put("timezone", "Asia/Makassar")
                .put("alerts", new JSONArray().put(new JSONObject().put("title", "Check inboxes")
                    .put("hour", 8).put("minute", 30).put("days", new JSONArray("[4,5]"))));
            WidgetAlarms.publish(context, new JSONObject().put("vault", VAULT).put("plan", plan)
                .put("tasks", new JSONArray().put(reminder(1001, "Already ticked", bali(17, 7, 0), true))
                    .put(reminder(1002, "Today’s task", bali(17, 11, 0), false))));
            List<WidgetAlarms.Row> before = WidgetAlarms.today(context, now);
            assertEquals(3, before.size());
            assertTrue(before.get(0).done);
            assertEquals(morning, before.get(1).at);
            assertFalse(before.get(1).done);
            assertFalse(before.get(2).done);

            Alarms.Entry push = new Alarms.Entry(-44, morning - 1000, "Check inboxes", "", morning - 1000, false);
            WidgetAlarms.instant(context, push, false, now);
            Alarms.answer(context, push, "done", now);
            Alarms.answer(context, new Alarms.Entry(1002, bali(17, 11, 0), "Today’s task",
                "reminders.md", bali(17, 11, 0), false), "done", now);

            List<WidgetAlarms.Row> after = WidgetAlarms.today(context, now);
            assertEquals(3, after.size());
            assertTrue(after.get(1).done);
            assertTrue(after.get(2).done);
            View rendered = WidgetAlarmList.row(context, after.get(1)).apply(context, new FrameLayout(context));
            assertEquals("Done", ((TextView) rendered.findViewById(R.id.urge_alert_state)).getText().toString());
            List<WidgetAlarms.Row> tomorrow = WidgetAlarms.today(context, bali(18, 7, 0));
            assertEquals(1, tomorrow.size());
            assertFalse(tomorrow.get(0).done);
        } finally {
            TimeZone.setDefault(original);
        }
    }

    @Test public void doneOnAMissedRepeatTicksTodaysRowOnlyIfPressedToday() throws Exception {
        TimeZone original = TimeZone.getDefault();
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("Asia/Makassar"));
            long now = bali(17, 12, 0), stamp = bali(14, 8, 30), today = bali(17, 8, 30);
            WidgetSyncStatus.update(context, VAULT, "unknown", null, null, now);
            WidgetAlarms.publish(context, new JSONObject().put("vault", VAULT).put("tasks", new JSONArray()
                .put(reminder(1003, "Check inboxes", today, false).put("stamp", stamp))));
            Alarms.Entry entry = new Alarms.Entry(1003, today, "Check inboxes", "a.md", stamp, "day", true);
            Alarms.answer(context, entry, "done", bali(16, 9, 0));
            assertFalse(WidgetAlarms.today(context, now).get(0).done);
            Alarms.answer(context, entry, "done", now);
            assertTrue(WidgetAlarms.today(context, now).get(0).done);
        } finally {
            TimeZone.setDefault(original);
        }
    }

    @Test public void changingVaultHidesThePreviousVaultReminders() throws Exception {
        long now = System.currentTimeMillis();
        WidgetSyncStatus.update(context, VAULT, "unknown", null, null, now);
        WidgetAlarms.publish(context, new JSONObject().put("vault", VAULT)
            .put("tasks", new JSONArray().put(reminder(1001, "Private alarm", now, false))));
        assertEquals(1, WidgetAlarms.today(context, now).size());
        WidgetSyncStatus.update(context, "test/other@main", "unknown", null, null, now);
        assertTrue(WidgetAlarms.today(context, now).isEmpty());
    }

    private static JSONObject reminder(int id, String title, long at, boolean done) throws Exception {
        return new JSONObject().put("id", id).put("title", title).put("at", at).put("done", done);
    }

    private static long bali(int day, int hour, int minute) {
        Calendar date = Calendar.getInstance(TimeZone.getTimeZone("Asia/Makassar"));
        date.clear();
        date.set(2026, Calendar.DECEMBER, day, hour, minute);
        return date.getTimeInMillis();
    }
}
