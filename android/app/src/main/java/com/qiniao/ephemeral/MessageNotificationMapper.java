package com.qiniao.ephemeral;

import org.json.JSONObject;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/** Maps authenticated pull rows to the same native message notification shape as the page bridge. */
final class MessageNotificationMapper {
    static JSONObject map(JSONObject item) {
        if (item == null || item.optBoolean("self_copy", false)) return null;
        String groupId = clean(item.optString("group_id", ""));
        boolean isGroup = !groupId.isEmpty();
        String path;
        try {
            path = isGroup ? "/chat/group/" + encode(groupId)
                    : "/chat/" + encode(clean(item.optString("from", "")));
        } catch (Exception ignored) {
            return null;
        }
        String title;
        String body;
        if (isGroup) {
            title = clip(clean(item.optString("group_name", "")), 40);
            if (title.isEmpty()) title = "群聊";
            String sender = clean(item.optString("sender_card", ""));
            if (sender.isEmpty()) sender = clean(item.optString("from_name", ""));
            if (sender.isEmpty()) sender = "群成员";
            body = clip(sender, 32) + ": " + preview(item.optJSONObject("envelope"));
        } else {
            title = clip(clean(item.optString("from_name", "")), 40);
            if (title.isEmpty()) title = "新消息";
            body = preview(item.optJSONObject("envelope"));
        }
        String id = item.optString("message_id", item.optString("id", ""));
        if (id.isEmpty()) id = path + "|" + item.optString("created_at", "");
        try {
            JSONObject payload = new JSONObject();
            payload.put("id", id);
            payload.put("tag", "qn:" + path);
            payload.put("title", title);
            payload.put("body", body);
            payload.put("path", path);
            payload.put("group", isGroup);
            payload.put("count", 1);
            payload.put("silent", false);
            return payload;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String preview(JSONObject envelope) {
        if (envelope == null) return "你收到一条新消息";
        String type = envelope.optString("type", "text");
        switch (type) {
            case "image": return "[图片]";
            case "file": return "[文件]";
            case "audio": return "[语音]";
            case "redpacket":
                String note = clean(envelope.optJSONObject("meta") == null
                        ? "" : envelope.optJSONObject("meta").optString("note", ""));
                return note.isEmpty() ? "[Token 红包]" : "[Token 红包] " + clip(note, 30);
            default:
                String text = clean(envelope.optString("body", ""))
                        .replaceAll("```[\\s\\S]*?(```|$)", " ")
                        .replaceAll("`([^`]*)`", "$1")
                        .replaceAll("!?\\[([^]]*)\\]\\([^)]*\\)", "$1")
                        .replaceAll("<[^>]*>", " ")
                        .replaceAll("(?m)^\\s{0,3}#{1,6}\\s+", "")
                        .replaceAll("(?m)^\\s{0,3}>\\s?", "")
                        .replaceAll("(?m)^\\s{0,3}[-*+]\\s+", "");
                text = clean(text);
                return text.isEmpty() ? "你收到一条新消息" : clip(text, 120);
        }
    }

    private static String clean(String value) {
        return value == null ? "" : value.replaceAll("[\\p{Cc}\\p{Cf}]", " ")
                .replaceAll("\\s+", " ").trim();
    }

    private static String clip(String value, int limit) {
        if (value == null || value.length() <= limit) return value == null ? "" : value;
        int end = Math.min(limit, value.length());
        if (end > 0 && Character.isHighSurrogate(value.charAt(end - 1))) end--;
        return value.substring(0, end) + "…";
    }

    private static String encode(String value) throws Exception {
        return URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20");
    }

    private MessageNotificationMapper() { }
}
