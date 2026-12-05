import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

const engineer = { id: 2, name: '工程师', role: '成员', permissions: ['auto_approve'] };
const approver = { id: 3, name: '审批人', role: '成员', permissions: ['approve_workflows'] };
const dispatcher = { id: 4, name: '派发人', role: '成员', permissions: ['manage_demands'] };
const other = { id: 5, name: '其他成员', role: '成员' };
const primary = { id: 1, name: '管理员', role: '管理员', primary_admin: true };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fae-member-demands-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.update(db => {
    db.projects = [{ id: 1, name: '项目甲', project_type: 'SKD', device_type: 'POS' }];
    for (const user of [primary, engineer, approver, dispatcher, other]) {
      db.users.push({ ...user, account: 'test-' + user.id });
      db.profiles.push({ id: user.id, owner_id: user.id, display_name: user.name, status: '在职' });
    }
  });
  return { store, records: openRecords(store) };
}

const submission = {
  project_id: 1, dispatcher_id: dispatcher.id, suggested_assignee_id: engineer.id,
  proposer: '项目', descr: '核对接口定义', delivery_description: '接口清单'
};

function demandDetail(records, user, id) {
  return records.query(user, { table: 'demands', op: 'select', eq: ['id', id] }).data[0];
}

function pendingFile(store, user) {
  const id = randomUUID();
  store.update(db => db.attachments.push({
    id, kind: 'requirement', uploaded_by: user.id, state: 'pending', created_at: Date.now(), size: 42
  }));
  return { id, name: '要求.pdf' };
}

test('member demand goes through approval before the selected person can dispatch', t => {
  const { records, store } = fixture(t);
  const file = pendingFile(store, engineer);
  const { demand } = records.submitMemberDemand(engineer, {
    ...submission, files: [file], approval_status: 'approved', creator_id: other.id
  });
  const dispatch = {
    demandId: demand.id, dispatchKey: randomUUID(),
    task: { task_kind: 'W', assignee_id: engineer.id, device_type: 'POS', pri: '中' }
  };
  assert.equal(demand.approval_status, 'pending');
  assert.equal(demand.creator_id, engineer.id);
  assert.equal(demand.suggested_assignee_name, engineer.name);
  assert.deepEqual(records.myDemands(engineer).data.map(row => row.id), [demand.id]);
  assert.deepEqual(records.myDemands(dispatcher).data, []);
  assert.equal(demandDetail(records, other, demand.id), undefined);
  assert.equal(records.demandAttachmentForDownload(engineer, demand.id, file.id).id, file.id);
  assert.throws(() => records.demandAttachmentForDownload(other, demand.id, file.id), { status: 404 });
  assert.throws(() => records.dispatchDemand(dispatcher, dispatch), { status: 409 });
  assert.throws(() => records.dispatchDemand(other, dispatch), { status: 404 });
  assert.throws(() => records.reviewDemand(dispatcher, { demandId: demand.id, decision: 'approve' }), { status: 403 });
  assert.equal(records.listMessages(approver).messages[0].target_id, demand.id);
  assert.deepEqual(records.listMessages(dispatcher).messages, []);

  records.reviewDemand(approver, { demandId: demand.id, decision: 'approve' });
  assert.equal(records.listMessages(dispatcher).messages[0].target_id, demand.id);
  assert.equal(records.listMessages(engineer).messages[0].event, 'approved');
  assert.equal(demandDetail(records, dispatcher, demand.id).can_dispatch, true);
  assert.throws(() => records.dispatchDemand(approver, dispatch), { status: 403 });
  const { task } = records.dispatchDemand(dispatcher, dispatch);
  assert.equal(task.desc, '核对接口定义\n\n交付内容：接口清单');
  assert.equal(task.project_id, 1);
  assert.equal(task.assignee_id, engineer.id);
  assert.equal(demandDetail(records, engineer, demand.id).linked_tasks[0].id, task.id);
  const taskQuery = { table: 'tasks', op: 'select', eq: ['id', task.id] };
  assert.deepEqual(records.query(other, taskQuery).data, []);
  assert.equal(records.query(engineer, taskQuery).data[0].canAppendRequirement, false);
  assert.equal(records.dispatchDemand(dispatcher, dispatch).task.id, task.id);
  assert.throws(() => records.dispatchDemand(dispatcher, { ...dispatch, dispatchKey: randomUUID() }), { status: 409 });
  assert.equal(store.read().tasks.filter(row => row.demand_id === demand.id).length, 1);
});

test('only the creator can correct and resubmit a rejected member demand, keeping its files', t => {
  const { records, store } = fixture(t);
  const file = pendingFile(store, engineer);
  const { demand } = records.submitMemberDemand(engineer, { ...submission, files: [file] });
  assert.throws(() => records.reviewDemand(approver, { demandId: demand.id, decision: 'reject' }), { status: 400 });
  records.reviewDemand(approver, { demandId: demand.id, decision: 'reject', reason: '请补充交付物' });
  assert.equal(demandDetail(records, engineer, demand.id).reject_reason, '请补充交付物');
  const updated = { ...submission, demandId: demand.id, delivery_description: '接口清单及测试报告' };
  assert.throws(() => records.resubmitDemand(other, updated), { status: 404 });
  const { demand: resubmitted } = records.resubmitDemand(engineer, updated);
  assert.equal(resubmitted.id, demand.id);
  assert.equal(resubmitted.approval_status, 'pending');
  assert.equal(resubmitted.reject_reason, null);
  assert.equal(resubmitted.delivery_description, '接口清单及测试报告');
  assert.equal(resubmitted.attachments[0].id, file.id);
});

test('member demand submission validates choices and cannot bind someone else’s file', t => {
  const { records, store } = fixture(t);
  assert.deepEqual(records.memberDemandChoices().dispatchers.map(user => user.id), [dispatcher.id]);
  assert.throws(() => records.submitMemberDemand(engineer, { ...submission, project_id: 99 }), { status: 409 });
  assert.throws(() => records.submitMemberDemand(engineer, { ...submission, dispatcher_id: other.id }), { status: 409 });
  const file = pendingFile(store, other);
  assert.throws(() => records.submitMemberDemand(engineer, { ...submission, files: [file] }), { status: 400 });
  assert.deepEqual(records.myDemands(engineer).data, []);
  assert.deepEqual(records.listMessages(approver).messages, []);
  assert.equal(store.read().attachments[0].state, 'pending');
});

test('the primary admin can dispatch when the selected dispatcher has left', t => {
  const { records, store } = fixture(t);
  const { demand } = records.submitMemberDemand(engineer, submission);
  store.update(db => { db.profiles.find(row => row.owner_id === dispatcher.id).status = '已离职'; });
  assert.deepEqual(records.memberDemandChoices().dispatchers, []);
  records.reviewDemand(approver, { demandId: demand.id, decision: 'approve' });
  assert.deepEqual(records.listMessages(dispatcher).messages, []);
  assert.equal(records.listMessages(primary).messages[0].event, 'delegated');
  const request = {
    demandId: demand.id, dispatchKey: randomUUID(),
    task: { task_kind: 'W', assignee_id: engineer.id, device_type: 'POS', pri: '中' }
  };
  assert.throws(() => records.dispatchDemand(dispatcher, request), { status: 403 });
  assert.equal(records.dispatchDemand(primary, request).task.creator_id, primary.id);
});

test('regular demand creation and project stage auto-dispatch keep their existing flows', t => {
  const { records, store } = fixture(t);
  const { data: [direct] } = records.query(primary, {
    table: 'demands', op: 'insert', payload: { proj: '项目甲', proposer: '客户', descr: '常规建单' }
  });
  assert.equal(direct.approval_status, 'approved');
  assert.equal(direct.can_dispatch, true);
  store.update(db => {
    db.projects[0].npi_manager_id = engineer.id;
    db.projectRequirements = {
      1: { 立项: { rows: [{ code: '001', description: '评估', deliverable: '评估报告', planned_hours: 2 }] } }
    };
  });
  const { demand, task } = records.pushProjectRequirement(primary, { projectId: 1, stage: '立项', code: '001' });
  assert.equal(demand.is_project_demand, true);
  assert.equal(task.task_kind, 'P');
  assert.equal(task.assignee_id, engineer.id);
  assert.equal(demandDetail(records, other, demand.id).id, demand.id);
});
