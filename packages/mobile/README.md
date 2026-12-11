# @eab/mobile — EAB 安卓客户端

Capacitor 外壳。WebView 直连正式环境的员工端页面，壳本身不打包业务前端。

设计口径：`docs/EAB-安卓APK-方案与方向-2026-12-11.md`
施工记录：`docs/EAB-安卓APK-M-A0-实施步骤-2026-12-11.md`

## 目录

```
packages/mobile/
├─ capacitor.config.ts      # server.url 写死正式域名，只允许 https
├─ www/index.html           # 离线兜底页（防白屏），不承载业务
└─ android/
   ├─ app/src/main/AndroidManifest.xml           # 权限、App Links、竖屏、adjustResize
   ├─ app/src/main/res/xml/network_security_config.xml  # 默认全禁明文
   └─ app/src/main/java/com/eab/workbench/
      ├─ MainActivity.java   # 三级返回键 + 注册插件
      └─ NetCheckPlugin.java # DNS/TCP/TLS/HTTP 四段网络自检
```

## 打包

```powershell
# 调试包（可直接装，未签名 release 更小）
node scripts/build-android.mjs

# 正式包（用 ~/.eab/keystore 里的 keystore 签名）
node scripts/build-android.mjs --release

# 指定版本号（v年月日，需项目负责人确认后使用）
node scripts/build-android.mjs --release --version 2026.12.20
```

产物落在 `release/android/`，同时生成 `.sha256`。该目录不进版本库，APK 通过服务器下载页分发。

## 本机工具链

| 项 | 路径 | 说明 |
|---|---|---|
| JDK | `C:\Android\jdk21` | Capacitor 7 的 android 模块是 Java 21 源级，JDK 17 会报"无效源发行版: 21" |
| Android SDK | `C:\Android\sdk` | platform-tools 37.0.3、platforms/android-35、build-tools/35.0.0 |
| Gradle | `C:\Android\gradle\gradle-8.11.1` | 仓库自带 wrapper 在弱网下反复重下 219 MB 发行包，打包脚本优先用这份 |

Maven 仓库走阿里云镜像（`android/build.gradle`），因为本机直连 Maven Central 会超时。

## 签名

`%USERPROFILE%\.eab\keystore\`（仓库外）：

- `eab-android.jks` — 私钥，**丢了就再也发不出同包名的升级包**，务必备份
- `keystore.properties` — 口令与别名，`app/build.gradle` 读取

证书指纹（SHA-256）：`52D6117527910DE49968A895124F53D4E19797184C02B6D5AEB1D74B98E4EA29`

## 已知限制

- `android:usesCleartextTraffic="false"`，只有 `192.168.1.4` / `localhost` 在 `network_security_config` 里留了明文例外，用于内网调试。
- App Links 暂关 `autoVerify`：正式环境没有 443，`assetlinks.json` 校验通不过。
- 页面侧 `window.eabNativeBack()` 与 `window.Capacitor.Plugins.NetCheck` 由 M-A1 在网页里接上。