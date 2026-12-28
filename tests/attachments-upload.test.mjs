import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openAttachments } from '../backend/attachments.mjs';
import { openStore } from '../backend/store.mjs';

const owner = { id: 2, role: '成员', name: '陈工' };
const other = { id: 3, role: '成员', name: '刘工' };

function setup(t, storage) {
  const dir = mkdtempSync(join(tmpdir(), 'fae-upload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.update(db => {
    db.users.push(owner, other);
    db.seq.user = 4;
  });
  return { store, attachments: openAttachments(store, storage) };
}

function memoryStorage({ hold } = {}) {
  const files = new Map();
  return {
    files,
    async put(file, source, signal) {
      const chunks = [];
      const body = typeof source === 'function' ? source() : source;
      for await (const chunk of body) {
        signal?.throwIfAborted();
        chunks.push(chunk);
      }
      if (hold) await hold;
      signal?.throwIfAborted();
      files.set(file.id, Buffer.concat(chunks));
    },
    async remove(file) {
      files.delete(file.id);
    }
  };
}

function fakeReq(text) {
  const body = Buffer.from(text);
  return {
    headers: { 'content-length': String(body.length) },
    async *iterator() { yield body; }
  };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('等待上传状态超时。');
}

test('upload accepts a client file id and discard removes pending files', async t => {
  const storage = memoryStorage();
  const { store, attachments } = setup(t, storage);
  const id = randomUUID();
  const result = await attachments.upload(owner, 'personal', fakeReq('笔记'), new AbortController().signal, () => {}, id);
  assert.equal(result.id, id);
  assert.equal(store.read().attachments[0].state, 'pending');
  attachments.discard(owner, { ids: [id] });
  await waitFor(() => store.read().attachments.length === 0 && !storage.files.has(id));
});

test('discard marks an in-progress upload deleting and does not revive it', async t => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const storage = memoryStorage({ hold });
  const { store, attachments } = setup(t, storage);
  const id = randomUUID();
  const controller = new AbortController();
  const upload = attachments.upload(owner, 'personal', fakeReq('草稿'), controller.signal, () => {}, id);
  await waitFor(() => store.read().attachments.some(row => row.id === id && row.state === 'uploading'));
  attachments.discard(owner, { ids: [id] });
  assert.equal(store.read().attachments[0].state, 'deleting');
  attachments.discard(other, { ids: [id] });
  assert.equal(store.read().attachments[0].state, 'deleting');
  release();
  await assert.rejects(upload, { status: 409, message: '上传已取消。' });
  await waitFor(() => store.read().attachments.length === 0 && !storage.files.has(id));
});

test('upload rejects a reused or invalid client file id', async t => {
  const storage = memoryStorage();
  const { attachments } = setup(t, storage);
  const id = randomUUID();
  await attachments.upload(owner, 'personal', fakeReq('一次'), new AbortController().signal, () => {}, id);
  await assert.rejects(
    attachments.upload(owner, 'personal', fakeReq('再次'), new AbortController().signal, () => {}, id),
    { status: 409 }
  );
  await assert.rejects(
    attachments.upload(owner, 'personal', fakeReq('无效'), new AbortController().signal, () => {}, 'not-a-uuid'),
    { status: 400 }
  );
});
