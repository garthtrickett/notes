package com.garthtrickett.notes;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

final class InstantAlarm {
    static final String EVENT = "instant-alarm";
    private static final String PREFS = "notes.instant-alarm";
    private static final byte[] DOMAIN = "notes/instant-alarm/v1".getBytes(StandardCharsets.UTF_8);
    private static final byte[] KEY_INFO = "aes-256-gcm\u0001".getBytes(StandardCharsets.UTF_8);
    private static final long TTL_MS = 120_000L;
    private static final long CLOCK_SKEW_MS = 30_000L;
    private static final int MAX_TITLE_BYTES = 240;

    private InstantAlarm() {}

    static void receive(Context context, String sender, Map<String, String> data) {
        if (!DeliveryPush.SENDER.equals(sender) || !EVENT.equals(data.get("event"))
                || !"1".equals(data.get("schema")) || !Alarms.canNotify(context)) return;
        try {
            DeliveryProfile profile = new DeliveryProfile(context);
            if (!profile.configured()) return;
            long now = System.currentTimeMillis();
            Alarms.Entry entry = decode(data.get("alarm"), profile.password(), now);
            if (claim(context, data.get("alarm"), now)) Alarms.fire(context, entry);
        } catch (Exception invalid) {
            // Wrong key, invalid message or old timestamp. Never log reminder text.
        }
    }

    static Alarms.Entry decode(String encoded, String password, long now) throws Exception {
        if (encoded == null || !encoded.matches("[A-Za-z0-9_-]{50,368}"))
            throw new IllegalArgumentException("Invalid instant reminder");
        byte[] packet = Base64.decode(encoded, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        if (packet.length < 37 || packet.length > 12 + 16 + 8 + MAX_TITLE_BYTES
                || !encoded.equals(Base64.encodeToString(packet, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING)))
            throw new IllegalArgumentException("Invalid instant reminder length");

        // HKDF-SHA256 with a protocol-specific salt and purpose. The input is
        // the existing randomly generated media credential, stored in Keystore.
        Mac hmac = Mac.getInstance("HmacSHA256");
        hmac.init(new SecretKeySpec(DOMAIN, "HmacSHA256"));
        byte[] prk = hmac.doFinal(password.getBytes(StandardCharsets.UTF_8));
        hmac.init(new SecretKeySpec(prk, "HmacSHA256"));
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(hmac.doFinal(KEY_INFO), "AES"),
            new GCMParameterSpec(128, packet, 0, 12));
        cipher.updateAAD(DOMAIN);
        ByteBuffer body = ByteBuffer.wrap(cipher.doFinal(packet, 12, packet.length - 12));
        long issuedAt = body.getLong();
        if (issuedAt < now - TTL_MS - CLOCK_SKEW_MS || issuedAt > now + CLOCK_SKEW_MS)
            throw new IllegalArgumentException("Expired instant reminder");
        String title = StandardCharsets.UTF_8.newDecoder().decode(body).toString();
        if (title.trim().isEmpty() || title.codePoints().anyMatch(Character::isISOControl))
            throw new IllegalArgumentException("Invalid instant reminder title");
        // The negative half of the ID range is separate from Markdown alarms.
        int id = ByteBuffer.wrap(packet).getInt() | Integer.MIN_VALUE;
        return new Alarms.Entry(id, now, title, "", now, false);
    }

    // First 16 Base64 characters are exactly the authenticated 12-byte nonce.
    // Commit before ringing so duplicates across a process restart stay quiet.
    static synchronized boolean claim(Context context, String encoded, long now) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        SharedPreferences.Editor editor = prefs.edit();
        String nonce = encoded.substring(0, 16);
        int active = 0;
        for (Map.Entry<String, ?> saved : prefs.getAll().entrySet()) {
            if (saved.getValue() instanceof Long && (long) saved.getValue() > now) {
                if (nonce.equals(saved.getKey())) return false;
                active++;
            } else editor.remove(saved.getKey());
        }
        return active < 64 && editor.putLong(nonce, now + TTL_MS + 2 * CLOCK_SKEW_MS).commit();
    }
}
