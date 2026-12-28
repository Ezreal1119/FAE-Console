import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';
import { openWecomNotifications } from '../backend/wecom-notifications.mjs';
import { calculateTaskOverdue, plannedCompletion, taskTimings } from '../public/task-planning.mjs';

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

  // Non-assignees still cannot start a waiting task, while its assignee can preview an early start.
  assert.throws(() => records.previewTaskPlan(alice, { taskId: second.id }), /负责人/);
  assert.ok(records.previewTaskPlan(bob, { taskId: second.id }).startToken);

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
  const shape = template(records, [node('n1', '收样'), node('n2', '维修', ['n1']), node('n3', '测试', ['n2'])]);
  const source = demand(records);
  const key = randomUUID();
  const first = dispatch(records, source, { template_id: shape.id, nodes: nodesFor(shape, [alice, bob, carol]) }, key);
  const retry = dispatch(records, source, { template_id: shape.id, nodes: nodesFor(shape, [alice, bob, carol]) }, key);

  assert.deepEqual(retry.tasks.map(task => task.id), first.tasks.map(task => task.id));
  assert.deepEqual(first.demand.linked_tasks.map(task => task.code), first.tasks.map(task => task.code));
  assert.throws(() => dispatch(records, source, { template_id: shape.id, nodes: nodesFor(shape, [alice, bob, carol]) }), /已经派发/);
});

test('wecom group notifications skip blocked nodes at dispatch and transfer, then queue on activation', t => {
  const { store } = fixture(t);
  const wecom = openWecomNotifications(store, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key');
  const records = openRecords(store, { recordTaskChange: wecom.recordTaskChange });
  const shape = template(records, [node('n1', '收样'), node('n2', '维修', ['n1'])]);
  const source = demand(records);
  const [first, second] = dispatch(records, source, {
    template_id: shape.id, nodes: nodesFor(shape, [alice, bob])
  }).tasks;

  // Only the root step is queued at dispatch time; the blocked successor stays quiet.
  assert.deepEqual((store.read().wecomNotifications ?? []).map(item => [item.taskId, item.kind]), [[first.id, 'dispatch']]);

  // Transferring a waiting task must not start its clock or send a group mention.
  records.transferTask(dispatcher, { taskId: second.id, assignee_id: carol.id, expectedVersion: second.version });
  const transferred = store.read().tasks.find(task => task.id === second.id);
  assert.equal(transferred.assignee_id, carol.id);
  assert.equal(transferred.first_assigned_at, null);
  assert.equal(transferred.response_due_at, null);
  assert.deepEqual((store.read().wecomNotifications ?? []).map(item => [item.taskId, item.kind]), [[first.id, 'dispatch']]);

  // Completing the predecessor activates the next step and queues its group dispatch notice.
  startAndComplete(records, store, alice, first.id);
  assert.deepEqual(
    (store.read().wecomNotifications ?? []).map(item => [item.taskId, item.kind, item.owner]),
    [[first.id, 'dispatch', alice.id], [second.id, 'dispatch', carol.id]]
  );
});

test('demand-level requirement attachments are visible and downloadable from every workflow step', t => {
  const { records, store } = fixture(t);
  const shape = template(records, [node('n1', '收样'), node('n2', '维修', ['n1'])]);
  const source = demand(records);
  store.update(db => {
    db.attachments.push({
      id: 'req-file-1',
      demand_id: source.id,
      task_id: null,
      kind: 'requirement',
      state: 'bound',
      name: '需求说明.pdf',
      size: 1024,
      created_at: '2026-12-01T01:00:00.000Z'
    });
  });

  const [first, second] = dispatch(records, source, {
    template_id: shape.id, nodes: nodesFor(shape, [alice, bob])
  }).tasks;

  assert.equal(first.attachments.some(file => file.id === 'req-file-1'), true);
  assert.equal(second.attachments.some(file => file.id === 'req-file-1'), true);
  assert.equal(records.taskList(bob).items.find(item => item.id === second.id).has_requirement_files, true);
  assert.equal(records.attachmentForDownload(bob, second.id, 'req-file-1').name, '需求说明.pdf');

  // Appending another file to the dispatched demand shares it without binding to only one step,
  // and only notifies active (non-blocked) assignees.
  const secondFileId = randomUUID();
  store.update(db => {
    db.attachments.push({
      id: secondFileId,
      uploaded_by: dispatcher.id,
      state: 'pending',
      kind: 'requirement',
      name: '补充规格.pdf',
      size: 2048,
      created_at: Date.now()
    });
  });
  records.appendDemandAttachments(dispatcher, { demandId: source.id, files: [{ id: secondFileId, name: '补充规格.pdf' }] });
  const secondAfter = records.query(bob, { table: 'tasks', op: 'select', eq: ['id', second.id] }).data[0];
  assert.equal(secondAfter.attachments.some(file => file.id === secondFileId), true);
  assert.equal(store.read().attachments.find(file => file.id === secondFileId).task_id ?? null, null);
  const fileNotices = (store.read().messages ?? []).filter(msg => msg.event === 'demand_files_added');
  assert.deepEqual(fileNotices.map(msg => msg.recipient_id), [alice.id]);

  // Deleting a demand-level requirement file removes it from all workflow steps.
  records.deleteDemandAttachment(dispatcher, { demandId: source.id, fileId: secondFileId });
  const secondDeleted = records.query(bob, { table: 'tasks', op: 'select', eq: ['id', second.id] }).data[0];
  assert.equal(secondDeleted.attachments.some(file => file.id === secondFileId), false);
});

test('workflow dispatch validates hour upper bound, notifies approver, and excludes blocked tasks from high-priority quick count', t => {
  const { records, store } = fixture(t);
  const subAdmin = { id: 5, role: '管理员', name: '委托派发管理员' };
  store.update(db => {
    db.users.push(subAdmin);
    db.profiles.push({ id: subAdmin.id, owner_id: subAdmin.id, display_name: subAdmin.name, status: '在职' });
  });
  const shape = template(records, [
    node('n1', '收样', [], 2, '中'),
    node('n2', '紧急维修', ['n1'], 2, '高')
  ]);
  const source = records.query(dispatcher, {
    table: 'demands',
    op: 'insert',
    payload: { proj: 'SQ68', proposer: '客户', descr: '整机维修', dispatcher_id: subAdmin.id }
  }).data[0];

  assert.throws(() => records.dispatchDemand(subAdmin, {
    demandId: source.id,
    dispatchKey: randomUUID(),
    files: [],
    workflow: {
      template_id: shape.id,
      nodes: nodesFor(shape, [alice, bob]).map((item, idx) => idx === 0 ? { ...item, estimated_hours: 10000 } : item)
    }
  }), /最大 9999 小时/);

  const dispatched = records.dispatchDemand(subAdmin, {
    demandId: source.id,
    dispatchKey: randomUUID(),
    files: [],
    workflow: { template_id: shape.id, nodes: nodesFor(shape, [alice, bob]) }
  });
  assert.equal(dispatched.tasks.length, 2);

  const approverNotices = (store.read().messages ?? []).filter(msg => msg.recipient_id === dispatcher.id && msg.event === 'dispatched');
  assert.equal(approverNotices.length, 1);
  assert.equal(approverNotices[0].target_type, 'demand');
  assert.equal(approverNotices[0].target_id, source.id);

  const list = records.taskList(dispatcher, { scope: 'all' });
  assert.equal(list.counts.high_priority, 0);
  assert.equal(list.items[0].status, '待规划');
  assert.equal(list.items[1].status, '等待前置');
});

test('blocked tasks hide timings, skip premature edit notices and workspace handled rows, expose predecessors, and workload counts estimates', t => {
  const { records, store } = fixture(t);
  const shape = template(records, [node('n1', '收样', [], 3), node('n2', '维修', ['n1'], 5)]);
  const source = demand(records);
  const [first, second] = dispatch(records, source, {
    template_id: shape.id, nodes: nodesFor(shape, [alice, bob])
  }).tasks;

  // Timings on a blocked task are all null (including exception_ms).
  assert.deepEqual(taskTimings(second), {
    response_ms: null, execution_ms: null, delivery_ms: null, exception_ms: null
  });

  // Predecessor summaries are exposed on the waiting step.
  assert.equal(second.workflow_predecessor_tasks.length, 1);
  assert.equal(second.workflow_predecessor_tasks[0].code, first.code);
  assert.equal(second.workflow_predecessor_tasks[0].status, '待规划');

  // Bob's workspace handled list does not show untouched waiting tasks yet.
  assert.equal(records.workspace(bob).handled.total, 0);

  // Editing description or estimate on a blocked step does not prematurely notify its assignee.
  records.query(dispatcher, { table: 'tasks', op: 'update', eq: ['id', second.id], payload: { desc: '更新说明', estimated_hours: 6 } });
  const prematureNotices = (store.read().messages ?? []).filter(msg => msg.recipient_id === bob.id);
  assert.equal(prematureNotices.length, 0);

  // Active workload counts planned/estimated hours on active tasks while excluding blocked tasks.
  assert.deepEqual(records.peopleWorkload(dispatcher).workload[alice.id], { count: 1, hours: 3 });
  assert.deepEqual(records.peopleWorkload(dispatcher).workload[bob.id], { count: 0, hours: 0 });
});

test('a waiting task can start early with zero response time, no overdue before predecessors finish, and deadline anchored upon predecessor completion', t => {
  const { store, setTime } = fixture(t, '2026-12-01T09:00:00');
  const wecom = openWecomNotifications(store, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key');
  const records = openRecords(store, { recordTaskChange: wecom.recordTaskChange });
  const shape = template(records, [node('n1', '改造样机', [], 10), node('n2', '测试样机', ['n1'], 5)]);
  const source = demand(records);
  const [first, second] = dispatch(records, source, {
    template_id: shape.id, nodes: nodesFor(shape, [alice, bob])
  }).tasks;

  // Alice starts step 1 at 09:00.
  const firstPlan = records.previewTaskPlan(alice, { taskId: first.id });
  records.startTask(alice, { taskId: first.id, startToken: firstPlan.startToken, plannedHours: 10 });

  // Bob starts step 2 early at 11:00 while step 1 is still in progress.
  setTime('2026-12-01T11:00:00');
  const earlyPlan = records.previewTaskPlan(bob, { taskId: second.id });
  const started = records.startTask(bob, { taskId: second.id, startToken: earlyPlan.startToken, plannedHours: 5 }).task;

  assert.equal(started.status, '开发中');
  assert.equal(started.early_started, true);
  assert.equal(started.planned_hours, 5);
  assert.equal(started.planned_due_at, null);
  assert.equal(started.canExtend, false);
  assert.equal(started.canReportException, false);
  assert.equal(taskTimings(started, time('2026-12-01T11:00:00')).response_ms, 0);
  // Early self-start must not trigger a duplicate WeCom group dispatch mention.
  assert.deepEqual((store.read().wecomNotifications ?? []).map(item => item.taskId), [first.id]);

  // At 17:30 (5h of work since 11:00: 1h morning + 4h afternoon), step 1 is still running -> step 2 is NOT overdue.
  const midAt = time('2026-12-01T17:30:00');
  const midRow = store.read().tasks.find(row => row.id === second.id);
  assert.deepEqual(calculateTaskOverdue(midRow, midAt), { is_overdue: false, overdue_ms: 0 });
  assert.equal(taskTimings(midRow, midAt).execution_ms, 5 * 60 * 60_000);

  // Next day at 10:00, Alice completes step 1 -> step 2's deadline is anchored to 10:00 + 5h working time (16:30).
  setTime('2026-12-02T10:00:00');
  const firstCurrent = store.read().tasks.find(row => row.id === first.id);
  records.completeTask(alice, { taskId: first.id, expectedVersion: firstCurrent.revision, changes: { result: '10台改造完成' }, files: [] });

  const anchored = records.query(bob, { table: 'tasks', op: 'select', eq: ['id', second.id] }).data[0];
  const expectedDue = plannedCompletion(new Date(time('2026-12-02T10:00:00')).toISOString(), 5);
  assert.equal(anchored.planned_due_at, expectedDue);
  assert.equal(anchored.canReportException, true);
  assert.ok((store.read().messages ?? []).some(msg => msg.recipient_id === bob.id && msg.title.includes('交期已确定')));

  // Before 16:30 -> not overdue; at 17:30 (1h after 16:30) -> 1h delivery overdue, 0 planning overdue.
  assert.deepEqual(calculateTaskOverdue(anchored, time('2026-12-02T16:00:00')), { is_overdue: false, overdue_ms: 0 });
  assert.deepEqual(calculateTaskOverdue(anchored, time('2026-12-02T17:30:00')), { is_overdue: true, overdue_ms: 60 * 60_000 });
});

test('early-started task can finish before predecessor without overdue, and deleting predecessor anchors deadline', t => {
  const { records, store, setTime } = fixture(t, '2026-12-01T09:00:00');
  const shape = template(records, [node('n1', '步骤A', [], 4), node('n2', '步骤B', ['n1'], 2), node('n3', '步骤C', ['n1'], 3)]);
  const source = demand(records);
  const [stepA, stepB, stepC] = dispatch(records, source, {
    template_id: shape.id, nodes: nodesFor(shape, [alice, bob, carol])
  }).tasks;

  // Bob early-starts B and completes it before A finishes -> 0 overdue.
  setTime('2026-12-01T10:00:00');
  const planB = records.previewTaskPlan(bob, { taskId: stepB.id });
  records.startTask(bob, { taskId: stepB.id, startToken: planB.startToken, plannedHours: 2 });
  const planC = records.previewTaskPlan(carol, { taskId: stepC.id });
  records.startTask(carol, { taskId: stepC.id, startToken: planC.startToken, plannedHours: 3 });

  setTime('2026-12-01T11:30:00');
  const currentB = store.read().tasks.find(row => row.id === stepB.id);
  const doneB = records.completeTask(bob, { taskId: stepB.id, expectedVersion: currentB.revision, changes: { result: '提前测完' }, files: [] }).task;
  assert.equal(doneB.status, '已完成');
  assert.equal(doneB.is_overdue, false);
  assert.equal(doneB.overdue_ms, 0);

  // Deleting A at 14:00 immediately anchors C's deadline to 14:00 + 3h (17:00) while leaving completed B untouched.
  setTime('2026-12-01T14:00:00');
  records.query(dispatcher, { table: 'tasks', op: 'delete', eq: ['id', stepA.id] });
  const anchoredC = store.read().tasks.find(row => row.id === stepC.id);
  assert.equal(anchoredC.planned_due_at, plannedCompletion(new Date(time('2026-12-01T14:00:00')).toISOString(), 3));
  assert.equal(store.read().tasks.find(row => row.id === stepB.id).status, '已完成');
});

test('workflow batch members have read-only access to sibling tasks and delivery downloads without write access', t => {
  const { records, store } = fixture(t);
  const outsider = { id: 9, role: '成员', name: '丁' };
  store.update(db => {
    db.users.push(outsider);
    db.profiles.push({ id: outsider.id, owner_id: outsider.id, display_name: outsider.name, status: '在职' });
  });
  const shape = template(records, [node('n1', '改样', [], 2), node('n2', '测试', ['n1'], 2)]);
  const source = demand(records);
  const [first, second] = dispatch(records, source, {
    template_id: shape.id, nodes: nodesFor(shape, [alice, bob])
  }).tasks;

  // Alice attaches a delivery file on step 1.
  const deliveryFileId = randomUUID();
  store.update(db => {
    db.attachments.push({
      id: deliveryFileId,
      task_id: first.id,
      kind: 'delivery',
      state: 'bound',
      name: '改造报告.pdf',
      size: 512,
      created_at: Date.now()
    });
  });

  // Bob sees step 1's code & id in the demand's linked_tasks and in step 2's predecessors.
  const bobDemand = records.query(bob, { table: 'demands', op: 'select', eq: ['id', source.id] }).data[0];
  assert.deepEqual(bobDemand.linked_tasks.map(row => row.code), [first.code, second.code]);
  assert.equal(bobDemand.linked_tasks[0].id, first.id);
  const bobSecond = records.query(bob, { table: 'tasks', op: 'select', eq: ['id', second.id] }).data[0];
  assert.equal(bobSecond.workflow_predecessor_tasks[0].id, first.id);

  // Bob can open step 1 read-only, download its delivery file, and read comments/history (read-only).
  const bobViewFirst = records.query(bob, { table: 'tasks', op: 'select', eq: ['id', first.id] }).data[0];
  assert.equal(bobViewFirst.code, first.code);
  assert.equal(bobViewFirst.attachments.some(file => file.id === deliveryFileId), true);
  assert.equal(records.attachmentForDownload(bob, first.id, deliveryFileId).name, '改造报告.pdf');
  assert.equal(records.listTaskComments(bob, { taskId: first.id }).canComment, false);

  // Step 1 stays out of Bob's task list, and Bob cannot modify or start step 1.
  assert.equal(records.taskList(bob).items.some(row => row.id === first.id), false);
  assert.throws(() => records.query(bob, { table: 'tasks', op: 'update', eq: ['id', first.id], payload: { desc: '越权修改' } }), /没有权限/);
  assert.throws(() => records.previewTaskPlan(bob, { taskId: first.id }), /负责人/);

  // An outsider not in the workflow batch still cannot read step 1 or download its file.
  assert.deepEqual(records.query(outsider, { table: 'tasks', op: 'select', eq: ['id', first.id] }).data, []);
  assert.throws(() => records.attachmentForDownload(outsider, first.id, deliveryFileId), /没有这份可下载的文件/);
});

test('parallel batch dispatch creates WS-coded tasks all in 待规划 with shared priority and optional estimates', t => {
  const { records } = fixture(t);
  const tpl = records.changeWorkflowTemplate(dispatcher, {
    action: 'add',
    name: '样机并行模板',
    description: '',
    default_pri: '高',
    nodes: [
      { key: 'n1', title: '改造', desc: '改造说明', estimated_hours: 4, assignee_id: alice.id, predecessors: [] },
      { key: 'n2', title: '测试', desc: '测试说明', estimated_hours: null, assignee_id: bob.id, predecessors: [] }
    ]
  }).workflow;
  const source = demand(records);
  const key = randomUUID();
  const dispatched = records.dispatchDemand(dispatcher, {
    demandId: source.id,
    dispatchKey: key,
    files: [],
    batch: {
      task_kind: 'W',
      pri: '高',
      device_type: 'POS',
      template_id: tpl.id,
      items: [
        { title: '改造', assignee_id: alice.id, estimated_hours: 4, desc: '改造说明' },
        { title: '测试', assignee_id: bob.id, estimated_hours: null, desc: '测试说明' }
      ]
    }
  });

  assert.equal(dispatched.tasks.length, 2);
  assert.deepEqual(dispatched.tasks.map(row => row.code), ['WS-20261201001A', 'WS-20261201001B']);
  assert.deepEqual(dispatched.tasks.map(row => row.status), ['待规划', '待规划']);
  assert.deepEqual(dispatched.tasks.map(row => row.pri), ['高', '高']);
  assert.deepEqual(dispatched.tasks.map(row => row.estimated_hours), [4, null]);
  assert.deepEqual(dispatched.tasks.map(row => row.desc), ['【改造】改造说明', '【测试】测试说明']);
  assert.equal(dispatched.tasks[0].workflow_batch_id, dispatched.tasks[1].workflow_batch_id);
  assert.ok(dispatched.tasks[0].response_due_at);
  assert.ok(dispatched.tasks[1].response_due_at);

  // Idempotent retry returns the same tasks in order.
  const retry = records.dispatchDemand(dispatcher, {
    demandId: source.id,
    dispatchKey: key,
    files: [],
    batch: {
      task_kind: 'W',
      pri: '高',
      device_type: 'POS',
      template_id: tpl.id,
      items: [
        { assignee_id: alice.id, estimated_hours: 4, desc: '改造\n\n改造说明' },
        { assignee_id: bob.id, estimated_hours: null, desc: '测试\n\n测试说明' }
      ]
    }
  });
  assert.deepEqual(retry.tasks.map(row => row.id), dispatched.tasks.map(row => row.id));

  // Sibling read-only access works across the WS batch.
  assert.equal(records.query(bob, { table: 'tasks', op: 'select', eq: ['id', dispatched.tasks[0].id] }).data[0].code, 'WS-20261201001A');
});

test('task assignee can manage helpers excluding same-demand assignees, and helpers can only upload/delete their own delivery files', t => {
  const { records, store } = fixture(t);
  const source = demand(records);
  const [taskA] = records.dispatchDemand(dispatcher, {
    demandId: source.id,
    dispatchKey: randomUUID(),
    files: [],
    batch: {
      task_kind: 'W',
      pri: '高',
      device_type: 'POS',
      items: [
        { title: '改造', assignee_id: alice.id, estimated_hours: 4, desc: '改造说明' },
        { title: '测试', assignee_id: bob.id, estimated_hours: 2, desc: '测试说明' }
      ]
    }
  }).tasks;

  // Cannot manage helpers while still 待规划.
  assert.throws(() => records.updateTaskHelpers(alice, { taskId: taskA.id, helper_ids: [carol.id] }), /进行中/);

  // Alice starts taskA.
  const plan = records.previewTaskPlan(alice, { taskId: taskA.id });
  records.startTask(alice, { taskId: taskA.id, startToken: plan.startToken, plannedHours: 4 });

  // Only assignee can manage helpers (dispatcher/admin cannot).
  assert.throws(() => records.updateTaskHelpers(dispatcher, { taskId: taskA.id, helper_ids: [carol.id] }), /只有当前任务负责人/);
  // Cannot add bob (another assignee on the same demand) or alice (self).
  assert.throws(() => records.updateTaskHelpers(alice, { taskId: taskA.id, helper_ids: [bob.id] }), /其他负责人/);
  assert.throws(() => records.updateTaskHelpers(alice, { taskId: taskA.id, helper_ids: [alice.id] }), /其他负责人/);

  // Alice adds carol as helper.
  const updated = records.updateTaskHelpers(alice, { taskId: taskA.id, helper_ids: [carol.id] }).task;
  assert.deepEqual(updated.helper_ids, [carol.id]);
  assert.ok(updated.helper_excluded_ids.includes(alice.id));
  assert.ok(updated.helper_excluded_ids.includes(bob.id));
  assert.ok((store.read().messages ?? []).some(msg => msg.recipient_id === carol.id && msg.event === 'helper_added'));

  // Carol sees taskA in taskList (without polluting quick counts), NOT in workspace todo or workload.
  const carolList = records.taskList(carol);
  assert.equal(carolList.items.some(row => row.id === taskA.id), true);
  assert.equal(carolList.counts.high_priority, 0);
  assert.equal(records.workspace(carol).todo.length, 0);
  assert.deepEqual(records.peopleWorkload(carol).workload[carol.id], { count: 0, hours: 0 });

  // Carol cannot complete, report exception, toggle status, or manage helpers.
  const carolTask = records.query(carol, { table: 'tasks', op: 'select', eq: ['id', taskA.id] }).data[0];
  assert.equal(carolTask.canManageHelpers, false);
  assert.equal(carolTask.canAppendDelivery, true);
  assert.throws(() => records.completeTask(carol, { taskId: taskA.id, expectedVersion: carolTask.version, changes: { result: '代完成' }, files: [] }), /未找到此任务|只有当前任务负责人/);
  assert.throws(() => records.changeTaskException(carol, { taskId: taskA.id, action: 'report', expectedVersion: carolTask.version, note: '异常' }), /只有当前任务负责人/);
  assert.throws(() => records.updateTaskHelpers(carol, { taskId: taskA.id, helper_ids: [] }), /只有当前任务负责人/);

  // Both alice and carol upload delivery files.
  const aliceFileId = randomUUID();
  const carolFileId = randomUUID();
  store.update(db => {
    db.attachments.push(
      { id: aliceFileId, uploaded_by: alice.id, state: 'pending', kind: 'delivery', name: '主责交付.pdf', size: 100, created_at: Date.now() },
      { id: carolFileId, uploaded_by: carol.id, state: 'pending', kind: 'delivery', name: '协助报告.pdf', size: 200, created_at: Date.now() }
    );
  });
  records.appendTaskAttachments(alice, { taskId: taskA.id, kind: 'delivery', files: [{ id: aliceFileId, name: '主责交付.pdf' }] });
  records.appendTaskAttachments(carol, { taskId: taskA.id, kind: 'delivery', files: [{ id: carolFileId, name: '协助报告.pdf' }] });
  assert.ok((store.read().messages ?? []).some(msg => msg.recipient_id === alice.id && msg.event === 'helper_files_added'));

  // Carol cannot delete alice's file, but can delete her own; alice can delete all.
  assert.throws(() => records.deleteTaskAttachment(carol, { taskId: taskA.id, fileId: aliceFileId }), /没有权限删除/);
  records.deleteTaskAttachment(carol, { taskId: taskA.id, fileId: carolFileId });

  const carolFile2 = randomUUID();
  store.update(db => {
    db.attachments.push({ id: carolFile2, uploaded_by: carol.id, state: 'pending', kind: 'delivery', name: '协助报告2.pdf', size: 200, created_at: Date.now() });
  });
  records.appendTaskAttachments(carol, { taskId: taskA.id, kind: 'delivery', files: [{ id: carolFile2, name: '协助报告2.pdf' }] });
  records.deleteTaskAttachment(alice, { taskId: taskA.id, fileId: carolFile2 });

  // Removing carol removes taskA from carol's taskList.
  records.updateTaskHelpers(alice, { taskId: taskA.id, helper_ids: [] });
  assert.equal(records.taskList(carol).items.some(row => row.id === taskA.id), false);
});

test('completed tasks allow delivery corrections but always retain a bound delivery', t => {
  const { records, store } = fixture(t);
  const shape = template(records, [node('n1', '收样'), node('n2', '维修', ['n1'])]);
  const [task] = dispatch(records, demand(records), {
    template_id: shape.id, nodes: nodesFor(shape, [alice, bob])
  }).tasks;
  const taskId = task.id;
  const { startToken } = records.previewTaskPlan(alice, { taskId });
  records.startTask(alice, { taskId, startToken, plannedHours: 2 });
  records.updateTaskHelpers(alice, { taskId, helper_ids: [carol.id] });
  function upload(user, name) {
    const id = randomUUID();
    store.update(db => db.attachments.push({
      id, name, uploaded_by: user.id, state: 'pending', kind: 'delivery', size: 100, created_at: Date.now()
    }));
    records.appendTaskAttachments(user, { taskId, kind: 'delivery', files: [{ id, name }] });
    return id;
  }
  const wrong = upload(alice, '错误.pdf');
  const helper = upload(carol, '协助.pdf');
  const current = () => store.read().tasks.find(row => row.id === taskId);
  records.completeTask(alice, { taskId, expectedVersion: current().revision, changes: { result: '完成' }, files: [] });
  const before = { ...current() };
  const remove = (user, fileId) => records.deleteTaskAttachment(user, { taskId, fileId });
  assert.throws(() => remove(carol, wrong), /没有权限/);
  remove(carol, helper);
  assert.throws(() => remove(alice, wrong), /补传/);
  assert.throws(() => remove(dispatcher, wrong), /补传/);
  const correct = upload(alice, '正确.pdf');
  remove(alice, wrong);
  const extra = upload(alice, '重复.pdf');
  const updated = remove(dispatcher, extra).task;
  assert.deepEqual(updated.attachments.map(file => file.id), [correct]);
  assert.deepEqual(current(), { ...before, revision: current().revision, updated_at: current().updated_at });
  const log = records.listTaskHistory(dispatcher, { taskId }).history[0];
  assert.equal(log.actor_name, dispatcher.name);
  assert.match(log.summary, /删除交付文件：重复.pdf/);
  assert.ok(log.at);
  store.update(db => {
    db.tasks.find(row => row.id === taskId).status = '已终止';
  });
  assert.throws(() => remove(dispatcher, correct), /没有权限/);
});

test('new tasks default to low unless the dispatcher supplies a priority', t => {
  const { records } = fixture(t);
  const task = { assignee_id: alice.id, device_type: 'POS', task_kind: 'W', desc: '测试' };
  const direct = records.query(dispatcher, { table: 'tasks', op: 'insert', payload: task }).data[0];
  const single = records.dispatchDemand(dispatcher, {
    demandId: demand(records).id, dispatchKey: randomUUID(), files: [], task
  }).task;
  const batch = records.dispatchDemand(dispatcher, {
    demandId: demand(records).id, dispatchKey: randomUUID(), files: [],
    batch: { task_kind: 'W', device_type: 'POS', items: [task, { ...task, assignee_id: bob.id }] }
  }).tasks;
  for (const row of [direct, single, ...batch]) {
    assert.equal(row.pri, '低');
    assert.equal(row.response_due_at, null);
  }
  const manual = records.dispatchDemand(dispatcher, {
    demandId: demand(records).id, dispatchKey: randomUUID(), files: [], task: { ...task, pri: '高' }
  }).task;
  assert.equal(manual.pri, '高');
  assert.ok(manual.response_due_at);
});

function schedulingFixture(t) {
  const context = fixture(t, '2026-11-30T09:00:00');
  const { records, store } = context;
  const task = records.dispatchDemand(dispatcher, {
    demandId: demand(records).id, dispatchKey: randomUUID(), files: [],
    task: { assignee_id: alice.id, device_type: 'POS', task_kind: 'W', desc: '排期测试' }
  }).task;
  const taskId = task.id;
  const current = () => store.read().tasks.find(row => row.id === taskId);
  const start = (plannedStart, member = alice) => records.startTask(member, {
    taskId, startToken: records.previewTaskPlan(member, { taskId }).startToken, plannedHours: 2, plannedStart
  }).task;
  const change = (patch, actor = dispatcher) => records.rescheduleTask(actor, {
    taskId, expectedVersion: current().revision, reason: '计划变更', ...patch
  }).task;
  const recipients = event => store.read().messages.filter(m => m.event === event).map(m => m.recipient_id).sort();
  return { ...context, task, current, start, change, recipients };
}

test('low priority scheduling confirms once, alerts once and keeps promised due even on late start', t => {
  const { records, task, setTime, start, recipients, current } = schedulingFixture(t);
  assert.equal(Date.parse(task.schedule_due_at), time('2026-12-01T18:00:00'));
  setTime('2026-12-02T10:00:00');
  records.processScheduleReminders();
  records.processScheduleReminders();
  assert.deepEqual(recipients('schedule_overdue'), [1, 2]);
  assert.deepEqual(records.processAutoPlans(), []);
  const scheduled = start('2026-12-03T09:00:00+08:00');
  assert.equal(scheduled.status, '已规划');
  assert.equal(taskTimings(scheduled).execution_ms, null);
  assert.deepEqual(recipients('scheduled'), [1]);
  setTime('2026-12-03T11:30:00');
  records.processScheduleReminders();
  records.processScheduleReminders();
  assert.deepEqual(recipients('start_delayed'), [2]);
  assert.equal(current().status, '已规划');
  assert.equal(calculateTaskOverdue(current()).overdue_ms, 90 * 60000);
  const active = start();
  assert.equal(active.planned_due_at, scheduled.planned_due_at);
  assert.equal(Date.parse(active.started_at), Date.now());
  assert.equal(active.planning_confirmed_at, scheduled.planning_confirmed_at);
  records.completeTask(alice, { taskId: task.id, expectedVersion: active.version, changes: { result: '完成' }, files: [] });
  assert.equal(current().overdue_ms, 90 * 60000);
  assert.equal(records.taskBoard(dispatcher).onTime, 0);
});

test('schedule changes require authority and version, transfer inherits plan and early start preserves deadline', t => {
  const { records, change, start, task } = schedulingFixture(t);
  const plan = start('2026-12-03T09:00:00+08:00');
  const patch = { plannedStart: '2026-12-04T09:00:00+08:00' };
  assert.throws(() => change(patch, alice), /仅派发人/);
  const updated = change(patch);
  assert.throws(() => change({ ...patch, expectedVersion: plan.version }), /任务已更新/);
  records.transferTask(dispatcher, { taskId: task.id, expectedVersion: updated.version, assignee_id: bob.id });
  const active = start(undefined, bob);
  assert.equal(active.planned_due_at, updated.planned_due_at);
  assert.throws(() => change(patch), /尚未开工/);
});

test('pending transfer resets two working days and raising priority starts a fresh response window', t => {
  const { records, change, current, task, setTime } = schedulingFixture(t);
  setTime('2026-12-02T10:00:00');
  records.transferTask(dispatcher, { taskId: task.id, expectedVersion: task.version, assignee_id: bob.id });
  assert.equal(current().schedule_due_at, plannedCompletion(new Date().toISOString(), 15));
  assert.equal(calculateTaskOverdue(current()).overdue_ms, 0);
  setTime('2026-12-07T10:00:00');
  const raised = change({ priority: '中' });
  assert.equal(raised.schedule_due_at, null);
  assert.equal(raised.response_due_at, plannedCompletion(new Date().toISOString(), 8));
  assert.ok(raised.previous_planning_ms > 0);
  assert.throws(() => change({ priority: '低' }, bob), /仅派发人/);
});

test('rollout is idempotent and a planning freeze extends only the current window', t => {
  const { store, setTime, current, task } = schedulingFixture(t);
  store.update(db => { delete db.scheduleRolloutAt; });
  setTime('2026-12-03T09:00:00');
  const records = openRecords(store, {});
  const due = current().schedule_due_at;
  assert.equal(Date.parse(due), time('2026-12-04T18:00:00'));
  const exception = action => records.changeTaskException(alice, {
    taskId: task.id, action, exceptionId: 1, expectedVersion: current().revision, note: '异常处理'
  });
  exception('report');
  setTime('2026-12-03T10:00:00');
  openRecords(store, {});
  assert.equal(current().schedule_due_at, due);
  exception('resolve');
  assert.equal(Date.parse(current().schedule_due_at), time('2026-12-07T10:00:00'));
});

test('priority upgrade settles the old clock, preserves first assignment and stops schedule reminders', t => {
  const { task, records, change, current, setTime, recipients } = schedulingFixture(t);
  setTime('2026-12-02T10:00:00');
  const raised = change({ priority: '高' });
  assert.equal(raised.first_assigned_at, task.first_assigned_at);
  assert.equal(Date.parse(raised.response_due_at), time('2026-12-02T15:30:00'));
  assert.equal(raised.previous_planning_ms, 3600000);
  assert.throws(() => change({ priority: '高' }), /不同/);
  setTime('2026-12-02T16:30:00');
  records.processScheduleReminders();
  assert.deepEqual(recipients('schedule_overdue'), [1, 2]);
  assert.equal(calculateTaskOverdue(current()).overdue_ms, 7200000);
});

test('rescheduling retains accrued delivery lateness and a terminated demand closes frozen scheduled work', t => {
  const { task, records, change, current, setTime, recipients, start, store } = schedulingFixture(t);
  start('2026-12-02T09:00:00+08:00');
  setTime('2026-12-02T12:00:00');
  const updated = change({ plannedStart: '2026-12-03T09:00:00+08:00' });
  assert.equal(calculateTaskOverdue(updated).overdue_ms, 3600000);
  records.changeTaskException(alice, { taskId: task.id, action: 'report', expectedVersion: updated.version, note: '待确认' });
  setTime('2026-12-03T12:00:00');
  records.processScheduleReminders();
  records.terminateDemand(dispatcher, { demandId: task.demand_id, reason: '撤销' });
  assert.equal(current().status, '已终止');
  assert.ok(store.read().taskExceptions[task.id].rows[0].ended_at);
  openRecords(store, {}).processScheduleReminders();
  assert.deepEqual(recipients('start_delayed'), [2]);
  assert.equal(calculateTaskOverdue(current()).overdue_ms, 0);
});

test('pre-start freezes shift a plan once and never reduce actual execution time', t => {
  const { records, current, task, start, setTime } = schedulingFixture(t);
  start('2026-12-02T09:00:00+08:00');
  const exception = action => records.changeTaskException(alice, {
    taskId: task.id, action, exceptionId: 1, expectedVersion: current().revision, note: '异常'
  });
  exception('report');
  setTime('2026-11-30T10:00:00');
  exception('resolve');
  assert.equal(Date.parse(current().planned_start_at), time('2026-12-02T10:00:00'));
  assert.equal(Date.parse(current().planned_due_at), time('2026-12-02T12:00:00'));
  setTime('2026-12-02T10:00:00');
  const active = start();
  setTime('2026-12-02T11:00:00');
  assert.equal(taskTimings(active).execution_ms, 3600000);
});
