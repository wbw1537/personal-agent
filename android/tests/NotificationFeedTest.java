package dev.wbw1537.personalagent;

import java.io.IOException;
import java.io.StringReader;
import java.util.ArrayList;
import java.util.List;
import javax.net.ssl.HttpsURLConnection;

public final class NotificationFeedTest implements NotificationFeed.Listener {
    private final List<String> events = new ArrayList<>();
    private long cursor = -1;
    private boolean reject;

    @Override public void checkpoint(long seq) { cursor = seq; }
    @Override public void alert(String id, String title, String text, String urgency, boolean quiet) throws IOException {
        if (reject) throw new IOException("post failed");
        events.add(title + "/" + text + "/" + urgency + "/" + quiet);
    }
    @Override public void reply(String id, long at) { events.add("reply-" + at); }
    @Override public void heartbeat() { events.add("alive"); }

    private static String notice(int n, String channel) {
        return "id: " + n + "\r\nevent: proactive\r\ndata: {\"id\":\"n\",\"seq\":" + n + ",\r\n"
            + "data: \"channels\":[\"" + channel + "\"],\"urgency\":\"normal\",\"quietDowngraded\":true,"
            + "\"title\":\"晨报\",\"text\":\"天气\\n新闻🌅\"}\r\n\r\n";
    }

    public static void main(String[] args) throws Exception {
        String cookie = "__Host-pa_session=" + "a".repeat(43);
        assert NotificationFeed.sessionCookie("foo=aaa; " + cookie + "; ignored=b").equals(cookie);
        assert NotificationFeed.sessionCookie("other=1; pa_session=untrusted").isEmpty();
        assert NotificationFeed.sessionCookie(null).isEmpty();
        HttpsURLConnection http = NotificationFeed.connect("https://example.test", cookie, 21);
        assert !http.getInstanceFollowRedirects();
        assert http.getRequestProperty("Last-Event-ID").equals("21");
        assert http.getURL().getQuery().equals("channel=android&replies=1");
        assert !http.getURL().toString().contains(cookie);
        assert NotificationFeed.connect("https://example.test", "", -1).getRequestProperty("Last-Event-ID") == null;

        NotificationFeedTest test = new NotificationFeedTest();
        NotificationFeed feed = new NotificationFeed(-1, 21, test);
        assert test.cursor == 21;
        String data = ": keepalive\n\n" + notice(21, "android") + notice(22, "surface")
            + notice(23, "astrbot") + notice(24, "android") + notice(24, "android")
            + notice(25, "android").replace("id: 25", "id: 100")
            + "event: proactive\ndata: malformed\n\nevent: history\ndata: hidden\n\n"
            + "event: reply\ndata: {\"id\":\"" + "b".repeat(32) + "\",\"at\":777}\n\n"
            + "id: 25\nevent: proactive\ndata: {";
        feed.read(new StringReader(data) {
            @Override public int read(char[] b, int off, int len) throws IOException {
                return super.read(b, off, 1);
            }
        });
        assert test.events.equals(List.of("alive", "晨报/天气\n新闻🌅/normal/true", "reply-777")) : test.events;
        assert test.cursor == 24;
        test.reject = true;
        try {
            feed.read(new StringReader(notice(25, "android")));
            throw new AssertionError("post error swallowed");
        } catch (IOException expected) { assert test.cursor == 24; }
        test.reject = false;
        new NotificationFeed(test.cursor, 25, test).read(new StringReader(notice(25, "android")));
        assert test.cursor == 25 && test.events.size() == 4;
        try {
            new NotificationFeed(test.cursor, 7, test);
            throw new AssertionError("stale cursor reused");
        } catch (IOException expected) { assert test.cursor == 7; }
        try {
            feed.read(new StringReader("data: " + "x".repeat(65536)));
            throw new AssertionError("unbounded input");
        } catch (IOException expected) { assert test.cursor == 7; }
        System.out.println("Notification feed checks passed");
    }
}
