import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
  cleanupStalePreviewDirs,
  isAllowedAttachmentPath,
  isBlockedExtension,
  parseDispositionFilename,
  removeTreeBestEffortSync,
  resolvePreviewUrl,
  sanitizePreviewFilename
} = require('../desktop/preview-helpers.cjs');

const workspace = new URL('https://fae-work-console.patrick-shenzhen.cn/');
const sampleUuid = '12345678-1234-1234-1234-1234567890ab';

test('resolvePreviewUrl only accepts same-origin attachment API routes without query or hash', () => {
  const validPaths = [
    `/api/attachments/12/${sampleUuid}`,
    '/api/attachments/12',
    `/api/demand-attachments/34/${sampleUuid}`,
    `/api/project-attachments/${sampleUuid}`,
    `/api/admin/project-attachments/${sampleUuid}`,
    `/api/share-attachments/56/${sampleUuid}`,
    `/api/personal-attachments/${sampleUuid}`
  ];
  for (const route of validPaths) {
    assert.equal(isAllowedAttachmentPath(route), true, route);
    const resolved = resolvePreviewUrl(route, workspace);
    assert.equal(resolved?.href, workspace.origin + route);
  }

  const invalidUrls = [
    '',
    'https://evil.example/api/attachments/12/' + sampleUuid,
    '//evil.example/api/attachments/12/' + sampleUuid,
    `/api/attachments/12/${sampleUuid}?download=1`,
    `/api/attachments/12/${sampleUuid}#frag`,
    '/api/me',
    '/api/attachments/../me',
    '/api/attachments/12/not-a-uuid'
  ];
  for (const candidate of invalidUrls) {
    assert.equal(resolvePreviewUrl(candidate, workspace), null, candidate);
  }
});

test('isBlockedExtension allows office docs and images while blocking scripts and executables', () => {
  for (const allowed of [
    'SQ69DX 卡纸测试.xlsx',
    '报告.xls',
    '说明.docx',
    '汇报.pptx',
    '图纸.pdf',
    '故障现场.PNG',
    'photo.jpg',
    '截图.webp',
    '数据.csv',
    '日志.txt',
    '结构图.dwg',
    '测试视频.mp4'
  ]) {
    assert.equal(isBlockedExtension(allowed), false, allowed);
  }

  for (const blocked of [
    'setup.exe',
    'script.BAT',
    'payload.ps1',
    'evil.exe. ',
    'page.html',
    'vector.svg',
    'shortcut.lnk',
    'help.chm',
    'archive.iso',
    'runner.sh'
  ]) {
    assert.equal(isBlockedExtension(blocked), true, blocked);
  }
});

test('sanitizePreviewFilename preserves Chinese names and neutralizes path or Windows hazards', () => {
  assert.equal(sanitizePreviewFilename('SQ69DX 卡纸测试.xlsx'), 'SQ69DX 卡纸测试.xlsx');
  assert.equal(sanitizePreviewFilename('..\\..\\evil:report*?.xlsx'), 'evil_report__.xlsx');
  assert.equal(sanitizePreviewFilename('CON.xlsx'), '_CON.xlsx');
  assert.equal(sanitizePreviewFilename('nul.png'), '_nul.png');
  assert.equal(sanitizePreviewFilename('report.xlsx.  '), 'report.xlsx');
  assert.equal(sanitizePreviewFilename('   '), 'attachment');

  const longName = '很长的文件名'.repeat(40) + '.xlsx';
  const sanitized = sanitizePreviewFilename(longName);
  assert.ok(sanitized.length <= 120);
  assert.ok(sanitized.endsWith('.xlsx'));
});

test('parseDispositionFilename extracts RFC 5987 UTF-8 and quoted filenames', () => {
  const encoded = "attachment; filename*=UTF-8''SQ69DX%20%E5%8D%A1%E7%BA%B8%E6%B5%8B%E8%AF%95.xlsx";
  assert.equal(parseDispositionFilename(encoded), 'SQ69DX 卡纸测试.xlsx');
  assert.equal(parseDispositionFilename('attachment; filename="test.png"'), 'test.png');
  assert.equal(parseDispositionFilename(''), '');
});

test('cleanup helpers remove read-only cached files and keep the active run directory', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fae-preview-test-'));
  try {
    const staleDir = path.join(root, 'run-old-1');
    const staleItem = path.join(staleDir, 'abc');
    const staleFile = path.join(staleItem, '测试报告.xlsx');
    const activeDir = path.join(root, 'run-current-2');
    const activeFile = path.join(activeDir, 'keep.png');

    fs.mkdirSync(staleItem, { recursive: true });
    fs.writeFileSync(staleFile, 'excel-bytes');
    fs.chmodSync(staleFile, 0o444);

    fs.mkdirSync(activeDir, { recursive: true });
    fs.writeFileSync(activeFile, 'png-bytes');
    fs.chmodSync(activeFile, 0o444);

    await cleanupStalePreviewDirs(root, 'run-current-2');
    assert.equal(fs.existsSync(staleDir), false);
    assert.equal(fs.existsSync(activeFile), true);

    removeTreeBestEffortSync(activeDir);
    assert.equal(fs.existsSync(activeDir), false);
  } finally {
    removeTreeBestEffortSync(root);
  }
});
