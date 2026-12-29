# Reusing Console on Android

Keep one server-hosted Web UI. Chat, model selection, voice, SVG, Mermaid,
A2UI and browser controls ship with the same Console release. Keep the
Agent, its sessions and the persistent Chrome profile on the server.

## Signed Android app

The [Android activity](../android/ConsoleActivity.java) loads the Console
in a [WebView](https://developer.android.com/develop/ui/views/layout/webapps/webview)
on Android 8 or later. Use a current system WebView. The APK includes the
HTTPS origin and its public CA certificate. Web updates apply on reload.
Changing the origin or CA requires a new APK. The system browser needs
its own trust for the private certificate to download the APK or open
the remote browser. Keep the private CA signing key off the phone.

Build with Bash, OpenSSL, zip, JDK 17, Android SDK Platform 35 and Build Tools
35.0.0. Set ANDROID_HOME and use absolute paths. SIGN_DIR contains
a PKCS12 release.p12 with alias personal-agent and a protected password
file named password. Keep a secure backup outside the repository. Increment
versionCode and versionName in AndroidManifest.xml before each update.

```sh
CONSOLE_ORIGIN=https://console.example:4443 CONSOLE_CA=/path/to/ca.pem \
  SIGN_DIR=/path/to/signing ./android/build.sh
```

The script verifies the signature and alignment of
`dist/android/PersonalAgent.apk`. Publish the signed file on the private
origin. Verify its digest against the downloaded bytes.

## System notifications

Update the Agent and Console, then install the signed 1.1.0 APK over the
old app. In the app, open **更多 → 系统通知 → 管理 → 开启** and allow
[notifications](https://developer.android.com/develop/ui/compose/notifications/notification-permission)
on Android 13 and later. This setting is off on first install. The
[foreground service](../android/NotificationService.java) maintains one
visible connection notification. Use its **关闭通知** action to disconnect
and clear the opt-in, or use the same menu in the app. **系统设置** opens
Android controls for individual notification channels.

| Channel | Behavior |
| --- | --- |
| 后台连接 | Ongoing status, silent by default. |
| 主动提醒 | Normal alerts including main-agent outcomes. |
| 紧急告警 | Critical alerts allowed by quiet-hours policy. |
| 静默提醒 | Low urgency and quiet-hours downgrades, silent by default. |
| 回复完成 | Generic hint for a successful reply to this session while the app is in the background. |

The [client](../android/NotificationFeed.java) uses the configured HTTPS
origin and its public CA. It forwards only the Console session cookie
and refuses redirects. The direct stream needs a working private route.
The app never embeds an Agent bearer token and needs no external push
provider. Alerts use private lock-screen visibility with a generic public
version. Check the phone's lock-screen settings for sensitive content.

First connection starts at the latest sequence. On reconnect the app
requests newer Android alerts in the owner's last 200 outbox entries.
Save the cursor after posting. Reply signals use a separate ID and no
message text. Only the latest successful completion is available for
15 minutes in the originating server session. A service restart clears
these transient signals. Tap a notification to return to the Console.

The user-enabled [special-use foreground service](https://developer.android.com/develop/background-work/services/fgs/service-types#special-use)
attempts to resume on device boot, APK replacement and app launch.
Reopen the app after a force stop or to renew an expired session.
[Doze](https://developer.android.com/training/monitoring-device-state/doze-standby),
device power management and network availability can delay delivery.
The app does not request battery exemptions or hold a wake lock.

Run the host-side stream tests with JDK 17. Set `ANDROID_JSON_JAR` to
the test-only `com.vaadin.external.google:android-json:0.0.20131108.vaadin1`
jar. Android supplies `org.json` in the APK runtime.

```sh
classes=$(mktemp -d)
javac --release 11 -cp "$ANDROID_JSON_JAR" -d "$classes" \
  android/NotificationFeed.java android/tests/NotificationFeedTest.java
java -ea -cp "$classes:$ANDROID_JSON_JAR" dev.wbw1537.personalagent.NotificationFeedTest
```

## Attachments

Install version 1.0.1 or later over the existing app to enable the Console
attachment button. Reloading the page alone cannot add the native
[file chooser callback](https://developer.android.com/reference/android/webkit/WebChromeClient).
The Console uses one multiple-file input for both photos and documents.
The activity offers the system photo picker on Android 13 and later, with
an image-filtered document picker on older devices or if unavailable.
The file option opens the document picker for all types.

Return only selected content URIs with a read grant to the trusted page.
Keep direct file and content URL access disabled. The Web Console owns
format and size checks, previews and sending. No storage permission or
persistent URI grant is needed.

## Device checks

* Restrict in-app navigation to the configured origin. Send user-initiated
  links to `/browser` and external HTTPS links to the system browser.
  The browser needs its own Console session. Keep credentials out of URLs.
  Require trusted TLS and a private route to the server.
  Enable JavaScript and DOM storage for the Console. Avoid a general-purpose
  JavaScript bridge.
* Support Back, the soft keyboard, system insets and rotation. Test text
  composition and interrupted streams. Reopen an interrupted conversation
  and verify that the server result appears in history.
* Deny the notification permission and verify chat still works. Enable it,
  background the app, check a reply, then test quiet and urgent alerts on
  a locked screen. Interrupt the route, reconnect, verify one copy of each
  missed alert, disable notifications and reboot. The connection must stay
  off until explicitly enabled again.
* Tap **＋ → 从相册选择** and select a JPEG and a PNG. Confirm both appear
  above the draft, remove one, send, then reopen the conversation and check
  the remaining image above the message. Try **＋ → 选择文件** with a PDF.
  Cancel at each step and reopen the picker. Reloading the page while
  picking must discard any late result. Check that the draft stays intact
  on cancellation and that no broad storage permission is requested.
* Handle the native microphone permission and
  [WebChromeClient permission request](https://developer.android.com/reference/android/webkit/WebChromeClient#onPermissionRequest(android.webkit.PermissionRequest))
  only for the allowed origin and requested audio capture. Test playback,
  copy, external links and SVG blob downloads on the target Android version.
* Check [local network permission](https://developer.android.com/privacy-and-security/local-network-permission)
  for apps targeting API 37 or later. WebView inherits the app's permission.

The browser Console runs independently of the Android build.
