'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('qiniaoError', {
  retry: () => ipcRenderer.send('main:retry'),
  quit: () => ipcRenderer.send('main:quit'),
});