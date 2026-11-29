import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';
import { openWecomDirectNotifications } from '../backend/wecom-direct-notifications.mjs';
import { calculateTaskOverdue, taskResponseDeadline, taskTimings } from '../public/task-planning.mjs';

const minute = 60_000;
const hour = 60 * minute;
const time = local => Date.parse(local + '+08:00');
const timestamp = local => new Date(time(local)).toISOString();
const dispatcher = { id: 1, role: '管理员', primary_admin: true, name: '派发人' };
const assignee = { id: 2, role: '成员', name: '负责人', wecom_userid: 'first-member' };
const nextAssignee = { id: 3, role: '成员', name: '接手人', wecom_userid: 'next-member' };

function fixture(t, start) {
  t.mock.timers.enable({ apis: ['Date'], now: time(start) });
  const directory = mkdtempSync(join(tmpdir(), 'fae-task-timings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = openStore(directory);
  store.update(db => {
    for (const user of [dispatcher, assignee, nextAssignee]) {
      db.users.push(user);
      db.profiles.push({ id: user.id, owner_id: user.id, display_name: user.name, status: '在职' });
    }
  });
  return { directory, store, setTime: local => t.mock.timers.setTime(time(local)) };
}

function dispatch(records, member = assignee, priority = '立即') {
  return records.query(dispatcher, {
    table: 'tasks', op: 'insert',
    payload: { task_kind: 'L', assignee_id: member.id, pri: priority, desc: '验证任务' }
  }).data[0];
}

test('completion uses the confirmed planning time and saves the calculation on the server', t => {
  const { store, setTime } = fixture(t, '2026-11-27T09:00:00');
  const records = openRecords(store);
  const task = dispatch(records);
  setTime('2026-11-27T15:25:00');
  const { startToken } = records.previewTaskPlan(assignee, { taskId: task.id });
  setTime('2026-11-27T15:29:00');
  const { task: started } = records.startTask(assignee, { taskId: task.id, startToken, plannedHours: 1 });
  assert.equal(started.started_at, timestamp('2026-11-27T15:29:00'));
  assert.equal(started.planned_due_at, timestamp('2026-11-27T16:29:00'));
  setTime('2026-11-27T15:30:00');
  const preview = taskTimings(started);
  assert.deepEqual(preview, { response_ms: 299 * minute, execution_ms: minute, delivery_ms: 5 * hour, exception_ms: 0 });
  const { task: completed } = records.completeTask(assignee, {
    taskId: task.id, expectedVersion: started.version, changes: { result: '已交付' }, hours: 999
  });
  assert.equal(completed.hours, undefined);
  assert.deepEqual(completed.completion_timings, preview);
  assert.deepEqual(taskTimings(completed, Date.now() + hour), preview);
});

test('working durations include the last Saturday and separate rejected exceptions from deductions', () => {
  const task = {
    status: '开发中',
    first_assigned_at: timestamp('2026-11-27T15:00:00'),
    started_at: timestamp('2026-11-27T16:00:00'),
    exception_active: { started_at: timestamp('2026-11-28T09:00:00') },
    exception_applied_ms: hour,
    exception_frozen_ms: 2 * hour
  };
  const at = time('2026-11-28T10:00:00');
  assert.deepEqual(taskTimings(task, at), {
    response_ms: hour, execution_ms: hour, delivery_ms: 2 * hour, exception_ms: 3 * hour
  });
  assert.deepEqual(taskTimings({ ...task, exception_active: null, exception_frozen_ms: 3 * hour }, at), {
    response_ms: hour, execution_ms: 2 * hour, delivery_ms: 3 * hour, exception_ms: 3 * hour
  });
  assert.equal(taskTimings({ ...task, status: '已完成', hours: 42 }).delivery_ms, null);
  assert.equal(taskTimings({ ...task, status: '待规划' }, at).execution_ms, null);
});

test('completion deducts resolved exceptions while retaining rejected time in the exception total', t => {
  const { store, setTime } = fixture(t, '2026-11-27T09:00:00');
  const records = openRecords(store);
  const { id: taskId } = dispatch(records);
  setTime('2026-11-27T09:30:00');
  const { startToken } = records.previewTaskPlan(assignee, { taskId });
  const { task: started } = records.startTask(assignee, { taskId, startToken, plannedHours: 1 });
  const change = (user, task, action, note) => records.changeTaskException(user, {
    taskId, action, expectedVersion: task.version, exceptionId: task.exception_active?.id, note
  }).task;
  setTime('2026-11-27T10:00:00');
  const first = change(assignee, started, 'report', '等待资料');
  setTime('2026-11-27T10:15:00');
  const resumed = change(assignee, first, 'resolve');
  setTime('2026-11-27T11:00:00');
  const second = change(assignee, resumed, 'report', '等待确认');
  setTime('2026-11-27T11:30:00');
  assert.equal(calculateTaskOverdue(second).overdue_ms, 15 * minute);
  const rejected = change(dispatcher, second, 'reject');
  assert.equal(rejected.overdue_ms, 45 * minute);
  setTime('2026-11-27T12:00:00');
  const { task } = records.completeTask(assignee, {
    taskId, expectedVersion: rejected.version, changes: { result: '已交付' }
  });
  assert.deepEqual(task.completion_timings, {
    response_ms: 30 * minute, execution_ms: 135 * minute, delivery_ms: 165 * minute, exception_ms: 45 * minute
  });
  assert.equal(task.overdue_ms, 75 * minute);
});

test('response windows count work, and low priority has no response deadline', () => {
  const start = timestamp('2026-11-27T17:30:00');
  const cases = {
    立即: '2026-11-28T09:30:00',
    很高: '2026-11-28T10:30:00',
    高: '2026-11-28T14:00:00',
    中: '2026-11-28T18:00:00'
  };
  for (const [priority, deadline] of Object.entries(cases)) {
    const due = taskResponseDeadline(start, priority);
    assert.equal(due, timestamp(deadline));
    assert.equal(calculateTaskOverdue({ status: '待规划', pri: priority, response_due_at: due }, time(deadline)).is_overdue, false);
  }
  assert.equal(taskResponseDeadline(start, '低'), null);
  const low = {
    status: '已完成', pri: '低',
    planned_due_at: timestamp('2026-11-28T18:00:00'),
    completed_at: timestamp('2026-11-30T10:00:00')
  };
  assert.deepEqual(calculateTaskOverdue(low), { is_overdue: true, overdue_ms: hour });
});

test('one hour of planning delay and two hours of delivery delay add up to three hours', t => {
  const { store, setTime } = fixture(t, '2026-11-23T09:00:00');
  const records = openRecords(store);
  const { id: taskId } = dispatch(records);
  setTime('2026-11-23T11:00:00');
  const { startToken } = records.previewTaskPlan(assignee, { taskId });
  const { task: started } = records.startTask(assignee, { taskId, startToken, plannedHours: 8 });
  assert.equal(started.overdue_ms, hour);
  assert.equal(started.planned_due_at, timestamp('2026-11-24T11:30:00'));
  setTime('2026-11-24T15:00:00');
  const { task } = records.completeTask(assignee, {
    taskId, expectedVersion: started.version, changes: { result: '已交付' }
  });
  assert.equal(task.is_overdue, true);
  assert.equal(task.overdue_ms, 3 * hour);
  assert.equal(store.read().tasks[0].overdue_ms, 3 * hour);
});

test('an extension recalculates delivery lateness and retains planning lateness', t => {
  const { store, setTime } = fixture(t, '2026-11-23T09:00:00');
  const records = openRecords(store);
  const { id: taskId } = dispatch(records);
  setTime('2026-11-23T11:00:00');
  const { startToken } = records.previewTaskPlan(assignee, { taskId });
  const { task: started } = records.startTask(assignee, { taskId, startToken, plannedHours: 1 });
  setTime('2026-11-23T14:00:00');
  assert.equal(calculateTaskOverdue(started).overdue_ms, 90 * minute);
  const { task } = records.extendTask(dispatcher, {
    taskId, extendHours: 1, expectedVersion: started.version, reason: '追加交付物'
  });
  assert.equal(task.planned_due_at, timestamp('2026-11-23T14:30:00'));
  assert.equal(task.overdue_ms, hour);
  setTime('2026-11-23T15:00:00');
  assert.equal(calculateTaskOverdue(task).overdue_ms, 90 * minute);
});

test('migration uses trusted dates, keeps established windows on transfer and removes delayed reminders', t => {
  const { directory, store, setTime } = fixture(t, '2026-11-28T17:00:00');
  store.update(db => {
    const pending = {
      id: db.seq.task++, task_kind: 'W', code: 'W-PENDING', status: '待规划',
      assignee_id: assignee.id, created_at: timestamp('2026-11-10T09:00:00')
    };
    const completed = {
      id: db.seq.task++, task_kind: 'W', code: 'W-COMPLETE', status: '已完成',
      assignee_id: assignee.id, due: '2026-11-10', end: '2026-11-11', created_at: timestamp('2026-11-12T09:00:00')
    };
    const scheduled = {
      id: db.seq.task++, task_kind: 'L', code: 'L-SCHEDULED', status: '开发中', pri: '中',
      assignee_id: assignee.id, created_at: timestamp('2026-11-27T09:00:00'),
      started_at: timestamp('2026-11-27T09:30:00'), planned_hours: 2,
      planned_due_at: timestamp('2026-11-28T11:00:00'), original_planned_due_at: timestamp('2026-11-27T18:00:00')
    };
    db.tasks.push(pending, completed, scheduled);
    db.taskExceptions = { [scheduled.id]: { rows: [], applied_ms: hour, frozen_ms: hour } };
    db.taskPlanningReminders = { [pending.id]: { assignee_id: assignee.id, due_at: Date.now() - minute } };
    db.wecomDirectDeliveries = [{ id: 'retired', status: 'pending', planningReminder: { taskId: pending.id } }];
  });
  const direct = openWecomDirectNotifications(store, { token: 'test-token', testUserId: nextAssignee.wecom_userid });
  const records = openRecords(store, { enqueueDirectMessage: direct.enqueue });
  const get = id => records.query(dispatcher, { table: 'tasks', op: 'select', eq: ['id', id] }).data[0];
  assert.equal(get(1).response_started_at, timestamp('2026-11-28T17:00:00'));
  assert.equal(get(1).response_due_at, timestamp('2026-11-30T17:30:00'));
  assert.equal(get(1).first_assigned_at, null);
  assert.equal(get(2).is_overdue, null);
  assert.equal(get(2).overdue_ms, null);
  assert.equal(get(3).planned_due_at, timestamp('2026-11-27T14:00:00'));
  assert.equal(get(3).original_planned_due_at, timestamp('2026-11-27T10:30:00'));
  assert.equal(store.read().taskPlanningReminders, undefined);
  assert.deepEqual(store.read().wecomDirectDeliveries, []);

  const transferred = dispatch(records);
  assert.equal(transferred.response_due_at, timestamp('2026-11-28T18:00:00'));
  setTime('2026-11-28T18:00:00');
  const { task: reassigned } = records.transferTask(dispatcher, {
    taskId: transferred.id, assignee_id: nextAssignee.id, expectedVersion: transferred.version
  });
  assert.equal(reassigned.first_assigned_at, transferred.first_assigned_at);
  assert.equal(reassigned.response_due_at, transferred.response_due_at);
  assert.equal(reassigned.overdue_ms, 0);
  const { notice } = direct.claim();
  assert.equal(notice.recipient, nextAssignee.wecom_userid);
  assert.match(notice.text, /响应截止/);
  setTime('2026-11-30T10:00:00');
  assert.equal(get(reassigned.id).overdue_ms, hour);
  const restarted = openStore(directory);
  openRecords(restarted);
  assert.equal(restarted.read().tasks.find(row => row.id === 1).response_due_at, timestamp('2026-11-30T17:30:00'));
  assert.deepEqual(restarted.read().messages.filter(item => item.event === 'planning_reminder'), []);
});
