# Reusing Console on Android

Keep one server-hosted Web UI. Chat, model selection, voice, SVG, Mermaid,
A2UI and browser controls ship with the same Console release. Keep the
Agent, its sessions and the persistent Chrome profile on the server.

For personal use, start with a [Chrome home screen shortcut](https://support.google.com/chrome/answer/15085120?co=GENIE.Platform%3DAndroid).
It opens the existing site and needs no Android build or separate update.
A shortcut can still show browser controls.

## When an APK is useful

For an installed app without the browser toolbar, use one Android activity
containing a [WebView](https://developer.android.com/develop/ui/views/layout/webapps/webview).
Load the private Console HTTPS origin directly. Keep chat and all controls
in the web project. Server UI releases then reach the app on reload.
Do not copy the web bundle into the APK, embed a bearer or add a separate
native channel. The Console already handles its cookie, same-origin
requests and turn streams.

Keep wrapper code limited to platform integration.

* Restrict in-app navigation to the configured origin. Send user-initiated
  links to `/browser` and external HTTPS links to the system browser.
  The browser needs its own Console session. Keep credentials out of URLs.
  Require trusted TLS and a private route to the server.
  Enable JavaScript and DOM storage for the Console. Avoid a general-purpose
  JavaScript bridge.
* Support Back, the soft keyboard, system insets and rotation. Test text
  composition and interrupted streams. A WebView alone does not keep a
  server turn alive after Android kills its process.
* Handle the native microphone permission and
  [WebChromeClient permission request](https://developer.android.com/reference/android/webkit/WebChromeClient#onPermissionRequest(android.webkit.PermissionRequest))
  only for the allowed origin and requested audio capture. Test playback,
  copy, external links and SVG blob downloads on the target Android version.
* Check [local network permission](https://developer.android.com/privacy-and-security/local-network-permission)
  for apps targeting API 37 or later. WebView inherits the app's permission.

A separate native message list, rendering engine, background notification
service or share target can wait for a concrete need. No APK build or
Android dependency is required for the current Console.
