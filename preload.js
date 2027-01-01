const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  analyze: (url) => ipcRenderer.invoke('analyze', url),
  download: (opts) => ipcRenderer.invoke('download', opts),
  cancelDownload: () => ipcRenderer.send('cancel-download'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  openFolder: (folderPath) => ipcRenderer.invoke('open-folder', folderPath),
  getCategories: () => ipcRenderer.invoke('get-categories'),
  saveCategory: (category) => ipcRenderer.invoke('save-category', category),
  deleteCategory: (id) => ipcRenderer.invoke('delete-category', id),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  listOllamaModels: () => ipcRenderer.invoke('list-ollama-models'),
  cleanDescription: (payload) => ipcRenderer.invoke('clean-description', payload),
  findCrossReference: (info) => ipcRenderer.invoke('find-cross-reference', info),
  extractVideoMetadata: (payload) => ipcRenderer.invoke('extract-video-metadata', payload),
  cancelCrossReference: () => ipcRenderer.send('cancel-cross-reference'),
  getDockerStatus: () => ipcRenderer.invoke('get-docker-status'),
  servicesStatus: () => ipcRenderer.invoke('services-status'),
  servicesSetFeature: (opts) => ipcRenderer.invoke('services-set-feature', opts),
  servicesRun: (opts) => ipcRenderer.invoke('services-run', opts),
  servicesCancel: () => ipcRenderer.send('services-cancel'),
  onServicesProgress: (callback) => ipcRenderer.on('services-progress', (_event, data) => callback(data)),
  onDockerStatus: (callback) => ipcRenderer.on('docker-status', (_event, data) => callback(data)),
  optimizeHasGpu: () => ipcRenderer.invoke('optimize-has-gpu'),
  optimizeScan: (opts) => ipcRenderer.invoke('optimize-scan', opts),
  optimizeStart: (opts) => ipcRenderer.invoke('optimize-start', opts),
  optimizeCancel: () => ipcRenderer.send('optimize-cancel'),
  onOptimizeProgress: (callback) => ipcRenderer.on('optimize-progress', (_event, data) => callback(data)),
  onProgress: (callback) => {
    ipcRenderer.on('download-progress', (_event, data) => callback(data));
  },
});
