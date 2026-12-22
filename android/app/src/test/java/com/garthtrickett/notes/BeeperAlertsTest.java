package com.garthtrickett.notes;

import static org.junit.Assert.*;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.job.JobScheduler;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.CancellationSignal;
import java.util.ArrayList;
import java.util.List;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowContentResolver;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 36)
public class BeeperAlertsTest {
    private Context app;
    private NotificationManager manager;
    private JobScheduler jobs;
    private final List<Object[]> messages = new ArrayList<>();
    private final List<String> reads = new ArrayList<>();
    private boolean failed;
    private Runnable duringRead;

    @Before public void setup() {
        app = RuntimeEnvironment.getApplication();
        manager = app.getSystemService(NotificationManager.class);
        Shadows.shadowOf(manager).setNotificationsEnabled(true);
        jobs = app.getSystemService(JobScheduler.class);
        ProviderInfo info = new ProviderInfo();
        info.authority = "com.beeper.api";
        ContentProvider provider = new ContentProvider() {
            public boolean onCreate() { return true; }
            public Cursor query(Uri uri, String[] columns, String selection, String[] args, String order) {
                assertEquals("/messages", uri.getPath());
                String room = uri.getQueryParameter("roomIds");
                assertNotNull(room);
                reads.add(room);
                assertArrayEquals(new String[]{"roomId","originalId","timestamp","isSentByMe","isDeleted","type"}, columns);
                if (failed) return null;
                if (duringRead != null) duringRead.run();
                MatrixCursor cursor = new MatrixCursor(columns);
                for (Object[] row : messages) cursor.addRow(row);
                return cursor;
            }
            public String getType(Uri uri) { return null; }
            public Uri insert(Uri uri, ContentValues values) { throw new AssertionError(); }
            public int update(Uri uri, ContentValues v, String w, String[] a) { throw new AssertionError(); }
            public int delete(Uri uri, String w, String[] a) { throw new AssertionError(); }
        };
        provider.attachInfo(app, info);
        ShadowContentResolver.registerProviderInternal(info.authority, provider);
    }

    private void check() throws Exception { BeeperAlerts.check(app, new CancellationSignal()); }
    private int count() { return manager.getActiveNotifications().length; }

    @Test public void onlyNewIncomingRowsRingOnceAfterEnable() throws Exception {
        check();
        assertTrue(reads.isEmpty());
        long time = System.currentTimeMillis() + 2000;
        messages.add(new Object[]{"r", "baseline", time, 0, 0, "text"});
        BeeperAlerts.set(app, "r", "Friends", true);
        messages.add(new Object[]{"other", "foreign", time, 0, 0, "text"});
        messages.add(new Object[]{"r", "old", time - 10000, 0, 0, "text"});
        messages.add(new Object[]{"r", "deleted", time, 0, 1, "text"});
        messages.add(new Object[]{"r", "reaction", time, 0, 0, "m.reaction"});
        messages.add(new Object[]{"r", "me", time, 1, 0, "text"});
        messages.add(new Object[]{"r", "outgoingString", time, "true", "false", "text"});
        messages.add(new Object[]{"r", "unknown", time, null, 0, "text"});
        check();
        assertEquals(0, count());
        messages.add(new Object[]{"r", "friend", time, 0, 0, "text"});
        messages.add(new Object[]{"r", "friend2", time, 0, 0, "image"});
        messages.add(new Object[]{"r", "me2", time + 1, 1, 0, "text"});
        check();
        check();
        assertEquals(1, count());
        Notification n = manager.getActiveNotifications()[0].getNotification();
        assertEquals("Beeper · Friends", n.extras.getString(Notification.EXTRA_TITLE));
        assertEquals("instant-alerts", n.getChannelId());
        assertNotNull(n.fullScreenIntent);
        assertEquals(0, n.flags & Notification.FLAG_INSISTENT);
        assertEquals(1, new java.util.HashSet<>(reads).size());
        messages.add(new Object[]{"r", "next", time, 0, 0, "text"});
        check();
        assertEquals(2, count());
    }

    @Test public void onlySelectedRoomsSurviveRestoreAndDisableCancelsLastJob() throws Exception {
        BeeperAlerts.set(app, "a", "Alex", true);
        BeeperAlerts.set(app, "b", "Alex", true);
        jobs.cancel(BeeperAlertJob.CHANGE);
        BeeperAlertJob.restore(app);
        var change = jobs.getPendingJob(BeeperAlertJob.CHANGE);
        assertEquals("content://com.beeper.api/chats", change.getTriggerContentUris()[0].getUri().toString());
        assertTrue(jobs.getPendingJob(BeeperAlertJob.FALLBACK).isPersisted());
        BeeperAlerts.set(app, "a", "", false);
        reads.clear();
        check();
        assertEquals(java.util.List.of("b"), reads);
        BeeperAlerts.set(app, "b", "", false);
        assertNull(jobs.getPendingJob(BeeperAlertJob.CHANGE));
        assertNull(jobs.getPendingJob(BeeperAlertJob.FALLBACK));
        assertTrue(BeeperAlerts.enabled(app).isEmpty());
    }

    @Test public void failuresNeverEnableOrAdvanceAndLateReadCannotRingAfterDisable() throws Exception {
        failed = true;
        assertThrows(Exception.class, () -> BeeperAlerts.set(app, "a", "Alex", true));
        assertFalse(BeeperAlerts.active(app));
        assertNull(jobs.getPendingJob(BeeperAlertJob.CHANGE));
        failed = false;
        BeeperAlerts.set(app, "a", "Alex", true);
        messages.add(new Object[]{"a", "new", System.currentTimeMillis()+1000, 0, 0, "text"});
        failed = true;
        check();
        assertEquals(0, count());
        failed = false;
        duringRead = () -> {
            try { BeeperAlerts.set(app, "a", "", false); }
            catch (Exception failure) { throw new AssertionError(failure); }
        };
        check();
        assertEquals(0, count());
        assertFalse(BeeperAlerts.active(app));
    }
}
