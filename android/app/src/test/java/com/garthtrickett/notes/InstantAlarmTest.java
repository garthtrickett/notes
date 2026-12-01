package com.garthtrickett.notes;

import static org.junit.Assert.*;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import java.io.FileNotFoundException;
import java.io.InputStream;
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

    @Test public void bundledChimeIsReadableAndOnlyInstantAlertsUseIt() throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        Uri tone = AlarmSoundProvider.instantChime(app);
        var resolver = app.getContentResolver();
        assertEquals("audio/ogg", resolver.getType(tone));
        try (InputStream sound = resolver.openInputStream(tone)) {
            assertNotNull(sound);
            assertArrayEquals(new byte[]{'O', 'g', 'g', 'S'}, sound.readNBytes(4));
        }
        Uri unrelated = tone.buildUpon().appendPath("private").build();
        assertThrows(FileNotFoundException.class, () -> resolver.openInputStream(unrelated));
        assertThrows(FileNotFoundException.class, () -> resolver.openAssetFileDescriptor(tone, "w"));

        var manager = app.getSystemService(NotificationManager.class);
        Alarms.fire(app, InstantAlarm.decode(PACKET, KEY, TIME));
        var instant = manager.getNotificationChannel("instant-alerts");
        assertEquals("Instant alerts", instant.getName());
        assertEquals(tone, instant.getSound());
        assertEquals(AudioAttributes.USAGE_ALARM, instant.getAudioAttributes().getUsage());
        assertNull(manager.getNotificationChannel("alarms"));

        Alarms.fire(app, new Alarms.Entry(1234, TIME, "Scheduled", "scheduled.md", TIME, false));
        var scheduled = manager.getNotificationChannel("alarms");
        assertEquals(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), scheduled.getSound());
        Notification scheduledAlarm = Shadows.shadowOf(manager).getNotification("notes-alarm", 1234);
        assertEquals("alarms", scheduledAlarm.getChannelId());
        assertTrue((scheduledAlarm.flags & Notification.FLAG_INSISTENT) != 0);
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
        assertEquals("instant-alerts", notification.getChannelId());
        assertEquals(0, notification.flags & Notification.FLAG_INSISTENT);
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
