package dev.wbw1537.personalagent;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.provider.Settings;
import android.view.WindowInsets;
import android.webkit.*;
import android.widget.FrameLayout;
import android.widget.Toast;
import java.util.LinkedHashSet;

public final class ConsoleActivity extends Activity {
    private static final int MICROPHONE = 1;
    private static final int NOTIFICATIONS = 2;
    private WebView web;
    private PermissionRequest pending;
    private ValueCallback<Uri[]> attachments;
    private AlertDialog sources;
    private int pickerCode = NOTIFICATIONS;
    private String origin;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        origin = getString(R.string.origin);
        FrameLayout root = new FrameLayout(this);
        if (Build.VERSION.SDK_INT >= 35) {
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                var safe = insets.getInsets(WindowInsets.Type.systemBars() |
                    WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        web = new WebView(this);
        root.addView(web);
        setContentView(root);
        WebSettings settings = web.getSettings();
        settings.setUserAgentString(settings.getUserAgentString() + " PersonalAgentAndroid/1.1");
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, Bitmap icon) {
                finishPicker(null);
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (onConsole()) NotificationService.resume(ConsoleActivity.this);
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (!request.isForMainFrame()) return true;
                if (trusted(url) && "/android-notifications".equals(url.getEncodedPath())) {
                    if (onConsole() && request.hasGesture() && hasWindowFocus()) manageNotifications();
                    return true;
                }
                if (trusted(url) && "/".equals(url.getPath())) return false;
                if (request.hasGesture() && "https".equals(url.getScheme()) && url.getHost() != null) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE));
                    } catch (ActivityNotFoundException error) {
                        Toast.makeText(ConsoleActivity.this, "请先安装浏览器", Toast.LENGTH_SHORT).show();
                    }
                }
                return true;
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && !isFinishing() && !isDestroyed()) {
                    new AlertDialog.Builder(ConsoleActivity.this).setTitle("无法连接 Personal Agent")
                        .setMessage("请连接家庭网络，确认手机能访问 " + origin)
                        .setPositiveButton("重试", (d, i) -> web.loadUrl(origin + "/"))
                        .setNegativeButton("关闭", (d, i) -> finish()).show();
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                        FileChooserParams params) {
                boolean multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                if (attachments != null || !onConsole() ||
                    (!multiple && params.getMode() != FileChooserParams.MODE_OPEN)) {
                    callback.onReceiveValue(null);
                    return true;
                }
                attachments = callback;
                sources = new AlertDialog.Builder(ConsoleActivity.this)
                    .setTitle("选择附件")
                    .setItems(new String[]{"从相册选择", "选择文件"}, (dialog, item) -> {
                        sources = null;
                        openPicker(item == 0, multiple);
                    })
                    .setOnCancelListener(dialog -> finishPicker(null))
                    .show();
                return true;
            }

            @Override public void onPermissionRequest(PermissionRequest request) {
                String[] resources = request.getResources();
                if (pending != null || !trusted(request.getOrigin()) || resources.length != 1 ||
                    !PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resources[0])) {
                    request.deny();
                } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(resources);
                } else {
                    pending = request;
                    requestPermissions(new String[]{ Manifest.permission.RECORD_AUDIO }, MICROPHONE);
                }
            }
            @Override public void onPermissionRequestCanceled(PermissionRequest request) {
                if (request == pending) pending = null;
            }
        });
        web.loadUrl(origin + "/");
    }

    private boolean trusted(Uri url) {
        return "https".equals(url.getScheme()) && origin.equals("https://" + url.getEncodedAuthority());
    }

    private boolean onConsole() {
        if (isFinishing() || isDestroyed()) return false;
        String url = web.getUrl();
        return url != null && trusted(Uri.parse(url));
    }

    private void openPicker(boolean photos, boolean multiple) {
        // A reload can cancel the WebView callback while the old picker is still open.
        pickerCode = pickerCode == 0xffff ? NOTIFICATIONS + 1 : pickerCode + 1;
        if (photos && Build.VERSION.SDK_INT >= 33) {
            Intent picker = new Intent(MediaStore.ACTION_PICK_IMAGES).setType("image/*");
            if (multiple) picker.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit());
            try {
                startActivityForResult(picker, pickerCode);
                return;
            } catch (ActivityNotFoundException | SecurityException unavailable) {
                // Some devices ship without the system photo picker.
            }
        }
        Intent documents = new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(photos ? "image/*" : "*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(documents, pickerCode);
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            finishPicker(null);
            Toast.makeText(this, "无法打开系统文件选择器", Toast.LENGTH_SHORT).show();
        }
    }

    private void finishPicker(Uri[] result) {
        ValueCallback<Uri[]> callback = attachments;
        attachments = null;
        if (sources != null) sources.dismiss();
        sources = null;
        if (callback != null) callback.onReceiveValue(result);
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != pickerCode || attachments == null) return;
        if (result != RESULT_OK || data == null || !onConsole()) {
            finishPicker(null);
            return;
        }
        ClipData clip = data.getClipData();
        LinkedHashSet<Uri> selected = new LinkedHashSet<>();
        if (clip == null) selected.add(data.getData());
        else for (int i = 0; i < clip.getItemCount(); i++) selected.add(clip.getItemAt(i).getUri());
        // A third-party picker could return private files or ungranted content URIs.
        for (Uri uri : selected) {
            if (uri == null || !"content".equals(uri.getScheme()) || uri.getAuthority() == null ||
                checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) {
                finishPicker(null);
                Toast.makeText(this, "无法读取所选附件，请重新选择", Toast.LENGTH_SHORT).show();
                return;
            }
        }
        finishPicker(selected.isEmpty() ? null : selected.toArray(new Uri[0]));
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == NOTIFICATIONS) {
            if (onConsole() && results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED) {
                enableNotifications();
            } else {
                Toast.makeText(this, "未开启通知，可在系统设置中允许", Toast.LENGTH_LONG).show();
            }
            return;
        }
        if (code != MICROPHONE || pending == null) return;
        if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED) {
            pending.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else pending.deny();
        pending = null;
    }

    private void manageNotifications() {
        boolean enabled = NotificationService.enabled(this);
        new AlertDialog.Builder(this).setTitle(enabled ? "系统通知已开启" : "开启系统通知")
            .setMessage("直连家庭服务，接收主动提醒和本机的回复完成提示。后台会保留一条连接通知，断线时自动重连。"
                + (enabled ? "\n\n可在系统设置中分别管理提醒声音和锁屏显示。" : ""))
            .setPositiveButton(enabled ? "关闭通知" : "开启", (dialog, which) -> {
                if (enabled) NotificationService.disable(this);
                else if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{ Manifest.permission.POST_NOTIFICATIONS }, NOTIFICATIONS);
                } else enableNotifications();
            })
            .setNegativeButton("取消", null)
            .setNeutralButton("系统设置", (dialog, which) -> startActivity(
                new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())))
            .show();
    }

    private void enableNotifications() {
        if (!NotificationService.enable(this)) {
            Toast.makeText(this, "请在系统设置允许通知后重试", Toast.LENGTH_LONG).show();
        }
    }

    @Override protected void onResume() {
        super.onResume();
        NotificationService.visible = true;
        NotificationService.resume(this);
    }

    @Override protected void onPause() {
        NotificationService.visible = false;
        super.onPause();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (NotificationService.OPEN.equals(intent.getAction()) && onConsole()) {
            web.evaluateJavascript("window.dispatchEvent(new Event('personal-agent-open'))", null);
        }
    }

    @Override public void onBackPressed() {
        web.evaluateJavascript("(() => { const d = document.querySelector('dialog[open]');" +
            "if (!d) return false; d.close(); return true; })()", closed -> {
            if (!"true".equals(closed) && !isFinishing() && !isDestroyed()) moveTaskToBack(true);
        });
    }

    @Override protected void onDestroy() {
        finishPicker(null);
        if (pending != null) pending.deny();
        ((FrameLayout) web.getParent()).removeView(web);
        web.destroy();
        super.onDestroy();
    }
}
