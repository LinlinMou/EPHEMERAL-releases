'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const protocol = require('../shared/protocol');

function subscribe(channel) {
  return (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('qiniao', {
  getState: () => ipcRenderer.invoke('bridge:get-state'),
  pair: (code, base, options) => ipcRenderer.invoke('bridge:pair', {
    code,
    base,
    ...(options && typeof options === 'object' ? options : {}),
  }),
  unpair: () => ipcRenderer.invoke('bridge:unpair'),
  reconnect: () => ipcRenderer.invoke('bridge:reconnect'),
  applyConfig: (config) => ipcRenderer.invoke('bridge:apply-config', config),
  applyManual: (config) => ipcRenderer.invoke(
    'bridge:apply-manual',
    config && typeof config === 'object' ? config : {},
  ),
  clearManual: () => ipcRenderer.invoke('bridge:clear-manual'),
  setAccelEnabled: (enabled) => ipcRenderer.invoke('bridge:set-accel-enabled', enabled === true),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('bridge:set-auto-launch', enabled === true),
  setCloseBehavior: (behavior) => ipcRenderer.invoke('bridge:set-close-behavior', behavior),
  openDataDir: () => ipcRenderer.invoke('bridge:open-data-dir'),
  uninstall: () => ipcRenderer.invoke('bridge:uninstall'),
  setAstrbotUrl: (url) => ipcRenderer.invoke('bridge:set-astrbot-url', url),
  readClipboard: () => ipcRenderer.invoke('bridge:read-clipboard'),
  copyLogs: () => ipcRenderer.invoke('bridge:copy-logs'),
  requestClose: () => ipcRenderer.invoke('bridge:request-close'),
  hide: () => ipcRenderer.invoke('bridge:hide'),
  minimize: () => ipcRenderer.invoke('bridge:minimize'),
  quit: () => ipcRenderer.invoke('bridge:quit'),
  openExternal: (url) => ipcRenderer.invoke('bridge:open-external', url),
  normalizeCode: (value) => protocol.normalizeCode(value),
  formatCode: (value) => protocol.formatCode(value),
  isValidCode: (value) => protocol.isValidCode(value),
  normalizeMode: (value) => protocol.normalizeMode(value),
  onState: subscribe('bridge:state'),
  onLog: subscribe('bridge:log'),
});