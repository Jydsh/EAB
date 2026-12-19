package com.eab.workbench;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * B5：本机保险箱（2026-12-17）。一把钥匙一个文件，磁盘上只有密文。
 *
 * 为什么不用 androidx.security:security-crypto：那套是 EncryptedSharedPreferences，
 * 为一个 token 引三四个依赖不值当；这里要的只有"密钥进 TEE、文件里没有明文"。
 * 密钥由 AndroidKeyStore 生成并托管，进程内存之外拿不到，root 也导不出来。
 *
 * 一个 key 一个文件（文件名是 key 的 SHA-256），是为了写得坏了也不连累别的 key；
 * 密文格式：ivLen(1) | iv | ciphertext+tag。解不开一律当"没有"，不把异常抛给页面。
 */
final class SecureVault {

    private static final String STORE = "AndroidKeyStore";
    private static final String ALIAS = "eab.vault.v1";
    private static final String DIR = "vault";

    private final Context ctx;

    SecureVault(Context context) {
        this.ctx = context.getApplicationContext();
    }

    synchronized String read(String key) {
        File file = fileOf(key);
        if (!file.exists()) return "";
        try (FileInputStream in = new FileInputStream(file)) {
            long len = file.length();
            if (len < 20 || len > 64 * 1024) return "";
            byte[] all = new byte[(int) len];
            int off = 0;
            while (off < all.length) {
                int n = in.read(all, off, all.length - off);
                if (n <= 0) break;
                off += n;
            }
            if (off < 18) return "";
            int ivLen = all[0] & 0xff;
            if (ivLen <= 0 || off < 2 + ivLen + 16) return "";
            byte[] iv = new byte[ivLen];
            System.arraycopy(all, 1, iv, 0, ivLen);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, secret(), new GCMParameterSpec(128, iv));
            byte[] plain = cipher.doFinal(all, 1 + ivLen, off - 1 - ivLen);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (Throwable ignored) {
            // 密钥被系统作废（换锁屏密码、恢复出厂）时密文就再也解不开：等同没有，下次重新存
            return "";
        }
    }

    synchronized boolean write(String key, String value) {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, secret());
            byte[] iv = cipher.getIV();
            byte[] body = cipher.doFinal(String.valueOf(value).getBytes(StandardCharsets.UTF_8));
            byte[] out = new byte[1 + iv.length + body.length];
            out[0] = (byte) iv.length;
            System.arraycopy(iv, 0, out, 1, iv.length);
            System.arraycopy(body, 0, out, 1 + iv.length, body.length);
            File dir = new File(ctx.getFilesDir(), DIR);
            if (!dir.exists() && !dir.mkdirs()) return false;
            File file = fileOf(key);
            try (FileOutputStream os = new FileOutputStream(file)) {
                os.write(out);
                os.getFD().sync();
            }
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    synchronized boolean remove(String key) {
        File file = fileOf(key);
        return file.exists() && file.delete();
    }

    private File fileOf(String key) {
        String name;
        try {
            name = hex(MessageDigest.getInstance("SHA-256")
                    .digest(String.valueOf(key).getBytes(StandardCharsets.UTF_8)));
        } catch (Throwable ignored) {
            name = "k" + Math.abs(String.valueOf(key).hashCode());
        }
        return new File(new File(ctx.getFilesDir(), DIR), name + ".bin");
    }

    private SecretKey secret() throws Exception {
        KeyStore store = KeyStore.getInstance(STORE);
        store.load(null);
        KeyStore.Entry entry = store.getEntry(ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0x0f, 16));
            sb.append(Character.forDigit(b & 0x0f, 16));
        }
        return sb.toString();
    }
}
