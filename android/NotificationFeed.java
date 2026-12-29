package dev.wbw1537.personalagent;

import java.io.IOException;
import java.io.Reader;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

// Keep parsing and cursor decisions independent of Android lifecycle callbacks.
final class NotificationFeed {
    interface Listener {
        void checkpoint(long seq) throws IOException;
        void alert(String id, String title, String text, String urgency, boolean quiet) throws IOException;
        void reply(String id, long at) throws IOException;
        void heartbeat() throws IOException;
    }

    static HttpsURLConnection connect(String origin, String cookie, long after) throws IOException {
        URL url = new URL(origin + "/v1/events/stream?channel=android&replies=1");
        HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(12_000);
        connection.setReadTimeout(65_000);
        connection.setRequestProperty("Accept", "text/event-stream");
        connection.setRequestProperty("Origin", origin);
        if (!cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
        if (after >= 0) connection.setRequestProperty("Last-Event-ID", Long.toString(after));
        return connection;
    }

    static String sessionCookie(String cookies) {
        if (cookies != null) for (String part : cookies.split(";")) {
            String pair = part.trim();
            if (pair.matches("__Host-pa_session=[a-zA-Z0-9_-]{43}")) return pair;
        }
        return "";
    }

    private long cursor;
    private final Listener listener;

    NotificationFeed(long previous, long latest, Listener listener) throws IOException {
        if (latest < 0) throw new IOException("Missing notification cursor");
        this.listener = listener;
        // A new installation follows live events. Save immediately so a disconnect
        // before the first alert does not lose messages. Handle a restored database.
        cursor = previous < 0 || previous > latest ? latest : previous;
        if (cursor != previous) listener.checkpoint(cursor);
        if (previous > latest) throw new IOException("Reopen after cursor reset");
    }

    void read(Reader input) throws IOException {
        StringBuilder line = new StringBuilder(), data = new StringBuilder();
        String event = "", id = "";
        boolean skipLf = false;
        char[] chunk = new char[4096];
        int size = 0;
        for (int count; (count = input.read(chunk)) != -1;) {
            for (int i = 0; i < count; i++) {
                char ch = chunk[i];
                if (skipLf && ch == '\n') { skipLf = false; continue; }
                skipLf = ch == '\r';
                if (++size > 65536) throw new IOException("Event frame too large");
                if (ch != '\n' && ch != '\r') { line.append(ch); continue; }
                if (line.length() == 0) {
                    if (data.length() > 0) dispatch(event, id, data.toString());
                    size = 0;
                    event = id = "";
                    data.setLength(0);
                } else if (line.charAt(0) == ':') {
                    listener.heartbeat();
                } else {
                    int colon = line.indexOf(":");
                    if (colon >= 0) {
                        String value = line.substring(colon + 1);
                        if (value.startsWith(" ")) value = value.substring(1);
                        switch (line.substring(0, colon)) {
                            case "id": id = value; break;
                            case "event": event = value; break;
                            case "data":
                                if (data.length() > 0) data.append('\n');
                                data.append(value);
                                break;
                        }
                    }
                }
                line.setLength(0);
            }
        }
    }

    private void dispatch(String type, String id, String data) throws IOException {
        try {
            JSONObject item = new JSONObject(data);
            if ("reply".equals(type)) {
                String request = item.getString("id");
                if (request.matches("[0-9a-f]{32}")) listener.reply(request, item.getLong("at"));
                return;
            }
            if (!"proactive".equals(type)) return;
            long seq = item.getLong("seq");
            if (seq <= cursor || !Long.toString(seq).equals(id)) return;
            JSONArray channels = item.getJSONArray("channels");
            for (int i = 0; i < channels.length(); i++) {
                if ("android".equals(channels.getString(i))) {
                    String text = item.getString("text");
                    if (!text.isEmpty()) listener.alert(item.getString("id"), item.optString("title", ""),
                        text, item.getString("urgency"), item.optBoolean("quietDowngraded", false));
                    break;
                }
            }
            // A failed post must leave the previous cursor intact for replay.
            listener.checkpoint(seq);
            cursor = seq;
        } catch (JSONException malformed) {
            // Skip a malformed frame without logging private payloads.
        }
    }
}
