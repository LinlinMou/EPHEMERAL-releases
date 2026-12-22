'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('qiniaoSplash', {
  onProgress: (callback) => {
    ipcRenderer.on('splash:progress', (_event, payload) => callback(payload));
  },
  onStatus: (callback) => {
    ipcRenderer.on('splash:status', (_event, payload) => callback(payload));
  },
  onError: (callback) => {
    ipcRenderer.on('splash:error', (_event, payload) => callback(payload));
  },
  onReset: (callback) => {
    ipcRenderer.on('splash:reset', () => callback());
  },
  ready: () => ipcRenderer.send('splash:ready'),
  retry: () => ipcRenderer.send('splash:retry'),
  quit: () => ipcRenderer.send('splash:quit'),
});