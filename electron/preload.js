const { contextBridge, ipcRenderer } = require('electron');

/**
 * Preload script: exposes a secure API to the renderer (React) via contextBridge.
 * The renderer can access these methods via `window.electronAPI`.
 */
contextBridge.exposeInMainWorld('electronAPI', {
  // ── App Info ──────────────────────────────────────
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  getDataDir: () => ipcRenderer.invoke('get-data-dir'),
  openDataDir: () => ipcRenderer.invoke('open-data-dir'),
  getBackendPort: () => ipcRenderer.invoke('get-backend-port'),

  // ── Boot Progress (splash screen) ─────────────────
  onBootProgress: (callback) => {
    ipcRenderer.on('boot-progress', (_event, data) => callback(data));
  },
  sendRendererReady: () => ipcRenderer.send('renderer-ready'),

  // ── Setup Progress (setup window) ─────────────────
  onSetupProgress: (callback) => {
    ipcRenderer.on('setup-progress', (_event, data) => callback(data));
  },

  onModelPullComplete: (callback) => {
    ipcRenderer.on('model-pull-complete', (_event, modelName) => callback(modelName));
  },

  // ── Setup Actions ─────────────────────────────────
  retrySetup: () => ipcRenderer.send('retry-setup'),
  skipSetup: () => ipcRenderer.send('skip-setup'),
  launchOllamaSetup: () => ipcRenderer.invoke('launch-ollama-setup'),

  // ── Ollama Status (for React app) ─────────────────
  getOllamaStatus: () => ipcRenderer.invoke('get-ollama-status'),

  // ── Diagnostics Actions (for diagnostics window) ──
  readStartupLogs: (tabName) => ipcRenderer.invoke('read-startup-logs', tabName),
  getDiagnostics: () => ipcRenderer.invoke('get-diagnostics'),
  openLogsFolder: () => ipcRenderer.invoke('open-logs-folder'),
  exitApp: () => ipcRenderer.invoke('exit-app'),
  retryStartup: () => ipcRenderer.invoke('retry-startup'),

  // ── Platform Info ─────────────────────────────────
  platform: process.platform,
  isElectron: true,
});
