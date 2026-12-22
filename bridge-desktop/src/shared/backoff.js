'use strict';

/**
 * 重连退避：1s 起步、指数增长、30s 封顶，±20% 抖动。
 * 纯函数，rng 可注入以便测试。
 */

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30000;
const JITTER_RATIO = 0.2;

/**
 * @param {number} attempt 第几次重连（0 表示首次重连）
 * @param {{base?:number, max?:number, jitter?:number, rng?:() => number, min?:number}} [options]
 * @returns {number} 毫秒，整数
 */
function computeBackoff(attempt, options = {}) {
  const base = Number.isFinite(options.base) && options.base > 0 ? options.base : BASE_DELAY_MS;
  const max = Number.isFinite(options.max) && options.max > 0 ? options.max : MAX_DELAY_MS;
  const jitter = Number.isFinite(options.jitter) && options.jitter >= 0 ? options.jitter : JITTER_RATIO;
  const min = Number.isFinite(options.min) && options.min > 0 ? options.min : 0;
  const rng = typeof options.rng === 'function' ? options.rng : Math.random;

  const index = Math.max(0, Math.trunc(Number(attempt) || 0));
  const raw = Math.min(max, base * (2 ** index));
  const factor = 1 + (rng() * 2 - 1) * jitter;
  const jittered = raw * factor;
  const bounded = Math.min(max, Math.max(min, jittered));
  return Math.round(bounded);
}

module.exports = {
  BASE_DELAY_MS,
  MAX_DELAY_MS,
  JITTER_RATIO,
  computeBackoff,
};