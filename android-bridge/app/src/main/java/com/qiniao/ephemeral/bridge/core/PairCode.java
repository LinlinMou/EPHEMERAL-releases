package com.qiniao.ephemeral.bridge.core;

/**
 * 配对码：12 位 Crockford Base32（去掉 I/L/O/U），页面展示为 XXXX-XXXX-XXXX。
 *
 * 契约 §2.1：客户端接受带/不带连字符；Crockford 解码时 O→0、I/L→1（编码端不会产出这三个字母）。
 */
public final class PairCode {
    /** Crockford Base32 字符表（无 I/L/O/U） */
    public static final String ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    public static final int LENGTH = 12;
    public static final int GROUP = 4;

    private PairCode() {
    }

    /** 归一化：去连字符/空格/其它字符，转大写，Crockford 易混淆字符纠正。 */
    public static String clean(String raw) {
        if (raw == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder(raw.length());
        for (int i = 0; i < raw.length(); i++) {
            char c = Character.toUpperCase(raw.charAt(i));
            if (c >= '0' && c <= '9') {
                sb.append(c);
            } else if (c >= 'A' && c <= 'Z') {
                // Crockford 解码规则：I/L 视作 1，O 视作 0；U 不在字符表内，保留后由 isValid 拒绝
                if (c == 'O') {
                    sb.append('0');
                } else if (c == 'I' || c == 'L') {
                    sb.append('1');
                } else {
                    sb.append(c);
                }
            }
        }
        return sb.toString();
    }

    /** 12 位全部落在字符表内才算合法。 */
    public static boolean isValid(String cleaned) {
        if (cleaned == null || cleaned.length() != LENGTH) {
            return false;
        }
        for (int i = 0; i < cleaned.length(); i++) {
            if (ALPHABET.indexOf(cleaned.charAt(i)) < 0) {
                return false;
            }
        }
        return true;
    }

    /** 展示分组：每 4 位一个连字符；不足 12 位也按当前长度分组（输入过程中用）。 */
    public static String group(String cleaned) {
        if (cleaned == null || cleaned.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder(cleaned.length() + 3);
        for (int i = 0; i < cleaned.length(); i++) {
            if (i > 0 && i % GROUP == 0) {
                sb.append('-');
            }
            sb.append(cleaned.charAt(i));
        }
        return sb.toString();
    }
}