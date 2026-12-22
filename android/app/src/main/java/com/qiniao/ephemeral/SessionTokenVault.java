package com.qiniao.ephemeral;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Encrypts the WebView JWT and account id at rest with a key kept in Android Keystore. */
final class SessionTokenVault {
    private static final String PREFS = "qiniao_sync_auth";
    private static final String KEY_ALIAS = "qiniao_background_sync_jwt_v1";
    private static final String KEY_CIPHER = "ciphertext";
    private static final String KEY_IV = "iv";

    static synchronized void save(Context context, String token, long expiresAt, String sessionId) {
        SharedPreferences prefs = prefs(context);
        if (token == null || token.trim().isEmpty() || token.length() > 8192
                || sessionId == null || sessionId.isEmpty() || sessionId.length() > 128) {
            clear(context);
            return;
        }
        try {
            JSONObject payload = new JSONObject();
            payload.put("token", token);
            payload.put("expiresAt", expiresAt);
            payload.put("sessionId", sessionId);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            byte[] encrypted = cipher.doFinal(payload.toString().getBytes(StandardCharsets.UTF_8));
            prefs.edit().putString(KEY_CIPHER, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                    .putString(KEY_IV, Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP)).commit();
        } catch (Exception e) {
            clear(context);
        }
    }

    static synchronized Session load(Context context) {
        SharedPreferences prefs = prefs(context);
        String encrypted = prefs.getString(KEY_CIPHER, null);
        String iv = prefs.getString(KEY_IV, null);
        if (encrypted == null || iv == null) return null;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(),
                    new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
            JSONObject payload = new JSONObject(new String(
                    cipher.doFinal(Base64.decode(encrypted, Base64.NO_WRAP)), StandardCharsets.UTF_8));
            String token = payload.optString("token", "");
            String sessionId = payload.optString("sessionId", "");
            long expiresAt = payload.optLong("expiresAt", 0L);
            if (token.isEmpty() || sessionId.isEmpty()
                    || (expiresAt > 0 && expiresAt <= System.currentTimeMillis())) {
                clear(context);
                return null;
            }
            return new Session(token, expiresAt, sessionId);
        } catch (Exception e) {
            clear(context);
            return null;
        }
    }

    static synchronized void clear(Context context) {
        prefs(context).edit().remove(KEY_CIPHER).remove(KEY_IV).commit();
    }

    private static SecretKey getOrCreateKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (keyStore.containsAlias(KEY_ALIAS)) return (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true).build());
        return generator.generateKey();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static final class Session {
        final String token;
        final long expiresAt;
        final String sessionId;
        Session(String token, long expiresAt, String sessionId) {
            this.token = token;
            this.expiresAt = expiresAt;
            this.sessionId = sessionId;
        }
    }

    private SessionTokenVault() { }
}
