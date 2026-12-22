'use strict';

const net = require('node:net');

/**
 * 候选节点表的解析与轮转。
 *
 * 复用 Android release/android/.../CfNodes.java 的格式与轮转规则：
 *   - # 开头为注释；
 *   - 每行可放一个或多个 IP，逗号/分号/空白分隔；
 *   - 只接受合法 IP 字面量（不会触发 DNS）。
 */
function parse(text) {
  if (!text) return [];
  const seen = new Set();
  const result = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.split('#', 1)[0].trim();
    if (!line) continue;
    for (const token of line.split(/[,;\s]+/)) {
      const ip = token.trim();
      if (!ip || seen.has(ip)) continue;
      if (net.isIP(ip) === 0) continue;
      seen.add(ip);
      result.push(ip);
    }
  }
  return result;
}

function rotate(all, offset, limit) {
  if (!Array.isArray(all) || all.length === 0) return [];
  const size = all.length;
  let start = Math.trunc(offset) % size;
  if (start < 0) start += size;
  const count = Math.min(limit > 0 ? limit : size, size);
  const result = [];
  for (let i = 0; i < count; i += 1) result.push(all[(start + i) % size]);
  return result;
}

function describe(nodes) {
  let v4 = 0;
  let v6 = 0;
  for (const node of nodes) {
    if (node.includes(':')) v6 += 1;
    else v4 += 1;
  }
  return `${nodes.length} nodes (v4=${v4}, v6=${v6})`;
}

module.exports = {
  parse,
  rotate,
  describe,
};