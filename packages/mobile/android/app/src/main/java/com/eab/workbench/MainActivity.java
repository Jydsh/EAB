package com.eab.workbench;

import android.os.Bundle;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

/**
 * EAB 安卓外壳。
 *
 * 这里只做三件事：
 * 1. 注册网络自检插件（纯 IPv6 架构下，连不上时必须能说清卡在哪一段）；
 * 2. 把物理返回键改成三级：先交给网页关浮层，其次网页内后退，最后才退出；
 * 3. 停在本地"服务环境"页时直接退出，别在"返回 → 自动重连 → 又失败"之间打转。
 */
public class MainActivity extends BridgeActivity {

    private static final String BACK_JS =
            "(function(){try{return (window.eabNativeBack && window.eabNativeBack()) ? 'handled' : 'pass';}catch(e){return 'pass';}})()";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NetCheckPlugin.class);
        super.onCreate(savedInstanceState);
        // 给 WebView 打一个可识别的 UA 标记：远端 /m 页面据此判断"我在壳里"，
        // 才在「我的 → 服务环境」里给出切换地址的入口。浏览器打开时 UA 没有这个标记。
        try {
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView != null) {
                String ua = webView.getSettings().getUserAgentString();
                if (ua != null && !ua.contains("EABShell")) {
                    webView.getSettings().setUserAgentString(ua + " EABShell");
                }
            }
        } catch (Throwable ignored) {
            // UA 打标失败不影响主流程，页面会退化成"浏览器环境"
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