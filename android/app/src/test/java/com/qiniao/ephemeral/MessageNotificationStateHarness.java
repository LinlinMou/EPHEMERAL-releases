package com.qiniao.ephemeral;

import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Map;

/**
 * JVM 验收（不依赖 Android）：通知未读数 / 活跃会话 / 角标载体的状态规则。
 *
 * 用法：
 *   javac -encoding UTF-8 -d out \
 *     app/src/main/java/com/qiniao/ephemeral/MessageNotificationState.java \
 *     tools/jvm-harness/src/com/qiniao/ephemeral/MessageNotificationStateHarness.java
 *   java -cp out com.qiniao.ephemeral.MessageNotificationStateHarness
 *
 * 覆盖：
 *   1. 新消息只在 payload count 更大时抬升总数（标题可能滞后）；
 *   2. setUnread 以标题 / 服务端总数为准，可升可降，0 清空活跃会话；
 *   3. 同一会话更新时移到最新位置并替换内容；
 *   4. 划掉 / 点掉旧通知后 retainTags 能收敛，聚合 / 角标载体判定同步变化；
 *   5. 回前台 dismissActive / 回后台只保留总数、不丢未读；
 *   6. 登出 / 换号 clear 清零。
 */
public final class MessageNotificationStateHarness {

    public static void main(String[] args) {
        MessageNotificationState state = new MessageNotificationState();
        equal(0, state.unread(), "初始未读为 0");
        check(state.isEmpty(), "初始没有活跃会话");
        check(!state.shouldShowSummary(), "初始没有聚合通知");
        check(!state.shouldShowBadgeCarrier(), "初始没有角标载体");
        check(!state.remove("missing"), "移除不存在的会话返回 false");

        equal(2, state.record("qn:/chat/42", entry("Alice", "hi", "/chat/42"), 2), "首条消息记录未读 2");
        check(!state.isEmpty(), "有一条活跃会话");
        check(!state.shouldShowSummary(), "一条会话不显示聚合通知");
        check(!state.shouldShowBadgeCarrier(), "有会话通知时不需要角标载体");

        equal(5, state.record("qn:/chat/group/7", entry("测试群", "Bob: hello", "/chat/group/7"), 5),
                "第二条消息按更高的标题计数抬升到 5");
        check(state.activeCount() == 2, "两个活跃会话");
        check(state.shouldShowSummary(), "两个会话显示聚合通知");
        check(!state.shouldShowBadgeCarrier(), "仍有会话通知时不需要角标载体");

        List<Map.Entry<String, MessageNotificationState.Entry>> entries = state.entries();
        equal("qn:/chat/42", entries.get(0).getKey(), "聚合通知按首次活跃顺序列出");
        equal("Alice", entries.get(0).getValue().title, "保留会话标题");
        equal("hi", entries.get(0).getValue().body, "保留通知正文");
        equal("/chat/42", entries.get(0).getValue().path, "保留通知点击路径");
        equal("qn:/chat/group/7", entries.get(1).getKey(), "最新会话排在后面");

        equal(3, state.setUnread(3), "setUnread(3) 返回新的总数并覆盖旧的 5");
        equal(3, state.unread(), "标题总数是权威值，可以下调");
        equal(2, state.activeCount(), "下调总数不清掉活跃会话");
        equal(0, state.setUnread(-9), "setUnread 负数夹到 0");
        check(state.isEmpty(), "setUnread(0) 清空活跃会话");
        check(!state.shouldShowSummary(), "清零后没有聚合通知");
        check(!state.shouldShowBadgeCarrier(), "清零后没有角标载体");

        equal(1, state.record("qn:/chat/42", entry("Alice", "new", "/chat/42"), 1), "从 0 重新记录为 1");
        equal(4, state.record("qn:/chat/99", entry("Carol", "yo", "/chat/99"), 4), "payload count 更大时抬升");
        equal(4, state.record("qn:/chat/100", entry("Dave", "x", "/chat/100"), 0),
                "payload count 为 0 时保留已有总数");
        check(state.activeCount() == 3, "三条活跃会话");

        // 同一会话再来一条：仍只占一条通知，但顺序移到最新。
        state.record("qn:/chat/42", entry("Alice", "second", "/chat/42"), 0);
        entries = state.entries();
        equal(3, entries.size(), "同一会话不产生重复通知项");
        equal("qn:/chat/99", entries.get(0).getKey(), "旧会话被移到后面之前仍保持相对顺序");
        equal("qn:/chat/42", entries.get(2).getKey(), "更新过的会话排到最新");
        equal("second", entries.get(2).getValue().body, "同一会话替换为最新正文");

        // 用户划掉 / 点掉两条会话通知后，只保留系统里仍活跃的那一条。
        state.retainTags(new HashSet<>(Arrays.asList("qn:/chat/99")));
        check(state.activeCount() == 1, "retainTags 移除已消失的通知项");
        check(!state.shouldShowSummary(), "只剩一条时不再显示聚合通知");
        check(!state.shouldShowBadgeCarrier(), "仍有一条会话通知时不显示角标载体");

        state.retainTags(new HashSet<String>());
        check(state.isEmpty(), "所有会话通知消失后活跃列表为空");
        equal(4, state.unread(), "会话通知消失不改变未读总数");
        check(state.shouldShowBadgeCarrier(), "无会话通知且未读 > 0 时由角标载体承载");
        check(!state.shouldShowSummary(), "无会话通知时没有聚合通知");

        state.retainTags(null);
        check(state.shouldShowBadgeCarrier(), "系统查询失败（null）不清空状态");

        // 回前台：清会话通知但保留总数；再回后台时角标载体仍可重建。
        state.dismissActive();
        check(state.isEmpty(), "回前台清掉会话通知");
        equal(4, state.unread(), "回前台保留未读总数");
        check(state.shouldShowBadgeCarrier(), "切后台后仍可用总数重建角标载体");

        // 登出 / 换号：静态清理必须连总数一起清零。
        equal(7, state.setUnread(7), "设置新的未读总数");
        state.clear();
        equal(0, state.unread(), "clear 清零未读总数");
        check(state.isEmpty(), "clear 清空活跃会话");
        check(!state.shouldShowBadgeCarrier(), "clear 后没有角标载体");

        System.out.println("MessageNotificationStateHarness: " + assertions + "/" + assertions + " passed");
    }

    private static MessageNotificationState.Entry entry(String title, String body, String path) {
        return new MessageNotificationState.Entry(title, body, path, false, 1_700_000_000_000L);
    }

    private static int assertions;

    private static void check(boolean condition, String label) {
        assertions++;
        if (!condition) throw new AssertionError(label);
    }

    private static void equal(Object expected, Object actual, String label) {
        check(expected.equals(actual), label + " expected=" + expected + " actual=" + actual);
    }

    private MessageNotificationStateHarness() { }
}
