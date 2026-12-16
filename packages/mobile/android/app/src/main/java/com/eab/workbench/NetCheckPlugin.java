package com.eab.workbench;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.cert.CertPathValidatorException;
import java.security.cert.CertificateExpiredException;
import java.security.cert.CertificateNotYetValidException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import java.net.HttpURLConnection;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * 网络自检：把"连不上"拆成四段，逐段给结论。
 *
 * 背景见 docs/EAB-安卓APK-方案与方向-2026-12-11.md：
 * 正式环境是纯 IPv6（只有 AAAA），用户处在没有 IPv6 的网络时完全连不上，
 * 而 WebView 只会报一句笼统的"网页无法打开"。这里在原生侧把四段测出来，
 * 网页拿到 verdict 就能给出人话建议，而不是让用户对着白屏猜。
 *
 * 四段：DNS(是否解析出 AAAA) → TCP(端口通不通) → TLS(证书链/主机名/有效期) → HTTP(/healthz)
 */
@CapacitorPlugin(name = "NetCheck")
public class NetCheckPlugin extends Plugin {

    private static final int TCP_TIMEOUT_MS = 3000;
    private static final int HTTP_TIMEOUT_MS = 5000;
    private static final Pattern VERSION_RE = Pattern.compile("\"version\"\\s*:\\s*\"([^\"]+)\"");

    @PluginMethod
    public void run(PluginCall call) {
        String host = call.getString("host", "eabchat.dynv6.net");
        Integer portArg = call.getInt("port", 8443);
        final int port = portArg == null ? 8443 : portArg;
        String rawPath = call.getString("path", "/api/mobile/hello");
        final String path = rawPath == null || rawPath.isEmpty()
                ? "/api/mobile/hello"
                : (rawPath.startsWith("/") ? rawPath : "/" + rawPath);
        // 局域网地址通常是 http://192.168.x.x:8787，探针不能再一律按 https 去握手
        String rawScheme = call.getString("scheme", "https");
        final String scheme = "http".equalsIgnoreCase(rawScheme) ? "http" : "https";

        // 网络探测不能占用主线程，否则界面会假死，用户以为应用卡住了
        new Thread(() -> {
            try {
                JSObject r = probe(host, port, path, scheme);
                // 端口和协议对不上时（对着 https 端口说 http，nginx 会直接回 400）自动换 https 再探一次
                if ("http".equals(scheme) && isWrongProtocol(r)) {
                    JSObject retry = probe(host, port, path, "https");
                    retry.put("switched", "https");
                    if (!"ok".equals(retry.getString("verdict"))) {
                        String inner = retry.getString("message");
                        retry.put("message", "这个端口要 https 才能访问，已自动改用 https 重试。"
                                + (inner == null ? "" : inner));
                    }
                    call.resolve(retry);
                    return;
                }
                call.resolve(r);
            } catch (Exception e) {
                JSObject failed = new JSObject();
                failed.put("verdict", "unknown");
                failed.put("message", "诊断过程出错：" + e.getClass().getSimpleName());
                call.resolve(failed);
            }
        }, "eab-netcheck").start();
    }

    /** 明文请求打到 TLS 端口上，服务端通常直接回 400（nginx: plain HTTP request sent to HTTPS port） */
    private boolean isWrongProtocol(JSObject r) {
        try {
            Object http = r.get("http");
            if (!(http instanceof JSObject)) return false;
            Integer status = ((JSObject) http).getInteger("status");
            return status != null && status == 400;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean isHostLiteral(String host) {
        if (host == null) return false;
        return host.matches("\\d{1,3}(\\.\\d{1,3}){3}") || host.contains(":");
    }

    /**
     * 内网直接用 IP 访问时，服务器多半只签了域名证书（SAN 里没有这个 IP）。
     * 这种场景下放宽"主机名必须匹配"，但证书链仍按系统信任库校验，
     * 免得用户拿 IP 连自家 https 只能看到一句 hostname mismatch。
     */
    private void relaxIpHostname(HttpURLConnection conn, boolean hostIsIp) {
        if (!hostIsIp || !(conn instanceof HttpsURLConnection)) return;
        ((HttpsURLConnection) conn).setHostnameVerifier((h, session) -> true);
    }

    private JSObject probe(String host, int port, String path, String scheme) {
        final boolean isHttps = "https".equals(scheme);
        final boolean hostIsIp = isHostLiteral(host);
        JSObject result = new JSObject();

        /* ---------- 1. DNS：能不能解析出 IPv6 ---------- */
        JSObject dns = new JSObject();
        JSArray addresses = new JSArray();
        boolean dnsOk = false;
        boolean hasIpv6 = false;
        long t0 = System.currentTimeMillis();
        String dnsError = null;
        try {
            InetAddress[] all = InetAddress.getAllByName(host);
            for (InetAddress addr : all) {
                addresses.put(addr.getHostAddress());
                if (addr instanceof Inet6Address) hasIpv6 = true;
            }
            dnsOk = all.length > 0;
        } catch (Exception e) {
            dnsError = e.getClass().getSimpleName();
        }
        dns.put("ok", dnsOk);
        dns.put("addresses", addresses);
        dns.put("ipv6", hasIpv6);
        dns.put("ms", System.currentTimeMillis() - t0);
        if (dnsError != null) dns.put("error", dnsError);

        /* ---------- 2. TCP：8443 通不通 ---------- */
        JSObject tcp = new JSObject();
        t0 = System.currentTimeMillis();
        boolean tcpOk = false;
        String tcpError = null;
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress(host, port), TCP_TIMEOUT_MS);
            tcpOk = true;
        } catch (Exception e) {
            tcpError = e.getClass().getSimpleName();
        }
        tcp.put("ok", tcpOk);
        tcp.put("ms", System.currentTimeMillis() - t0);
        if (tcpError != null) tcp.put("error", tcpError);

        /* ---------- 3. TLS：证书链、主机名、有效期 ---------- */
        JSObject tls = new JSObject();
        t0 = System.currentTimeMillis();
        boolean tlsOk = false;
        String tlsError = null;
        if (tcpOk && isHttps) {
            try (SSLSocket ssl = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
                    .createSocket()) {
                ssl.connect(new InetSocketAddress(host, port), TCP_TIMEOUT_MS);
                ssl.setSoTimeout(TCP_TIMEOUT_MS);
                // 没有 SNI 的话，nginx 会返回默认站点证书，主机名校验必然失败
                // （IP 字面量不能放进 SNI，RFC 6066 不允许）
                if (!hostIsIp) {
                    javax.net.ssl.SSLParameters params = ssl.getSSLParameters();
                    params.setServerNames(java.util.Collections.singletonList(
                            new javax.net.ssl.SNIHostName(host)));
                    ssl.setSSLParameters(params);
                }
                ssl.startHandshake();
                tlsOk = true;
            } catch (SSLHandshakeException e) {
                tlsError = classifyTlsError(e);
            } catch (Exception e) {
                tlsError = "unknown";
            }
        } else {
            tlsError = "skipped";
        }
        tls.put("ok", tlsOk);
        tls.put("ms", System.currentTimeMillis() - t0);
        // http 地址本来就没有 TLS，第 3 段要显示"跳过"而不是"失败"
        if (!isHttps) tls.put("skip", true);
        else if (tlsError != null) tls.put("error", tlsError);

        /* ---------- 4. HTTP：/healthz 是否 200，顺手拿服务端版本 ---------- */
        JSObject http = new JSObject();
        t0 = System.currentTimeMillis();
        boolean httpOk = false;
        String version = null;
        Integer status = null;
        String httpError = null;
        if (tcpOk && (!isHttps || tlsOk)) {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(scheme, host, port, "/healthz");
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(HTTP_TIMEOUT_MS);
                conn.setReadTimeout(HTTP_TIMEOUT_MS);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("User-Agent", "EAB-Android-NetCheck");
                relaxIpHostname(conn, hostIsIp);
                status = conn.getResponseCode();
                httpOk = status == 200;
                try (BufferedReader reader = new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = reader.readLine()) != null && sb.length() < 4096) {
                        sb.append(line);
                    }
                    Matcher m = VERSION_RE.matcher(sb.toString());
                    if (m.find()) version = m.group(1);
                }
            } catch (Exception e) {
                httpError = e.getClass().getSimpleName();
            } finally {
                if (conn != null) conn.disconnect();
            }
        } else {
            httpError = "skipped";
        }
        http.put("ok", httpOk);
        http.put("ms", System.currentTimeMillis() - t0);
        if (status != null) http.put("status", status);
        if (version != null) http.put("version", version);
        if (httpError != null) http.put("error", httpError);

        /* ---------- 5. 页面：/m 到底有没有东西 ----------
           服务能连上不等于能进 App：老版本服务端没有 /m，WebView 只会渲染一段 404 JSON。
           这一段专门把"服务在跑但没有手机端页面"这种情况认出来。 */
        JSObject page = new JSObject();
        t0 = System.currentTimeMillis();
        boolean pageOk = false;
        Integer pageStatus = null;
        String pageType = null;
        String pageError = null;
        if (httpOk) {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(scheme, host, port, path);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(HTTP_TIMEOUT_MS);
                conn.setReadTimeout(HTTP_TIMEOUT_MS);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("User-Agent", "EAB-Android-NetCheck");
                relaxIpHostname(conn, hostIsIp);
                pageStatus = conn.getResponseCode();
                pageType = conn.getContentType();
                pageOk = pageStatus == 200;
                java.io.InputStream stream = pageOk ? conn.getInputStream() : conn.getErrorStream();
                if (stream != null) stream.close();
            } catch (Exception e) {
                pageError = e.getClass().getSimpleName();
            } finally {
                if (conn != null) conn.disconnect();
            }
        } else {
            pageError = "skipped";
        }
        page.put("ok", pageOk);
        page.put("path", path);
        page.put("ms", System.currentTimeMillis() - t0);
        if (pageStatus != null) page.put("status", pageStatus);
        if (pageType != null) page.put("contentType", pageType);
        if (pageError != null) page.put("error", pageError);

        /* ---------- 归因：一段一段往下判，第一个失败的就是结论 ---------- */
        String verdict;
        String message;
        if (!dnsOk) {
            verdict = "dns-failed";
            message = "域名解析失败。当前网络可能完全不可用，请检查是否已联网。";
        } else if (isHttps && !hasIpv6 && !hostIsIp) {
            verdict = "no-ipv6";
            message = "当前网络没有 IPv6 地址。服务器只提供 IPv6 访问，请切到移动数据，或改用已开启 IPv6 的 Wi-Fi。";
        } else if (!tcpOk) {
            verdict = "port-blocked";
            message = "能解析到地址，但连不上：" + port + " 端口。该端口可能被当前网络拦截，请换移动数据再试。";
        } else if (isHttps && !tlsOk) {
            verdict = "tls-broken";
            message = "服务器安全连接异常（" + tlsError + "）。若是证书到期或配置错误，请联系管理员。";
        } else if (!httpOk) {
            verdict = "server-down";
            message = (isHttps ? "安全连接已建立" : "端口已连通")
                    + "，但服务没有正常响应。服务可能正在重启，请稍后重试。";
        } else if (!pageOk) {
            if (pageStatus != null && pageStatus == 404) {
                verdict = "no-mobile-page";
                message = "服务器能连上" + (version != null ? "（版本 " + version + "）" : "")
                        + "，但没有移动端接口 " + path + "。这台服务需要升级到带移动端 API 的版本。";
            } else {
                verdict = "page-broken";
                message = "服务器能连上，但 " + path + " 返回 "
                        + (pageStatus != null ? pageStatus : (pageError != null ? pageError : "异常"))
                        + "。先确认地址里的路径对不对，或稍后重试。";
            }
        } else {
            verdict = "ok";
            message = "连接正常" + (version != null ? "（服务端版本 " + version + "）" : "") + "。";
        }

        result.put("scheme", scheme);
        result.put("dns", dns);
        result.put("tcp", tcp);
        result.put("tls", tls);
        result.put("http", http);
        result.put("page", page);
        result.put("verdict", verdict);
        result.put("message", message);
        return result;
    }

    /** 把 SSLHandshakeException 归成三类人话，避免把底层英文异常直接甩给用户 */
    private String classifyTlsError(SSLHandshakeException e) {
        Throwable cause = e;
        while (cause != null) {
            if (cause instanceof CertificateExpiredException) return "expired";
            if (cause instanceof CertificateNotYetValidException) return "not-yet-valid";
            if (cause instanceof CertPathValidatorException) return "incomplete-chain";
            cause = cause.getCause();
        }
        String msg = String.valueOf(e.getMessage());
        if (msg.contains("No name matching") || msg.contains("hostname")) return "hostname";
        if (msg.contains("Trust anchor") || msg.contains("PKIX")) return "incomplete-chain";
        return "unknown";
    }
}