const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_PREVIEW_BYTES = 100 * 1024 * 1024;

const blockedOpenExtensions = new Set([
  '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.ps1', '.psm1', '.reg', '.app',
  '.command', '.sh', '.dll', '.cpl', '.hta', '.lnk', '.pif', '.msc',
  '.msp', '.mst', '.jar', '.jnlp', '.chm', '.url', '.scf',
  '.settingcontent-ms', '.library-ms', '.appref-ms', '.gadget',
  '.inf', '.ins', '.isp', '.iso', '.img', '.vhd', '.vhdx', '.dmg',
  '.pkg', '.action', '.workflow', '.applescript', '.scpt',
  '.html', '.htm', '.xhtml', '.mht', '.mhtml', '.svg', '.swf',
  '.apk', '.ipa', '.deb', '.rpm'
]);

const attachmentApiPatterns = [
  /^\/api\/attachments\/\d+(?:\/[a-f0-9-]{36})?$/,
  /^\/api\/demand-attachments\/\d+\/[a-f0-9-]{36}$/,
  /^\/api\/(?:admin\/)?project-attachments\/[a-f0-9-]{36}$/,
  /^\/api\/share-attachments\/\d+\/[a-f0-9-]{36}$/,
  /^\/api\/personal-attachments\/[a-f0-9-]{36}$/
];

const windowsReservedNames = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function isAllowedAttachmentPath(pathname) {
  return typeof pathname === 'string' && attachmentApiPatterns.some(pattern => pattern.test(pathname));
}

function resolvePreviewUrl(rawUrl, workspaceUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let workspace;
  let resolved;
  try {
    workspace = workspaceUrl instanceof URL ? workspaceUrl : new URL(workspaceUrl);
    resolved = new URL(rawUrl, workspace);
  } catch {
    return null;
  }
  if (resolved.origin !== workspace.origin) return null;
  if (resolved.search || resolved.hash) return null;
  if (!isAllowedAttachmentPath(resolved.pathname)) return null;
  return resolved;
}

function parseDispositionFilename(header) {
  if (typeof header !== 'string' || !header) return '';
  const utf8Match = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return '';
    }
  }
  const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch) return quotedMatch[1].trim();
  const bareMatch = header.match(/filename\s*=\s*([^;]+)/i);
  return bareMatch ? bareMatch[1].trim() : '';
}

function sanitizePreviewFilename(rawName, fallbackName = 'attachment') {
  const input = typeof rawName === 'string' ? rawName : '';
  const lastSegment = input.split(/[\\/]/).pop() || '';
  let cleaned = lastSegment
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallbackName;
  }

  let ext = path.extname(cleaned);
  let stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
  stem = stem.replace(/[. ]+$/g, '');
  if (!stem) {
    stem = fallbackName;
  }
  if (windowsReservedNames.test(stem)) {
    stem = '_' + stem;
  }

  const maxLength = 120;
  if (ext.length > 24) {
    stem = (stem + ext).slice(0, maxLength);
    ext = '';
  } else if (stem.length + ext.length > maxLength) {
    stem = stem.slice(0, Math.max(1, maxLength - ext.length)).replace(/[. ]+$/g, '') || fallbackName;
  }

  return stem + ext;
}

function normalizedExtension(fileName) {
  const cleaned = String(fileName || '').trim().replace(/[. ]+$/g, '');
  return path.extname(cleaned).toLowerCase();
}

function isBlockedExtension(fileName) {
  const ext = normalizedExtension(fileName);
  return Boolean(ext && blockedOpenExtensions.has(ext));
}

function removeTreeBestEffortSync(targetPath) {
  let stats;
  try {
    stats = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stats.isDirectory()) {
    let entries = [];
    try {
      entries = fs.readdirSync(targetPath);
    } catch {
      return;
    }
    for (const entry of entries) {
      removeTreeBestEffortSync(path.join(targetPath, entry));
    }
    try {
      fs.chmodSync(targetPath, 0o700);
    } catch {}
    try {
      fs.rmdirSync(targetPath);
    } catch {}
    return;
  }
  try {
    fs.chmodSync(targetPath, 0o666);
  } catch {}
  try {
    fs.unlinkSync(targetPath);
  } catch {}
}

async function removeTreeBestEffort(targetPath) {
  let stats;
  try {
    stats = await fsp.lstat(targetPath);
  } catch {
    return;
  }
  if (stats.isDirectory()) {
    let entries = [];
    try {
      entries = await fsp.readdir(targetPath);
    } catch {
      return;
    }
    for (const entry of entries) {
      await removeTreeBestEffort(path.join(targetPath, entry));
    }
    await fsp.chmod(targetPath, 0o700).catch(() => {});
    await fsp.rmdir(targetPath).catch(() => {});
    return;
  }
  await fsp.chmod(targetPath, 0o666).catch(() => {});
  await fsp.unlink(targetPath).catch(() => {});
}

async function cleanupStalePreviewDirs(previewRoot, activeDirName) {
  let entries;
  try {
    entries = await fsp.readdir(previewRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === activeDirName) continue;
    await removeTreeBestEffort(path.join(previewRoot, entry.name));
  }
}

module.exports = {
  MAX_PREVIEW_BYTES,
  blockedOpenExtensions,
  isAllowedAttachmentPath,
  resolvePreviewUrl,
  parseDispositionFilename,
  sanitizePreviewFilename,
  normalizedExtension,
  isBlockedExtension,
  removeTreeBestEffortSync,
  removeTreeBestEffort,
  cleanupStalePreviewDirs
};
