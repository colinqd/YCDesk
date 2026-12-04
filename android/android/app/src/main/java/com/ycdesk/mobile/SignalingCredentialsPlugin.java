package com.ycdesk.mobile;

import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@CapacitorPlugin(name = "SignalingCredentials")
public class SignalingCredentialsPlugin extends Plugin {
    private static final String KEY_ALIAS = "ycdesk_signaling_token_v1";
    private static final String PREFS_NAME = "ycdesk_secure_credentials";
    private static final String TOKEN_KEY = "encrypted_signaling_token";

    private String getPreferenceKey(String serverKey) throws Exception {
        if (serverKey == null || serverKey.trim().isEmpty()) {
            throw new IllegalArgumentException("Missing signaling server key");
        }
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(serverKey.trim().getBytes(StandardCharsets.UTF_8));
        return TOKEN_KEY + "_" + Base64.encodeToString(digest, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (keyStore.containsAlias(KEY_ALIAS)) {
            return (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        }

        KeyGenerator generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore"
        );
        generator.init(new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build());
        return generator.generateKey();
    }

    @PluginMethod
    public void saveToken(PluginCall call) {
        String token = call.getString("token");
        String serverKey = call.getString("serverKey");
        if (token == null || token.getBytes(StandardCharsets.UTF_8).length < 32) {
            call.reject("信令认证令牌必须至少为 32 字节");
            return;
        }

        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            byte[] encrypted = cipher.doFinal(token.getBytes(StandardCharsets.UTF_8));
            byte[] iv = cipher.getIV();
            byte[] payload = new byte[iv.length + encrypted.length];
            System.arraycopy(iv, 0, payload, 0, iv.length);
            System.arraycopy(encrypted, 0, payload, iv.length, encrypted.length);

            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, 0);
            boolean saved = prefs.edit()
                .putString(getPreferenceKey(serverKey), Base64.encodeToString(payload, Base64.NO_WRAP))
                .commit();
            if (!saved) {
                call.reject("无法保存信令认证令牌");
                return;
            }

            JSObject result = new JSObject();
            result.put("success", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("安全保存信令认证令牌失败", error);
        }
    }

    @PluginMethod
    public void getToken(PluginCall call) {
        try {
            String serverKey = call.getString("serverKey");
            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, 0);
            String encoded = prefs.getString(getPreferenceKey(serverKey), null);
            if (encoded == null || encoded.isEmpty()) {
                JSObject result = new JSObject();
                result.put("token", "");
                call.resolve(result);
                return;
            }

            byte[] payload = Base64.decode(encoded, Base64.NO_WRAP);
            if (payload.length <= 12) {
                throw new IllegalStateException("Stored token payload is invalid");
            }

            byte[] iv = new byte[12];
            byte[] encrypted = new byte[payload.length - iv.length];
            System.arraycopy(payload, 0, iv, 0, iv.length);
            System.arraycopy(payload, iv.length, encrypted, 0, encrypted.length);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), new GCMParameterSpec(128, iv));
            String token = new String(cipher.doFinal(encrypted), StandardCharsets.UTF_8);

            JSObject result = new JSObject();
            result.put("token", token);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("读取信令认证令牌失败", error);
        }
    }

    @PluginMethod
    public void clearToken(PluginCall call) {
        try {
            String serverKey = call.getString("serverKey");
            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, 0);
            boolean cleared = prefs.edit().remove(getPreferenceKey(serverKey)).commit();
            JSObject result = new JSObject();
            result.put("success", cleared);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("清除信令认证令牌失败", error);
        }
    }
}
