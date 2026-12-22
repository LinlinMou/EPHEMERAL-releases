'use strict';

const fs = require('node:fs/promises');
const fsConstants = require('node:fs').constants;
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_ACTION_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_FRAME_BYTES = 144 * 1024 * 1024;
const INVALID_FILE_HINT = '文件路径读取失败或内容在读取期间发生变化';
const LOCAL_PATH_HINT = '本地文件路径无法读取；请检查接入方提供的路径是否在本机存在且可读';
const MEDIA_TYPES = new Set(['image', 'record', 'video', 'file']);
const MEDIA_FIELDS = ['file', 'url', 'path', 'file_path', 'base64', 'src'];
const MESSAGE_ACTIONS = new Set([
  'send_msg', 'send_private_msg', 'send_group_msg',
  'send_private_forward_msg', 'send_group_forward_msg', 'send_forward_msg',
]);
const FILE_ACTIONS = new Set(['upload_group_file', 'send_online_file']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isApiMediaReference(text) {
  const match = /^\/api\/media\/([^/?#]+)(?:[?#].*)?$/i.exec(text);
  return Boolean(match && UUID_RE.test(match[1]));
}

function isAbsoluteLocalPath(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return false;
  if (/^file:\/\//i.test(text) || /^[a-zA-Z]:[\\/]/.test(text) || text.startsWith('\\\\')) return true;
  return path.isAbsolute(text) && !isApiMediaReference(text);
}

function isLocalFilePath(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return /^file:\/\//i.test(text)
    || /^[a-zA-Z]:[\\/]/.test(text)
    || text.startsWith('\\\\')
    || (text.startsWith('/') && !isApiMediaReference(text));
}

function localPathOf(value, root = process.cwd()) {
  const text = String(value).trim();
  if (/^file:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (url.protocol !== 'file:' || (url.hostname && url.hostname.toLowerCase() !== 'localhost')) return null;
      return fileURLToPath(url);
    } catch (_) {
      return null;
    }
  }
  if (path.isAbsolute(text) || /^[a-zA-Z]:[\\/]/.test(text) || text.startsWith('\\\\')) return text;
  if (!text || /^[a-z][a-z0-9+.-]*:/i.test(text) || /^\/api\/media\//i.test(text)) return null;
  return path.resolve(root || process.cwd(), text);
}

function sourceKind(value, field) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (/^media:/i.test(text) || isApiMediaReference(text) || UUID_RE.test(text)) return 'reference';
  if (/^base64:\/\//i.test(text) || /^data:/i.test(text)) return 'inline';
  if (/^https?:\/\//i.test(text)) return 'remote';
  if (isAbsoluteLocalPath(text)) return 'path';
  if (field === 'base64' || /^[a-z][a-z0-9+.-]*:/i.test(text)) return null;
  return 'path';
}

/** Mirrors server media ingest priority: reference, inline bytes, URL, then a local path. */
function effectiveMediaSource(data) {
  const candidates = MEDIA_FIELDS
    .map((field) => ({ field, value: data[field], kind: sourceKind(data[field], field) }))
    .filter((item) => item.kind);
  for (const kind of ['reference', 'inline', 'remote', 'path']) {
    const found = candidates.find((item) => item.kind === kind);
    if (found) return found;
  }
  return null;
}

function stripShadowPaths(data, selectedField) {
  let changed = false;
  for (const field of MEDIA_FIELDS) {
    if (field !== selectedField && sourceKind(data[field], field) === 'path') {
      delete data[field];
      changed = true;
    }
  }
  return changed;
}


function invalidResult(echo, message) {
  return { status: 'failed', retcode: 100, data: null, message, ...(echo !== undefined ? { echo } : {}) };
}

function isActionRequest(frame) {
  return frame && typeof frame === 'object' && !Array.isArray(frame)
    && typeof frame.action === 'string'
    && frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params);
}

function segmentFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const type = typeof value.type === 'string' ? value.type.toLowerCase() : '';
  const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data) ? value.data : null;
  return MEDIA_TYPES.has(type) && data ? { type, data } : null;
}

function decodeCq(value) {
  return value.replace(/&#91;|&#93;|&#44;|&amp;/g, (token) => ({ '&#91;': '[', '&#93;': ']', '&#44;': ',', '&amp;': '&' })[token]);
}

async function replaceAsync(text, regex, replacer) {
  const matches = [...text.matchAll(regex)];
  if (!matches.length) return text;
  let cursor = 0;
  let result = '';
  for (const match of matches) {
    result += text.slice(cursor, match.index);
    result += await replacer(...match);
    cursor = match.index + match[0].length;
  }
  return result + text.slice(cursor);
}

async function resolveLocalFile(value, maxBytes = MAX_FILE_BYTES) {
  const candidate = localPathOf(value);
  if (!candidate || !path.isAbsolute(candidate)) return { error: LOCAL_PATH_HINT };
  let handle;
  try {
    const real = await fs.realpath(candidate);
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0);
    handle = await fs.open(real, flags);
    const info = await handle.stat();
    if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !info.isFile() || info.size <= 0 || info.size > maxBytes) {
      return { error: 'file exceeds the 100 MiB action limit or is not a regular file' };
    }
    const fdPath = process.platform === 'win32' ? null : `/proc/self/fd/${handle.fd}`;
    const openedPath = fdPath ? await fs.realpath(fdPath).catch(() => null) : null;
    const finalPath = openedPath || await fs.realpath(real);
    const current = await fs.stat(real);
    if (current.dev !== info.dev || current.ino !== info.ino) return { error: INVALID_FILE_HINT };
    const bytes = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset !== bytes.length) return { error: INVALID_FILE_HINT };
    const afterRead = await handle.stat();
    if (!afterRead.isFile() || afterRead.size !== info.size) return { error: INVALID_FILE_HINT };
    const extra = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(extra, 0, 1, offset);
    if (bytesRead !== 0) return { error: INVALID_FILE_HINT };
    return { path: finalPath, bytes };
  } catch (_) {
    return { error: INVALID_FILE_HINT };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function sourceFieldsToInline(data, encoded, filename) {
  for (const field of MEDIA_FIELDS) delete data[field];
  data.file = encoded;
  if (!data.name && !data.file_name && !data.filename && filename) data.name = filename;
}

async function transformSegment(segment, budget) {
  const source = effectiveMediaSource(segment.data);
  if (!source) return { changed: false };
  if (source.kind !== 'path') return { changed: source.kind === 'reference' || source.kind === 'inline' || source.kind === 'remote'
    ? stripShadowPaths(segment.data, source.field)
    : false };
  const result = await resolveLocalFile(source.value, Math.min(MAX_FILE_BYTES, MAX_ACTION_MEDIA_BYTES - budget.bytes));
  if (result.error) return result;
  budget.bytes += result.bytes.length;
  sourceFieldsToInline(segment.data, `base64://${result.bytes.toString('base64')}`, path.basename(result.path));
  return { changed: true };
}

async function transformCqMessage(message, budget) {
  const pattern = /\[CQ:(image|record|video|file),([^\]]*)\]/gi;
  let changed = false;
  let error = null;
  const text = await replaceAsync(message, pattern, async (_whole, type, rawFields) => {
    const fields = rawFields.split(',');
    const data = {};
    const entries = [];
    for (let index = 0; index < fields.length; index += 1) {
      const equals = fields[index].indexOf('=');
      if (equals < 1) continue;
      const field = fields[index].slice(0, equals).trim().toLowerCase();
      const value = decodeCq(fields[index].slice(equals + 1));
      data[field] = value;
      entries.push({ index, field, value });
    }
    const source = effectiveMediaSource(data);
    if (!source) return `[CQ:${type},${rawFields}]`;
    if (source.kind !== 'path') {
      const kept = entries.filter((entry) => !MEDIA_FIELDS.includes(entry.field) || entry.field === source.field || sourceKind(entry.value, entry.field) !== 'path');
      if (kept.length === entries.length) return `[CQ:${type},${rawFields}]`;
      changed = true;
      return `[CQ:${type},${kept.map((entry) => fields[entry.index]).join(',')}]`;
    }
    const result = await resolveLocalFile(source.value, Math.min(MAX_FILE_BYTES, MAX_ACTION_MEDIA_BYTES - budget.bytes));
    if (result.error) {
      error = result.error;
      return `[CQ:${type},${rawFields}]`;
    }
    budget.bytes += result.bytes.length;
    const safe = `base64://${result.bytes.toString('base64')}`;
    const kept = entries.filter((entry) => !MEDIA_FIELDS.includes(entry.field)).map((entry) => fields[entry.index]);
    kept.unshift(`file=${safe}`);
    if (!entries.some((entry) => ['name', 'file_name', 'filename'].includes(entry.field))) {
      kept.push(`name=${path.basename(result.path).replace(/([&,\\[\\]])/g, (character) => ({ '&': '&amp;', ',': '&#44;', '[': '&#91;', ']': '&#93;' })[character])}`);
    }
    changed = true;
    return `[CQ:${type},${kept.join(',')}]`;
  });
  return { text, changed, error };
}

async function transformValue(value, budget, parseString = false) {
  if (typeof value === 'string') return parseString ? transformCqMessage(value, budget) : { changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) {
      const result = await transformValue(item, budget, false);
      if (result.error) return result;
      changed ||= result.changed;
    }
    return { changed };
  }
  if (!value || typeof value !== 'object') return { changed: false };
  if (value.type === 'node' && value.data && typeof value.data === 'object') {
    const result = await transformValue(value.data.content, budget, true);
    if (result.error) return result;
    if (typeof value.data.content === 'string' && result.changed) value.data.content = result.text;
    return { changed: result.changed };
  }
  const segment = segmentFrom(value);
  if (segment) return transformSegment(segment, budget);
  return { changed: false };
}

function basenameFromPath(value) {
  const candidate = localPathOf(value, null);
  return candidate ? path.basename(candidate.replace(/\\/g, path.sep)) : '';
}

function uploadActionToMessage(frame, upload, encoded) {
  const params = frame.params;
  const group = frame.action === 'upload_group_file'
    || params.group_id !== undefined && params.group_id !== null;
  const target = group ? params.group_id : params.user_id;
  if (target === undefined || target === null || String(target).trim() === '') {
    return { error: invalidResult(frame.echo, group ? 'group_id is required' : 'user_id is required') };
  }
  const name = params.name || params.file_name || basenameFromPath(upload.value) || 'file';
  frame.action = group ? 'send_group_msg' : 'send_private_msg';
  frame.params = group
    ? { group_id: target, message: [{ type: 'file', data: { file: encoded, name: String(name) } }] }
    : { user_id: target, message: [{ type: 'file', data: { file: encoded, name: String(name) } }] };
  return { changed: true };
}

async function transformActionFrame(text) {
  let frame;
  try {
    frame = JSON.parse(text);
  } catch (_) {
    return { text, changed: false };
  }
  if (!isActionRequest(frame)) return { text, changed: false };
  const params = frame.params;
  const upload = FILE_ACTIONS.has(frame.action)
    ? effectiveMediaSource(Object.fromEntries(MEDIA_FIELDS.map((field) => [field, params[field]])))
    : null;
  const uploadNeedsConversion = Boolean(upload && upload.kind === 'path');
  const budget = { bytes: 0 };
  const isMessageAction = MESSAGE_ACTIONS.has(frame.action);
  const forwardValue = params.messages !== undefined ? params.messages : params.message;
  let changed = false;
  if (isMessageAction) {
    if (frame.action.includes('forward')) {
      const result = await transformValue(forwardValue, budget, true);
      if (result.error) return { error: invalidResult(frame.echo, result.error) };
      changed ||= result.changed;
    } else {
      const result = await transformValue(params.message, budget, params.auto_escape !== true);
      if (result.error) return { error: invalidResult(frame.echo, result.error) };
      changed ||= result.changed;
      if (typeof params.message === 'string' && result.changed) params.message = result.text;
    }
  }
  if (upload) {
    let encoded = upload.value;
    if (uploadNeedsConversion) {
      const result = await resolveLocalFile(upload.value, Math.min(MAX_FILE_BYTES, MAX_ACTION_MEDIA_BYTES - budget.bytes));
      if (result.error) return { error: invalidResult(frame.echo, result.error) };
      budget.bytes += result.bytes.length;
      encoded = `base64://${result.bytes.toString('base64')}`;
    }
    if (budget.bytes > MAX_ACTION_MEDIA_BYTES) return { error: invalidResult(frame.echo, 'converted media exceeds the 100 MiB action limit') };
    const mapped = uploadActionToMessage(frame, upload, encoded);
    if (mapped.error) return mapped;
    changed = true;
  }
  const transformed = JSON.stringify(frame);
  if (Buffer.byteLength(transformed, 'utf8') > MAX_FRAME_BYTES) {
    return { error: invalidResult(frame.echo, 'converted file is too large for one bridge frame') };
  }
  return { text: transformed, changed };
}

module.exports = {
  INVALID_FILE_HINT,
  LOCAL_PATH_HINT,
  MAX_FILE_BYTES,
  MAX_FRAME_BYTES,
  isLocalFilePath,
  localPathOf,
  resolveLocalFile,
  transformActionFrame,
};
