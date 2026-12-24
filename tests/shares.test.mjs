import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

const now = '2026-12-24T02:00:00Z';
const admin = { id: 1, role: '管理员', primary_admin: true, name: '超级管理员' };
const author = { id: 2, role: '成员', name: '陈工' };
const reader = { id: 3, role: '成员', name: '刘工' };

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const dir = mkdtempSync(join(tmpdir(), 'fae-shares-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.update(db => {
    db.users.push(admin, author, reader);
    db.profiles.push(
      { id: 1, owner_id: 1, display_name: '超级管理员' },
      { id: 2, owner_id: 2, display_name: '陈工' },
      { id: 3, owner_id: 3, display_name: '刘工' }
    );
    db.seq.user = 4;
    db.seq.profile = 4;
  });
  return { dir, store, records: openRecords(store) };
}

function pendingShareFile(store, user, name = '排查记录.pdf') {
  const id = randomUUID();
  store.update(db => db.attachments.push({
    id, kind: 'share', uploaded_by: user.id, state: 'pending', created_at: Date.now(), size: 42
  }));
  return { id, name };
}

test('old databases gain an empty shares collection without losing existing records', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fae-shares-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'db.json'), JSON.stringify({
    version: 1, users: [], profiles: [], tasks: [], demands: [], sessions: [], attachments: [],
    demandOptions: { proj: [], proposer: [], device_type: [], project_stage: [], project_manager: [] },
    projectPresetsSeeded: true,
    seq: { user: 1, profile: 1, task: 1, demand: 1 }
  }));
  const store = openStore(dir);
  const db = store.read();
  assert.deepEqual(db.shares, []);
  assert.deepEqual(db.shareTags, []);
  assert.equal(db.seq.share, 1);
  assert.equal(db.seq.shareTag, 1);
  const saved = JSON.parse(readFileSync(join(dir, 'db.json'), 'utf8'));
  assert.deepEqual(saved.shares, []);
  assert.deepEqual(saved.shareTags, []);
  assert.equal(saved.seq.share, 1);
  assert.equal(saved.seq.shareTag, 1);
});

test('anyone can publish, search and view shares, and only the author or primary admin can change them', t => {
  const { store, records } = setup(t);
  const file = pendingShareFile(store, author);
  const created = records.createShare(author, {
    title: '电源纹波排查经验',
    body: '先看纹波频谱，再核对地回路。',
    files: [file]
  }).share;

  assert.equal(created.title, '电源纹波排查经验');
  assert.equal(created.author_name, '陈工');
  assert.equal(created.file_count, 1);
  assert.equal(created.can_edit, true);
  assert.equal(store.read().attachments.find(row => row.id === file.id).share_id, created.id);

  const listed = records.listShares(reader, { q: '纹波' });
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].excerpt.includes('频谱'), true);
  assert.equal(listed.items[0].can_edit, false);
  assert.equal(records.listShares(reader, { q: 'dianyuan' }).total, 1);
  assert.equal(records.listShares(reader, { q: '排查记录' }).total, 1);
  assert.equal(records.listShares(reader, { q: '陈工' }).total, 1);
  assert.equal(records.listShares(author, { scope: 'mine' }).total, 1);
  assert.equal(records.listShares(reader, { scope: 'mine' }).total, 0);

  const detail = records.shareDetail(reader, created.id).share;
  assert.equal(detail.body, '先看纹波频谱，再核对地回路。');
  assert.equal(detail.files[0].name, '排查记录.pdf');
  assert.equal(records.shareAttachmentForDownload(reader, created.id, file.id).id, file.id);

  assert.throws(() => records.updateShare(reader, { id: created.id, title: '改别人的', body: '不行' }), { status: 403 });
  assert.throws(() => records.deleteShare(reader, { id: created.id }), { status: 403 });

  const updated = records.updateShare(author, {
    id: created.id, title: '电源纹波排查经验（修订）', body: '补充了复测步骤。'
  }).share;
  assert.equal(updated.title, '电源纹波排查经验（修订）');
  assert.equal(records.listShares(reader, { q: '复测' }).total, 1);

  records.deleteShareAttachment(author, { shareId: created.id, fileId: file.id });
  assert.equal(records.shareDetail(reader, created.id).share.file_count, 0);
  assert.equal(store.read().attachments.find(row => row.id === file.id).state, 'deleting');

  records.deleteShare(admin, { id: created.id });
  assert.equal(records.listShares(reader).total, 0);
  assert.throws(() => records.shareDetail(reader, created.id), { status: 404 });
});

test('share publish requires title and body', t => {
  const { records } = setup(t);
  assert.throws(() => records.createShare(author, { title: ' ', body: '有内容' }), { status: 400, message: '请填写分享标题。' });
  assert.throws(() => records.createShare(author, { title: '有标题', body: '' }), { status: 400, message: '请填写分享内容。' });
});

test('share tags, likes and favorites support filter, sort and tightened tag deletion', t => {
  const { records } = setup(t);
  const power = records.createShareTag(author, { name: ' 电源 ' }).tag;
  assert.equal(power.name, '电源');
  assert.throws(() => records.createShareTag(reader, { name: '电源' }), { status: 409 });
  const fixture = records.createShareTag(reader, { name: '治具' }).tag;

  const first = records.createShare(author, {
    title: '电源纹波排查经验', body: '先看纹波频谱。', tag_ids: [power.id]
  }).share;
  const second = records.createShare(reader, {
    title: '治具对位经验', body: '先固定基准面。', tag_ids: [fixture.id]
  }).share;

  assert.equal(records.listShares(author, { tag: power.id }).total, 1);
  assert.equal(records.listShares(author, { q: '电源' }).total, 1);
  assert.equal(records.listShares(author, { q: 'dianyuan' }).items[0].id, first.id);

  records.toggleShareLike(reader, { id: first.id });
  records.toggleShareLike(author, { id: first.id });
  records.toggleShareFavorite(reader, { id: first.id });
  assert.equal(records.shareDetail(author, first.id).share.like_count, 2);
  assert.equal(records.shareDetail(author, first.id).share.favorite_count, 1);
  assert.equal(records.listShares(reader, { scope: 'favorites' }).total, 1);
  assert.equal(records.listShares(author, { sort: 'likes' }).items[0].id, first.id);
  assert.equal(records.listShares(author, { sort: 'favorites' }).items[0].id, first.id);
  assert.equal(records.listShares(author, { author: author.id }).total, 1);
  assert.equal(records.listShares(author, { author: reader.id }).items[0].id, second.id);
  const ranking = records.listShares(author).authors;
  assert.deepEqual(ranking.find(row => row.id === author.id), {
    id: author.id, name: '陈工', share_count: 1, like_count: 2, favorite_count: 1
  });
  assert.deepEqual(ranking.find(row => row.id === reader.id), {
    id: reader.id, name: '刘工', share_count: 1, like_count: 0, favorite_count: 0
  });

  records.toggleShareLike(reader, { id: first.id });
  assert.equal(records.shareDetail(reader, first.id).share.liked, false);
  assert.equal(records.shareDetail(reader, first.id).share.like_count, 1);

  assert.throws(() => records.deleteShareTag(reader, { id: power.id, force: true }), { status: 403 });
  assert.throws(() => records.deleteShareTag(author, { id: power.id }), { status: 409 });
  records.deleteShareTag(author, { id: power.id, force: true });
  assert.deepEqual(records.shareDetail(author, first.id).share.tags, []);
  assert.equal(records.listShares(author).tags.some(tag => tag.id === fixture.id), true);
  assert.equal(second.tags[0].name, '治具');
});
