package com.garthtrickett.notes;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.text.format.DateFormat;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;
import java.util.Collections;
import java.util.Date;
import java.util.List;

/** Collection provider for launchers on Android 11 and earlier. */
public class WidgetAlarmList extends RemoteViewsService {
    static void bind(Context context, RemoteViews views) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            RemoteViews.RemoteCollectionItems.Builder items = new RemoteViews.RemoteCollectionItems.Builder()
                .setViewTypeCount(1);
            List<WidgetAlarms.Row> rows = WidgetAlarms.today(context, System.currentTimeMillis());
            for (int i = 0; i < rows.size(); i++) items.addItem(i, row(context, rows.get(i)));
            views.setRemoteAdapter(R.id.urge_alerts, items.build());
        } else {
            views.setRemoteAdapter(R.id.urge_alerts, new Intent(context, WidgetAlarmList.class));
        }
        views.setEmptyView(R.id.urge_alerts, R.id.urge_alerts_empty);
    }

    @Override public RemoteViewsFactory onGetViewFactory(Intent intent) {
        return new RemoteViewsFactory() {
            private List<WidgetAlarms.Row> rows = Collections.emptyList();
            @Override public void onCreate() { onDataSetChanged(); }
            @Override public void onDataSetChanged() {
                rows = WidgetAlarms.today(WidgetAlarmList.this, System.currentTimeMillis());
            }
            @Override public void onDestroy() { rows = Collections.emptyList(); }
            @Override public int getCount() { return rows.size(); }
            @Override public RemoteViews getViewAt(int position) {
                return position >= 0 && position < rows.size() ? row(WidgetAlarmList.this, rows.get(position)) : null;
            }
            @Override public RemoteViews getLoadingView() { return null; }
            @Override public int getViewTypeCount() { return 1; }
            @Override public long getItemId(int position) { return position; }
            @Override public boolean hasStableIds() { return false; }
        };
    }

    static RemoteViews row(Context context, WidgetAlarms.Row alarm) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.urge_widget_alarm_row);
        String time = DateFormat.getTimeFormat(context).format(new Date(alarm.at));
        String status = context.getString(alarm.done ? R.string.urge_alert_done : R.string.urge_alert_open);
        views.setTextViewText(R.id.urge_alert_time, time);
        views.setTextViewText(R.id.urge_alert_title, alarm.title);
        views.setTextViewText(R.id.urge_alert_state, status);
        views.setTextColor(R.id.urge_alert_state, alarm.done ? 0xff246b40 : 0xff496359);
        views.setContentDescription(R.id.urge_alert_row, context.getString(R.string.urge_alert_description,
            time, alarm.title, status));
        return views;
    }
}
