import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openAccounts } from '../backend/accounts.mjs';
import { buildProjectExportWorkbook, readProjectWorkbook } from '../backend/project-import.mjs';
import { openRecords } from '../backend/records.mjs';
import { openStore } from '../backend/store.mjs';

function setupWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'fae-proj-import-'));
  const store = openStore(join(dir, 'db.json'));
  openAccounts(store, {
    ADMIN_ACCOUNT: 'superadmin',
    ADMIN_PASSWORD: 'SuperSecretPassword123',
    ADMIN_NAME: '超级管理员'
  });
  store.update(db => {
    db.users.push(
      { id: 2, account: '803209', name: '江涛', role: '成员', permissions: [], must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' },
      { id: 3, account: '803210', name: '洪俊峰', role: '管理员', permissions: ['manage_projects'], must_change_pwd: false, created_at: '2026-01-01T00:00:00Z' }
    );
    db.profiles.push(
      { id: 2, owner_id: 2, display_name: '江涛', emp_no: '803209', status: '在职' },
      { id: 3, owner_id: 3, display_name: '洪俊峰', emp_no: '803210', status: '在职' }
    );
    db.seq.user = 4;
    db.seq.profile = 4;
  });
  const records = openRecords(store);
  store.update(db => {
    db.demandOptions.device_type = ['POS', 'PDA'];
    db.demandOptions.project_manager = ['张经理', '李经理'];
    db.projects = [{
      id: 1, name: 'SQ27M', stage: '立项', device_type: 'POS',
      project_type: '标准项目', project_manager: null, npi_manager_id: 2, description: null
    }];
    db.seq.project = 2;
  });
  const getUser = id => store.read().users.find(u => u.id === id);
  return { dir, store, records, getUser };
}

test('project Excel export, diff preview, silent sync apply, and strict validation work cleanly', async () => {
  const { dir, store, records, getUser } = setupWorkspace();
  try {
    const superAdmin = getUser(1);
    const projectAdmin = getUser(3);

    // Non-primary admin cannot export or import
    assert.throws(() => records.projectExportData(projectAdmin), /仅超级管理员/);
    assert.throws(() => records.previewProjectImport(projectAdmin, { rows: [] }), /仅超级管理员/);

    // Export current projects to workbook and round-trip read
    const exportData = records.projectExportData(superAdmin);
    const exportedBuf = await buildProjectExportWorkbook(exportData);
    const roundTrip = await readProjectWorkbook(exportedBuf);
    assert.equal(roundTrip.rows.length, 1);
    const untouchedPreview = records.previewProjectImport(superAdmin, roundTrip);
    assert.deepEqual(untouchedPreview.summary, { total: 1, create: 0, update: 0, unchanged: 1, errors: 0 });

    // Build an edited workbook: update SQ27M + add SQ99X
    const editedBuf = await buildProjectExportWorkbook({
      ...exportData,
      projects: [
        { id: 1, name: 'SQ27M', project_type: '标准项目', stage: 'DVT', device_type: 'POS', project_manager: '张经理', npi_manager: '洪俊峰', description: '已进入DVT' },
        { id: '', name: 'SQ99X', project_type: 'CKD', stage: 'P2', device_type: 'PDA', project_manager: '李经理', npi_manager: '803209', description: '新增CKD项目' }
      ]
    });
    const editedParsed = await readProjectWorkbook(editedBuf);
    const preview = records.previewProjectImport(superAdmin, editedParsed);
    assert.deepEqual(preview.summary, { total: 2, create: 1, update: 1, unchanged: 0, errors: 0 });
    assert.equal(preview.creates[0].name, 'SQ99X');
    assert.equal(preview.creates[0].npi_manager_id, 2);
    assert.equal(preview.updates[0].id, 1);
    assert.equal(preview.updates[0].changes.length, 4);

    // Apply silently -> creates & updates projects without creating any tasks or messages
    const applied = records.applyProjectImport(superAdmin, editedParsed);
    assert.equal(applied.created, 1);
    assert.equal(applied.updated, 1);
    const db = store.read();
    assert.equal(db.projects.length, 2);
    assert.equal(db.tasks.length, 0);
    assert.equal((db.messages ?? []).length, 0);
    assert.equal(db.projects.find(p => p.id === 1).stage, 'DVT');
    assert.equal(db.projects.find(p => p.name === 'SQ99X').stage, 'P2');

    // Validation catches invalid stage / nonexistent NPI and refuses apply
    const badBuf = await buildProjectExportWorkbook({
      ...exportData,
      projects: [
        { id: 1, name: 'SQ27M', project_type: 'SKD', stage: 'P1', device_type: 'POS', project_manager: '不存在经理', npi_manager: '不存在NPI', description: '' }
      ]
    });
    const badParsed = await readProjectWorkbook(badBuf);
    const badPreview = records.previewProjectImport(superAdmin, badParsed);
    assert.equal(badPreview.errors.length, 1);
    assert.throws(() => records.applyProjectImport(superAdmin, badParsed), /同步未执行/);

    // Seed standard project template rows for 立项 and DVT, then create SQ88DVT at DVT
    records.changeProjectTemplateRequirement({ projectType: '标准项目', stage: '立项', action: 'add', description: '立项评审', deliverable: '立项报告', planned_hours: 4 });
    records.changeProjectTemplateRequirement({ projectType: '标准项目', stage: 'DVT', action: 'add', description: 'DVT测试', deliverable: 'DVT报告', planned_hours: 8 });
    const stdDvtBuf = await buildProjectExportWorkbook({
      ...exportData,
      projects: [
        { id: '', name: 'SQ88DVT', project_type: '标准项目', stage: 'DVT', device_type: 'POS', project_manager: '张经理', npi_manager: '803210', description: '' }
      ]
    });
    records.applyProjectImport(superAdmin, await readProjectWorkbook(stdDvtBuf));

    const catalog = records.projectCatalog();
    const sq88 = catalog.projects.find(p => p.name === 'SQ88DVT');
    assert.ok(sq88.unpushed_count > 0);
    assert.equal(sq88.prior_incomplete_count, 0);

    // Push only one item in 立项 without completing it -> prior_incomplete_count becomes 1
    const sq88Detail = records.projectDetail({ id: sq88.id });
    const firstInitCode = sq88Detail.requirements['立项'][0].code;
    records.pushProjectRequirement(superAdmin, { projectId: sq88.id, stage: '立项', code: firstInitCode });
    const afterOnePush = records.projectDetail({ id: sq88.id }).project;
    assert.equal(afterOnePush.prior_incomplete_count, 1);
    assert.equal(afterOnePush.unpushed_count, sq88.unpushed_count - 1);

    // Push all remaining pending requirements up to DVT in one click (with 1 consolidated notice to NPI)
    const npiId = sq88.npi_manager_id;
    const beforeMsgs = records.listMessages(getUser(npiId)).messages.length;
    const pendingRes = records.pushProjectPendingRequirements(superAdmin, { projectId: sq88.id });
    assert.equal(pendingRes.pushedCount, afterOnePush.unpushed_count);
    assert.equal(pendingRes.project.unpushed_count, 0);
    assert.equal(pendingRes.project.prior_incomplete_count, pendingRes.requirements['立项'].length + pendingRes.requirements['EVT'].length);
    const afterMsgs = records.listMessages(getUser(npiId)).messages.length;
    assert.equal(afterMsgs - beforeMsgs, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
