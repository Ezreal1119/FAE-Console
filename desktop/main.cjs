const { app, BrowserWindow, dialog, ipcMain, Menu, net, session, shell } = require('electron');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const {
  MAX_PREVIEW_BYTES,
  cleanupStalePreviewDirs,
  isBlockedExtension,
  parseDispositionFilename,
  removeTreeBestEffortSync,
  resolvePreviewUrl,
  sanitizePreviewFilename
} = require('./preview-helpers.cjs');

const workspace = new URL('https://fae-work-console.patrick-shenzhen.cn/');
const desktopTheme = fs.readFileSync(path.join(__dirname, 'classic.css'), 'utf8');
const isMac = process.platform === 'darwin';
const previewRootDir = path.join(tmpdir(), 'fae-console-preview');
const previewRunDirName = `run-${process.pid}-${Date.now()}`;
const previewRunDir = path.join(previewRootDir, previewRunDirName);
const previewFileCache = new Map();
const inFlightPreviews = new Map();
let mainWindow;

function isWorkspace(url) {
  return URL.parse(url)?.origin === workspace.origin;
}

function previewErrorMessage(status) {
  if (status === 401) return '登录状态已失效，请重新登录。';
  if (status === 403) return '无权查看该文件。';
  if (status === 404) return '找不到该文件，可能已被删除。';
  if (status === 503) return '附件存储暂不可用，请稍后重试。';
  return '获取预览文件失败，请稍后重试。';
}

function headerValue(headers, name) {
  const value = headers?.[name];
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'string' ? value : '';
}

function downloadPreviewOnce({ resolved, senderSession, sessionKey, explicitCookie, requestedName, cacheKey }) {
  return new Promise(resolve => {
    let settled = false;
    let failed = false;
    let writer = null;
    let partPath = '';
    const request = net.request({
      method: 'GET',
      url: resolved.href,
      session: senderSession,
      origin: workspace.origin,
      credentials: explicitCookie ? 'omit' : 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      ...(explicitCookie && sessionKey ? { headers: { Cookie: 'fae_console_session=' + sessionKey } } : {})
    });

    const cleanupPart = () => {
      if (writer) {
        const current = writer;
        writer = null;
        current.destroy();
      }
      if (partPath) {
        const currentPath = partPath;
        partPath = '';
        try { fs.unlinkSync(currentPath); } catch {}
      }
    };

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!result.ok) {
        failed = true;
        cleanupPart();
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      failed = true;
      request.abort();
      finish({ ok: false, error: '获取文件超时，请检查网络或改用下载功能。' });
    }, 120_000);

    request.on('error', () => {
      finish({ ok: false, error: '无法连接服务器获取该文件，请稍后重试。' });
    });

    request.on('response', response => {
      const status = response.statusCode || 0;
      if (status < 200 || status >= 300) {
        const chunks = [];
        let errorBytes = 0;
        response.on('data', chunk => {
          if (errorBytes >= 16 * 1024) return;
          errorBytes += chunk.length;
          chunks.push(chunk);
        });
        response.on('end', () => {
          let detail = '';
          const contentType = headerValue(response.headers, 'content-type');
          if (contentType.includes('application/json') && chunks.length) {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              detail = typeof data?.message === 'string'
                ? data.message
                : (typeof data?.error === 'string' ? data.error : '');
            } catch {}
          }
          finish({ ok: false, status, error: detail || previewErrorMessage(status) });
        });
        response.on('error', () => finish({ ok: false, status, error: previewErrorMessage(status) }));
        response.on('aborted', () => finish({ ok: false, status, error: previewErrorMessage(status) }));
        return;
      }

      const contentLength = Number(headerValue(response.headers, 'content-length'));
      if (Number.isFinite(contentLength) && contentLength > MAX_PREVIEW_BYTES) {
        failed = true;
        request.abort();
        finish({ ok: false, error: '文件超过 100 MB 预览上限，请点击下载查看。' });
        return;
      }

      const serverName = parseDispositionFilename(headerValue(response.headers, 'content-disposition'));
      const fileName = sanitizePreviewFilename(serverName || requestedName, 'attachment');
      if (isBlockedExtension(fileName)) {
        failed = true;
        request.abort();
        finish({ ok: false, error: '出于安全限制，不支持直接预览可执行文件或脚本，请使用下载功能。' });
        return;
      }

      const itemDir = path.join(previewRunDir, cacheKey);
      const destPath = path.join(itemDir, fileName);
      partPath = path.join(itemDir, `.download-${randomUUID()}.part`);
      try {
        fs.mkdirSync(itemDir, { recursive: true, mode: 0o700 });
        writer = fs.createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
      } catch {
        failed = true;
        request.abort();
        finish({ ok: false, error: '无法准备本地预览缓存目录，请改用下载功能。' });
        return;
      }

      let written = 0;
      writer.on('error', () => {
        failed = true;
        request.abort();
        finish({ ok: false, error: '写入本地预览缓存失败，请改用下载功能。' });
      });

      writer.on('finish', () => {
        if (failed || settled) return;
        writer = null;
        try {
          try {
            fs.chmodSync(destPath, 0o666);
            fs.unlinkSync(destPath);
          } catch {}
          fs.renameSync(partPath, destPath);
          partPath = '';
          try { fs.chmodSync(destPath, 0o444); } catch {}
          finish({ ok: true, path: destPath });
        } catch {
          finish({ ok: false, error: '无法准备本地预览文件，请改用下载功能。' });
        }
      });

      response.on('data', chunk => {
        if (failed || settled || !writer) return;
        written += chunk.length;
        if (written > MAX_PREVIEW_BYTES) {
          failed = true;
          request.abort();
          finish({ ok: false, error: '文件超过 100 MB 预览上限，请点击下载查看。' });
          return;
        }
        writer.write(chunk);
      });

      response.on('aborted', () => {
        if (failed || settled) return;
        finish({ ok: false, error: '文件下载中断，请稍后重试。' });
      });

      response.on('error', () => {
        if (failed || settled) return;
        finish({ ok: false, error: '文件下载失败，请稍后重试。' });
      });

      response.on('end', () => {
        if (failed || settled || !writer) return;
        if (!written) {
          failed = true;
          finish({ ok: false, error: '文件内容为空，无法预览。' });
          return;
        }
        writer.end();
      });
    });

    request.end();
  });
}

async function fetchPreviewFile(senderSession, resolved, sessionKey, requestedName, cacheKey) {
  const first = await downloadPreviewOnce({
    resolved, senderSession, sessionKey, explicitCookie: false, requestedName, cacheKey
  });
  if (!first.ok && first.status === 401 && sessionKey) {
    return downloadPreviewOnce({
      resolved, senderSession, sessionKey, explicitCookie: true, requestedName, cacheKey
    });
  }
  return first;
}

ipcMain.handle('open-local-file', async (event, filePath) => {
  if (!isWorkspace(event.senderFrame?.url || event.sender.getURL())) {
    return { ok: false, error: '仅允许在工作台页面打开本地文件。' };
  }
  if (typeof filePath !== 'string' || !filePath.trim() || !path.isAbsolute(filePath)) {
    return { ok: false, error: '本地文件路径无效。' };
  }
  if (isBlockedExtension(filePath)) {
    return { ok: false, error: '出于安全限制，不支持直接运行可执行文件或脚本。' };
  }
  try {
    if (!fs.statSync(filePath).isFile()) return { ok: false, error: '找不到该本地文件。' };
  } catch {
    return { ok: false, error: '找不到该本地文件或无权限访问。' };
  }
  const openError = await shell.openPath(filePath);
  return openError ? { ok: false, error: openError } : { ok: true };
});

ipcMain.handle('preview-attachment', async (event, payload) => {
  if (!isWorkspace(event.senderFrame?.url || event.sender.getURL())) {
    return { ok: false, error: '仅允许在工作台页面预览附件。' };
  }
  const resolved = resolvePreviewUrl(payload?.url, workspace);
  if (!resolved) {
    return { ok: false, error: '附件地址无效。' };
  }
  const requestedName = typeof payload?.name === 'string' ? payload.name : '';
  if (requestedName && isBlockedExtension(sanitizePreviewFilename(requestedName, 'attachment'))) {
    return { ok: false, error: '出于安全限制，不支持直接预览可执行文件或脚本，请使用下载功能。' };
  }

  const senderSession = event.sender.session;
  const cookies = await senderSession.cookies.get({ url: workspace.origin, name: 'fae_console_session' }).catch(() => []);
  const sessionKey = cookies[0]?.value || '';
  const cacheKey = createHash('sha256').update(sessionKey + '\0' + resolved.pathname).digest('hex').slice(0, 24);

  const cachedPath = sessionKey ? previewFileCache.get(cacheKey) : null;
  if (cachedPath) {
    let exists = false;
    try {
      exists = fs.statSync(cachedPath).isFile();
    } catch {
      exists = false;
    }
    if (exists) {
      const openError = await shell.openPath(cachedPath);
      if (openError) {
        console.warn('打开预览文件失败：', openError);
        return { ok: false, error: '未找到可打开该文件的本机应用，请改用下载功能。' };
      }
      return { ok: true };
    }
    previewFileCache.delete(cacheKey);
  }

  let task = inFlightPreviews.get(cacheKey);
  if (!task) {
    task = fetchPreviewFile(senderSession, resolved, sessionKey, requestedName, cacheKey).finally(() => {
      inFlightPreviews.delete(cacheKey);
    });
    inFlightPreviews.set(cacheKey, task);
  }

  const result = await task;
  if (!result.ok) return { ok: false, error: result.error };
  if (sessionKey) previewFileCache.set(cacheKey, result.path);

  const openError = await shell.openPath(result.path);
  if (openError) {
    console.warn('打开预览文件失败：', openError);
    return { ok: false, error: '未找到可打开该文件的本机应用，请改用下载功能。' };
  }
  return { ok: true };
});

async function loadWorkspace(window) {
  while (!window.isDestroyed()) {
    try {
      await window.loadURL(workspace.href);
      return;
    } catch {
      if (window.isDestroyed()) return;
      const { response } = await dialog.showMessageBox(window, {
        type: 'error',
        title: '工程小管家',
        message: '无法连接工作台',
        detail: '请检查网络连接，然后重试。',
        buttons: ['重试', '关闭'],
        defaultId: 0,
        cancelId: 1
      });
      if (response !== 0 && !window.isDestroyed()) window.close();
    }
  }
}

function createWindow() {
  const workspaceSession = session.fromPartition('persist:fae-console');
  workspaceSession.setPermissionCheckHandler(() => false);
  workspaceSession.setPermissionRequestHandler((_contents, _permission, decide) => decide(false));
  workspaceSession.webRequest.onBeforeRequest(({ resourceType, url }, decide) => {
    decide({ cancel: resourceType === 'mainFrame' && !isWorkspace(url) });
  });

  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1080,
    minHeight: 680,
    title: '工程小管家 · 研发工程部任务管理系统',
    backgroundColor: '#f7f8fa',
    webPreferences: {
      session: workspaceSession,
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow = window;
  window.on('closed', () => { mainWindow = undefined; });

  const contents = window.webContents;
  const keepWorkspace = (event, destination) => {
    if (!isWorkspace(event.url ?? destination)) event.preventDefault();
  };
  contents.on('will-navigate', keepWorkspace);
  contents.on('will-frame-navigate', keepWorkspace);
  contents.on('will-redirect', keepWorkspace);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));

  contents.on('dom-ready', () => {
    if (isWorkspace(contents.getURL())) {
      contents.insertCSS(desktopTheme).catch(error => {
        if (!contents.isDestroyed()) console.warn('桌面样式加载失败：', error.message);
      });
    }
  });

  void loadWorkspace(window);
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (!mainWindow) {
      if (isMac && app.isReady()) createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(() => {
    void cleanupStalePreviewDirs(previewRootDir, previewRunDirName);
    const menu = isMac ? Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu', label: '编辑' },
      { role: 'viewMenu', label: '显示' },
      { role: 'windowMenu', label: '窗口' }
    ]) : null;
    Menu.setApplicationMenu(menu);
    createWindow();
    app.on('activate', () => {
      if (!mainWindow) createWindow();
    });
  });
  app.on('will-quit', () => {
    removeTreeBestEffortSync(previewRunDir);
  });
  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });
} else {
  app.quit();
}
