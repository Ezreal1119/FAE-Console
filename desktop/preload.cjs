const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('faeDesktop', {
  openLocalFile(file) {
    const filePath = file ? webUtils.getPathForFile(file) : '';
    if (!filePath) return Promise.resolve({ ok: false, error: '无法获取该本地文件的路径。' });
    return ipcRenderer.invoke('open-local-file', filePath);
  }
});
