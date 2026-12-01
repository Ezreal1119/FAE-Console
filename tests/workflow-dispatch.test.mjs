import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

const time = local => Date.parse(local + '+08:00');
const dispatcher = { id: 1, role: '管理员', primary_admin: true, can_approve_demands: true, name: '派发人' };
const alice = { id: 2, role: '成员', name: '甲' };
const bob = { id: 3, role: '成员', name: '乙' };
const carol = { id: 4, role: '成员', name: '丙' };

function fixture(t, start = '2026-12-01T09:10:00') {
  t.mock.timers.enable({ apis: ['Date'], now: time(start) });
  const directory = mkdtempSync(join(tmpdir(), 'fae-workflow-dispatch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = openStore(directory);
  store.update(db => {
    for (const user of [dispatcher, alice, bob, carol]) {
      db.users.push(user);
      db.profiles.push({ id: user.id, owner_id: user.id, display_name: user.name, status: '在职' });
    }
  });
  return { store, records: openRecords(store, {}), setTime: local => t.mock.timers.setTime(time(local)) };
}

const node = (key, title, predecessors = [], hours = 2, pri = '中') => ({
  key, title, desc: title + '的说明', pri, estimated_hours: hours, predecessors
});

function template(records, nodes) {
  return records.changeWorkflowTemplate(dispatcher, { action: 'add', name: '标准流程', description: '', nodes }).workflow;
}

function demand(records) {
  return records.query(dispatcher, { table: 'demands', op: 'insert', payload: {
    proj: 'SQ68', proposer: '客户', descr: '整机维修'
  } }).data[0];
}

function dispatch(records, source, workflow, key = randomUUID()) {
  return records.dispatchDemand(dispatcher, { demandId: source.id, dispatchKey: key, files: [], workflow });
}

function nodesFor(templateRow, people) {
  return templateRow.nodes.map((row, index) => ({
    key: row.key,
    assignee_id: people[index % people.length].id,
    pri: row.pri,
    estimated_hours: row.estimated_hours,
    desc: row.desc
  }));
}

function startAndComplete(records, store, member, taskId) {
  const { startToken } = records.previewTaskPlan(member, { taskId });
  records.startTask(member, { taskId, startToken, plannedHours: 2 });
  const current = store.read().tasks.find(task => task.id === taskId);
  records.completeTask(member, { taskId, expectedVersion: current.revision, changes: { result: '完成' }, files: [] });
}

test('a serial workflow creates a batch of tasks and only starts the clock on the root', t => {
  const { records, store } = fixture(t);
  const shape = template(records, [node('n1', '收样'), node('n2', '维修', ['n1']), node('n3', '测试', ['n2'])]);
  const source = demand(records);
  const result = dispatch(records, source, { template_id: shape.id, nodes: nodesFor(shape, [alice, bob, carol]) });

  assert.equal(result.tasks.length, 3);
  assert.deepEqual(result.tasks.map(task => task.code), ['STD-20261201001A', 'STD-20261201001B', 'STD-20261201001C']);
  assert.deepEqual(result.tasks.map(task => task.status), ['待规划', '等待前置', '等待前置']);
  assert.equal(result.tasks[0].task_kind, 'W');
  assert.equal(result.tasks[0].proj, 'SQ68');

  const [first, second] = result.tasks;
  assert.ok(first.response_due_at);
  assert.equal(second.response_due_at, null);
  assert.equal(second.first_assigned_at, null);

  // A blocked task cannot be planned early.
  assert.throws(() => records.previewTaskPlan(bob, { taskId: second.id }), /待规划/);

  // The requirement attachment stays at the demand level.
  assert.equal(store.read().demands.find(row => row.id === source.id).approval_status === 'rejected', false);
});

test('completing a predecessor activates the next step and starts its clock from that moment', t => {
  const { records, store, setTime } = fixture(t);
  const shape = template(records, [node('n1', '收样'), node('n2', '维修', ['n1'])]);
  const source = demand(records);
  const [first, second] = dispatch(records, source, { template_id: shape.id, nodes: nodesFor(shape, [alice, bob]) }).tasks;

  // Finishing the first step the next morning proves the clock starts at activation,
  // not when the batch was dispatched.
  setTime('2026-12-02T10:00:00');
  startAndComplete(records, store, alice, first.id);
  const activated = store.read().tasks.find(task => task.id === second.id);

  assert.equal(activated.status, '待规划');
  assert.equal(activated.first_assigned_at, new Date(time('2026-12-02T10:00:00')).toISOString());
  assert.equal(activated.response_started_at, new Date(time('2026-12-02T10:00:00')).toISOString());
  assert.ok(activated.response_due_at);
});

test('parallel branches activate independently and the merge waits for both', t => {
  const { records, store } = fixture(t);
  const shape = template(records, [
    node('n1', '收样'),
    node('n2', '硬件', ['n1']),
    node('n3', '软件', ['n1']),
    node('n4', '联调', ['n2', 'n3'])
  ]);
  const source = demand(records);
  const [root, hardware, software, merge] = dispatch(records, source, {
    template_id: shape.id, nodes: nodesFor(shape, [alice, alice, bob, carol])
  }).tasks;

  startAndComplete(records, store, alice, root.id);
  assert.equal(store.read().tasks.find(task => task.id === hardware.id).status, '待规划');
  assert.equal(store.read().tasks.find(task => task.id === software.id).status, '待规划');
  assert.equal(store.read().tasks.find(task => task.id === merge.id).status, '等待前置');

  startAndComplete(records, store, alice, hardware.id);
  assert.equal(store.read().tasks.find(task => task.id === merge.id).status, '等待前置');

  startAndComplete(records, store, bob, software.id);
  assert.equal(store.read().tasks.find(task => task.id === merge.id).status, '待规划');
});

test('deleting a step reconnects its successors instead of stranding them', t => {
  const { records, store } = fixture(t);
  const shape = template(records, [node('n1', '收样'), node('n2', '维修', ['n1']), node('n3', '测试', ['n2'])]);
  const source = demand(records);
  const [root, middle, last] = dispatch(records, source, {
    template_id: shape.id, nodes: nodesFor(shape, [alice, bob, carol])
  }).tasks;

  records.query(dispatcher, { table: 'tasks', op: 'delete', eq: ['id', middle.id] });

  const remaining = store.read().tasks.filter(task => task.workflow_batch_id === root.workflow_batch_id);
  assert.equal(remaining.length, 2);
  assert.deepEqual(remaining.find(task => task.id === last.id).workflow_predecessors, [root.id]);
  assert.equal(remaining.find(task => task.id === last.id).status, '等待前置');

  startAndComplete(records, store, alice, root.id);
  assert.equal(store.read().tasks.find(task => task.id === last.id).status, '待规划');
});

test('dispatch is idempotent per key and refuses a second, different batch', t => {
  const { records } = fixture(t);
  const shape = template(records, [node('n1', '收样')]);
  const source = demand(records);
  const key = randomUUID();
  const first = dispatch(records, source, { template_id: shape.id, nodes: nodesFor(shape, [alice]) }, key);
  const retry = dispatch(records, source, { template_id: shape.id, nodes: nodesFor(shape, [alice]) }, key);

  assert.deepEqual(retry.tasks.map(task => task.id), first.tasks.map(task => task.id));
  assert.throws(() => dispatch(records, source, { template_id: shape.id, nodes: nodesFor(shape, [alice]) }), /已经派发/);
});
