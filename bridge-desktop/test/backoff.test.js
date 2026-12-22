'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { computeBackoff, BASE_DELAY_MS, MAX_DELAY_MS } = require('../src/shared/backoff');

test('computeBackoff：指数增长 1s → 30s', () => {
  const fixed = () => 0.5; // 抖动因子 = 1.0
  assert.equal(computeBackoff(0, { rng: fixed }), 1000);
  assert.equal(computeBackoff(1, { rng: fixed }), 2000);
  assert.equal(computeBackoff(2, { rng: fixed }), 4000);
  assert.equal(computeBackoff(3, { rng: fixed }), 8000);
  assert.equal(computeBackoff(4, { rng: fixed }), 16000);
  assert.equal(computeBackoff(5, { rng: fixed }), 30000);
  assert.equal(computeBackoff(20, { rng: fixed }), 30000);
});

test('computeBackoff：±20% 抖动', () => {
  assert.equal(computeBackoff(0, { rng: () => 0 }), Math.round(BASE_DELAY_MS * 0.8));
  assert.equal(computeBackoff(0, { rng: () => 0.5 }), BASE_DELAY_MS);
  assert.equal(computeBackoff(0, { rng: () => 1 }), Math.round(BASE_DELAY_MS * 1.2));
  assert.equal(computeBackoff(1, { rng: () => 0 }), Math.round(2000 * 0.8));
  assert.equal(computeBackoff(1, { rng: () => 0.999999 }), Math.round(2000 * 1.1999998));
  // 封顶后仍不超过 max
  assert.equal(computeBackoff(10, { rng: () => 1 }), MAX_DELAY_MS);
});

test('computeBackoff：结果永远落在 [0.8x, 30s] 内', () => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    for (const rng of [() => 0, () => 0.25, () => 0.5, () => 0.75, () => 0.999999]) {
      const value = computeBackoff(attempt, { rng });
      assert.ok(value > 0, 'delay > 0');
      assert.ok(value <= MAX_DELAY_MS, `delay ${value} <= max`);
      if (attempt === 0) {
        assert.ok(value >= Math.round(BASE_DELAY_MS * 0.8));
        assert.ok(value <= Math.round(BASE_DELAY_MS * 1.2));
      }
    }
  }
});

test('computeBackoff：支持自定义 base / max / min', () => {
  assert.equal(computeBackoff(0, { base: 20, max: 100, jitter: 0 }), 20);
  assert.equal(computeBackoff(3, { base: 20, max: 100, jitter: 0 }), 100);
  assert.equal(computeBackoff(0, { base: 20, jitter: 0, min: 1000 }), 1000);
  assert.equal(computeBackoff(-3, { base: 20, jitter: 0 }), 20);
  assert.equal(computeBackoff('x', { base: 20, jitter: 0 }), 20);
});