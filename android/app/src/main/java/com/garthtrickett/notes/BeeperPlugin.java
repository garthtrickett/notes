package com.garthtrickett.notes;

import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

// Only read chat metadata. Ask for send access on the user's first Send.
@CapacitorPlugin(name = "Beeper", permissions = {
    @Permission(alias = "chats", strings = {"com.beeper.android.permission.READ_PERMISSION"}),
    @Permission(alias = "send", strings = {"com.beeper.android.permission.SEND_PERMISSION"})
})
public class BeeperPlugin extends Plugin {
    private static final int PAGE = 100;
    private static final Uri API = Uri.parse("content://com.beeper.api");
    private static final String INSTALL = "Install or update Beeper on this phone, then sign in and try again.";
    private static final String ACCESS = "Allow Beeper access in Android Settings → Apps → Notes → Permissions, then try again.";
    private static final String UNCERTAIN = "Couldn’t confirm this send. Check the conversation in Beeper before trying again.";

    private boolean ready(PluginCall call, String alias, String callback) {
        if (getContext().getPackageManager().resolveContentProvider(API.getAuthority(), 0) == null) {
            call.reject(INSTALL);
            return false;
        }
        if (getPermissionState(alias) == PermissionState.GRANTED) return true;
        requestPermissionForAlias(alias, call, callback);
        return false;
    }

    @PluginMethod
    public void chats(PluginCall call) {
        if (ready(call, "chats", "afterReadPermission")) readChats(call);
    }

    @PermissionCallback
    private void afterReadPermission(PluginCall call) {
        if (getPermissionState("chats") != PermissionState.GRANTED) call.reject(ACCESS);
        else bridge.execute(() -> readChats(call));
    }

    private void readChats(PluginCall call) {
        int offset = Math.max(0, call.getInt("offset", 0));
        Uri uri = API.buildUpon().appendPath("chats").appendQueryParameter("limit", String.valueOf(PAGE))
            .appendQueryParameter("offset", String.valueOf(offset)).build();
        String[] columns = {"roomId", "title", "protocol", "oneToOne"};
        try (Cursor cursor = getContext().getContentResolver().query(uri, columns, null, null, null)) {
            if (cursor == null) {
                call.reject(INSTALL);
                return;
            }
            JSArray chats = new JSArray();
            int roomId = cursor.getColumnIndexOrThrow("roomId");
            int title = cursor.getColumnIndex("title");
            int protocol = cursor.getColumnIndex("protocol");
            int direct = cursor.getColumnIndex("oneToOne");
            while (cursor.moveToNext()) {
                String id = cursor.getString(roomId);
                if (id == null || id.isEmpty()) continue;
                JSObject chat = new JSObject();
                chat.put("roomId", id);
                if (title >= 0) chat.put("title", cursor.getString(title));
                if (protocol >= 0) chat.put("network", cursor.getString(protocol));
                if (direct >= 0 && !cursor.isNull(direct)) chat.put("direct", cursor.getInt(direct) != 0);
                chats.put(chat);
            }
            JSObject result = new JSObject();
            result.put("chats", chats);
            if (cursor.getCount() >= PAGE) result.put("nextOffset", offset + cursor.getCount());
            call.resolve(result);
        } catch (SecurityException e) {
            call.reject(ACCESS);
        } catch (Exception e) {
            call.reject("Couldn’t load chats. Open Beeper and check that you’re signed in.");
        }
    }

    @PluginMethod
    public void send(PluginCall call) {
        String roomId = call.getString("roomId");
        String text = call.getString("text");
        if (roomId == null || roomId.trim().isEmpty() || text == null || text.trim().isEmpty()) {
            call.reject("Choose a chat and write a message.");
            return;
        }
        if (ready(call, "send", "afterSendPermission")) post(call);
    }

    @PermissionCallback
    private void afterSendPermission(PluginCall call) {
        if (getPermissionState("send") != PermissionState.GRANTED) call.reject(ACCESS);
        else bridge.execute(() -> post(call));
    }

    private void post(PluginCall call) {
        String roomId = call.getString("roomId");
        Uri uri = API.buildUpon().appendPath("messages").appendQueryParameter("roomId", roomId)
            .appendQueryParameter("text", call.getString("text")).build();
        try {
            Uri receipt = getContext().getContentResolver().insert(uri, new ContentValues());
            if (receipt == null || !roomId.equals(receipt.getQueryParameter("roomId"))
                    || receipt.getQueryParameter("messageId") == null || receipt.getQueryParameter("messageId").trim().isEmpty()) {
                call.reject(UNCERTAIN);
                return;
            }
            call.resolve();
        } catch (SecurityException e) {
            call.reject(ACCESS);
        } catch (Exception e) {
            // Provider exceptions can contain the complete request URI including text.
            call.reject(UNCERTAIN);
        }
    }
}
