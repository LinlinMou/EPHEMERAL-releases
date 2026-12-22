'use strict';

/**
 * 换节点策略（移植 Android NodePolicy.java）。
 *
 * 目标不是“每轮都追最快”，而是稳定：
 *   - 当前节点本轮可用，且新最优没有明显更快 → 不换；
 *   - 新最优同时快 25% 且绝对快 30ms → 换；
 *   - 当前节点本轮明确失败 → 立刻换；
 *   - 本轮无可用节点 → 保留缓存。
 */

function findRanked(outcome, ip) {
  if (!outcome || !Array.isArray(outcome.ranked)) return null;
  return outcome.ranked.find((node) => node.ip === ip) || null;
}

function decide(currentIp, outcome, policy) {
  if (!outcome || !outcome.best) {
    return { ip: currentIp, switched: false, reason: 'no-usable-node', newScore: -1 };
  }

  const best = outcome.best;
  if (!currentIp) {
    return { ip: best.ip, switched: true, reason: 'no-previous-node', newScore: Math.round(best.score) };
  }
  if (currentIp === best.ip) {
    return { ip: currentIp, switched: false, reason: 'already-best', newScore: Math.round(best.score) };
  }

  const current = findRanked(outcome, currentIp);
  if (!current) {
    if (Array.isArray(outcome.failedIps) && outcome.failedIps.includes(currentIp)) {
      return {
        ip: best.ip,
        switched: true,
        reason: 'current-unavailable',
        newScore: Math.round(best.score),
      };
    }
    return { ip: currentIp, switched: false, reason: 'current-unmeasured', newScore: -1 };
  }

  const bigRatio = best.score * policy.switchMinRatio <= current.score;
  const bigDelta = current.score - best.score >= policy.switchMinDeltaMs;
  if (bigRatio && bigDelta) {
    return {
      ip: best.ip,
      switched: true,
      reason: `faster(-${Math.round(current.score - best.score)}ms)`,
      newScore: Math.round(best.score),
    };
  }
  return {
    ip: currentIp,
    switched: false,
    reason: `keep(diff=${Math.round(current.score - best.score)}ms)`,
    newScore: Math.round(current.score),
  };
}

module.exports = {
  decide,
};