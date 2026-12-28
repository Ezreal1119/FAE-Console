import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openPersonalFiles } from '../backend/personal-files.mjs';
import { openStore } from '../backend/store.mjs';

const now = '2026-12-28T02:00:00Z';
const admin = { id: 1, role: '管理员', primary_admin: true, name: '超级管理员' };
const owner = { id: 2, role: '成员', name: '陈工' };
const other = { id: 3, role: '成员', name: '刘工' };

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const dir = mkdtempSync(join(tmpdir(), 'fae-personal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.update(db => {
    db.users.push(admin, owner, other);
    db.seq.user = 4;
  });
  return { dir, store, files: openPersonalFiles(store) };
}

function pendingPersonalFile(store, user, name = '笔记.txt') {
  const id = randomUUID();
  store.update(db => db.attachments.push({
    id, kind: 'personal', uploaded_by: user.id, state: 'pending', created_at: Date.now(), size: 42
  }));
  return { id, name };
}

test('old databases gain an empty personal folder collection', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fae-personal-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'db.json'), JSON.stringify({
    version: 1, users: [], profiles: [], tasks: [], demands: [], sessions: [], attachments: [],
    demandOptions: { proj: [], proposer: [], device_type: [], project_stage: [], project_manager: [] },
    projectPresetsSeeded: true,
    seq: { user: 1, profile: 1, task: 1, demand: 1 }
  }));
  const store = openStore(dir);
  const db = store.read();
  assert.deepEqual(db.personalFolders, []);
  assert.equal(db.seq.personalFolder, 1);
  const saved = JSON.parse(readFileSync(join(dir, 'db.json'), 'utf8'));
  assert.deepEqual(saved.personalFolders, []);
  assert.equal(saved.seq.personalFolder, 1);
});

test('personal files stay isolated and support nested folders, rename and move', t => {
  const { store, files } = setup(t);
  const root = files.createFolder(owner, { name: '项目资料' });
  assert.equal(root.folders[0].name, '项目资料');
  const parentId = root.folders[0].id;

  const nested = files.createFolder(owner, { name: '图纸', parent_id: parentId });
  assert.equal(nested.folder_id, parentId);
  assert.equal(nested.folders[0].name, '图纸');
  const childId = nested.folders[0].id;

  const uploaded = pendingPersonalFile(store, owner, '说明.txt');
  const saved = files.addFiles(owner, { folder_id: childId, files: [uploaded] });
  assert.equal(saved.files[0].name, '说明.txt');
  assert.equal(files.list(owner, { folder_id: childId }).breadcrumbs.map(item => item.name).join('/'), '项目资料/图纸');

  files.renameFolder(owner, { id: childId, name: '设计图纸' });
  files.renameFile(owner, { id: uploaded.id, name: '设计说明.txt' });
  assert.equal(files.list(owner, { folder_id: childId }).files[0].name, '设计说明.txt');

  files.moveFile(owner, { id: uploaded.id, folder_id: parentId });
  assert.equal(files.list(owner, { folder_id: parentId }).files[0].name, '设计说明.txt');
  files.moveFolder(owner, { id: childId, parent_id: null });
  assert.equal(files.list(owner).folders.some(folder => folder.id === childId), true);

  assert.throws(() => files.list(other, { folder_id: parentId }), { status: 404 });
  assert.throws(() => files.fileForDownload(other, uploaded.id), { status: 404 });
  assert.throws(() => files.fileForDownload(admin, uploaded.id), { status: 404 });
  assert.equal(files.list(other).folders.length, 0);
  assert.equal(files.list(admin).files.length, 0);

  files.deleteFolder(owner, { id: parentId });
  assert.equal(store.read().attachments.find(file => file.id === uploaded.id).state, 'deleting');
  assert.equal(files.list(owner).folders.some(folder => folder.id === parentId), false);
});

test('cannot move a folder into itself or keep duplicate names in the same directory', t => {
  const { files } = setup(t);
  const first = files.createFolder(owner, { name: 'A' }).folders[0];
  const child = files.createFolder(owner, { name: 'B', parent_id: first.id }).folders[0];
  assert.throws(() => files.createFolder(owner, { name: 'A' }), { status: 409 });
  assert.throws(() => files.moveFolder(owner, { id: first.id, parent_id: child.id }), { status: 400 });
  assert.throws(() => files.moveFolder(owner, { id: first.id, parent_id: first.id }), { status: 400 });
});
