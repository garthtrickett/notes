package com.garthtrickett.notes;

import static org.junit.Assert.*;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import org.json.JSONArray;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 36)
public class InstantAlarmTest {
    // The sender's matching Python test generates this exact wire envelope.
    private static final String PACKET =
        "AAECAwQFBgcICQoL2lIZov6hj0XwV2s-UWfMz6o-6BycP5aaKQz3g6DWjHXxnDlpK6eepat30uCwc2FUw1SptA";
    private static final String KEY = "test-only-password";
    private static final long TIME = 1_800_000_000_000L;

    @Test public void decryptsSenderVectorAndRejectsOldFutureAndTamperedPackets() throws Exception {
        Alarms.Entry entry = InstantAlarm.decode(PACKET, KEY, TIME);
        assertEquals("Call John — déjà vu 📞", entry.title);
        assertEquals(TIME, entry.at);
        assertTrue(entry.instant());
        assertThrows(Exception.class, () -> InstantAlarm.decode(PACKET, "wrong-password", TIME));
        assertThrows(Exception.class, () -> InstantAlarm.decode(PACKET, KEY, TIME + 151_000L));
        assertThrows(Exception.class, () -> InstantAlarm.decode(PACKET, KEY, TIME - 31_000L));
        assertThrows(Exception.class, () -> InstantAlarm.decode(PACKET.replace("L2lIZ", "L9lIZ"), KEY, TIME));
    }

    @Test public void ringsOnceHasFullScreenActionsAndSnoozesAcrossVaultSync() throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        long now = System.currentTimeMillis();
        Alarms.Entry entry = InstantAlarm.decode(PACKET, KEY, TIME);
        assertTrue(InstantAlarm.claim(app, PACKET, now));
        assertFalse(InstantAlarm.claim(app, PACKET, now + 1));
        Alarms.fire(app, entry);
        var notifications = Shadows.shadowOf(app.getSystemService(NotificationManager.class));
        Notification notification = notifications.getNotification("notes-alarm", entry.id);
        assertEquals(Notification.CATEGORY_ALARM, notification.category);
        assertNotNull(notification.fullScreenIntent);
        assertEquals(2, notification.actions.length);
        assertEquals("Done", notification.actions[0].title);
        assertEquals("Snooze 10", notification.actions[1].title);

        Alarms.answer(app, entry, "snooze", now);
        assertNull(notifications.getNotification("notes-alarm", entry.id));
        assertEquals(0, Alarms.take(app).length());
        Alarms.acknowledge(app, new JSONArray());
        assertEquals(1, Alarms.sync(app, new JSONArray(), new JSONArray(), now + 1000));
        Alarms.restore(app);
        Alarms.answer(app, entry, "done", now + 2000);
        assertEquals(0, Alarms.sync(app, new JSONArray(), new JSONArray(), now + 3000));
        assertEquals(0, Alarms.take(app).length());
    }
}
