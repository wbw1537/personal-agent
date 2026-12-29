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
  composition and interrupted streams. A WebView alone does not keep a
  server turn alive after Android kills its process.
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

A separate native message list, rendering engine, background notification
service or share target can wait for a concrete need. No APK build or
Android dependency is required for the current Console.
