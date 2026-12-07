import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

const engineer = { id: 2, name: '工程师', role: '成员' };
const approver = { id: 3, name: '审批人', role: '成员', permissions: ['approve_workflows'] };
const other = { id: 5, name: '其他成员', role: '成员' };
const npi = { id: 6, name: '项目 NPI', role: '成员' };
const primary = { id: 1, name: '管理员', role: '管理员', primary_admin: true };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fae-demand-termination-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.update(db => {
    db.projects = [{ id: 1, name: '项目甲', project_type: 'SKD', device_type: 'POS', npi_manager_id: npi.id }];
    for (const user of [primary, engineer, approver, other, npi]) {
      db.users.push({ ...user, account: 'test-' + user.id });
      db.profiles.push({ id: user.id, owner_id: user.id, display_name: user.name, status: '在职' });
    }
  });
  return { store, records: openRecords(store) };
}

const submission = {
  project_id: 1, suggested_assignee_id: engineer.id,
  proposer: '项目', descr: '核对接口定义', delivery_description: '接口清单'
};

function submit(records) {
  return records.submitMemberDemand(engineer, submission).demand;
}

function demandRow(store, id) {
  return store.read().demands.find(row => row.id === id);
}

function dispatchTask(records, demand) {
  return records.dispatchDemand(npi, {
    demandId: demand.id, dispatchKey: randomUUID(),
    task: { task_kind: 'P', assignee_id: engineer.id, device_type: 'POS', pri: '中' }
  }).task;
}

test('the creator terminates a demand that has not been dispatched', t => {
  const { store, records } = fixture(t);
  const demand = submit(records);
  assert.equal(demand.approval_status, 'approved');
  const result = records.terminateDemand(engineer, { demandId: demand.id, reason: '需求填写有误' });
  assert.equal(result.demand.approval_status, 'terminated');
  assert.equal(result.demand.terminate_reason, '需求填写有误');
  assert.equal(result.demand.terminated_by_name, engineer.name);
  assert.equal(result.count, 0);
  const stored = demandRow(store, demand.id);
  assert.equal(stored.approval_status, 'terminated');
  assert.equal(stored.terminated_by_id, engineer.id);
  assert.equal(records.query(engineer, { table: 'demands', op: 'select', eq: ['id', demand.id] }).data[0].can_dispatch, false);
  assert.equal(records.query(engineer, { table: 'demands', op: 'select', eq: ['id', demand.id] }).data[0].can_terminate, false);
  assert.ok(records.listMessages(npi).messages.some(message => message.title === `需求已终止：${demand.code}`));
  assert.throws(() => records.dispatchDemand(npi, {
    demandId: demand.id, dispatchKey: randomUUID(),
    task: { task_kind: 'P', assignee_id: engineer.id, device_type: 'POS', pri: '中' }
  }), { status: 409 });
  assert.throws(() => records.reviewDemand(approver, { demandId: demand.id, decision: 'approve' }), { status: 409 });
});

test('other members cannot terminate or delete the demand', t => {
  const { records } = fixture(t);
  const demand = submit(records);
  assert.throws(() => records.terminateDemand(other, { demandId: demand.id, reason: '无关人员' }), { status: 404 });
  assert.throws(() => records.query(approver, { table: 'demands', op: 'delete', eq: ['id', demand.id] }), { status: 403 });
});

test('terminating a demand cascades to tasks that have not started', t => {
  const { store, records } = fixture(t);
  const demand = submit(records);
  const task = dispatchTask(records, demand);
  assert.equal(task.status, '待规划');
  const result = records.terminateDemand(approver, { demandId: demand.id, reason: '项目取消' });
  assert.equal(result.count, 1);
  assert.equal(result.demand.approval_status, 'terminated');
  const storedTask = store.read().tasks.find(row => row.id === task.id);
  assert.equal(storedTask.status, '已终止');
  assert.match(storedTask.terminate_reason, /需求已终止/);
  assert.ok(records.listMessages(engineer).messages.some(message => message.event === 'terminated'));
});

test('a demand with a running task cannot be terminated until the task stops', t => {
  const { store, records } = fixture(t);
  const demand = submit(records);
  const task = dispatchTask(records, demand);
  const { startToken } = records.previewTaskPlan(engineer, { taskId: task.id });
  records.startTask(engineer, { taskId: task.id, startToken, plannedHours: 1 });
  assert.throws(() => records.terminateDemand(approver, { demandId: demand.id, reason: '无法继续' }), { status: 409 });
  assert.throws(() => records.terminateDemand(primary, { demandId: demand.id, reason: '强行终止' }), { status: 409 });
  assert.equal(demandRow(store, demand.id).approval_status, 'approved');
});

test('terminating a project demand releases its stage requirement', t => {
  const { store, records } = fixture(t);
  store.update(db => {
    db.projectRequirements = { 1: { 立项: { rows: [{ code: 'REQ-01', description: '样机', pushed: true }] } } };
    db.demands.push({
      id: db.seq.demand++, creator_id: primary.id, owner_id: primary.id, owner_name: primary.name,
      proj: '项目甲', project_id: 1, code: 'REQ-TEST-01', descr: '样机制作',
      approval_status: 'approved', source_requirement_code: 'REQ-01', created_at: new Date().toISOString()
    });
  });
  const demand = store.read().demands.at(-1);
  records.terminateDemand(primary, { demandId: demand.id, reason: '阶段调整' });
  assert.equal(store.read().projectRequirements[1].立项.rows[0].pushed, false);
});
