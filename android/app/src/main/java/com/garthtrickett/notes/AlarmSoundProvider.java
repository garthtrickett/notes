package com.garthtrickett.notes;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.net.Uri;
import java.io.FileNotFoundException;

/** A stable URI for the one public sound bundled with the app. */
public final class AlarmSoundProvider extends ContentProvider {
    static Uri instantChime(Context context) {
        return Uri.parse("content://" + context.getPackageName() + ".sounds/instant-chime");
    }

    private boolean isChime(Uri uri) {
        return instantChime(getContext()).equals(uri);
    }

    @Override public boolean onCreate() { return true; }

    @Override public Uri canonicalize(Uri uri) { return isChime(uri) ? uri : null; }

    @Override public Uri uncanonicalize(Uri uri) { return isChime(uri) ? uri : null; }

    @Override public String getType(Uri uri) { return isChime(uri) ? "audio/ogg" : null; }

    @Override public AssetFileDescriptor openAssetFile(Uri uri, String mode) throws FileNotFoundException {
        if (!isChime(uri) || !"r".equals(mode)) throw new FileNotFoundException();
        return getContext().getResources().openRawResourceFd(R.raw.instant_alert_chime);
    }

    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
        return null;
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }

    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) {
        throw new UnsupportedOperationException();
    }

    @Override public int delete(Uri uri, String selection, String[] args) {
        throw new UnsupportedOperationException();
    }
}
