package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

public class ReportPayloadTest {

    private static ReportPayload.Data forwardData() {
        ReportPayload.Data data = new ReportPayload.Data();
        data.version = "1.1.0";
        data.deviceName = "Pixel 7";
        data.mode = BridgeMode.FORWARD;
        data.target = "0.0.0.0:8780";
        data.peerRemote = "172.20.0.1";
        data.peerSelfId = "123456";
        data.startedAt = 1710000000000L;
        data.platformLink.state = LinkStatus.OPEN;
        data.platformLink.remote = "qiniao.us.ci";
        data.peerLink.state = LinkStatus.OPEN;
        data.peerLink.remote = "172.20.0.1";
        data.peerLink.target = "0.0.0.0:8780";
        data.fromPeerFrames = 3;
        data.toPeerFrames = 5;
        data.dropped = 1;
        data.errors = 2;
        return data;
    }

    @Test
    public void forwardReportCarriesModeTargetPeer() {
        String json = ReportPayload.build(forwardData());
        assertTrue(json.contains("\"mode\":\"forward\""));
        assertTrue(json.contains("\"target\":\"0.0.0.0:8780\""));
        assertTrue(json.contains("\"peer\":{\"remote\":\"172.20.0.1\",\"self_id\":\"123456\"}"));
        assertTrue(json.contains("\"version\":\"1.1.0\""));
        assertTrue(json.contains("\"started_at\":1710000000000"));
        assertTrue(json.contains("\"from_peer_frames\":3"));
        assertTrue(json.contains("\"to_peer_frames\":5"));
        assertTrue(json.contains("\"dropped\":1"));
        assertTrue(json.contains("\"errors\":2"));
        // links.astrbot 保留为对端腿兼容字段
        assertTrue(json.contains("\"astrbot\":"));
        assertTrue(json.contains("\"target\":\"0.0.0.0:8780\""));
    }

    @Test
    public void reverseReportHasNullPeer() {
        ReportPayload.Data data = forwardData();
        data.mode = BridgeMode.REVERSE;
        data.target = "ws://127.0.0.1:8780/ws";
        data.peerRemote = null;
        data.peerSelfId = null;
        String json = ReportPayload.build(data);
        assertTrue(json.contains("\"mode\":\"reverse\""));
        assertTrue(json.contains("\"peer\":null"));
        assertTrue(json.contains("\"target\":\"ws://127.0.0.1:8780/ws\""));
    }

    @Test
    public void unknownModeIsReportedAsReverse() {
        ReportPayload.Data data = forwardData();
        data.mode = "proxy";
        String json = ReportPayload.build(data);
        assertTrue(json.contains("\"mode\":\"reverse\""));
        assertFalse(json.contains("\"mode\":\"proxy\""));
    }

    @Test
    public void logsAreLimitedToFortyAndTruncated() {
        ReportPayload.Data data = forwardData();
        List<LogEntry> logs = new ArrayList<>();
        for (int i = 0; i < 60; i++) {
            StringBuilder msg = new StringBuilder();
            for (int j = 0; j < 300; j++) {
                msg.append('字');
            }
            logs.add(new LogEntry(1000L + i, "info", msg.toString()));
        }
        data.logs = logs;
        String json = ReportPayload.build(data);
        int entries = 0;
        int from = 0;
        while ((from = json.indexOf("\"msg\":", from)) >= 0) {
            entries++;
            from += 6;
        }
        assertEquals(ReportPayload.MAX_LOGS, entries);
        // 每条 msg 都被截断到 200 字（199 + 省略号）
        int firstMsg = json.indexOf("\"msg\":\"");
        int firstEnd = json.indexOf('"', firstMsg + 7);
        String first = json.substring(firstMsg + 7, firstEnd);
        assertEquals(ReportPayload.MAX_LOG_CHARS, first.length());
        assertTrue(first.endsWith("…"));
    }

    @Test
    public void escapesQuotesAndControlCharacters() {
        ReportPayload.Data data = forwardData();
        List<LogEntry> logs = new ArrayList<>();
        logs.add(new LogEntry(1L, "warn", "say \"hi\"\nline2\tend"));
        data.logs = logs;
        String json = ReportPayload.build(data);
        assertTrue(json.contains("say \\\"hi\\\"\\nline2\\tend"));
        assertFalse(json.contains("say \"hi\""));
    }

    @Test
    public void nullLogsAndMissingFieldsRemainValidJsonShape() {
        ReportPayload.Data data = forwardData();
        data.logs = null;
        data.deviceName = null;
        String json = ReportPayload.build(data);
        assertTrue(json.contains("\"logs\":[]"));
        assertTrue(json.contains("\"device_name\":\"\""));
        assertTrue(json.startsWith("{"));
        assertTrue(json.endsWith("}"));
    }
}