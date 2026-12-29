import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openAccounts } from '../backend/accounts.mjs';
import { openOpenApi } from '../backend/open-api.mjs';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'fae-open-api-'));
  const store = openStore(dir);
  const accounts = openAccounts(store, {
    ADMIN_ACCOUNT: 'admin',
    ADMIN_PASSWORD: 'StrongAdminPassword!123',
    ADMIN_NAME: 'Patrick'
  });
  const records = openRecords(store);
  const openApi = openOpenApi(store, records, { tokenRateLimit: 5, tokenRateWindowMs: 60_000 });

  const admin = store.read().users.find(u => u.primary_admin);
  const leib = accounts.register({ account: '800039', name: '李椋涛', password: 'Password123!' }).user;
  const alice = accounts.register({ account: '800040', name: '方瑶', password: 'Password123!' }).user;
  const bob = accounts.register({ account: '800041', name: '陈泽浩', password: 'Password123!' }).user;
  const other = accounts.register({ account: '800042', name: '王同舟', password: 'Password123!' }).user;
  const configAdmin = accounts.register({ account: '800043', name: '配置员', password: 'Password123!' }).user;

  accounts.setPermissions(admin, { userId: leib.id, permissions: ['manage_tasks'] });
  accounts.setPermissions(admin, { userId: configAdmin.id, permissions: ['manage_config'] });

  const dbLeib = store.read().users.find(u => u.id === leib.id);
  const dbAlice = store.read().users.find(u => u.id === alice.id);
  const dbConfigAdmin = store.read().users.find(u => u.id === configAdmin.id);

  // Seed tasks directly with explicit timestamps to test filtering and incremental sync.
  const t1 = '2026-12-20T02:00:00.000Z';
  const t2 = '2026-12-25T02:00:00.000Z';
  const t3 = '2026-12-28T02:00:00.000Z';
  store.update(db => {
    db.tasks.push(
      {
        id: db.seq.task++, code: 'W-20261220001', proj: 'SQ65F', status: '已完成', pri: '高',
        desc: '已完成任务', owner_name: '陈泽浩', assignee_id: bob.id, owner_id: admin.id,
        started_at: t1, planned_due_at: t1, completed_at: t1, created_at: t1, updated_at: t1,
        result: '已处理完成', revision: 2, is_overdue: false, overdue_ms: 0
      },
      {
        id: db.seq.task++, code: 'W-20261225001', proj: 'SQ68MB', status: '开发中', pri: '高',
        desc: '第一行\n第二行', owner_name: '方瑶', assignee_id: alice.id, owner_id: admin.id,
        started_at: t2, planned_due_at: '2026-12-26T02:00:00.000Z', created_at: t2, updated_at: t2,
        planned_hours: 8, revision: 1
      },
      {
        id: db.seq.task++, code: 'W-20261228001', proj: 'SQ29MB', status: '待规划', pri: '中',
        desc: '本人任务', owner_name: '李椋涛', assignee_id: leib.id, owner_id: admin.id,
        created_at: t3, updated_at: t3, revision: 0
      },
      {
        id: db.seq.task++, code: 'W-20261228002', proj: 'SQ99', status: '开发中', pri: '低',
        desc: '白名单外任务', owner_name: '王同舟', assignee_id: other.id, owner_id: admin.id,
        started_at: t3, planned_due_at: '2027-01-10T02:00:00.000Z', created_at: t3, updated_at: t3,
        revision: 0
      }
    );
    db.taskExceptions = {
      2: {
        task_code: 'W-20261225001', frozen_ms: 3600000, applied_ms: 0,
        rows: [{ id: 1, phase: 'execution', reason: '等料冻结', reported_by_id: alice.id, reported_by_name: '方瑶', started_at: t2, overdue_ms: 0 }]
      }
    };
    db.attachments.push({
      id: '11111111-1111-1111-1111-111111111111', task_id: 2, kind: 'delivery',
      name: '报告.xlsx', size: 100, uploaded_by: alice.id, created_at: Date.now(), state: 'bound'
    });
  });

  return {
    dir, store, accounts, records, openApi,
    admin, leib: dbLeib, alice: dbAlice, bob, other, configAdmin: dbConfigAdmin,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

test('Open API token admin requires primary admin and never exposes token_hash', () => {
  const ctx = setup();
  try {
    assert.throws(() => ctx.openApi.listTokens(ctx.alice), { status: 403 });
    assert.throws(() => ctx.openApi.listTokens(ctx.configAdmin), { status: 403 });
    assert.throws(() => ctx.openApi.createToken(ctx.configAdmin, { name: 'x', userId: ctx.leib.id }), { status: 403 });

    const created = ctx.openApi.createToken(ctx.admin, {
      name: '李椋涛桌面看板',
      userId: ctx.leib.id,
      allowedOwnerNames: '陈泽浩, 方瑶，李椋涛',
      expiresDays: 90
    });
    assert.ok(created.secret.startsWith('fae_live_'));
    assert.equal('token_hash' in created.token, false);
    assert.deepEqual(created.token.allowed_owner_names, ['陈泽浩', '方瑶', '李椋涛']);
    assert.deepEqual(created.token.scopes, ['tasks:read']);
    assert.equal(created.token.status, 'active');

    const listed = ctx.openApi.listTokens(ctx.admin);
    assert.equal(listed.tokens.length, 1);
    assert.equal('token_hash' in listed.tokens[0], false);
    assert.ok(listed.users.some(u => u.account === '800039'));

    assert.throws(() => ctx.openApi.revokeToken(ctx.configAdmin, { tokenId: created.token.id }), { status: 403 });
    const revoked = ctx.openApi.revokeToken(ctx.admin, { tokenId: created.token.id });
    assert.equal(revoked.token.status, 'revoked');
  } finally {
    ctx.cleanup();
  }
});

test('Open API tasks enforce double intersection, pagination, explicit fields, and incremental deletions', () => {
  const ctx = setup();
  try {
    const { secret, token } = ctx.openApi.createToken(ctx.admin, {
      name: '三人看板',
      userId: ctx.leib.id,
      allowedOwnerNames: ['陈泽浩', '方瑶', '李椋涛'],
      expiresDays: 365
    });
    const auth = ctx.openApi.authenticate({ headers: { authorization: `Bearer ${secret}` } }, '127.0.0.1');
    assert.equal(ctx.openApi.me(auth).account, '800039');

    // Without owner_names, whitelist still excludes 王同舟.
    const all = ctx.openApi.tasks(auth, { page_size: 500 });
    assert.equal(all.total, 3);
    assert.equal(all.has_more, false);
    assert.deepEqual(all.items.map(i => i.code), ['W-20261228001', 'W-20261225001', 'W-20261220001']);

    // Explicitly requesting someone outside the whitelist yields empty list.
    const blocked = ctx.openApi.tasks(auth, { owner_names: '王同舟' });
    assert.equal(blocked.total, 0);

    // Multi-owner exact filter + status + exclude_codes + pagination.
    const filtered = ctx.openApi.tasks(auth, { owner_names: '方瑶,陈泽浩', status: '开发中,已完成', page: 1, page_size: 1 });
    assert.equal(filtered.total, 2);
    assert.equal(filtered.has_more, true);
    const activeItem = filtered.items[0];
    assert.equal(activeItem.code, 'W-20261225001');
    assert.equal(activeItem.desc, '第一行\n第二行');
    assert.equal(activeItem.exception_frozen, true);
    assert.equal(activeItem.exception_active.note, '等料冻结');
    assert.equal(activeItem.exception_frozen_ms, 3600000);
    assert.equal(activeItem.exception_count, 1);
    assert.equal(activeItem.has_delivery_files, true);
    assert.equal(activeItem.is_deleted, false);
    assert.equal(activeItem.deleted_at, null);
    assert.equal(activeItem.version, 1);

    const excluded = ctx.openApi.tasks(auth, { exclude_codes: 'W-20261225001' });
    assert.equal(excluded.total, 2);

    // Incremental fetch + physical task deletion returns deleted_codes.
    ctx.records.query(ctx.admin, { table: 'tasks', op: 'delete', eq: ['id', 1] });
    const inc = ctx.openApi.tasks(auth, { updated_after: '2026-12-26T00:00:00.000Z' });
    assert.deepEqual(inc.items.map(i => i.code), ['W-20261228001']);
    assert.deepEqual(inc.deleted_codes, ['W-20261220001']);

    // Delete member revokes bound token immediately.
    ctx.accounts.deleteMember(ctx.admin, ctx.leib.id);
    assert.throws(
      () => ctx.openApi.authenticate({ headers: { authorization: `Bearer ${secret}` } }, '127.0.0.1'),
      { status: 401 }
    );
    assert.equal(ctx.openApi.listTokens(ctx.admin).tokens[0].id, token.id);
    assert.equal(ctx.openApi.listTokens(ctx.admin).tokens[0].status, 'revoked');
  } finally {
    ctx.cleanup();
  }
});

test('Open API caps member tokens to readable tasks, handles workload, expiry, and rate limit', () => {
  const ctx = setup();
  try {
    // Ordinary member without manage_tasks only sees own task even without whitelist.
    const aliceToken = ctx.openApi.createToken(ctx.admin, {
      name: '方瑶只读',
      userId: ctx.alice.id,
      allowedOwnerNames: '',
      expiresDays: 30
    });
    const aliceAuth = ctx.openApi.authenticate({ headers: { authorization: `Bearer ${aliceToken.secret}` } }, '10.0.0.1');
    const aliceTasks = ctx.openApi.tasks(aliceAuth, {});
    assert.deepEqual(aliceTasks.items.map(i => i.code), ['W-20261225001']);

    // Workload respects visibility and whitelist.
    const leibToken = ctx.openApi.createToken(ctx.admin, {
      name: '工作量测试',
      userId: ctx.leib.id,
      allowedOwnerNames: ['方瑶', '陈泽浩'],
      expiresDays: 30
    });
    const leibAuth = ctx.openApi.authenticate({ headers: { authorization: `Bearer ${leibToken.secret}` } }, '10.0.0.2');
    const workload = ctx.openApi.workload(leibAuth, {});
    assert.equal(workload.items.length, 2);
    const fang = workload.items.find(i => i.owner_name === '方瑶');
    const chen = workload.items.find(i => i.owner_name === '陈泽浩');
    assert.equal(fang.active_count, 1);
    assert.equal(fang.active_hours, 8);
    assert.equal(chen.completed_count, 1);

    // Rate limit (tokenRateLimit = 5 in setup; 1 consumed above, 4 more succeed, 6th throws 429 with Retry-After).
    for (let i = 0; i < 4; i++) {
      ctx.openApi.authenticate({ headers: { authorization: `Bearer ${leibToken.secret}` } }, '10.0.0.2');
    }
    assert.throws(
      () => ctx.openApi.authenticate({ headers: { authorization: `Bearer ${leibToken.secret}` } }, '10.0.0.2'),
      error => error.status === 429 && error.retryAfter >= 1
    );

    // Expired token is rejected with 401.
    ctx.store.update(db => {
      const target = db.openApiTokens.find(t => t.id === aliceToken.token.id);
      target.expires_at = '2020-01-01T00:00:00.000Z';
    });
    assert.throws(
      () => ctx.openApi.authenticate({ headers: { authorization: `Bearer ${aliceToken.secret}` } }, '10.0.0.1'),
      { status: 401 }
    );
  } finally {
    ctx.cleanup();
  }
});

test('HTTP server routes /api/open/v1/* cleanly, blocks non-GET, and isolates Bearer tokens from internal APIs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fae-open-api-http-'));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: dir,
      ADMIN_ACCOUNT: 'admin',
      ADMIN_PASSWORD: 'StrongAdminPassword!123',
      ALLOW_REGISTRATION: '1',
      WECOM_DM_MODE: 'off'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const baseUrl = await new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error('server startup timeout')), 10_000);
      child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${match[1]}`);
        }
      });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`server exited early with code ${code}`));
      });
    });

    // Health check requires no auth.
    const healthRes = await fetch(`${baseUrl}/api/open/v1/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.status, 'ok');

    // Non-GET on /api/open/v1/* returns 405.
    const postRes = await fetch(`${baseUrl}/api/open/v1/tasks`, { method: 'POST' });
    assert.equal(postRes.status, 405);

    // Missing token returns 401 without clearing web cookies.
    const unauthRes = await fetch(`${baseUrl}/api/open/v1/me`);
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get('set-cookie'), null);

    // Admin logs in via cookie and creates a token.
    const loginRes = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'admin', password: 'StrongAdminPassword!123' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    const meCookieRes = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: cookie } });
    const meCookie = await meCookieRes.json();
    const createRes = await fetch(`${baseUrl}/api/admin/open-api-tokens/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'HTTP 测试', userId: meCookie.user.id, expiresDays: 30 })
    });
    assert.equal(createRes.status, 200);
    const { secret } = await createRes.json();

    // Bearer token accesses open API endpoints.
    const openMeRes = await fetch(`${baseUrl}/api/open/v1/me`, { headers: { Authorization: `Bearer ${secret}` } });
    assert.equal(openMeRes.status, 200);
    const openMe = await openMeRes.json();
    assert.equal(openMe.account, 'admin');

    const openTasksRes = await fetch(`${baseUrl}/api/open/v1/tasks?page_size=500`, {
      headers: { Authorization: `Bearer ${secret}` }
    });
    assert.equal(openTasksRes.status, 200);

    // Bearer token cannot call internal write or admin routes.
    const completeRes = await fetch(`${baseUrl}/api/tasks/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ taskId: 1, expectedVersion: 0, changes: { result: 'nope' } })
    });
    assert.equal(completeRes.status, 401);

    const adminRes = await fetch(`${baseUrl}/api/admin/open-api-tokens`, {
      headers: { Authorization: `Bearer ${secret}` }
    });
    assert.equal(adminRes.status, 401);
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
