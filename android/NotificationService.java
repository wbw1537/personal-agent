package dev.wbw1537.personalagent;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.IBinder;
import android.os.SystemClock;
import android.webkit.CookieManager;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;

public final class NotificationService extends Service {
    static final String OPEN = "dev.wbw1537.personalagent.OPEN";
    private static final String STOP = "dev.wbw1537.personalagent.STOP";
    private static final int STATUS = 1;
    private static final int FLAGS = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
    static volatile boolean visible;
    private static volatile boolean running;
    private SharedPreferences prefs;
    private NotificationManager manager;
    private PendingIntent open;
    private String origin;
    private volatile Thread reader;
    private volatile HttpsURLConnection connection;
    private String state = "";

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("alerts", MODE_PRIVATE);
    }

    static boolean enabled(Context context) {
        return context.getString(R.string.origin).equals(preferences(context).getString("origin", ""));
    }

    static boolean enable(Context context) {
        if (!context.getSystemService(NotificationManager.class).areNotificationsEnabled()) return false;
        if (!enabled(context)) preferences(context).edit().clear()
            .putString("origin", context.getString(R.string.origin))
            .putLong("since", System.currentTimeMillis()).apply();
        return resume(context);
    }

    static void disable(Context context) {
        preferences(context).edit().clear().apply();
        context.stopService(new Intent(context, NotificationService.class));
        context.getSystemService(NotificationManager.class).cancelAll();
    }

    static boolean resume(Context context) {
        if (!enabled(context) || !context.getSystemService(NotificationManager.class).areNotificationsEnabled()) return false;
        if (running) return true;
        try {
            context.startForegroundService(new Intent(context, NotificationService.class));
            return true;
        } catch (IllegalStateException | SecurityException unavailable) {
            return false; // Retry when the Activity becomes visible.
        }
    }

    public static final class Restore extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent intent) {
            if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())
                    || Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) resume(context);
        }
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        origin = getString(R.string.origin);
        prefs = preferences(this);
        manager = getSystemService(NotificationManager.class);
        channel("connection", "后台连接", NotificationManager.IMPORTANCE_LOW);
        channel("alerts", "主动提醒", NotificationManager.IMPORTANCE_DEFAULT);
        channel("urgent", "紧急告警", NotificationManager.IMPORTANCE_HIGH);
        channel("quiet", "静默提醒", NotificationManager.IMPORTANCE_LOW);
        channel("replies", "回复完成", NotificationManager.IMPORTANCE_DEFAULT);
        open = PendingIntent.getActivity(this, 0, new Intent(this, ConsoleActivity.class).setAction(OPEN)
            .setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP), FLAGS);
    }

    private void channel(String id, String label, int importance) {
        NotificationChannel channel = new NotificationChannel(id, label, importance);
        if (importance <= NotificationManager.IMPORTANCE_LOW) {
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
        }
        manager.createNotificationChannel(channel);
    }

    private Notification.Builder base(String channel) {
        return new Notification.Builder(this, channel).setSmallIcon(R.drawable.notice)
            .setColor(0xff345dde).setContentIntent(open).setOnlyAlertOnce(true);
    }

    private Notification status(String text) {
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, NotificationService.class)
            .setAction(STOP), FLAGS);
        return base("connection").setContentTitle("Personal Agent").setContentText(text)
            .setCategory(Notification.CATEGORY_SERVICE).setOngoing(true).setShowWhen(false)
            .addAction(new Notification.Action.Builder((android.graphics.drawable.Icon) null, "关闭通知", stop).build())
            .build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            disable(this);
            return START_NOT_STICKY;
        }
        if (!enabled(this) || !manager.areNotificationsEnabled()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (reader == null) {
            startForeground(STATUS, status("正在连接家庭服务"));
            running = true;
            reader = new Thread(this::stream, "personal-agent-alerts");
            reader.start();
        }
        return START_STICKY;
    }

    private boolean active() {
        return reader == Thread.currentThread() && enabled(this);
    }

    private void update(String text) {
        if (active() && !text.equals(state)) {
            manager.notify(STATUS, status(text));
            state = text;
        }
    }

    private String cookie() {
        return NotificationFeed.sessionCookie(CookieManager.getInstance().getCookie(origin + "/"));
    }

    private void stream() {
        int seconds = 2;
        while (active()) {
            long start = SystemClock.elapsedRealtime();
            String message = "连接中断，正在重试";
            try {
                if (!manager.areNotificationsEnabled()) { stopSelf(); return; }
                long previous = prefs.getLong("seq", -1);
                String session = cookie();
                HttpsURLConnection http = NotificationFeed.connect(origin, session, previous);
                connection = http;
                if (!active()) return;
                int code = http.getResponseCode();
                if (code == 401 || code == 403) {
                    message = "请打开应用重新连接";
                } else if (code == 200 && http.getContentType() != null
                        && http.getContentType().startsWith("text/event-stream")) {
                    String latest = http.getHeaderField("X-PA-Latest-Seq");
                    if (latest == null) {
                        message = "等待家庭服务更新";
                    } else {
                        NotificationFeed feed = new NotificationFeed(previous, Long.parseLong(latest), listener(session));
                        update("已连接家庭服务");
                        try (InputStreamReader input = new InputStreamReader(http.getInputStream(), StandardCharsets.UTF_8)) {
                            feed.read(input);
                        }
                    }
                }
            } catch (IOException | RuntimeException unavailable) {
                // Never log a private URL, cookie, event or response body.
            } finally {
                HttpsURLConnection http = connection;
                if (http != null) http.disconnect();
                connection = null;
            }
            if (!active()) return;
            if (SystemClock.elapsedRealtime() - start > 60_000) seconds = 2;
            update(message);
            try { Thread.sleep(seconds * 1000L); }
            catch (InterruptedException stopped) { return; }
            seconds = Math.min(60, seconds * 2);
        }
    }

    private NotificationFeed.Listener listener(String session) {
        return new NotificationFeed.Listener() {
            @Override public void heartbeat() throws IOException {
                if (!active() || !manager.areNotificationsEnabled() || !session.equals(cookie())) {
                    throw new IOException("Session changed");
                }
            }

            @Override public void checkpoint(long seq) throws IOException {
                if (!active() || !prefs.edit().putLong("seq", seq).commit()) throw new IOException("No checkpoint");
            }

            @Override public void alert(String id, String title, String text, String urgency, boolean quiet)
                    throws IOException {
                if (!active() || !manager.areNotificationsEnabled()) throw new IOException("Notifications stopped");
                String channel = quiet || "low".equals(urgency) ? "quiet" : "critical".equals(urgency) ? "urgent" : "alerts";
                Notification hidden = base(channel).setContentTitle("Personal Agent").setContentText("有一条新提醒").build();
                Notification notification = base(channel).setContentTitle(title.isEmpty() ? "Personal Agent" : title)
                    .setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text))
                    .setCategory(Notification.CATEGORY_MESSAGE).setAutoCancel(true)
                    .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(hidden).build();
                manager.notify(id, 2, notification);
            }

            @Override public void reply(String id, long at) throws IOException {
                if (!active() || id.equals(prefs.getString("reply", ""))) return;
                if (!visible && at >= prefs.getLong("since", Long.MAX_VALUE)) {
                    manager.notify(id, 3, base("replies").setContentTitle("Personal Agent")
                        .setContentText("回复已完成，点按查看").setAutoCancel(true).build());
                }
                if (!prefs.edit().putString("reply", id).commit()) throw new IOException("No checkpoint");
            }
        };
    }

    @Override public void onDestroy() {
        Thread previous = reader;
        reader = null;
        running = false;
        if (previous != null) previous.interrupt();
        HttpsURLConnection http = connection;
        if (http != null) new Thread(http::disconnect, "personal-agent-disconnect").start();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
