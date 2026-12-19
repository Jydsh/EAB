package com.eab.workbench;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.KeyguardManager;
import android.annotation.TargetApi;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.view.View;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

import org.json.JSONObject;

/**
 * EAB 安卓外壳。
 *
 * 这里只做四件事：
 * 1. 注册网络自检插件（纯 IPv6 架构下，连不上时必须能说清卡在哪一段）；
 * 2. 边到边但"不跟系统抢顶部"：targetSdk 35 在 Android 15 上强制边到边，页面会被状态栏压住。
 *    这里统一在原生侧算 insets —— 顶部让出状态栏，底部让出"导航栏与键盘中更高的那个"，
 *    页面拿到的是一个干净矩形，CSS 按零安全区排版即可；
 * 3. 给 WebView 打 EABShell 标记，远端 /m 据此判断"我在壳里"；
 * 4. 物理返回键三级：先交给网页关浮层，其次网页内后退，最后才退出。
 *
 * 5. 钉钉授权完成后把用户"叫回来"：钉钉内置 WebView 不放行第三方 scheme（eab://），
 *    授权页无法自己跳回 App；后台线程替网页轮询票据，授权一成功就发一条高优先级通知，
 *    用户点一下就回到 App —— 这是不集成钉钉 OpenSDK 时唯一可靠的自动回跳方式。
 */
public class MainActivity extends BridgeActivity {

    private static final String BACK_JS =
            "(function(){try{return (window.eabNativeBack && window.eabNativeBack()) ? 'handled' : 'pass';}catch(e){return 'pass';}})()";

    private static final String CHANNEL_ID = "eab_login";
    private static final int NOTIFY_ID_LOGIN = 1001;
    private static final int REQ_POST_NOTIFICATIONS = 9001;
    /** 26/27 没有 BiometricPrompt 时，改用系统"确认锁屏密码"页，结果走 onActivityResult */
    private static final int REQ_UNLOCK = 9002;

    /** B5：token 落盘的保险箱（懒建，只有真用到才碰 Keystore） */
    private SecureVault vault;
    /** 正在弹解锁框：连点两下不要叠两个系统弹窗 */
    private volatile boolean unlockBusy = false;

    /* 四类业务通知各一条通道：用户在系统设置里能单独关掉某一类，
       我们自己页面上的开关不必替系统做这件事。 */
    private static final String[] NOTICE_KINDS = {"task", "confirm", "fail", "system"};

    /** 通知头像位用的图块：解一次缓存住，每条通知都解一遍没必要 */
    private Bitmap notifyIcon;
    private static final String EXTRA_NOTICE_TAP = "eab_notice_tap";
    /** 用户点了通知、网页还没来取的那份目标 */
    private volatile String noticeTapJson = null;

    /** 票据轮询线程：只在"等钉钉授权"这段时间活着，成功/过期/取消立刻停 */
    private volatile boolean watchRunning = false;
    private Thread watchThread;
    /** 原生先拿到的一次性票据结果，等网页来取；票据一票一次，不能两边各拿一次 */
    private volatile String dingResultJson = null;
    /** 最近一次算出来的 insets（CSS px）。页面启动时同步来取，不用等推送 */
    private volatile String insetsJson = "{\"top\":0,\"ime\":0,\"bottom\":0}";
    /** 正在下载新版本的线程；非空表示有下载在跑，避免用户连点两下开两条流 */
    private volatile Thread apkThread = null;
    private volatile boolean apkCancel = false;
    /** 正在为「分享 / 打开」下载文件的线程；和 APK 更新互不干扰 */
    private volatile Thread fileThread = null;
    private volatile boolean fileCancel = false;
    private static final String GONE = "__gone__";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NetCheckPlugin.class);
        super.onCreate(savedInstanceState);
        setupEdgeToEdge();
        tagUserAgent();
        installJsBridge();
        ensureNotificationChannel();
        ensureNoticeChannels();
        // 从通知点进来时，Intent 里带着目标：先存住，网页起来自己来取
        captureNoticeTap(getIntent());
        ensureNotificationPermission(false);
    }

    /**
     * 只给网页一个原生能力：把外部地址交给系统打开。
     *
     * 钉钉授权页必须离开 WebView —— 留在 WebView 里既可能被 CSP/第三方 Cookie 挡住，
     * 也可能把这个 OAuth 页面当成本地页面处理，回跳后整个 App 就废了。
     * 交给系统浏览器/钉钉本身打开，授权完回到 App，页面靠票据轮询拿 token。
     */
    private void installJsBridge() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            return;
        }
        webView.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public boolean openExternal(String url) {
                return openUrlExternally(url);
            }

            /**
             * 网页把"正在等的登录票据"交给原生，原生在后台替它盯着。
             * 为什么不让网页自己等：钉钉在前台时 WebView 的定时器被系统节流到分钟级，
             * 而且网页没有发通知的能力；原生线程不受这个限制。
             */
            @JavascriptInterface
            public void watchDingTalkLogin(String base, String ticket) {
                startLoginWatch(base, ticket);
            }

            @JavascriptInterface
            public void stopDingTalkLoginWatch() {
                stopLoginWatch();
            }

            /** 取走原生替网页保留的票据结果（JSON 字符串），取完即清空 */
            @JavascriptInterface
            public String takeDingTalkResult() {
                String value = dingResultJson;
                dingResultJson = null;
                return value == null ? "" : value;
            }

            /** 当前 insets：{top, ime, bottom}，单位 CSS px。页面启动时同步取一次 */
            @JavascriptInterface
            public String insets() {
                return insetsJson;
            }

            /* ---------- 应用自更新（APK 由服务端管理后台上传，手机端从这里取） ---------- */

            /** 本机安装包的 versionName / versionCode，页面用它问服务端"有没有比我新的" */
            @JavascriptInterface
            public String appInfo() {
                return readAppInfo();
            }

            /** 是否已经允许"安装未知来源应用"（Android 8+ 需要用户手动打开一次） */
            @JavascriptInterface
            public boolean canInstallPackages() {
                return canInstallApk();
            }

            /** 跳系统的"安装未知应用"授权页，回来后再点安装即可 */
            @JavascriptInterface
            public void openInstallPermission() {
                openInstallPermissionPage();
            }

            /**
             * 下载新版本 APK。方法立即返回：
             * started / busy / bad-url / bad-name；
             * 进度与结果通过 window.eabUpdateEvent({...}) 回推。
             */
            @JavascriptInterface
            public String downloadApk(String url, String fileName, String sha256) {
                return startApkDownload(url, fileName, sha256);
            }

            /** 把下载好的 APK 交给系统安装器：ok / need-permission / missing / failed */
            @JavascriptInterface
            public String installApk(String path) {
                return installDownloadedApk(path);
            }

            /** 取消正在进行的下载（用户点"取消"时调用） */
            @JavascriptInterface
            public void cancelApkDownload() {
                apkCancel = true;
            }

            /* ---------- 麦克风（2026-12-12） ---------- */

            /**
             * 麦克风当前状态：granted / prompt / denied。
             * denied 表示系统不会再弹授权窗（用户选过"禁止"且不再询问），
             * 只能在应用详情页里手动打开——网页据此决定是"再点一次"还是"去设置"。
             */
            @JavascriptInterface
            public String micState() {
                return readMicState();
            }

            /** 打开本应用的系统设置页（权限就在这一页里） */
            @JavascriptInterface
            public void openAppSettings() {
                openAppSettingsPage();
            }

            /* ---------- 云空间文件：分享 / 用其他应用打开（2026-12-12） ---------- */

            /**
             * 让原生把文件下下来再交给系统面板。方法立即返回：
             * started / busy / bad-action / bad-url / bad-name；
             * 结果通过 window.eabFileEvent({...}) 回推。
             *
             * 为什么不让页面 fetch 完再交给原生：文件可能是几十 MB，过一遍 JS 和
             * base64 桥既慢又容易 OOM；原生带着同一个 Bearer 头去下，等于多一个下载器。
             */
            @JavascriptInterface
            public String fileAction(String action, String url, String fileName,
                                     String token, String device, String mime) {
                return startFileAction(action, url, fileName, token, device, mime);
            }

            /** 取消正在准备的文件（用户离开预览页时调用，可不调） */
            @JavascriptInterface
            public void cancelFileAction() {
                fileCancel = true;
            }

            /* ---------- 通知（2026-12-12，B3） ---------- */

            /**
             * 系统里通知到底能不能发：granted / prompt / denied。
             * 页面据此决定是"再问一次"还是"去系统设置里打开"——这和麦克风是同一类坑，
             * 明明是用户关掉的，却一直提示"请授权"，问一次没反应就再也不问了。
             */
            @JavascriptInterface
            public String notifyState() {
                return readNotifyState();
            }

            /** 再问一次通知权限（Android 13+）。第二次"拒绝"后系统不再弹窗，返回 denied */
            @JavascriptInterface
            public void requestNotifyPermission() {
                ensureNotificationPermission(true);
            }

            /**
             * 发一条通知。参数是 JSON：
             * {kind:'task'|'confirm'|'fail'|'system', id, title, body, sessionId, silent}
             * 返回 ok / denied / off / bad-json。同一 id 再发是覆盖，不是第二条。
             */
            @JavascriptInterface
            public String notify(String json) {
                return postNotice(json);
            }

            /** 取走"用户点了通知"的目标（JSON），取完即清空；没有则返回空串 */
            @JavascriptInterface
            public String takeNoticeTap() {
                String value = noticeTapJson;
                noticeTapJson = null;
                return value == null ? "" : value;
            }
            /* ---------- 本机保险箱与解锁（2026-12-17，B5） ---------- */

            /** 取本机保险箱里的值；没有、解不开都返回空串 */
            @JavascriptInterface
            public String vaultGet(String key) {
                return getVault().read(key);
            }

            /** 写本机保险箱；true 才算真的落盘（失败时页面可以选择不删明文） */
            @JavascriptInterface
            public boolean vaultSet(String key, String value) {
                return getVault().write(key, value);
            }

            @JavascriptInterface
            public boolean vaultDelete(String key) {
                return getVault().remove(key);
            }

            /**
             * 这台手机守不守得住门：JSON {vault, deviceSecure, biometric, sdk}。
             * 页面据此决定"启动需解锁"的默认值和开关是否可用。
             */
            @JavascriptInterface
            public String lockInfo() {
                return readLockInfo();
            }

            /**
             * 弹系统解锁：指纹/面容优先，没有就用设备密码。
             * 结果异步回推 window.eabUnlockResult('ok'|'cancel'|'fail'|'none')。
             */
            @JavascriptInterface
            public void requestUnlock(String title, String subtitle) {
                showUnlock(title, subtitle);
            }
        }, "eabNative");
    }

    /* ============================ B5：保险箱与解锁 ============================ */

    private SecureVault getVault() {
        if (vault == null) vault = new SecureVault(this);
        return vault;
    }

    private String readLockInfo() {
        JSONObject out = new JSONObject();
        try {
            KeyguardManager keyguard = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            boolean secure = keyguard != null && keyguard.isDeviceSecure();
            out.put("vault", true);
            out.put("deviceSecure", secure);
            out.put("biometric", secure && hasBiometric());
            out.put("sdk", Build.VERSION.SDK_INT);
        } catch (Throwable ignored) {
            // 查不到就当"守不住"，页面会把开关关掉，不会把人锁在外面
        }
        return out.toString();
    }

    /** 有没有可用的指纹/面容（设备密码不算在这里，它是另一条兜底路） */
    private boolean hasBiometric() {
        try {
            return androidx.biometric.BiometricManager.from(this)
                    .canAuthenticate(androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK)
                    == androidx.biometric.BiometricManager.BIOMETRIC_SUCCESS;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void showUnlock(final String title, final String subtitle) {
        runOnUiThread(() -> {
            KeyguardManager keyguard = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (keyguard == null || !keyguard.isDeviceSecure()) {
                dispatchUnlock("none");
                return;
            }
            if (unlockBusy) return;
            unlockBusy = true;
            // 指纹/面容优先，androidx 在 26/27 上自己会退到设备密码；连弹窗都起不来才走我们自己的兜底
            if (!showUnlockPrompt(title, subtitle)) {
                showCredentialPrompt(keyguard, title, subtitle);
            }
        });
    }

    /** 弹系统解锁框。true = 已经弹出来了（结果异步回推）；false = 起不来，调用方换兜底 */
    private boolean showUnlockPrompt(String title, String subtitle) {
        try {
            androidx.biometric.BiometricPrompt prompt = new androidx.biometric.BiometricPrompt(this,
                    androidx.core.content.ContextCompat.getMainExecutor(this), unlockCallback());
            unlockPrompt = prompt;
            prompt.authenticate(new androidx.biometric.BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                    .setSubtitle(subtitle)
                    // 允许设备密码一起验：指纹被锁定、手上是水、口罩识别不了的时候还有一条路
                    .setAllowedAuthenticators(androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
                            | androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL)
                    .build());
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private androidx.biometric.BiometricPrompt.AuthenticationCallback unlockCallback() {
        return new androidx.biometric.BiometricPrompt.AuthenticationCallback() {
            @Override
            public void onAuthenticationSucceeded(androidx.biometric.BiometricPrompt.AuthenticationResult result) {
                unlockBusy = false;
                dispatchUnlock("ok");
            }

            @Override
            public void onAuthenticationError(int code, CharSequence message) {
                unlockBusy = false;
                // 机器上压根没录过生物特征：这道门守不住，页面要放开并且把开关关掉
                dispatchUnlock(code == androidx.biometric.BiometricPrompt.ERROR_NO_BIOMETRICS ? "none" : "cancel");
            }
        };
    }

    private androidx.biometric.BiometricPrompt unlockPrompt;

    /** 26/27：没有 BiometricPrompt，退到系统的"验证设备密码"页 */
    private void showCredentialPrompt(KeyguardManager keyguard, String title, String subtitle) {
        try {
            Intent intent = keyguard.createConfirmDeviceCredentialIntent(title, subtitle);
            if (intent == null) {
                unlockBusy = false;
                dispatchUnlock("none");
                return;
            }
            startActivityForResult(intent, REQ_UNLOCK);
        } catch (Throwable ignored) {
            unlockBusy = false;
            dispatchUnlock("fail");
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_UNLOCK) {
            unlockBusy = false;
            dispatchUnlock(resultCode == RESULT_OK ? "ok" : "cancel");
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    /** 解锁结果回推：页面里 window.eabUnlockResult 收，收完自己掀锁层 */
    private void dispatchUnlock(final String result) {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return;
        webView.post(() -> webView.evaluateJavascript(
                "window.eabUnlockResult&&window.eabUnlockResult('" + result + "')", null));
    }

    /** 原生自己的一份小状态：只记"麦克风问过没有"，用来区分"从没问过"和"永久拒绝" */
    private static final String NATIVE_PREFS = "eab-native";

    private String readMicState() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return "granted";
        }
        try {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                return "granted";
            }
            boolean asked = getSharedPreferences(NATIVE_PREFS, MODE_PRIVATE).getBoolean("micAsked", false);
            if (!asked) {
                // 还没问过：shouldShowRationale 也是 false，不能当成永久拒绝
                return "prompt";
            }
            boolean canAskAgain = ActivityCompat.shouldShowRequestPermissionRationale(
                    this, Manifest.permission.RECORD_AUDIO);
            return canAskAgain ? "prompt" : "denied";
        } catch (Throwable ignored) {
            return "prompt";
        }
    }

    private void openAppSettingsPage() {
        runOnUiThread(() -> {
            try {
                Intent intent = new Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Throwable ignored) {
                // 极少数定制系统没有应用详情页，用户只能自己去设置里找
            }
        });
    }

    /** 记下麦克风问过一次（含结果），readMicState() 靠它区分"首次"和"被永久拒绝" */
    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (permissions != null && grantResults != null) {
            for (int i = 0; i < permissions.length; i += 1) {
                if (!Manifest.permission.RECORD_AUDIO.equals(permissions[i])) {
                    continue;
                }
                boolean granted = grantResults[i] == PackageManager.PERMISSION_GRANTED;
                getSharedPreferences(NATIVE_PREFS, MODE_PRIVATE).edit()
                        .putBoolean("micAsked", true)
                        .putBoolean("micGranted", granted)
                        .apply();
            }
        }
        // 通知被拒一次后系统不会再弹窗：记下来，页面才能改成"去系统设置"
        if (requestCode == REQ_POST_NOTIFICATIONS) {
            getSharedPreferences(NATIVE_PREFS, MODE_PRIVATE).edit()
                    .putBoolean("noticeAsked", true)
                    .apply();
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }

    /**
     * 后台盯着钉钉授权票据，一成功就弹通知把用户叫回 App。
     *
     * 只做 HTTP 轮询，不碰 UI 线程；5 分钟后自动放弃（票据本身也是 5 分钟）。
     */
    private void startLoginWatch(String base, String ticket) {
        if (base == null || ticket == null || base.trim().isEmpty() || ticket.trim().isEmpty()) {
            return;
        }
        stopLoginWatch();
        final String baseUrl = base.trim().replaceAll("/+$", "");
        final String ticketValue = ticket.trim();
        watchRunning = true;
        watchThread = new Thread(() -> {
            long deadline = System.currentTimeMillis() + 5 * 60 * 1000L;
            while (watchRunning && System.currentTimeMillis() < deadline) {
                try {
                    // 1.1 秒一次：授权点完到通知弹出基本是"秒回"，用户不用盯着屏幕等
                    Thread.sleep(1100);
                } catch (InterruptedException e) {
                    return;
                }
                if (!watchRunning) {
                    return;
                }
                String raw = pollLoginTicket(baseUrl, ticketValue);
                if (GONE.equals(raw)) {
                    watchRunning = false;
                    return;
                }
                if (raw != null && raw.contains("\"status\":\"ready\"")) {
                    watchRunning = false;
                    // 票据是一次性的：原生这边先拿到就必须替网页存好，否则网页那条轮询只会收到"已过期"
                    dingResultJson = raw;
                    notifyLoginReady();
                    wakeWebView();
                    return;
                }
            }
            watchRunning = false;
        }, "eab-ding-watch");
        watchThread.setDaemon(true);
        watchThread.start();
    }

    private void stopLoginWatch() {
        watchRunning = false;
        Thread thread = watchThread;
        watchThread = null;
        if (thread != null) {
            thread.interrupt();
        }
    }

    /* ============================ 应用自更新 ============================ */

    /**
     * 安装包只在服务端管理后台维护：管理员上传 Android 通道的 APK，
     * 手机端启动后拿本机 versionName 去问 /api/mobile/app/update，
     * 有新版本就提示，用户点一下由原生完成"下载 → SHA256 校验 → 交给系统安装器"。
     *
     * 下载不放在 WebView 里做：APK 有几 MB 到几十 MB，网页侧要么整块读进内存，
     * 要么受后台节流；原生线程下载能稳定给进度，也能在熄屏后继续跑完。
     */

    /** 本机版本信息（versionName 里就是 2026.12.12 这种版本号） */
    private String readAppInfo() {
        JSONObject out = new JSONObject();
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            long code = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? info.getLongVersionCode()
                    : info.versionCode;
            out.put("versionName", info.versionName == null ? "" : info.versionName);
            out.put("versionCode", code);
            out.put("packageName", getPackageName());
        } catch (Throwable ignored) {
            // 拿不到就让页面按"未知版本"处理，不阻断其它功能
        }
        return out.toString();
    }

    /** Android 8+ 才需要"安装未知来源"授权；更老的系统装包本来就不拦 */
    private boolean canInstallApk() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        try {
            return getPackageManager().canRequestPackageInstalls();
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void openInstallPermissionPage() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        runOnUiThread(() -> {
            try {
                Intent intent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Throwable ignored) {
                // 个别定制系统没有这个设置页，用户只能去系统设置里手动找
            }
        });
    }

    private String startApkDownload(String url, String fileName, String sha256) {
        String target = url == null ? "" : url.trim();
        if (!target.startsWith("https://") && !target.startsWith("http://")) {
            return "bad-url";
        }
        String name = fileName == null ? "" : fileName.trim();
        // 只接受 .apk：这个桥口是给更新用的，不能让它变成任意文件下载器
        if (!name.toLowerCase().endsWith(".apk")) {
            return "bad-name";
        }
        name = name.replaceAll("[^A-Za-z0-9._-]", "_");
        if (name.length() > 80) {
            name = name.substring(name.length() - 80);
        }
        Thread running = apkThread;
        if (running != null && running.isAlive()) {
            return "busy";
        }

        final String downloadUrl = target;
        final String safeName = name;
        final String expectSha = sha256 == null ? "" : sha256.trim().toLowerCase();
        apkCancel = false;
        apkThread = new Thread(() -> {
            InputStream in = null;
            OutputStream out = null;
            HttpURLConnection conn = null;
            File part = null;
            try {
                File dir = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "updates");
                if (!dir.exists() && !dir.mkdirs()) {
                    throw new IllegalStateException("no-dir");
                }
                File dest = new File(dir, safeName);
                part = new File(dir, safeName + ".part");
                if (part.exists() && !part.delete()) {
                    throw new IllegalStateException("no-part-file");
                }

                conn = (HttpURLConnection) new URL(downloadUrl).openConnection();
                conn.setConnectTimeout(20_000);
                conn.setReadTimeout(60_000);
                conn.setRequestProperty("User-Agent", "EAB-Android-Updater");
                conn.setInstanceFollowRedirects(true);
                int code = conn.getResponseCode();
                if (code != 200) {
                    emitUpdateError("http-" + code, "服务器返回 " + code);
                    return;
                }
                long total = conn.getContentLengthLong();
                if (total <= 0) total = 0;

                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                in = conn.getInputStream();
                out = new FileOutputStream(part);
                byte[] buf = new byte[64 * 1024];
                long done = 0;
                long lastEmit = 0;
                int read;
                while ((read = in.read(buf)) > 0) {
                    if (apkCancel) throw new InterruptedException("cancelled");
                    out.write(buf, 0, read);
                    digest.update(buf, 0, read);
                    done += read;
                    long now = System.currentTimeMillis();
                    // 150ms 一次足够顺，太密会把 WebView 的 JS 队列塞满
                    if (now - lastEmit >= 150) {
                        lastEmit = now;
                        emitUpdateProgress(done, total);
                    }
                }
                out.flush();
                out.close();
                out = null;
                in.close();
                in = null;

                String actualSha = toHex(digest.digest());
                if (!expectSha.isEmpty() && !expectSha.equals(actualSha)) {
                    // 包不完整或被中间设备改过：宁可让用户重下，也不能把坏包交给安装器
                    part.delete();
                    emitUpdateError("sha-mismatch", "安装包校验失败，请重新下载");
                    return;
                }
                if (dest.exists()) dest.delete();
                if (!part.renameTo(dest)) {
                    emitUpdateError("rename-failed", "安装包保存失败");
                    return;
                }
                emitUpdateProgress(done, done);

                JSONObject doneEvent = new JSONObject();
                doneEvent.put("type", "done");
                doneEvent.put("path", dest.getAbsolutePath());
                doneEvent.put("bytes", done);
                doneEvent.put("sha256", actualSha);
                emitUpdate(doneEvent);
            } catch (InterruptedException cancelled) {
                if (part != null) part.delete();
                emitUpdateError("cancelled", "已取消下载");
            } catch (Throwable error) {
                if (part != null) part.delete();
                String reason = error.getClass().getSimpleName();
                emitUpdateError("download-failed", "下载失败（" + reason + "）");
            } finally {
                try { if (out != null) out.close(); } catch (Throwable ignored) { }
                try { if (in != null) in.close(); } catch (Throwable ignored) { }
                if (conn != null) conn.disconnect();
                apkThread = null;
            }
        }, "eab-apk-update");
        apkThread.setDaemon(true);
        apkThread.start();
        return "started";
    }

    /** ok / need-permission / missing / failed */
    private String installDownloadedApk(String path) {
        String target = path == null ? "" : path.trim();
        if (target.isEmpty()) return "missing";
        File apk = new File(target);
        if (!apk.exists() || apk.length() <= 0) return "missing";
        if (!canInstallApk()) {
            openInstallPermissionPage();
            return "need-permission";
        }
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            runOnUiThread(() -> {
                try {
                    startActivity(intent);
                } catch (Throwable ignored) {
                    // 没有安装器（极少数定制 ROM）时页面会停在"安装失败"
                }
            });
            return "ok";
        } catch (Throwable ignored) {
            return "failed";
        }
    }

    private void emitUpdateProgress(long done, long total) {
        try {
            JSONObject event = new JSONObject();
            event.put("type", "progress");
            event.put("bytes", done);
            event.put("total", total);
            event.put("percent", total > 0 ? Math.min(100, (int) (done * 100 / total)) : 0);
            emitUpdate(event);
        } catch (Throwable ignored) {
            // 进度丢一帧不影响下载
        }
    }

    private void emitUpdateError(String code, String message) {
        try {
            JSONObject event = new JSONObject();
            event.put("type", "error");
            event.put("code", code);
            event.put("message", message);
            emitUpdate(event);
        } catch (Throwable ignored) {
            // 同上
        }
    }

    private void emitUpdate(JSONObject payload) {
        final String json = payload == null ? "{}" : payload.toString();
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return;
        webView.post(() -> {
            try {
                webView.evaluateJavascript(
                        "(function(){try{window.eabUpdateEvent&&window.eabUpdateEvent(" + json + ")}catch(e){}})()",
                        null);
            } catch (Throwable ignored) {
                // 页面被销毁就没人接了，下载结果留在磁盘上，下次可复用
            }
        });
    }

    /* ─────────────────── 云空间文件：下载后交给系统面板 ─────────────────── */

    private String startFileAction(String action, String url, String fileName,
                                   String token, String device, String mime) {
        String act = action == null ? "" : action.trim().toLowerCase();
        if (!"share".equals(act) && !"open".equals(act)) {
            return "bad-action";
        }
        String target = url == null ? "" : url.trim();
        if (!target.startsWith("https://") && !target.startsWith("http://")) {
            return "bad-url";
        }
        String name = safeFileName(fileName);
        if (name.isEmpty()) {
            return "bad-name";
        }
        Thread running = fileThread;
        if (running != null && running.isAlive()) {
            return "busy";
        }

        final String mode = act;
        final String downloadUrl = target;
        final String safeName = name;
        final String auth = token == null ? "" : token.trim();
        final String dev = device == null ? "" : device.trim();
        final String type = (mime == null || mime.trim().isEmpty())
                ? "application/octet-stream" : mime.trim();
        fileCancel = false;
        fileThread = new Thread(() -> {
            InputStream in = null;
            OutputStream out = null;
            HttpURLConnection conn = null;
            File part = null;
            try {
                File dir = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "files");
                if (!dir.exists() && !dir.mkdirs()) {
                    throw new IllegalStateException("no-dir");
                }
                File dest = new File(dir, safeName);
                part = new File(dir, safeName + ".part");
                if (part.exists() && !part.delete()) {
                    throw new IllegalStateException("no-part");
                }

                conn = (HttpURLConnection) new URL(downloadUrl).openConnection();
                conn.setConnectTimeout(20_000);
                conn.setReadTimeout(60_000);
                conn.setInstanceFollowRedirects(true);
                // 和页面同一套鉴权头：服务端只认 Bearer，不认 Cookie
                if (!auth.isEmpty()) conn.setRequestProperty("authorization", "Bearer " + auth);
                if (!dev.isEmpty()) conn.setRequestProperty("x-eab-device", dev);
                conn.setRequestProperty("x-eab-client", "mobile");
                int code = conn.getResponseCode();
                if (code != 200) {
                    emitFileError("http-" + code, "服务器返回 " + code);
                    return;
                }
                long total = conn.getContentLengthLong();
                in = conn.getInputStream();
                out = new FileOutputStream(part);
                byte[] buf = new byte[64 * 1024];
                long done = 0;
                long lastEmit = 0;
                int read;
                while ((read = in.read(buf)) > 0) {
                    if (fileCancel) throw new InterruptedException("cancelled");
                    out.write(buf, 0, read);
                    done += read;
                    long now = System.currentTimeMillis();
                    if (now - lastEmit >= 200) {
                        lastEmit = now;
                        emitFileProgress(done, total);
                    }
                }
                out.flush();
                out.close();
                out = null;
                in.close();
                in = null;

                if (dest.exists() && !dest.delete()) {
                    throw new IllegalStateException("no-replace");
                }
                if (!part.renameTo(dest)) {
                    throw new IllegalStateException("rename-failed");
                }
                deliverFile(mode, dest, type, safeName);

                JSONObject event = new JSONObject();
                event.put("type", "done");
                event.put("action", mode);
                event.put("path", dest.getAbsolutePath());
                event.put("bytes", done);
                emitFileEvent(event);
            } catch (InterruptedException cancelled) {
                if (part != null) part.delete();
                emitFileError("cancelled", "已取消");
            } catch (Throwable error) {
                if (part != null) part.delete();
                emitFileError("file-failed", "文件没准备好（" + error.getClass().getSimpleName() + "）");
            } finally {
                try { if (out != null) out.close(); } catch (Throwable ignored) { }
                try { if (in != null) in.close(); } catch (Throwable ignored) { }
                if (conn != null) conn.disconnect();
                fileThread = null;
            }
        }, "eab-file");
        fileThread.setDaemon(true);
        fileThread.start();
        return "started";
    }

    /** 文件名来自服务端的 relPath：去掉路径分隔与控制字符，保留扩展名 */
    private static String safeFileName(String raw) {
        String name = raw == null ? "" : raw.trim();
        if (name.isEmpty()) return "";
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (name.isEmpty() || ".".equals(name) || "..".equals(name)) return "";
        if (name.length() > 90) {
            int dot = name.lastIndexOf('.');
            String ext = dot > 0 && name.length() - dot <= 12 ? name.substring(dot) : "";
            name = name.substring(0, 90 - ext.length()) + ext;
        }
        return name;
    }

    /** 分享 / 打开都在 UI 线程发起：系统面板必须由前台 Activity 拉起 */
    private void deliverFile(String mode, File file, String type, String name) {
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", file);
            runOnUiThread(() -> {
                try {
                    Intent intent;
                    if ("open".equals(mode)) {
                        intent = new Intent(Intent.ACTION_VIEW);
                        intent.setDataAndType(uri, type);
                    } else {
                        intent = new Intent(Intent.ACTION_SEND);
                        intent.setType(type);
                        intent.putExtra(Intent.EXTRA_STREAM, uri);
                        intent.putExtra(Intent.EXTRA_TITLE, name);
                        intent.setClipData(ClipData.newRawUri(name, uri));
                        intent = Intent.createChooser(intent, "分享");
                    }
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Throwable ignored) {
                    // 没有能打开这类文件的应用时，页面已经提示过了，这里不再打扰
                }
            });
        } catch (Throwable ignored) {
            // FileProvider 没配上或文件不在可共享目录：交给页面报错
        }
    }

    private void emitFileProgress(long done, long total) {
        try {
            JSONObject event = new JSONObject();
            event.put("type", "progress");
            event.put("bytes", done);
            event.put("total", total);
            event.put("percent", total > 0 ? Math.min(100, (int) (done * 100 / total)) : 0);
            emitFileEvent(event);
        } catch (Throwable ignored) {
            // 少一帧进度不影响结果
        }
    }

    private void emitFileError(String code, String message) {
        try {
            JSONObject event = new JSONObject();
            event.put("type", "error");
            event.put("code", code);
            event.put("message", message);
            emitFileEvent(event);
        } catch (Throwable ignored) {
            // 同上
        }
    }

    private void emitFileEvent(JSONObject payload) {
        final String json = payload == null ? "{}" : payload.toString();
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return;
        webView.post(() -> {
            try {
                webView.evaluateJavascript(
                        "(function(){try{window.eabFileEvent&&window.eabFileEvent(" + json + ")}catch(e){}})()",
                        null);
            } catch (Throwable ignored) {
                // 页面不在了就没人接，文件已经落盘
            }
        });
    }

    private String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            String hex = Integer.toHexString(b & 0xff);
            if (hex.length() == 1) sb.append('0');
            sb.append(hex);
        }
        return sb.toString();
    }

    /** 返回票据的响应正文；票据已不存在返回 GONE；网络问题返回 null（下一轮再试） */
    private String pollLoginTicket(String baseUrl, String ticket) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(baseUrl + "/api/auth/mobile/dingtalk/poll");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(6000);
            conn.setDoOutput(true);
            conn.setRequestProperty("content-type", "application/json");
            conn.setRequestProperty("x-eab-client", "mobile");
            byte[] body = ("{\"ticket\":\"" + ticket + "\"}").getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body);
            }
            int code = conn.getResponseCode();
            if (code == 404 || code == 410) {
                return GONE;
            }
            if (code != 200) {
                return null;
            }
            StringBuilder sb = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line);
                }
            }
            return sb.toString();
        } catch (Throwable ignored) {
            // 网络抖动一律当 pending，下一轮再试
            return null;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    /** 通知网页"票据到账了"，让它立刻把结果取走（网页被节流时这行也只是提醒，回前台还会再取） */
    private void wakeWebView() {
        runOnUiThread(() -> {
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView == null) {
                return;
            }
            try {
                webView.evaluateJavascript(
                        "(function(){try{window.eabDingTalkReady&&window.eabDingTalkReady()}catch(e){}})()", null);
            } catch (Throwable ignored) {
                // 取不到就等用户回到前台时自己来 takeDingTalkResult
            }
        });
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "登录提醒", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("钉钉授权完成后提醒你回到 EAB");
        manager.createNotificationChannel(channel);
    }

    /** Android 13+ 发通知要运行时授权；启动时问一次，用户在通知页里可以再要（force=true） */
    private void ensureNotificationPermission(boolean force) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        // 已经问过就不在启动时反复问：真要再问，是用户自己点「系统还没允许通知」那一行
        boolean asked = getSharedPreferences(NATIVE_PREFS, MODE_PRIVATE).getBoolean("noticeAsked", false);
        if (asked && !force) {
            return;
        }
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIFICATIONS);
    }

    /** 通知里那张「头像」和桌面图标是同一张图块，不再一个小气泡一个图块各说各话 */
    private Bitmap notifyLargeIcon() {
        if (notifyIcon == null) {
            try {
                notifyIcon = BitmapFactory.decodeResource(getResources(), R.drawable.ic_notify_app);
            } catch (Throwable ignored) {
                // 解不出来就退回小图标，不因为一张图把整条通知丢掉
            }
        }
        return notifyIcon;
    }

    /** 授权成功：高优先级通知 + 点击直达本 Activity（用户点击是唯一不被系统拦的前台切换） */
    private void notifyLoginReady() {
        ensureNotificationChannel();
        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent pending = PendingIntent.getActivity(
                this,
                NOTIFY_ID_LOGIN,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("钉钉已授权")
                .setContentText("点这里回到 EAB 继续登录")
                .setSmallIcon(R.drawable.ic_stat_eab)
                .setLargeIcon(notifyLargeIcon())
                .setColor(Color.parseColor("#0F6B5C"))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setAutoCancel(true)
                .setContentIntent(pending)
                // 不再用 setFullScreenIntent：那是敏感特权权限（USE_FULL_SCREEN_INTENT），
                // Android 14 起对非通话类应用也会降级成横幅；点通知回来是系统认可的那条路。
                .build();
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }
        try {
            manager.notify(NOTIFY_ID_LOGIN, notification);
        } catch (Throwable ignored) {
            // 没通知权限就静默失败，页面上的"按返回键"提示仍在
        }
    }

    @Override
    public void onDestroy() {
        stopLoginWatch();
        super.onDestroy();
    }

    /* ═════════════════ 四类业务通知（B3，2026-12-12） ═════════════════
       为什么不自己攒一个通知列表：系统的通知中心就是列表，重复做一套只会更差。
       原生只负责三件事——建通道、发出去、用户点回来时把目标交还给网页。 */

    private static String noticeChannelId(String kind) {
        for (String k : NOTICE_KINDS) {
            if (k.equals(kind)) {
                return "eab_" + k;
            }
        }
        return "eab_system";
    }

    private static String noticeChannelName(String kind) {
        if ("task".equals(kind)) {
            return "任务跑完";
        }
        if ("confirm".equals(kind)) {
            return "需要你确认";
        }
        if ("fail".equals(kind)) {
            return "运行失败";
        }
        return "系统消息";
    }

    private void ensureNoticeChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }
        for (String kind : NOTICE_KINDS) {
            String id = noticeChannelId(kind);
            if (manager.getNotificationChannel(id) != null) {
                continue;
            }
            int importance = ("confirm".equals(kind) || "fail".equals(kind))
                    ? NotificationManager.IMPORTANCE_HIGH
                    : NotificationManager.IMPORTANCE_DEFAULT;
            manager.createNotificationChannel(new NotificationChannel(id, noticeChannelName(kind), importance));
        }
    }

    /** granted / prompt / denied —— 和 micState 同一套口径，页面才知道该弹窗还是该跳设置 */
    private String readNotifyState() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return "granted";
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            return "granted";
        }
        boolean asked = getSharedPreferences(NATIVE_PREFS, MODE_PRIVATE).getBoolean("noticeAsked", false);
        return asked ? "denied" : "prompt";
    }

    private String postNotice(String json) {
        JSONObject payload;
        try {
            payload = new JSONObject(json == null || json.isEmpty() ? "{}" : json);
        } catch (Exception e) {
            return "bad-json";
        }
        String kind = payload.optString("kind", "system");
        String title = payload.optString("title", "");
        String body = payload.optString("body", "");
        String key = payload.optString("id", "");
        String sessionId = payload.optString("sessionId", "");
        boolean silent = payload.optBoolean("silent", false);
        if (title.isEmpty() && body.isEmpty()) {
            return "off";
        }
        if (!"granted".equals(readNotifyState())) {
            return "denied";
        }
        ensureNoticeChannels();

        JSONObject tap = new JSONObject();
        try {
            tap.put("type", "tap");
            tap.put("kind", kind);
            tap.put("sessionId", sessionId);
        } catch (Exception ignored) {
            // 拼不上就只是点了回首页，不影响通知本身
        }
        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.putExtra(EXTRA_NOTICE_TAP, tap.toString());
        int requestCode = Math.abs((kind + ":" + (key.isEmpty() ? sessionId : key)).hashCode());
        PendingIntent pending = PendingIntent.getActivity(this, requestCode, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        boolean loud = "confirm".equals(kind) || "fail".equals(kind);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, noticeChannelId(kind))
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setSmallIcon(R.drawable.ic_stat_eab)
                .setLargeIcon(notifyLargeIcon())
                .setColor(Color.parseColor("#0F6B5C"))
                .setAutoCancel(true)
                .setContentIntent(pending)
                .setCategory("fail".equals(kind)
                        ? NotificationCompat.CATEGORY_ERROR
                        : ("system".equals(kind) ? NotificationCompat.CATEGORY_STATUS : NotificationCompat.CATEGORY_MESSAGE));
        if (silent) {
            // 免打扰：照进通知中心，但不响不震不亮屏
            builder.setSilent(true).setPriority(NotificationCompat.PRIORITY_LOW).setOnlyAlertOnce(true);
        } else if (loud) {
            builder.setPriority(NotificationCompat.PRIORITY_HIGH).setDefaults(NotificationCompat.DEFAULT_ALL);
        } else {
            builder.setPriority(NotificationCompat.PRIORITY_DEFAULT).setOnlyAlertOnce(true);
        }

        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager == null) {
            return "off";
        }
        int notifyId = ("eab:" + kind + ":" + (key.isEmpty() ? sessionId : key)).hashCode();
        try {
            manager.notify(notifyId, builder.build());
        } catch (Throwable t) {
            // 国产 ROM 在关掉通知时会在这里抛：如实回报，页面不再自说自话
            return "denied";
        }
        return "ok";
    }

    /** 用户点了通知：先把目标存住，网页在跑就直接推一次，不必等它来取 */
    private void captureNoticeTap(Intent intent) {
        if (intent == null) {
            return;
        }
        String raw = intent.getStringExtra(EXTRA_NOTICE_TAP);
        if (raw == null || raw.isEmpty()) {
            return;
        }
        noticeTapJson = raw;
        intent.removeExtra(EXTRA_NOTICE_TAP);
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            return;
        }
        String js = "window.eabNoticeEvent&&window.eabNoticeEvent(" + JSONObject.quote(raw) + ")";
        webView.post(new Runnable() {
            @Override
            public void run() {
                try {
                    webView.evaluateJavascript(js, null);
                } catch (Throwable ignored) {
                    // 页面还没准备好：takeNoticeTap() 仍能取到
                }
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        captureNoticeTap(intent);
    }

    /**
     * 交给系统打开一个地址。
     *
     * 放行三类：http(s) 走系统浏览器；dingtalk:// 直接拉起钉钉客户端（授权登录要让用户
     * 在钉钉里点一下"同意"，用浏览器打开等于让他在网页上重新登录一遍）。
     * 语义上只放这两个 scheme，别的仍然拒绝，避免网页把任意 scheme 递进来拉起别的应用。
     *
     * 返回值给网页判断"到底有没有拉起来"：没装钉钉时 startActivity 会抛异常，
     * 返回 false，页面就能退回浏览器那条路，而不是让用户对着一个没反应的按钮点。
     */
    private boolean openUrlExternally(String url) {
        if (url == null) {
            return false;
        }
        String target = url.trim();
        boolean isDingTalk = target.startsWith("dingtalk://");
        if (!isDingTalk && !target.startsWith("https://") && !target.startsWith("http://")) {
            return false;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(target));
            if (isDingTalk) {
                // 自定义 scheme 必须带 BROWSABLE 才能被系统当成"可浏览的动作"分发
                intent.addCategory(Intent.CATEGORY_BROWSABLE);
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            return true;
        } catch (Throwable ignored) {
            // 没有可用浏览器/钉钉时返回 false，页面退回页内跳转
            return false;
        }
    }

    /**
     * 边到边 + insets 交给页面。
     *
     * 关键取舍：**不再给 WebView 设 padding**。
     * Android 15 的 targetSdk 35 强制边到边，给 WebView 加 padding 只会把画面往下推一点，
     * 页面自己的视口高度没变（.app 仍按整屏排版），底部输入区照样落在键盘后面。
     * 所以这里只做一件事：把状态栏高度、导航栏高度、键盘高度按 CSS px 算出来，
     * 推给页面（window.eabApplyInsets），由 CSS 把 .app 的高度压到真正可见的那一块。
     * 页面启动时也能同步调 eabNative.insets() 取一次，避免错过第一次回调。
     */
    private void setupEdgeToEdge() {
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);

        // 监听挂在内容根视图上：它一定在，且比 WebView 早拿到 insets
        View root = findViewById(android.R.id.content);
        if (root == null) {
            return;
        }

        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            float density = view.getResources().getDisplayMetrics().density;
            if (density <= 0f) density = 1f;
            // WebView 里的 CSS px 就是 dp，除一次密度即可
            pushInsets(
                    Math.round(bars.top / density),
                    Math.max(0, Math.round(ime.bottom / density)),
                    Math.max(0, Math.round(bars.bottom / density)));
            // 自己消费掉，别再往下传，避免别处再叠一次
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(root);

        applyBarIconTone(root);
    }

    /** 把三段高度推给页面；数字没变就不重复注入 */
    private void pushInsets(int top, int ime, int bottom) {
        final String json = "{\"top\":" + top + ",\"ime\":" + ime + ",\"bottom\":" + bottom + "}";
        if (json.equals(insetsJson)) {
            return;
        }
        insetsJson = json;
        final WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            return;
        }
        webView.post(() -> {
            try {
                webView.evaluateJavascript(
                        "(function(){try{window.eabApplyInsets&&window.eabApplyInsets(" + json + ")}catch(e){}})()", null);
            } catch (Throwable ignored) {
                // 页面还没加载完：它启动时会用 eabNative.insets() 补取
            }
        });
    }

    /** 浅色页面用深色状态栏图标，暗色页面反过来；uiMode 在 configChanges 里，重载时手动重刷 */
    private void applyBarIconTone(View anchor) {
        boolean night = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), anchor);
        if (controller == null) {
            return;
        }
        controller.setAppearanceLightStatusBars(!night);
        controller.setAppearanceLightNavigationBars(!night);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applyBarIconTone(getWindow().getDecorView());
    }

    /**
     * 远端 /m 靠这个标记判断"在壳里"，浏览器打开时没有这个标记。
     * 顺手把本地页的缓存关掉：包内页面换了新版，覆盖安装后 WebView 仍可能拿旧缓存，
     * 用户会以为新包没生效（这类"改了没反应"最难查）。
     */
    private void tagUserAgent() {
        try {
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView != null) {
                WebSettings settings = webView.getSettings();
                settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
                // §240：手机端页面是"定版"的，跟豆包一样不许双指放大 —— 网页 viewport 已声明
                // user-scalable=no，这里再从原生关掉缩放控件与支持位，系统辅助功能开着也不放行
                settings.setSupportZoom(false);
                settings.setBuiltInZoomControls(false);
                settings.setDisplayZoomControls(false);
                String ua = settings.getUserAgentString();
                if (ua != null && !ua.contains("EABShell")) {
                    settings.setUserAgentString(ua + " EABShell");
                }
            }
        } catch (Throwable ignored) {
            // 打标失败不影响主流程，页面会退化成"浏览器环境"
        }
    }

    @Override
    public void onBackPressed() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript(BACK_JS, value -> {
            if (value != null && value.contains("handled")) {
                return;
            }
            if (isLocalShell(webView)) {
                // 本地管理页是"门厅"，没有上一层业务页可退，退就直接退出 App
                MainActivity.super.onBackPressed();
                return;
            }
            if (webView.canGoBack()) {
                webView.goBack();
            } else {
                MainActivity.super.onBackPressed();
            }
        });
    }

    /** 当前页是不是本地源（https://localhost）上的管理页 */
    private boolean isLocalShell(WebView webView) {
        String url = webView.getUrl();
        String localUrl = getBridge() != null ? getBridge().getLocalUrl() : null;
        if (url == null || localUrl == null) {
            return false;
        }
        return url.startsWith(localUrl);
    }
}