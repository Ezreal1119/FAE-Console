import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openAccounts } from '../backend/accounts.mjs';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';
import { calculateTaskOverdue } from '../public/task-planning.mjs';

function setupWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'fae-term-'));
  const store = openStore(join(dir, 'db.json'));
  const accounts = openAccounts(store, {
    ADMIN_ACCOUNT: 'superadmin',
    ADMIN_PASSWORD: 'SuperSecretPassword123',
    ADMIN_NAME: '超级管理员'
  });
  store.update(db => {
    db.users.push(
      { id: 2, account: '800100', name: '派发人', role: '管理员', permissions: ['manage_demands', 'auto_approve'], must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' },
      { id: 3, account: '800200', name: '负责人A', role: '成员', permissions: [], must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' },
      { id: 4, account: '800300', name: '负责人B', role: '成员', permissions: [], must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' },
      { id: 5, account: '800400', name: '审批人', role: '管理员', permissions: ['approve_workflows'], must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' }
    );
    db.profiles.push(
      { id: 2, owner_id: 2, display_name: '派发人', emp_no: '800100', status: '在职' },
      { id: 3, owner_id: 3, display_name: '负责人A', emp_no: '800200', status: '在职' },
      { id: 4, owner_id: 4, display_name: '负责人B', emp_no: '800300', status: '在职' },
      { id: 5, owner_id: 5, display_name: '审批人', emp_no: '800400', status: '在职' }
    );
    db.seq.user = 6;
    db.seq.profile = 6;
  });
  const records = openRecords(store);
  const getUser = id => store.read().users.find(u => u.id === id);
  return { dir, store, accounts, records, getUser };
}

test('pre-planning exception freezes response overdue, blocks start/auto-plan, and extends response_due_at on resolve', () => {
  const { dir, store, records, getUser } = setupWorkspace();
  try {
    const dispatcher = getUser(2);
    const ownerA = getUser(3);

    const { data: [demand] } = records.query(dispatcher, {
      table: 'demands', op: 'insert',
      payload: { proj: 'SQ27M', proposer: '项目部', descr: '规划前异常测试' }
    });
    const dispatched = records.dispatchDemand(dispatcher, {
      demandId: demand.id,
      dispatchKey: '00000000-0000-4000-8000-000000000101',
      batch: {
        task_kind: 'W',
        pri: '高',
        device_type: 'POS',
        items: [{ assignee_id: 3, desc: '任务A', estimated_hours: 4 }]
      }
    });
    const task = dispatched.tasks[0];
    assert.equal(task.status, '待规划');
    const { data: [ownerView] } = records.query(ownerA, { table: 'tasks', op: 'select', eq: ['id', task.id] });
    assert.equal(ownerView.canReportException, true);

    // Report exception while in 待规划
    const reported = records.changeTaskException(ownerA, {
      taskId: task.id, action: 'report', expectedVersion: task.version, note: '等待物料到位'
    });
    assert.ok(reported.task.exception_active);

    // Frozen 待规划 task does not incur overdue even far past response_due_at
    const frozenStart = Date.parse(reported.task.exception_active.started_at);
    const farLater = frozenStart + 72 * 3600_000;
    const overdueWhileFrozen = calculateTaskOverdue(reported.task, farLater);
    assert.equal(overdueWhileFrozen.is_overdue, false);

    // Frozen 待规划 task cannot be started
    assert.throws(() => records.previewTaskPlan(ownerA, { taskId: task.id }), /异常冻结中/);

    // Frozen 待规划 task is skipped by auto-plan
    records.updateAutoPlan(ownerA, { enabled: true, default_hours: 4 });
    const autoStarted = records.processAutoPlans(farLater);
    assert.equal(autoStarted.length, 0);

    // Resolve exception -> allows starting again
    const resolved = records.changeTaskException(ownerA, {
      taskId: task.id, action: 'resolve',
      expectedVersion: reported.task.version,
      exceptionId: reported.task.exception_active.id,
      note: '物料已到'
    });
    assert.equal(resolved.task.exception_active, null);
    assert.equal(resolved.task.status, '待规划');
    const plan = records.previewTaskPlan(ownerA, { taskId: task.id });
    assert.ok(plan.startToken);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('single-task and demand-level termination archive tasks as 已终止, close exceptions, and exclude from todo/workload', () => {
  const { dir, store, records, getUser } = setupWorkspace();
  try {
    const dispatcher = getUser(2);
    const ownerA = getUser(3);
    const ownerB = getUser(4);
    const approver = getUser(5);

    const { data: [demand] } = records.query(dispatcher, {
      table: 'demands', op: 'insert',
      payload: { proj: 'SQ27M', proposer: '项目部', descr: '终止任务测试' }
    });
    const dispatched = records.dispatchDemand(dispatcher, {
      demandId: demand.id,
      dispatchKey: '00000000-0000-4000-8000-000000000102',
      batch: {
        task_kind: 'W',
        pri: '中',
        device_type: 'POS',
        items: [
          { assignee_id: 3, desc: '任务A', estimated_hours: 4 },
          { assignee_id: 4, desc: '任务B', estimated_hours: 2 }
        ]
      }
    });
    const [taskA, taskB] = dispatched.tasks;

    // Assignee cannot terminate their own task
    assert.throws(() => records.terminateTask(ownerA, {
      taskId: taskA.id, reason: '自己想取消', expectedVersion: taskA.version
    }), /仅派发人、审批人或超级管理员可以终止/);

    // Put taskA into pre-planning exception freeze, then dispatcher terminates taskA directly
    const frozenA = records.changeTaskException(ownerA, {
      taskId: taskA.id, action: 'report', expectedVersion: taskA.version, note: '暂缓'
    });
    const termA = records.terminateTask(dispatcher, {
      taskId: taskA.id, reason: '客户取消该子项', expectedVersion: frozenA.task.version
    });
    assert.equal(termA.task.status, '已终止');
    assert.equal(termA.task.terminate_reason, '客户取消该子项');
    assert.equal(termA.task.exception_active, null);
    assert.equal(termA.task.is_overdue, false);

    // Terminated task is excluded from ownerA's workspace todo
    const wsA = records.workspace(ownerA);
    assert.equal(wsA.todo.some(t => t.id === taskA.id), false);

    // Approver can terminate remaining open tasks on the demand in one click
    const batchTerm = records.terminateDemandTasks(approver, {
      demandId: demand.id, reason: '整体需求取消'
    });
    assert.equal(batchTerm.count, 1);
    assert.equal(batchTerm.tasks[0].id, taskB.id);
    assert.equal(batchTerm.tasks[0].status, '已终止');
    assert.equal(batchTerm.demand.can_terminate_tasks, false);

    // OwnerB received termination notification
    const msgsB = records.listMessages(ownerB).messages;
    assert.ok(msgsB.some(m => m.event === 'terminated' && m.target_id === taskB.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
