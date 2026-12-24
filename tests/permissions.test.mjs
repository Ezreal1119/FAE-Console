import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PERMISSIONS, canApproveWorkflows, canAutoApprove, canDeleteProjects, canManageConfig,
  canManageDemands, canManagePeople, canManageProjects, canManageTasks, openAccounts
} from '../backend/accounts.mjs';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

function setupWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'fae-perm-'));
  const store = openStore(join(dir, 'db.json'));
  const accounts = openAccounts(store, {
    ADMIN_ACCOUNT: 'superadmin',
    ADMIN_PASSWORD: 'SuperSecretPassword123',
    ADMIN_NAME: '超级管理员'
  });
  // Seed legacy users before migration simulation
  store.update(db => {
    db.users.push(
      { id: 2, account: '800675', name: '靳炉红', role: '管理员', must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' },
      { id: 3, account: '800039', name: '李棕涛', role: '管理员', must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' },
      { id: 4, account: '805887', name: '陈泽浩', role: '成员', must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' }
    );
    db.profiles.push(
      { id: 2, owner_id: 2, display_name: '靳炉红', emp_no: '800675', status: '在职' },
      { id: 3, owner_id: 3, display_name: '李棕涛', emp_no: '800039', status: '在职' },
      { id: 4, owner_id: 4, display_name: '陈泽浩', emp_no: '805887', status: '在职' }
    );
    db.seq.user = 5;
    db.seq.profile = 5;
    db.projects ??= [];
    db.projects.push({
      id: 1, name: 'SQ27M', stage: '立项', device_type: 'POS',
      project_type: '标准项目', project_manager: 'PM', npi_manager_id: 3
    });
    db.seq.project = 2;
  });
  // Re-open accounts to run startup migration
  const migratedAccounts = openAccounts(store, {
    ADMIN_ACCOUNT: 'superadmin',
    ADMIN_PASSWORD: 'SuperSecretPassword123',
    ADMIN_NAME: '超级管理员'
  });
  const records = openRecords(store);
  return { dir, store, accounts: migratedAccounts, records };
}

test('the primary admin profile and account are only returned to the primary admin', t => {
  const { dir, store, accounts, records } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [primary, , peopleAdmin, member] = store.read().users;
  const profiles = user => records.query(user, { table: 'profiles', op: 'select' }).data;
  assert.deepEqual(profiles(member).map(profile => profile.id), [2, 3, 4]);
  assert.deepEqual(profiles(peopleAdmin).map(profile => profile.id), [2, 3, 4]);
  assert.deepEqual(accounts.list(peopleAdmin).accounts.map(account => account.id), [2, 3, 4]);
  assert(profiles(primary).some(profile => profile.owner_id === primary.id));
  assert(accounts.list(primary).accounts.some(account => account.id === primary.id));
});

test('granular permissions migrate legacy accounts without granting project deletion', () => {
  const { dir, store, accounts, records } = setupWorkspace();
  try {
    const getUser = id => store.read().users.find(u => u.id === id);
    const superAdmin = getUser(1);
    const legacyApprover = getUser(2); // 800675
    const legacyAdmin = getUser(3);    // 800039
    const member = getUser(4);         // 805887

    // 1. Migration check
    const originalPermissions = PERMISSIONS.filter(permission =>
      !['delete_projects', 'delete_demands', 'delete_tasks', 'create_project_demands', 'view_overview'].includes(permission));
    assert.deepEqual(legacyApprover.permissions, originalPermissions);
    assert.equal(canApproveWorkflows(legacyApprover), true);
    assert.equal(canAutoApprove(legacyApprover), true);
    assert.equal(canApproveWorkflows(legacyAdmin), false);
    assert.equal(canAutoApprove(legacyAdmin), false);
    assert.equal(canManageDemands(legacyAdmin), true);
    assert.equal(canManageConfig(legacyAdmin), true);
    assert.equal(canManageProjects(legacyAdmin), true);
    assert.equal(canManageTasks(legacyAdmin), true);
    assert.equal(canManagePeople(legacyAdmin), true);
    assert.deepEqual(member.permissions, []);

    // 2. Super admin revokes approve_workflows & auto_approve from 800675 -> hardcode is gone!
    accounts.setPermissions(superAdmin, { userId: 2, permissions: ['manage_demands'] });
    const updated800675 = getUser(2);
    assert.equal(canApproveWorkflows(updated800675), false);
    assert.equal(canAutoApprove(updated800675), false);
    assert.equal(canManageDemands(updated800675), true);

    // 800675 creating a demand now goes to pending approval (no auto_approve)
    const { data: [pendingDemand] } = records.query(updated800675, {
      table: 'demands',
      op: 'insert',
      payload: { proj: 'SQ27M', proposer: '项目部', descr: '需要审批' }
    });
    assert.equal(pendingDemand.approval_status, 'pending');

    // Grant auto_approve to member 4 + manage_demands -> demand auto-approves immediately!
    accounts.setPermissions(superAdmin, { userId: 4, permissions: ['manage_demands', 'auto_approve'] });
    const autoMember = getUser(4);
    const { data: [autoDemand] } = records.query(autoMember, {
      table: 'demands',
      op: 'insert',
      payload: { proj: 'SQ27M', proposer: '项目部', descr: '自动审批' }
    });
    assert.equal(autoDemand.approval_status, 'approved');

    // The original grants do not include project deletion.
    accounts.setPermissions(superAdmin, { userId: 3, permissions: originalPermissions });
    const fullPermUser = getUser(3);

    const dispatched = records.dispatchDemand(autoMember, {
      demandId: autoDemand.id,
      dispatchKey: '00000000-0000-4000-8000-000000000001',
      batch: {
        task_kind: 'W',
        pri: '中',
        device_type: 'POS',
        items: [{ assignee_id: 4, desc: '测试任务', estimated_hours: 2 }]
      }
    });
    const taskId = dispatched.tasks[0].id;

    // Legacy grants do not include deletion or project renaming.
    assert.throws(() => records.query(fullPermUser, {
      table: 'tasks', op: 'delete', eq: ['id', taskId]
    }), /无权限删除此任务/);

    assert.throws(() => records.changeProject(fullPermUser, {
      action: 'rename', projectId: 1, newName: 'SQ27M-NEW'
    }), /仅超级管理员可以重命名项目/);
    assert.throws(() => records.changeProject(fullPermUser, {
      action: 'remove', projectId: 1
    }), /无删除项目权限/);

    // 4. Linked task attachment_count counts only bound delivery attachments (not shared requirement files)
    store.update(db => {
      db.attachments.push(
        { id: 'req-1', demand_id: autoDemand.id, task_id: null, kind: 'requirement', state: 'bound', name: 'req.pdf', size: 10 },
        { id: 'del-1', task_id: taskId, kind: 'delivery', state: 'bound', name: 'out1.pdf', size: 20 },
        { id: 'del-2', task_id: taskId, kind: 'delivery', state: 'bound', name: 'out2.pdf', size: 30 },
        { id: 'del-3', task_id: taskId, kind: 'delivery', state: 'deleting', name: 'deleted.pdf', size: 10 }
      );
    });
    const { data: [fetchedDemand] } = records.query(superAdmin, {
      table: 'demands', op: 'select', eq: ['id', autoDemand.id]
    });
    assert.equal(fetchedDemand.linked_tasks[0].attachment_count, 2);

    // Super admin CAN delete task
    records.query(superAdmin, { table: 'tasks', op: 'delete', eq: ['id', taskId] });
    assert.equal(store.read().tasks.some(t => t.id === taskId), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only the primary admin can grant or revoke independent project deletion access', t => {
  const { dir, store, accounts, records } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [primary, legacyApprover] = store.read().users;
  const member = () => store.read().users.find(user => user.id === 4);
  const remove = { action: 'remove', projectId: 1 };
  const grant = { userId: member().id, permissions: ['delete_projects'] };

  assert.equal(canDeleteProjects(legacyApprover), false);
  assert.throws(() => accounts.setPermissions(legacyApprover, grant), { status: 403 });
  assert.throws(() => records.changeProject(member(), remove), { status: 403 });
  accounts.setPermissions(primary, grant);
  assert.equal(canDeleteProjects(member()), true);
  assert.equal(canManageProjects(member()), false);
  assert.throws(() => records.changeProject(member(), { action: 'update', projectId: 1, description: 'changed' }), { status: 403 });
  assert.throws(() => records.changeProject(member(), { action: 'rename', projectId: 1, newName: '新名字' }), { status: 403 });

  accounts.setPermissions(primary, { ...grant, permissions: [] });
  assert.throws(() => records.changeProject(member(), remove), { status: 403 });
  accounts.setPermissions(primary, grant);
  store.update(db => {
    db.demands.push({ id: 1, project_id: 1, proj: 'SQ27M' });
    db.tasks.push({ id: 1, demand_id: 1, project_id: 1, proj: 'SQ27M' });
  });
  records.changeProject(member(), remove);
  const db = store.read();
  assert.equal(db.projects.some(project => project.id === 1), false);
  assert.equal(db.demands[0].proj, 'SQ27M');
  assert.equal(db.tasks[0].proj, 'SQ27M');
});

test('demand and task deletion can be delegated independently within existing record access', t => {
  const { dir, store, accounts, records } = setupWorkspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [primary, reviewer, npi] = store.read().users;
  const member = () => store.read().users.find(user => user.id === 4);
  const grant = permissions => accounts.setPermissions(primary, { userId: member().id, permissions });
  const remove = (table, id) => records.query(member(), { table, op: 'delete', eq: ['id', id] });
  const submit = descr => records.submitMemberDemand(member(), {
    project_id: 1, descr, delivery_description: '报告'
  }).demand;
  const removable = submit('未派发');
  const linked = submit('要派发');
  const { task } = records.dispatchDemand(npi, {
    demandId: linked.id, dispatchKey: '00000000-0000-4000-8000-000000000002',
    task: { task_kind: 'P', pri: '低', device_type: 'POS', assignee_id: member().id }
  });
  const { data: [foreignDemand] } = records.query(primary, {
    table: 'demands', op: 'insert', payload: { proj: 'SQ27M', proposer: '客户', descr: '其他成员的需求' }
  });
  const { data: [foreignTask] } = records.query(primary, {
    table: 'tasks', op: 'insert', payload: { task_kind: 'W', desc: '其他成员的任务', assignee_id: npi.id }
  });
  assert.throws(() => accounts.setPermissions(reviewer, { userId: member().id, permissions: ['delete_tasks'] }), { status: 403 });
  assert.throws(() => remove('demands', removable.id), { status: 403 });
  assert.throws(() => remove('tasks', task.id), { status: 403 });

  grant(['manage_demands']);
  const { data: [ownRegular] } = records.query(member(), {
    table: 'demands', op: 'insert', payload: { proj: 'SQ27M', proposer: '客户', descr: '本人之前登记的普通需求' }
  });
  grant(['delete_demands']);
  assert.equal(records.myDemands(member()).data.find(row => row.id === removable.id).can_delete, true);
  assert.throws(() => remove('demands', foreignDemand.id), { status: 403 });
  assert.throws(() => remove('demands', linked.id), { status: 409, message: /已关联任务/ });
  assert.throws(() => remove('tasks', task.id), { status: 403 });
  assert.equal(remove('demands', removable.id).data[0].id, removable.id);
  assert.equal(remove('demands', ownRegular.id).data[0].id, ownRegular.id);

  grant(['delete_tasks']);
  assert.throws(() => remove('demands', linked.id), { status: 403 });
  assert.throws(() => remove('tasks', foreignTask.id), { status: 403 });
  const { task: frozen } = records.changeTaskException(member(), {
    taskId: task.id, action: 'report', expectedVersion: task.version, note: '等待物料'
  });
  assert.throws(() => remove('tasks', task.id), { status: 409, message: /异常冻结/ });
  records.changeTaskException(member(), {
    taskId: task.id, action: 'resolve', expectedVersion: frozen.version,
    exceptionId: frozen.exception_active.id, note: '物料已到'
  });
  store.update(db => { db.tasks.find(row => row.id === task.id).status = '已完成'; });
  assert.equal(remove('tasks', task.id).data[0].id, task.id);

  grant(['delete_demands']);
  assert.equal(remove('demands', linked.id).data[0].id, linked.id);
  const revoked = submit('授权撤销后保留');
  grant([]);
  assert.throws(() => remove('demands', revoked.id), { status: 403 });
});
