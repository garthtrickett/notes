package com.garthtrickett.notes;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.net.Uri;
import android.os.CancellationSignal;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Beeper notifies the chats URI, not individual message URIs. */
public final class BeeperAlertJob extends JobService {
    static final int CHANGE = 4821, FALLBACK = 4822;
    static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private final Map<Integer, CancellationSignal> running = new HashMap<>();

    static void ensure(Context context, boolean rearm) throws IOException {
        JobScheduler jobs = context.getSystemService(JobScheduler.class);
        ComponentName service = new ComponentName(context, BeeperAlertJob.class);
        if (jobs == null) throw new IOException();
        if (jobs.getPendingJob(FALLBACK) == null) {
            JobInfo fallback = new JobInfo.Builder(FALLBACK, service)
                .setPeriodic(15 * 60_000L).setPersisted(true).build();
            if (jobs.schedule(fallback) != JobScheduler.RESULT_SUCCESS) throw new IOException();
        }
        if (rearm || jobs.getPendingJob(CHANGE) == null) {
            JobInfo.TriggerContentUri chats = new JobInfo.TriggerContentUri(
                Uri.parse("content://com.beeper.api/chats"), JobInfo.TriggerContentUri.FLAG_NOTIFY_FOR_DESCENDANTS);
            JobInfo job = new JobInfo.Builder(CHANGE, service).addTriggerContentUri(chats)
                .setTriggerContentUpdateDelay(1500).setTriggerContentMaxDelay(6000).build();
            if (jobs.schedule(job) != JobScheduler.RESULT_SUCCESS) throw new IOException();
        }
    }

    static void cancel(Context context) {
        JobScheduler jobs = context.getSystemService(JobScheduler.class);
        if (jobs != null) { jobs.cancel(CHANGE); jobs.cancel(FALLBACK); }
    }

    static void restore(Context context) {
        synchronized (BeeperAlerts.class) {
            if (!BeeperAlerts.active(context)) return;
            try { ensure(context, false); }
            catch (Exception unavailable) { /* The periodic job also repairs a missing trigger. */ }
        }
    }

    @Override public boolean onStartJob(JobParameters params) {
        int id = params.getJobId();
        CancellationSignal stop = new CancellationSignal();
        running.put(id, stop);
        WORKER.execute(() -> {
            try { BeeperAlerts.check(this, stop); }
            catch (Exception unavailable) { /* Retry on the next wake-up. */ }
            new android.os.Handler(getMainLooper()).post(() -> {
                if (!running.remove(id, stop)) return;
                try {
                    synchronized (BeeperAlerts.class) {
                        if (!BeeperAlerts.active(this)) { cancel(this); return; }
                        // Replacing the one-shot content job finishes it and
                        // carries forward changes received during this run.
                        ensure(this, id == CHANGE);
                        if (id == CHANGE) return;
                    }
                } catch (Exception unavailable) { jobFinished(params, true); return; }
                jobFinished(params, false);
            });
        });
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        CancellationSignal stop = running.remove(params.getJobId());
        if (stop != null) stop.cancel();
        return stop != null;
    }
}
