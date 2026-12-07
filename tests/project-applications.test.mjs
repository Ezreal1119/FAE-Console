import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

const applicant = { id: 1, name: '项目申请人', role: '成员', permissions: ['manage_projects'] };
const reviewer = { id: 2, name: '审批人', role: '成员', permissions: ['approve_workflows'] };
const other = { id: 3, name: '其他成员', role: '成员' };

test('applicants can track only their own new project applications through approval and rejection', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fae-project-applications-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.update(db => {
    db.demandOptions.project_manager.push('项目经理');
    for (const user of [applicant, reviewer, other]) {
      db.users.push(user);
      db.profiles.push({ id: user.id, owner_id: user.id, display_name: user.name, status: '在职' });
    }
    db.projectApplications = [
      { id: 1, applicant_id: applicant.id, kind: 'advance', status: 'pending' },
      { id: 2, applicant_id: applicant.id, kind: 'push_requirement', status: 'pending' },
      { id: 3, applicant_id: other.id, kind: 'create', status: 'pending' }
    ];
    db.seq.projectApplication = 4;
  });
  const records = openRecords(store);
  const submit = name => records.changeProject(applicant, {
    action: 'create', name, project_type: '标准项目', device_type: 'POS',
    project_manager: '项目经理', npi_manager_id: other.id
  }).application;
  const approved = submit('测试项目甲');
  const rejected = submit('测试项目乙');

  assert.equal(approved.status, 'pending');
  assert.equal(approved.created_project_id, null);
  assert.deepEqual(records.listMyProjectApplications(applicant).applications.map(app => app.id),
    [rejected.id, approved.id]);
  assert.equal(records.listMyProjectApplications(applicant, approved.id).applications[0].name, '测试项目甲');
  assert.deepEqual(records.listMyProjectApplications(applicant, 3).applications, []);
  assert.deepEqual(records.listMyProjectApplications(other, approved.id).applications, []);
  assert.deepEqual(records.listMyProjectApplications(reviewer).applications, []);
  assert.throws(() => records.listProjectApplications(applicant), { status: 403 });
  assert.throws(() => records.reviewProjectApplication(applicant, {
    applicationId: approved.id, decision: 'approve'
  }), { status: 403 });

  records.reviewProjectApplication(reviewer, { applicationId: approved.id, decision: 'approve' });
  records.reviewProjectApplication(reviewer, { applicationId: rejected.id, decision: 'reject', reason: '请补充立项资料' });
  const { applications: [passed] } = records.listMyProjectApplications(applicant, approved.id);
  assert.equal(passed.status, 'approved');
  assert.equal(passed.reviewed_by_name, reviewer.name);
  assert.ok(passed.reviewed_at);
  assert.equal(records.projectDetail({ id: passed.created_project_id }).project.name, '测试项目甲');
  const { applications: [declined] } = records.listMyProjectApplications(applicant, rejected.id);
  assert.equal(declined.status, 'rejected');
  assert.equal(declined.reviewed_by_name, reviewer.name);
  assert.ok(declined.reviewed_at);
  assert.equal(declined.reject_reason, '请补充立项资料');
  assert.equal(declined.created_project_id, null);
});
