import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

const admin = { id: 1, role: '管理员', primary_admin: true, name: '管理员' };
const member = { id: 2, role: '成员', name: '负责人' };
const now = '2026-11-30T02:00:00Z';
const project = '验证项目';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const dir = mkdtempSync(join(tmpdir(), 'fae-workspace-queries-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.update(db => {
    db.users.push(admin, member);
    db.profiles.push({ id: 1, owner_id: 1, display_name: '管理员' },
      { id: 2, owner_id: 2, display_name: '负责人', team: '验证组', emp_no: 'T002' });
    db.projects = [{ id: 1, name: project, stage: 'EVT' }];
    db.developmentPlanningReset = { applied_at: now };
    db.demands.push({ id: 1, code: 'REQ-BY-NUMBER', proj: project, owner_id: 1, approval_status: 'approved' });
    db.demands.push({ id: 2, code: 'REQ-PENDING', owner_id: 1, approval_status: 'pending' });
    db.tasks = Array.from({ length: 24 }, (_, offset) => {
      const id = offset + 1;
      return {
        id, code: 'W-' + String(id).padStart(3, '0'), task_kind: 'W', creator_id: admin.id,
        assignee_id: id <= 12 ? member.id : admin.id, status: '待规划', pri: '中', proj: project,
        created_at: '2026-11-30T00:00:00Z', response_due_at: now, overdue_ms: 0
      };
    });
    Object.assign(db.tasks[1], { demand_id: 1, initial_receiver_id: member.id, requirement_owner_id: admin.id });
    Object.assign(db.tasks[0], { task_kind: 'P', code: 'P-001' });
    db.tasks[1].code = 'WS-002A';
    db.tasks[2].code = 'STD-003A';
    Object.assign(db.tasks[23], { task_kind: 'L', code: 'L-024' });
    Object.assign(db.tasks[12], { initial_receiver_id: member.id, transfer_history: [{ from_id: member.id, to_id: admin.id, at: now }] });
    db.attachments.push({ id: 'fixture', task_id: 2, kind: 'delivery', state: 'bound', name: '交付.pdf' });
    db.messages = [{ id: 1, recipient_id: 2 }, { id: 2, recipient_id: 1 }, { id: 3, recipient_id: 2, read_at: now }];
  });
  return { store, records: openRecords(store) };
}

test('task pagination, searching and quick counts use the full authorized scope', t => {
  const { records, store } = fixture(t);
  const first = records.taskList(admin);
  assert.equal(first.total, 24);
  assert.equal(first.items.length, 10);
  assert.equal(first.counts.planning, 24);
  assert.equal(new Set([...first.items, ...records.taskList(admin, { page: 2 }).items].map(task => task.id)).size, 20);
  assert.equal(records.taskList(admin, { page: 99 }).page, 3);
  assert.deepEqual(records.taskList(admin, { scope: 'mine' }).stages, ['EVT']);
  assert.equal(records.taskList(admin, { scope: 'mine', quick: 'dispatched' }).total, 24);
  const work = records.taskList(admin, { kind: 'W', page: 3 });
  assert.equal(work.total, 22);
  assert.deepEqual(work.items.map(row => row.code), ['STD-003A', 'WS-002A']);
  assert.equal(records.taskList(member, { kind: 'P', status: '待规划' }).total, 1);
  assert.equal(records.taskList(member, { kind: 'L' }).total, 0);

  const match = records.taskList(admin, { q: 'req-by-number', team: '验证组' }).items[0];
  assert.equal(match.id, 2);
  assert.equal(match.has_delivery_files, true);
  assert.equal(match.attachments, undefined);
  assert.equal(records.query(admin, { table: 'tasks', op: 'select', eq: ['id', match.id] }).data[0].attachments[0].name, '交付.pdf');

  const filtered = records.taskList(member, { scope: 'all', quick: 'dispatched' });
  assert.equal(filtered.total, 12);
  assert(filtered.items.every(row => row.assignee_id === member.id));
  assert.equal(records.taskList(member, { q: 'L-024' }).total, 0);
  store.update(db => { db.tasks.find(row => row.id === 2).assignee_id = admin.id; });
  assert.equal(records.taskList(member).total, 11);
  assert.equal(records.taskList(member, { q: 'REQ-BY-NUMBER' }).total, 0);
});

test('workspace, export, workload and badges preserve their own scope and totals', t => {
  const { records, store } = fixture(t);
  store.update(db => {
    Object.assign(db.tasks[0], { status: '已完成', started_at: '2026-11-30T01:00:00Z', completed_at: now, planned_hours: 2 });
  });
  const workspace = records.workspace(member, 2);
  assert.equal(workspace.todo.length, 8);
  assert(workspace.todo.every(row => row.assignee_id === member.id && row.status !== '已完成'));
  assert.deepEqual(workspace.stats, { active: 11, overdue: 0, weeklyCompleted: 1, weeklyHours: 2 });
  assert.equal(workspace.handled.total, 13);
  assert.equal(workspace.handled.items.length, 3);
  assert(records.workspace(member, 1).handled.items.some(task => task.id === 13));
  assert.deepEqual(records.workspaceBadges(member), { unreadCount: 1, approvals: null });
  assert.deepEqual(records.workspaceBadges(admin).approvals, { demands: 1, projects: 0, extensions: 0 });
  assert.deepEqual(records.peopleWorkload(member).workload, { 2: { count: 11, hours: 0 } });
  assert.equal(records.taskBoard(member).total, 12);
  assert.equal(records.taskBoard(admin).total, 24);
  assert.deepEqual(records.taskExport(member).items.map(task => task.id), [1]);
  assert.equal(records.taskExport(member, { q: 'L-024', scope: 'all' }).items.length, 0);
});
