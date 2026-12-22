'use strict';

/**
 * 单条链路的状态机（纯函数）。
 *
 * 状态：
 *   idle       未启动 / 已停止（用户停止或未配对）
 *   connecting 正在建连
 *   open       已连接
 *   retrying   已断开，等待退避计时后重连
 *   blocked    被平台 4410 替换，不再自动重连（UI 提示）
 *   revoked    平台 4401 鉴权失败，清 token 回配对页
 *   closed     已关闭且不再重连（当前实现仅 stop() 使用，等价 idle）
 *
 * 事件：
 *   start       用户/上层要求开始连接
 *   open        握手成功
 *   close       { code } 连接关闭
 *   error       建连失败
 *   retry-timer 退避计时结束，发起下一次连接
 *   stop        停止
 */

const STATES = Object.freeze({
  IDLE: 'idle',
  CONNECTING: 'connecting',
  LISTENING: 'listening',
  OPEN: 'open',
  RETRYING: 'retrying',
  BLOCKED: 'blocked',
  REVOKED: 'revoked',
  CLOSED: 'closed',
});

const CLOSE_CODES = Object.freeze({
  AUTH_FAILED: 4401,
  TAKEN_OVER: 4406,
  CAPACITY: 4407,
  HEARTBEAT: 4408,
  ALREADY_OPEN: 4409,
  REPLACED: 4410,
});

/** 平台 4410：连接被替换 → 不重连，UI 提示。 */
function isReplaced(code) {
  return Number(code) === CLOSE_CODES.REPLACED;
}

/** 平台 4401：鉴权失败 / token 被撤销 → 清 token 回配对页。 */
function isAuthFailed(code) {
  return Number(code) === CLOSE_CODES.AUTH_FAILED;
}

function isReconnectBlocked(state) {
  return state === STATES.BLOCKED || state === STATES.REVOKED;
}

/**
 * @param {string} state 当前状态
 * @param {{type:string, code?:number}} event
 * @returns {string} 新状态（不合法事件返回原状态）
 */
function reduceState(state, event) {
  const type = event && event.type;
  const current = state || STATES.IDLE;

  if (type === 'stop') return STATES.IDLE;
  if (type === 'start') {
    // 已停止 / 未连接 / 需人工重连时才响应 start；OPEN/CONNECTING 幂等忽略
    if (current === STATES.OPEN || current === STATES.CONNECTING) return current;
    return STATES.CONNECTING;
  }
  if (type === 'open') {
    // 只有发起过连接才接受 open
    if (current === STATES.CONNECTING || current === STATES.RETRYING) return STATES.OPEN;
    return current;
  }
  if (type === 'error') {
    if (current === STATES.IDLE || current === STATES.BLOCKED || current === STATES.REVOKED) {
      return current;
    }
    return STATES.RETRYING;
  }
  if (type === 'close') {
    if (current === STATES.IDLE) return current;
    const code = event && event.code;
    if (isReplaced(code)) return STATES.BLOCKED;
    if (isAuthFailed(code)) return STATES.REVOKED;
    if (current === STATES.BLOCKED || current === STATES.REVOKED) return current;
    return STATES.RETRYING;
  }
  if (type === 'retry-timer') {
    if (current === STATES.RETRYING) return STATES.CONNECTING;
    return current;
  }
  return current;
}

const STATE_LABELS = {
  idle: '未连接',
  connecting: '连接中',
  listening: '监听中',
  open: '已连接',
  retrying: '重连中',
  blocked: '已停止',
  revoked: '已失效',
  closed: '已断开',
};

function describeState(state) {
  return STATE_LABELS[state] || '未知';
}

module.exports = {
  STATES,
  CLOSE_CODES,
  isReplaced,
  isAuthFailed,
  isReconnectBlocked,
  reduceState,
  describeState,
};