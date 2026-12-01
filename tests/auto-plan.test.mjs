import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publicAutoPlan } from '../backend/accounts.mjs';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

const time = local => Date.parse(local + '+08:00');
const admin = { id: 1, role: '管理员', primary_admin: true, can_approve_demands: true, name: '派发人' };
const alice = { id: 2, role: '成员', name: '甲' };
const bob = { id: 3, role: '成员', name: '乙' };

function fixture(t, start = '2026-12-01T09:00:00') {
  t.mock.timers.enable({ apis: ['Date'], now: time(start) });
  const directory = mkdtempSync(join(tmpdir(), 'fae-auto-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = openStore(directory);
  store.update(db => {
    for (const user of [admin, alice, bob]) {
      db.users.push({ ...user });
      db.profiles.push({ id: user.id, owner_id: user.id, display_name: user.name, status: '在职' });
    }
  });
  return {
    store,
    records: openRecords(store, {}),
    setTime: local => t.mock.timers.setTime(time(local))
  };
}

function createDemand(records) {
  return records.query(admin, {
    table: 'demands',
    op: 'insert',
    payload: { proj: 'SQ68', proposer: '客户', descr: '自动规划验证' }
  }).data[0];
}

function dispatchSingle(records, source, assignee, { pri = '立即', estimatedHours = null } = {}) {
  return records.dispatchDemand(admin, {
    demandId: source.id,
    dispatchKey: randomUUID(),
    files: [],
    estimatedHours,
    task: { assignee_id: assignee.id, pri, device_type: 'POS', task_kind: 'W', desc: '处理需求' }
  }).task;
}

test('auto-plan defaults to off, persists per user, and caps default hours at 8', t => {
  const { store, records } = fixture(t);
  assert.deepEqual(publicAutoPlan(store.read().users.find(u => u.id === alice.id)), { enabled: false, default_hours: null });

  assert.throws(() => records.updateAutoPlan(alice, { enabled: true, default_hours: 8.01 }), /0\.01 到 8 小时/);
  assert.throws(() => records.updateAutoPlan(alice, { enabled: true, default_hours: 0 }), /0\.01 到 8 小时/);
  assert.throws(() => records.updateAutoPlan(alice, { enabled: true, default_hours: 1.234 }), /0\.01 到 8 小时/);

  const saved = records.updateAutoPlan(alice, { enabled: true, default_hours: 4.5 });
  assert.deepEqual(saved.auto_plan, { enabled: true, default_hours: 4.5 });
  assert.deepEqual(publicAutoPlan(store.read().users.find(u => u.id === alice.id)), { enabled: true, default_hours: 4.5 });
  assert.deepEqual(publicAutoPlan(store.read().users.find(u => u.id === bob.id)), { enabled: false, default_hours: null });
});

test('auto-plans tasks with dispatcher-set estimated hours (>8h allowed) and optional default hours when due', t => {
  const { store, records, setTime } = fixture(t, '2026-12-01T09:00:00');
  records.updateAutoPlan(alice, { enabled: true, default_hours: null });
  records.updateAutoPlan(bob, { enabled: true, default_hours: 3 });

  const withEstimate = dispatchSingle(records, createDemand(records), alice, { pri: '立即', estimatedHours: 12 });
  const withoutEstimateAlice = dispatchSingle(records, createDemand(records), alice, { pri: '立即', estimatedHours: null });
  const withoutEstimateBob = dispatchSingle(records, createDemand(records), bob, { pri: '立即', estimatedHours: null });
  const lowPriBob = dispatchSingle(records, createDemand(records), bob, { pri: '低', estimatedHours: 2 });

  // Before response deadline (10:00), nothing triggers.
  setTime('2026-12-01T09:59:00');
  assert.deepEqual(records.processAutoPlans(), []);

  // At 10:01 (after 1h response window for 立即), eligible tasks auto-start at exact response_due_at.
  setTime('2026-12-01T10:01:00');
  const startedIds = records.processAutoPlans();
  assert.deepEqual(startedIds.sort((a, b) => a - b), [withEstimate.id, withoutEstimateBob.id].sort((a, b) => a - b));

  const db = store.read();
  const aliceTask = db.tasks.find(row => row.id === withEstimate.id);
  assert.equal(aliceTask.status, '开发中');
  assert.equal(aliceTask.planned_hours, 12);
  assert.equal(aliceTask.auto_planned, true);
  assert.equal(aliceTask.started_at, withEstimate.response_due_at);
  assert.equal(aliceTask.planning_confirmed_at, withEstimate.response_due_at);

  const bobTask = db.tasks.find(row => row.id === withoutEstimateBob.id);
  assert.equal(bobTask.status, '开发中');
  assert.equal(bobTask.planned_hours, 3);
  assert.equal(bobTask.auto_planned, true);

  // Alice had no default_hours so her unestimated task remains 待规划; low priority never auto-plans.
  assert.equal(db.tasks.find(row => row.id === withoutEstimateAlice.id).status, '待规划');
  assert.equal(db.tasks.find(row => row.id === lowPriBob.id).status, '待规划');

  // System history and notifications are created for assignee and dispatcher.
  const history = db.taskHistory[withEstimate.id].rows;
  assert.ok(history.some(entry => entry.actor_name === '系统' && entry.summary.includes('系统自动规划')));
  const notices = db.messages.filter(msg => msg.event === 'auto_planned' && msg.target_id === withEstimate.id);
  assert.deepEqual(notices.map(msg => msg.recipient_id).sort((a, b) => a - b), [admin.id, alice.id]);
});

test('auto-plan ignores pre-rollout tasks, already-overdue tasks at toggle time, and members on leave', t => {
  const { store, records, setTime } = fixture(t, '2026-12-01T09:00:00');

  // Simulate a task created before the feature rolled out.
  const legacyTask = dispatchSingle(records, createDemand(records), alice, { pri: '高', estimatedHours: 2 });
  store.update(db => {
    db.tasks.find(row => row.id === legacyTask.id).created_at = new Date(time('2026-12-01T08:00:00')).toISOString();
  });

  // Create a post-rollout task that becomes overdue BEFORE alice turns on auto-plan.
  const missedTask = dispatchSingle(records, createDemand(records), alice, { pri: '立即', estimatedHours: 2 });

  // Advance past missedTask's 10:00 response deadline, then enable auto-plan at 10:30.
  setTime('2026-12-01T10:30:00');
  records.updateAutoPlan(alice, { enabled: true, default_hours: 2 });
  records.updateAutoPlan(bob, { enabled: true, default_hours: 2 });
  store.update(db => {
    db.profiles.find(p => p.owner_id === bob.id).status = '请假';
  });
  const leaveTask = dispatchSingle(records, createDemand(records), bob, { pri: '立即', estimatedHours: 2 });

  // Advance well past all deadlines (next day). None of these three should auto-plan.
  setTime('2026-12-02T11:00:00');
  assert.deepEqual(records.processAutoPlans(), []);
  const db = store.read();
  assert.equal(db.tasks.find(row => row.id === legacyTask.id).status, '待规划');
  assert.equal(db.tasks.find(row => row.id === missedTask.id).status, '待规划');
  assert.equal(db.tasks.find(row => row.id === leaveTask.id).status, '待规划');
});

test('workflow successor auto-plans only after activation and response deadline', t => {
  const { store, records, setTime } = fixture(t, '2026-12-01T09:00:00');
  records.updateAutoPlan(bob, { enabled: true, default_hours: null });
  const shape = records.changeWorkflowTemplate(admin, {
    action: 'add',
    name: '两步流程',
    description: '',
    nodes: [
      { key: 'n1', title: '收样', desc: '收样说明', pri: '中', estimated_hours: 2, predecessors: [] },
      { key: 'n2', title: '维修', desc: '维修说明', pri: '立即', estimated_hours: 5, predecessors: ['n1'] }
    ]
  }).workflow;
  const source = createDemand(records);
  const [first, second] = records.dispatchDemand(admin, {
    demandId: source.id,
    dispatchKey: randomUUID(),
    files: [],
    workflow: {
      template_id: shape.id,
      nodes: [
        { key: 'n1', assignee_id: alice.id, pri: '中', estimated_hours: 2, desc: '收样说明' },
        { key: 'n2', assignee_id: bob.id, pri: '立即', estimated_hours: 5, desc: '维修说明' }
      ]
    }
  }).tasks;

  // Still blocked -> cannot auto-plan.
  setTime('2026-12-01T11:00:00');
  assert.deepEqual(records.processAutoPlans(), []);

  // Alice finishes step 1 at 14:00 -> step 2 activates with response_due_at 15:00.
  setTime('2026-12-01T14:00:00');
  const { startToken } = records.previewTaskPlan(alice, { taskId: first.id });
  records.startTask(alice, { taskId: first.id, startToken, plannedHours: 2 });
  const firstRow = store.read().tasks.find(row => row.id === first.id);
  records.completeTask(alice, { taskId: first.id, expectedVersion: firstRow.revision, changes: { result: '完成' }, files: [] });
  assert.equal(store.read().tasks.find(row => row.id === second.id).status, '待规划');

  // At 15:01, step 2 auto-plans with its 5h estimated_hours.
  setTime('2026-12-01T15:01:00');
  assert.deepEqual(records.processAutoPlans(), [second.id]);
  const activated = store.read().tasks.find(row => row.id === second.id);
  assert.equal(activated.status, '开发中');
  assert.equal(activated.planned_hours, 5);
  assert.equal(activated.auto_planned, true);
});
