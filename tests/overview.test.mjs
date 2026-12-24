import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { canManageTasks, canViewOverview, openAccounts } from '../backend/accounts.mjs';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

const now = '2026-11-30T02:00:00Z';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const dir = mkdtempSync(join(tmpdir(), 'fae-overview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'db.json'));
  const accounts = openAccounts(store, {
    ADMIN_ACCOUNT: 'superadmin',
    ADMIN_PASSWORD: 'SuperSecretPassword123',
    ADMIN_NAME: '超级管理员'
  });
  store.update(db => {
    db.users.push(
      { id: 2, account: 'leader', name: '领导', role: '成员', permissions: [], must_change_pwd: false, created_at: now },
      { id: 3, account: 'owner', name: '负责人', role: '成员', permissions: [], must_change_pwd: false, created_at: now }
    );
    db.profiles.push(
      { id: 2, owner_id: 2, display_name: '领导', emp_no: 'leader', status: '在职', team: '管理' },
      { id: 3, owner_id: 3, display_name: '负责人', emp_no: 'owner', status: '在职', team: '工程' }
    );
    db.seq.user = 4;
    db.seq.profile = 4;
    db.projects = [{ id: 1, name: 'SQ27M', stage: 'EVT', npi_manager_id: 3 }];
    db.seq.project = 2;
    db.developmentPlanningReset = { applied_at: now };
    db.demands.push(
      { id: 1, code: 'REQ-PENDING', proj: 'SQ27M', owner_id: 3, creator_id: 3, approval_status: 'pending', descr: '待审需求', created_at: now },
      { id: 2, code: 'REQ-DISPATCH', proj: 'SQ27M', owner_id: 3, creator_id: 3, approval_status: 'approved', descr: '待派发需求', created_at: now },
      { id: 3, code: 'REQ-OPEN', proj: 'SQ27M', owner_id: 3, creator_id: 3, approval_status: 'approved', descr: '进行中需求', created_at: now }
    );
    db.seq.demand = 4;
    db.tasks.push(
      {
        id: 1, code: 'W-001', task_kind: 'W', creator_id: 3, assignee_id: 3, status: '待规划', pri: '高',
        proj: 'SQ27M', demand_id: 3, desc: '高优先级待规划', created_at: now, response_due_at: '2026-11-29T02:00:00Z'
      },
      {
        id: 2, code: 'W-002', task_kind: 'W', creator_id: 1, assignee_id: 3, status: '开发中', pri: '中',
        proj: 'SQ27M', desc: '他人任务', created_at: now, started_at: now, planned_hours: 6
      }
    );
    db.seq.task = 3;
  });
  return { store, accounts, records: openRecords(store) };
}

test('overview permission is independent and only unlocks read access plus the leadership workbench', t => {
  const { store, accounts, records } = setup(t);
  const primary = store.read().users.find(user => user.primary_admin);
  const leader = () => store.read().users.find(user => user.id === 2);
  const owner = store.read().users.find(user => user.id === 3);

  assert.equal(canViewOverview(leader()), false);
  assert.throws(() => records.workspaceOverview(leader()), { status: 403 });
  assert.equal(records.taskList(leader()).total, 0);
  assert.equal(records.query(leader(), { table: 'demands', op: 'select' }).data.length, 0);

  accounts.setPermissions(primary, { userId: 2, permissions: ['view_overview'] });
  assert.equal(canViewOverview(leader()), true);
  assert.equal(canManageTasks(leader()), false);
  assert.deepEqual(leader().permissions, ['view_overview']);

  const overview = records.workspaceOverview(leader());
  assert.equal(overview.stats.open, 2);
  assert.equal(overview.stats.planning, 1);
  assert.equal(overview.stats.inProgress, 1);
  assert.equal(overview.stats.highPriority, 1);
  assert.equal(overview.stats.pendingApproval, 1);
  assert.equal(overview.stats.pendingDispatch, 1);
  assert.equal(overview.attention[0].code, 'W-001');
  assert.equal(overview.pipeline.pendingApproval[0].code, 'REQ-PENDING');
  assert.equal(overview.pipeline.pendingDispatch[0].code, 'REQ-DISPATCH');
  assert.equal(overview.projects[0].name, 'SQ27M');
  assert.equal(overview.projects.every(project => project.open || project.overdue || project.unpushed_count || project.prior_incomplete_count), true);
  assert.equal(overview.workload.find(person => person.name === '负责人').count, 2);

  assert.equal(records.taskList(leader(), { scope: 'all' }).total, 2);
  assert.equal(records.query(leader(), { table: 'tasks', op: 'select', eq: ['id', 2] }).data[0].code, 'W-002');
  assert.equal(records.query(leader(), { table: 'demands', op: 'select' }).data.length, 3);
  assert.equal(records.query(leader(), { table: 'demands', op: 'select', eq: ['id', 1] }).data[0].code, 'REQ-PENDING');
  assert.equal(records.taskBoard(leader()).total, 2);
  assert.equal(records.peopleWorkload(leader()).workload[3].count, 2);

  assert.throws(() => records.transferTask(leader(), { taskId: 2, assigneeId: 2 }), { status: 403 });
  assert.throws(() => records.query(leader(), {
    table: 'tasks', op: 'update', eq: ['id', 2], payload: { desc: '领导改描述' }
  }), { status: 403 });
  assert.equal(records.taskList(owner).total, 2);
});
