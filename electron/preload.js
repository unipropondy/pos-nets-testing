const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  isElectron: true,
  version: '3.1.2',
  getStationConfig: () => ipcRenderer.invoke('get-station-config'),
  saveStationConfig: (config) => ipcRenderer.invoke('save-station-config', config),
  testServerConnection: (host, port) => ipcRenderer.invoke('test-server-connection', host, port),
  getLocalNetworkIPs: () => ipcRenderer.invoke('get-local-ips'),
  closeSetupWindow: () => ipcRenderer.invoke('close-setup-window')
});

if (typeof window !== 'undefined') {
  window.addEventListener('error', (event) => {
    try {
      ipcRenderer.send('renderer-diagnostics', {
        type: 'uncaught-error',
        message: event.message || String(event.error || 'Unknown error'),
        filename: event.filename || '',
        lineno: event.lineno || 0,
        colno: event.colno || 0,
        stack: event.error && event.error.stack ? event.error.stack : ''
      });
    } catch {}
  });

  window.addEventListener('unhandledrejection', (event) => {
    try {
      const reason = event && event.reason;
      ipcRenderer.send('renderer-diagnostics', {
        type: 'unhandled-rejection',
        message: reason && reason.message ? reason.message : String(reason || 'Unhandled rejection'),
        stack: reason && reason.stack ? reason.stack : ''
      });
    } catch {}
  });
}

