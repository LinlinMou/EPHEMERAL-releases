package com.qiniao.ephemeral.bridge.core;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class PairCodeTest {

    @Test
    public void cleanAcceptsHyphenatedAndLowercase() {
        assertEquals("ABCDEFGHJKMN", PairCode.clean("abcd-efgh-jkmn"));
        assertEquals("ABCDEFGHJKMN", PairCode.clean(" ABCD EFGH JKMN "));
        assertEquals("ABCDEFGHJKMN", PairCode.clean("ABCD-EFGH-JKMN"));
    }

    @Test
    public void cleanAppliesCrockfordConfusions() {
        // O→0、I→1、L→1（Crockford 解码规则）
        assertEquals("012345678901", PairCode.clean("O123456789OI"));
        assertEquals("1", PairCode.clean("l"));
    }

    @Test
    public void isValidRequiresTwelveCharsFromAlphabet() {
        assertTrue(PairCode.isValid("ABCDEFGHJKMN"));
        assertTrue(PairCode.isValid("0123456789AB"));
        assertFalse("too short", PairCode.isValid("ABCDEFGHJKM"));
        assertFalse("too long", PairCode.isValid("ABCDEFGHJKMN2"));
        // U 不在 Crockford 字符表里
        assertFalse("U not allowed", PairCode.isValid("ABCDEFGHJKMU"));
        assertFalse("empty", PairCode.isValid(""));
        assertFalse("null", PairCode.isValid(null));
    }

    @Test
    public void groupUsesBlocksOfFour() {
        assertEquals("ABCD-EFGH-JKMN", PairCode.group("ABCDEFGHJKMN"));
        assertEquals("ABCD", PairCode.group("ABCD"));
        assertEquals("ABCD-EF", PairCode.group("ABCDEF"));
        assertEquals("", PairCode.group(""));
        assertEquals("", PairCode.group(null));
    }

    @Test
    public void groupIsIdempotentAfterClean() {
        String cleaned = PairCode.clean("abcd efgh jkmn");
        assertEquals("ABCD-EFGH-JKMN", PairCode.group(cleaned));
        assertEquals(cleaned, PairCode.clean(PairCode.group(cleaned)));
    }
}