import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { attachmentKind, bindAttachments } from './attachments.mjs';
import {
  canApproveWorkflows, canAutoApprove, canCreateProjectDemands, canDeleteDemands, canDeleteProjects, canDeleteTasks,
  canManageDemands, canManagePeople, canManageProjects, canManageTasks, canViewOverview, isAdmin, isPrimaryAdmin, now, optionalText, publicAutoPlan
} from './accounts.mjs';
import {
  allProjectTemplateRows, changeProjectRequirement, changeProjectTemplateRequirement, DEFAULT_PROJECT_TYPE,
  ensureProjectRequirementTemplates, initializeProjectRequirements, PROJECT_TYPES, projectRequirementRows,
  projectRequirementStages, projectTemplateStages
} from './project-requirements.mjs';
import { RequestError } from './store.mjs';
import { changeWorkflow, listWorkflows, workflowOrder } from './workflows.mjs';
import {
  ACTIVE_TASK_STATUSES, addWorkingDuration, calculateTaskOverdue, effectiveTaskDeadline, formatPlanningTime, formatWorkingDuration,
  DEFAULT_TASK_PRIORITY, normalizeTaskPriority, plannedCompletion, TASK_PRIORITIES, taskDateFields, taskDeadlineMs, taskDeliveryOverdue,
  planningOverdueMs, SCHEDULE_HOURS, taskResponseDeadline, taskTimings, taskWeekRange, workingDuration
} from '../public/task-planning.mjs';
import { pinyinSearchText } from '../public/pinyin.mjs';

const fields = {
  profiles: { display_name: 100, emp_no: 100, role: 100, team: 100, status: 20, contact: 200, duty: 10000, remark: 10000 },
  tasks: {
    proj: 100, owner_name: 100, assignee_id: 0, status: 20, pri: 20, due: 10, start: 10, end: 10,
    device_type: 100,
    start_time: 10, end_time: 10, hours: 0, planned_hours: 0, estimated_hours: 0, result: 10000, desc: 10000
  },
  demands: { proj: 100, descr: 10000, proposer: 100, dispatcher_id: 0 }
};
const sequence = { profiles: 'profile', tasks: 'task', demands: 'demand' };
const blockedTaskStatus = '等待前置';
const terminatedTaskStatus = '已终止';
const terminatedDemandStatus = 'terminated';
const isClosedTask = task => task?.status === '已完成' || task?.status === terminatedTaskStatus;
const statuses = ['待规划', '已规划', ...ACTIVE_TASK_STATUSES, '已完成', terminatedTaskStatus, blockedTaskStatus];
const autoPlanMaxDefaultHours = 8;
const autoPlanExcludedMemberStatuses = new Set(['已离职', '请假']);
const legacyPriorityFallback = '中';
const defaultProjectStage = '立项';
const demandCodePrefix = 'REQ';
const legacyDemandPrefix = /^FAE-/;
const catalogKinds = new Set(['proposer', 'device_type', 'project_stage', 'project_manager']);
const projectMetadataKeys = ['projectStages', 'projectRequirements', 'projectDescriptions', 'projectDeviceTypes', 'projectManagers', 'projectNpiManagers'];
const taskProgressFields = new Set(['status', 'result']);
const taskScheduleFields = ['due', 'start', 'end', 'start_time', 'end_time', 'planned_hours', 'started_at', 'planned_due_at', 'completed_at'];
const taskClassificationFields = ['pri', 'device_type'];
const retiredCollaboratorFields = ['collaborators', 'collaborator_ids', 'add_collaborator_ids', 'keep_as_collaborator'];
const recordCodeDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
});
const taskCommentPageSize = 10;
const legacyPriorityBufferHours = { 低: 8, 中: 6, 高: 4, 很高: 2, 立即: 0 };
const taskHistoryFieldLabels = {
  proj: '项目',
  device_type: '设备类型',
  pri: '优先级',
  status: '状态',
  estimated_hours: '预计工时',
  desc: '任务描述'
};

function appendTaskHistory(db, user, taskId, summary) {
  if (!summary) return;
  db.taskHistory ??= {};
  const log = (db.taskHistory[taskId] ??= { nextId: 1, rows: [] });
  log.rows.push({
    id: log.nextId++,
    actor_name: displayName(db, user),
    summary,
    at: now()
  });
}

function taskFieldDiffs(before, after, keys = Object.keys(taskHistoryFieldLabels)) {
  const changes = [];
  for (const key of keys) {
    const prev = before[key] ?? null;
    const next = after[key] ?? null;
    if (prev === next) continue;
    const label = taskHistoryFieldLabels[key];
    if (key === 'desc') changes.push(`修改${label}`);
    else if (key === 'estimated_hours') changes.push(`${label}：${prev != null ? prev + 'h' : '空'} → ${next != null ? next + 'h' : '空'}`);
    else changes.push(`${label}：${prev || '空'} → ${next || '空'}`);
  }
  return changes;
}

function recordId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new RequestError(400, '记录编号无效。');
  return id;
}

const validId = value => Number.isSafeInteger(value) && value > 0;

function cleanFields(table, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new RequestError(400, '没有可保存的内容。');
  if (table === 'tasks' && ['attachment_name', 'attachment_path'].some(key => Object.hasOwn(payload, key))) {
    throw new RequestError(400, '请刷新工作台后重新上传文件。');
  }
  const patch = {};
  for (const [key, maximum] of Object.entries(fields[table])) {
    if (!Object.hasOwn(payload, key)) continue;
    const value = payload[key];
    if (key === 'hours' || key === 'planned_hours') {
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        throw new RequestError(400, key === 'hours' ? '投入工时须为非负数。' : '计划工时须为非负数。');
      }
      patch[key] = value;
    } else if (key === 'estimated_hours') {
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0.01 || value !== Number(value.toFixed(2)))) {
        throw new RequestError(400, '请填写有效的预计工时，最小 0.01 小时，最多两位小数。');
      }
      patch[key] = value;
    } else if (key === 'assignee_id' || key === 'dispatcher_id') {
      if (value !== null && !validId(value)) throw new RequestError(400, key === 'assignee_id' ? '负责人编号无效。' : '委托派发人编号无效。');
      patch[key] = value;
    } else if (key === 'pri') {
      const priority = normalizeTaskPriority(optionalText(value, maximum)) || DEFAULT_TASK_PRIORITY;
      if (!TASK_PRIORITIES.includes(priority)) throw new RequestError(400, '任务优先级无效。');
      patch[key] = priority;
    } else {
      patch[key] = optionalText(value, maximum);
    }
  }
  return patch;
}

function displayName(db, user) {
  return db.profiles.find(row => row.owner_id === user.id)?.display_name || user.name;
}

function assignTask(db, task, input) {
  task.owner_name = input;
  task.assignee_id = null;
  if (!input) return;
  const account = db.users.find(user => user.account === input);
  const candidates = account ? [account] : db.users.filter(user => displayName(db, user) === input);
  if (candidates.length > 1) throw new RequestError(409, '有多位同名成员，请改填负责人的登录账号。');
  if (candidates.length === 1) {
    const [assignee] = candidates;
    task.assignee_id = assignee.id;
    task.owner_name = displayName(db, assignee);
  }
}

function taskOwnerName(db, task) {
  const assignee = db.users.find(user => user.id === task.assignee_id);
  return assignee ? displayName(db, assignee) : task.owner_name;
}

function assignCode(sequences, record, prefix, fallback) {
  const createdAt = Date.parse(record.created_at);
  const parts = recordCodeDate.formatToParts(Number.isFinite(createdAt) ? createdAt : fallback);
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const date = year + month + day;
  const next = (sequences[date] ?? 0) + 1;
  sequences[date] = next;
  record.code = `${prefix}-${date}${String(next).padStart(3, '0')}`;
}

// One multi-task batch shares a base code (WS- for parallel task batches, STD- for legacy workflows);
// each task appends its A–Z letter.
const workflowLetters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function nextWorkflowCode(db, prefix = 'STD') {
  const parts = recordCodeDate.formatToParts(Date.now());
  const part = type => parts.find(item => item.type === type)?.value ?? '';
  const date = part('year') + part('month') + part('day');
  const key = prefix === 'STD' ? date : `${prefix}:${date}`;
  db.workflowCodeSequences ??= {};
  const next = (db.workflowCodeSequences[key] ?? 0) + 1;
  db.workflowCodeSequences[key] = next;
  return `${prefix}-${date}${String(next).padStart(3, '0')}`;
}

function taskKind(payload) {
  if (payload.task_kind !== 'L' && payload.task_kind !== 'W' && payload.task_kind !== 'P') {
    throw new RequestError(400, '请选择有效的任务类型。');
  }
  return payload.task_kind;
}

export function backfillTaskCodes(db) {
  const fallback = Date.now();
  for (const task of db.tasks.filter(row => !row.code).sort((a, b) => a.id - b.id)) {
    const title = task.title?.trim();
    const desc = task.desc?.trim();
    const fromDemand = task.demand_id != null || Object.hasOwn(task, 'initial_receiver_id');
    if (title && !(fromDemand && /^FAE-\d{11,}$/.test(title))) {
      if (!desc) task.desc = title;
      else if (!desc.includes(title) && !(title.endsWith('…') && desc.startsWith(title.slice(0, -1)))) {
        task.desc = title + '\n' + task.desc;
      }
    }
    task.task_kind = 'W';
    assignCode(db.taskCodeSequences ??= {}, task, task.task_kind, fallback);
  }
}

function projectTupleKey(name, projectType) {
  return JSON.stringify([name ?? '', projectType || DEFAULT_PROJECT_TYPE]);
}

function syncDemandOptionProjects(db) {
  db.demandOptions.proj = [...new Set((db.projects ?? []).map(project => project.name))];
}

function projectStageOptions(db, project) {
  if (project) {
    const stages = projectRequirementStages(db, project.id);
    if (stages[0] === 'P1') return stages;
  }
  return [...new Set([defaultProjectStage, ...db.demandOptions.project_stage])];
}

function findProject(db, query, index) {
  const list = db.projects ?? [];
  const byId = id => index ? index.projects.get(id) ?? null : list.find(project => project.id === id) ?? null;
  const byName = name => index ? index.projectsByName.get(name)?.[0] ?? null : list.find(project => project.name === name) ?? null;
  if (typeof query === 'number') return byId(query);
  if (typeof query === 'string') {
    const project = byName(query);
    if (project) return project;
    if (/^\d+$/.test(query)) return byId(Number(query));
    return null;
  }
  const { projectId, id, name } = query ?? {};
  const rawId = projectId ?? id;
  if (rawId != null && rawId !== '') {
    const num = Number(rawId);
    if (validId(num)) return byId(num);
  }
  if (typeof name === 'string' && name) {
    return byName(name);
  }
  return null;
}

function resolveProjectForRecord(db, projectId, projName) {
  const list = db.projects ?? [];
  if (validId(projectId)) return list.find(project => project.id === projectId) ?? null;
  if (typeof projName === 'string' && projName) {
    const matches = list.filter(project => project.name === projName);
    if (matches.length === 1) return matches[0];
  }
  return null;
}

function activePeople(db) {
  const users = new Map(db.users.map(user => [user.id, user]));
  return db.profiles
    .filter(profile => profile.status !== '已离职' && profile.display_name && users.has(profile.owner_id))
    .map(profile => {
      const user = users.get(profile.owner_id);
      return { id: user.id, name: profile.display_name, emp_no: profile.emp_no || user.account, is_admin: isAdmin(user) };
    });
}

function npiManagerNameById(db, id) {
  if (!validId(id)) return null;
  const user = db.users.find(account => account.id === id);
  if (user) return displayName(db, user);
  const profile = db.profiles.find(row => row.owner_id === id);
  return profile?.display_name || null;
}

function projectAttachments(db, project) {
  return db.attachments
    .filter(file => file.state === 'bound' && file.kind === 'project' &&
      (file.project_id === project.id || (file.project_id == null && file.project_name === project.name)))
    .map(({ id, kind, name: fileName, size, created_at }) => ({ id, kind, name: fileName, size, created_at: created_at ?? null }));
}

function projectStageGaps(db, project, index = readIndex(db)) {
  const stages = projectStageOptions(db, project);
  const current = project.stage || stages[0];
  const currentIdx = Math.max(0, stages.indexOf(current));
  const grouped = enrichedProjectRequirements(db, project, index);
  let unpushed_count = 0;
  let prior_incomplete_count = 0;
  for (let i = 0; i <= currentIdx && i < stages.length; i++) {
    const rows = grouped[stages[i]] ?? [];
    for (const row of rows) {
      const isPushed = Boolean(row.pushed || row.demand_id);
      if (!isPushed) {
        unpushed_count++;
      } else if (i < currentIdx) {
        const done = row.task_id != null && ['已完成', terminatedTaskStatus].includes(row.task_status);
        if (!done) prior_incomplete_count++;
      }
    }
  }
  return { unpushed_count, prior_incomplete_count };
}

function projectSummary(db, project, index = readIndex(db)) {
  const gaps = projectStageGaps(db, project, index);
  return {
    id: project.id,
    name: project.name,
    stage: project.stage || defaultProjectStage,
    description: project.description ?? null,
    device_type: project.device_type ?? null,
    project_type: project.project_type || DEFAULT_PROJECT_TYPE,
    project_manager: project.project_manager ?? null,
    npi_manager_id: validId(project.npi_manager_id) ? project.npi_manager_id : null,
    npi_manager: npiManagerNameById(db, project.npi_manager_id),
    has_pending_advance: (db.projectApplications ?? []).some(item => item.kind === 'advance' && item.project_id === project.id && item.status === 'pending'),
    ...gaps
  };
}

function formatProjectRequirementDescription(row) {
  const lines = [];
  if (row.step_name) lines.push(`步骤名：${row.step_name}`);
  if (row.description) lines.push(`需求描述：${row.description}`);
  if (row.deliverable) lines.push(`交付内容：${row.deliverable}`);
  if (row.planned_hours != null) lines.push(`计划投入工时：${row.planned_hours} 小时`);
  return lines.join('\n') || null;
}

function projectDemandDate(timestamp) {
  const ms = Date.parse(timestamp);
  const parts = recordCodeDate.formatToParts(Number.isFinite(ms) ? ms : Date.now());
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return year + month + day;
}

function projectDemandCode(project, reqCode, date) {
  const type = project.project_type || DEFAULT_PROJECT_TYPE;
  return type === DEFAULT_PROJECT_TYPE
    ? `${project.name}-${reqCode}-${date}`
    : `${project.name}-${type}-${reqCode}-${date}`;
}

function demandMatchesProject(demand, project) {
  if (demand.source_project_id != null) return demand.source_project_id === project.id;
  return demand.source_project === project.name;
}

function projectDemandAlreadyPushed(db, project, reqRow) {
  return Boolean(reqRow.pushed) || db.demands.some(demand =>
    demandMatchesProject(demand, project) && demand.source_requirement_code === reqRow.code &&
    demandApprovalStatus(demand) !== terminatedDemandStatus
  );
}

// A terminated project demand releases its stage requirement so it can be pushed again.
function resetProjectRequirementPush(db, demand) {
  if (!demand.source_requirement_code) return;
  const projectId = demand.project_id ?? demand.source_project_id;
  const stages = db.projectRequirements?.[String(projectId)];
  if (!stages) return;
  for (const stage of Object.keys(stages)) {
    for (const row of stages[stage]?.rows ?? []) {
      if (row.code === demand.source_requirement_code) row.pushed = false;
    }
  }
}

function autoDispatchProjectDemand(db, project, demand, reqRow, adminUser, timestamp, { recordTaskChange, notifyUsers }, deliveryFiles = [], uploader = null) {
  const npiId = validId(project.npi_manager_id) ? project.npi_manager_id : null;
  if (npiId == null) return null;
  const activeProfile = db.profiles.find(person => person.owner_id === npiId && person.status !== '已离职' && person.display_name);
  if (!activeProfile || !db.users.some(user => user.id === npiId)) return null;
  const dispatcher = adminUser ?? { id: npiId, name: '管理员' };
  const deviceType = project.device_type ?? null;
  const estimatedHours = typeof reqRow.planned_hours === 'number' && Number.isFinite(reqRow.planned_hours) && reqRow.planned_hours > 0
    ? Number(reqRow.planned_hours.toFixed(2)) : null;
  const taskPatch = {
    assignee_id: npiId,
    proj: project.name,
    device_type: deviceType,
    pri: '低',
    desc: demand.descr,
    estimated_hours: estimatedHours,
    status: '待规划'
  };
  const taskRow = insertRecord(db, dispatcher, 'tasks', taskPatch, recordTaskChange, {
    demand_id: demand.id,
    project_id: project.id,
    project_type: project.project_type || DEFAULT_PROJECT_TYPE,
    dispatch_key: randomUUID(),
    task_kind: 'P',
    requirement_owner_id: demand.creator_id ?? demand.owner_id
  }).row;
  taskRow.initial_receiver_id = taskRow.assignee_id;
  taskRow.initial_receiver_name = taskRow.owner_name;
  let filePart = '';
  if (Array.isArray(deliveryFiles) && deliveryFiles.length) {
    const appBound = deliveryFiles.filter(file => {
      const stored = db.attachments.find(item => item.id === file?.id && item.kind === 'delivery' && item.state === 'bound' && item.project_application_id != null);
      return Boolean(stored);
    });
    if (appBound.length) {
      for (const file of appBound) {
        const stored = db.attachments.find(item => item.id === file.id);
        if (stored) {
          stored.task_id = taskRow.id;
          delete stored.project_application_id;
        }
      }
      filePart = `；上传交付文件：${appBound.map(file => file.name).join('、')}`;
    } else if (uploader) {
      bindAttachments(db, uploader, taskRow, 'delivery', deliveryFiles);
      filePart = `；上传交付文件：${deliveryFiles.map(file => file.name).join('、')}`;
    }
  }
  appendTaskHistory(db, dispatcher, taskRow.id, (estimatedHours != null
    ? `从项目需求自动派发任务（负责人：${taskRow.owner_name}，预设预计工时：${estimatedHours}h）`
    : `从项目需求自动派发任务（负责人：${taskRow.owner_name}）`) + filePart);
  notifyUsers(db, [npiId], {
    category: 'task_notice',
    event: 'assigned',
    title: `收到新的项目任务：${taskRow.code}`,
    body: `项目「${project.name}（${project.project_type || DEFAULT_PROJECT_TYPE}）」已自动派发任务「${taskRow.code}」给你${estimatedHours != null ? `（预计工时 ${estimatedHours}h）` : ''}。${taskResponseNotice(taskRow)}`,
    actor_name: '管理员',
    target_type: 'task',
    target_id: taskRow.id
  });
  return taskRow;
}

function pushSingleProjectRequirement(db, project, reqRow, notifications, deliveryFiles = [], uploader = null) {
  if (projectDemandAlreadyPushed(db, project, reqRow)) return null;
  const adminUser = db.users.find(isPrimaryAdmin) ?? db.users.find(isAdmin);
  const adminId = adminUser?.id ?? null;
  const timestamp = now();
  const date = projectDemandDate(timestamp);
  const demand = {
    id: db.seq.demand++,
    owner_id: adminId,
    creator_id: adminId,
    owner_name: '管理员',
    proj: project.name,
    project_id: project.id,
    project_type: project.project_type || DEFAULT_PROJECT_TYPE,
    proposer: '项目部',
    descr: formatProjectRequirementDescription(reqRow),
    code: projectDemandCode(project, reqRow.code, date),
    is_project_demand: true,
    source_project_id: project.id,
    source_project: project.name,
    source_requirement_code: reqRow.code,
    planned_hours: reqRow.planned_hours ?? null,
    created_at: timestamp,
    updated_at: timestamp
  };
  db.demands.unshift(demand);
  reqRow.pushed = true;
  const task = autoDispatchProjectDemand(db, project, demand, reqRow, adminUser, timestamp, notifications, deliveryFiles, uploader);
  return { demand, task };
}

function syncProjectStageDemands(db, project, stage, notifications, deliveryFilesByCode = {}, uploader = null) {
  const rows = db.projectRequirements?.[String(project.id)]?.[stage]?.rows ?? [];
  const created = [];
  for (const row of rows) {
    const files = Array.isArray(deliveryFilesByCode?.[row.code]) ? deliveryFilesByCode[row.code] : [];
    const entry = pushSingleProjectRequirement(db, project, row, notifications, files, uploader);
    if (entry) created.push(entry);
  }
  return created;
}

function enrichedProjectRequirements(db, project, index) {
  const grouped = projectRequirementRows(db, project.id);
  const demandsByCode = new Map();
  const demands = index
    ? [...(index.demandsByProject.get(project.id) ?? []), ...(index.demandsByProject.get(project.name) ?? [])]
      .sort((a, b) => index.demandOrder.get(a.id) - index.demandOrder.get(b.id))
    : db.demands;
  for (const demand of demands) {
    if (demandMatchesProject(demand, project) && demand.source_requirement_code && !demandsByCode.has(demand.source_requirement_code)) {
      demandsByCode.set(demand.source_requirement_code, demand);
    }
  }
  const tasksByDemand = index?.tasksByDemand ?? groupByKey(db.tasks, task => task.demand_id);
  return Object.fromEntries(Object.entries(grouped).map(([stage, rows]) => [
    stage,
    rows.map(row => {
      const demand = demandsByCode.get(row.code);
      const task = demand ? tasksByDemand.get(demand.id)?.[0] : null;
      const pendingPushApproval = (db.projectApplications ?? []).some(item =>
        item.kind === 'push_requirement' && item.project_id === project.id &&
        item.stage === stage && item.requirement_code === row.code && item.status === 'pending');
      return {
        ...row,
        demand_id: demand?.id ?? null,
        demand_code: demand?.code ?? null,
        task_id: task?.id ?? null,
        task_code: task?.code ?? null,
        task_status: task?.status ?? null,
        pending_push_approval: pendingPushApproval
      };
    })
  ]));
}

function projectCatalog(db) {
  const index = readIndex(db);
  const templates = allProjectTemplateRows(db);
  const initiationRequirementsByType = Object.fromEntries(PROJECT_TYPES.map(type => [
    type,
    templates[type][projectTemplateStages(type)[0]].map(({ code, description, deliverable, step_name }) => ({
      code, description, deliverable, step_name
    }))
  ]));
  return {
    projects: (db.projects ?? []).map(project => projectSummary(db, project, index)),
    stages: projectStageOptions(db),
    deviceTypes: db.demandOptions.device_type,
    projectTypes: PROJECT_TYPES,
    projectManagers: db.demandOptions.project_manager ?? [],
    people: activePeople(db),
    initiationRequirementsByType
  };
}

function evaluateProjectImport(db, rows, parseErrors = []) {
  const errors = parseErrors.map(item => ({ rowNumber: item.rowNumber ?? 0, message: item.message }));
  const people = activePeople(db);
  const personByEmp = new Map();
  const peopleByName = new Map();
  for (const person of people) {
    if (person.emp_no) personByEmp.set(String(person.emp_no).trim(), person);
    const list = peopleByName.get(person.name) ?? [];
    list.push(person);
    peopleByName.set(person.name, list);
  }
  const allowedDeviceTypes = new Set(db.demandOptions.device_type ?? []);
  const allowedManagers = new Set(db.demandOptions.project_manager ?? []);
  const byId = new Map((db.projects ?? []).map(project => [project.id, project]));
  const byTuple = new Map((db.projects ?? []).map(project => [projectTupleKey(project.name, project.project_type), project]));

  const creates = [];
  const updates = [];
  let unchanged = 0;
  const seenIds = new Set();
  const seenTuples = new Set();
  const finalTuples = new Map();
  for (const project of db.projects ?? []) {
    finalTuples.set(project.id, projectTupleKey(project.name, project.project_type));
  }

  for (const { rowNumber, fields } of rows) {
    const rowErrors = [];
    const rawId = (fields.id ?? '').trim();
    const name = (fields.name ?? '').trim();
    const projectType = (fields.project_type ?? '').trim() || DEFAULT_PROJECT_TYPE;
    const stage = (fields.stage ?? '').trim();
    const deviceType = (fields.device_type ?? '').trim();
    const manager = (fields.project_manager ?? '').trim() || null;
    const npiRaw = (fields.npi_manager ?? '').trim();
    const description = (fields.description ?? '').trim() || null;

    if (!name) rowErrors.push('项目名称不能为空');
    else if (name.length > 100) rowErrors.push('项目名称不能超过 100 字');
    if (!PROJECT_TYPES.includes(projectType)) rowErrors.push(`项目类型「${projectType}」无效（可选：${PROJECT_TYPES.join(' / ')}）`);
    if (description && description.length > 1000) rowErrors.push('项目描述不能超过 1000 字');

    let existing = null;
    if (rawId) {
      const parsedId = Number(rawId);
      if (!Number.isSafeInteger(parsedId) || parsedId < 1 || !byId.has(parsedId)) {
        rowErrors.push(`项目ID「${rawId}」不存在`);
      } else {
        if (seenIds.has(parsedId)) rowErrors.push(`项目ID「${rawId}」在表格中重复`);
        seenIds.add(parsedId);
        existing = byId.get(parsedId);
      }
    } else if (name && PROJECT_TYPES.includes(projectType)) {
      existing = byTuple.get(projectTupleKey(name, projectType)) ?? null;
      if (existing) {
        if (seenIds.has(existing.id)) rowErrors.push(`项目「${name}（${projectType}）」在表格中重复`);
        seenIds.add(existing.id);
      }
    }

    if (existing && projectType !== (existing.project_type || DEFAULT_PROJECT_TYPE)) {
      rowErrors.push(`已有项目不可修改项目类型（原为「${existing.project_type || DEFAULT_PROJECT_TYPE}」）`);
    }

    if (PROJECT_TYPES.includes(projectType)) {
      const validStages = existing
        ? projectStageOptions(db, existing)
        : (projectType === 'CKD' ? projectTemplateStages('CKD') : projectStageOptions(db, null));
      if (!stage) rowErrors.push('项目阶段不能为空');
      else if (!validStages.includes(stage)) rowErrors.push(`项目阶段「${stage}」无效（可选：${validStages.join(' / ')}）`);
    }

    if (!deviceType) rowErrors.push('设备类型不能为空');
    else if (!allowedDeviceTypes.has(deviceType) && (!existing || existing.device_type !== deviceType)) {
      rowErrors.push(`设备类型「${deviceType}」不在基础配置中`);
    }

    if (manager && !allowedManagers.has(manager) && (!existing || existing.project_manager !== manager)) {
      rowErrors.push(`项目经理「${manager}」不在项目经理配置中`);
    }

    let npiId = null;
    let npiName = null;
    if (npiRaw) {
      const byEmp = personByEmp.get(npiRaw);
      if (byEmp) {
        npiId = byEmp.id;
        npiName = byEmp.name;
      } else {
        const matches = peopleByName.get(npiRaw) ?? [];
        if (matches.length === 1) {
          npiId = matches[0].id;
          npiName = matches[0].name;
        } else if (matches.length > 1) {
          rowErrors.push(`NPI「${npiRaw}」存在重名成员，请改填工号`);
        } else {
          rowErrors.push(`找不到在职 NPI 成员「${npiRaw}」`);
        }
      }
    }

    const tuple = name && PROJECT_TYPES.includes(projectType) ? projectTupleKey(name, projectType) : null;
    if (tuple) {
      if (seenTuples.has(tuple)) rowErrors.push(`项目「${name}（${projectType}）」在表格中重复`);
      seenTuples.add(tuple);
    }

    if (rowErrors.length) {
      errors.push({ rowNumber, message: `第 ${rowNumber} 行：${rowErrors.join('；')}` });
      continue;
    }

    if (!existing) {
      creates.push({
        rowNumber,
        name,
        project_type: projectType,
        stage,
        device_type: deviceType,
        project_manager: manager,
        npi_manager_id: npiId,
        npi_manager: npiName,
        description
      });
    } else {
      finalTuples.set(existing.id, tuple);
      const prevNpiId = validId(existing.npi_manager_id) ? existing.npi_manager_id : null;
      const prevNpiName = npiManagerNameById(db, prevNpiId);
      const changes = [];
      if (existing.name !== name) changes.push({ field: 'name', label: '项目名称', from: existing.name || '—', to: name });
      if ((existing.stage || '') !== stage) changes.push({ field: 'stage', label: '项目阶段', from: existing.stage || '—', to: stage });
      if ((existing.device_type || '') !== deviceType) changes.push({ field: 'device_type', label: '设备类型', from: existing.device_type || '—', to: deviceType });
      if ((existing.project_manager || null) !== manager) changes.push({ field: 'project_manager', label: '项目经理', from: existing.project_manager || '—', to: manager || '—' });
      if (prevNpiId !== npiId) changes.push({ field: 'npi_manager', label: 'NPI', from: prevNpiName || '—', to: npiName || '—' });
      if ((existing.description || null) !== description) changes.push({ field: 'description', label: '项目描述', from: existing.description || '—', to: description || '—' });
      if (!changes.length) {
        unchanged++;
      } else {
        updates.push({
          rowNumber,
          id: existing.id,
          name,
          project_type: existing.project_type || DEFAULT_PROJECT_TYPE,
          stage,
          device_type: deviceType,
          project_manager: manager,
          npi_manager_id: npiId,
          npi_manager: npiName,
          description,
          changes
        });
      }
    }
  }

  const tupleOwners = new Map();
  for (const [id, tuple] of finalTuples) {
    if (tupleOwners.has(tuple)) {
      const colliding = updates.find(u => u.id === id) ?? updates.find(u => u.id === tupleOwners.get(tuple));
      if (colliding) {
        errors.push({ rowNumber: colliding.rowNumber, message: `第 ${colliding.rowNumber} 行：项目「${colliding.name}（${colliding.project_type}）」与已有项目重名` });
      }
    } else {
      tupleOwners.set(tuple, id);
    }
  }

  return {
    summary: {
      total: rows.length,
      create: creates.length,
      update: updates.length,
      unchanged,
      errors: errors.length
    },
    creates,
    updates,
    errors
  };
}

function taskHandledAt(user, task) {
  const transfer = task.transfer_history?.findLast(entry => entry.from_id === user.id || entry.to_id === user.id);
  if (transfer) return transfer.at;
  if (task.assignee_id === user.id || task.initial_receiver_id === user.id) return task.created_at ?? '';
  return null;
}

function firstTaskAssignment(task) {
  if (task.first_assigned_at) return task.first_assigned_at;
  // A waiting node has no clock yet; the activation moment becomes its start.
  if (task.status === blockedTaskStatus) return null;
  const firstTransfer = task.transfer_history?.[0];
  if (task.historical_import || firstTransfer?.from_id === null) return firstTransfer?.at ?? null;
  return validId(firstTransfer?.from_id ?? task.initial_receiver_id ?? task.assignee_id) ? task.created_at ?? null : null;
}

function setTaskResponseDeadline(task, assignedAt) {
  const priority = normalizeTaskPriority(task.pri);
  task.response_started_at = Number.isFinite(Date.parse(assignedAt)) ? assignedAt : null;
  if (task.status === '待规划' && priority === '低' && task.response_started_at) resetScheduleWindow(task, assignedAt);
  task.response_due_at = taskResponseDeadline(task.response_started_at,
    TASK_PRIORITIES.includes(priority) ? priority : legacyPriorityFallback);
}

function resetScheduleWindow(task, at) {
  task.schedule_origin_at = at;
  task.schedule_due_at = plannedCompletion(at, SCHEDULE_HOURS);
  task.schedule_frozen_ms = 0;
  task.schedule_reminded = false;
  task.response_due_at = null;
}

function canManageSchedule(user, task) {
  return canApproveWorkflows(user) || (task.creator_id ?? task.owner_id) === user.id;
}

function futureStart(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || ms <= Date.now()) throw new RequestError(400, '请选择未来的计划开始时间。');
  return new Date(ms).toISOString();
}

function taskResponseNotice(task) {
  if (task.schedule_due_at) return `请在 ${formatPlanningTime(task.schedule_due_at)} 前确认排期或直接开始任务。`;
  return task.response_due_at ? `请在 ${formatPlanningTime(task.response_due_at)} 前确认开始规划。`
    : '请安排开始规划。';
}

function deliveryResult(task) {
  const { dueDate, endDate } = taskDateFields(task);
  if (!dueDate || !endDate) return null;
  if (!task.schedule_origin_at) return endDate <= dueDate;
  return !task.previous_delivery_ms && taskDeliveryOverdue(task) === 0;
}

function taskTimingFields(db, task) {
  const log = db.taskExceptions?.[task.id];
  const planningAppliedMs = (log?.rows ?? [])
    .filter(row => row.phase === 'planning' && row.outcome === 'resolved')
    .reduce((sum, row) => sum + (Number(row.applied_ms) || 0), 0);
  return {
    first_assigned_at: firstTaskAssignment(task),
    exception_frozen_ms: log?.frozen_ms ?? 0,
    exception_applied_ms: log?.applied_ms ?? 0,
    planning_exception_applied_ms: planningAppliedMs
  };
}

function migrateTaskDeliveryDuration(store) {
  const updates = new Map();
  for (const task of store.read().tasks) {
    if (task.status !== '已完成' || !task.completion_timings) continue;
    const { delivery_ms } = taskTimings({ ...task, first_assigned_at: firstTaskAssignment(task) });
    if (delivery_ms !== task.completion_timings.delivery_ms) updates.set(task.id, delivery_ms);
  }
  if (updates.size === 0) return;
  store.update(db => {
    for (const task of db.tasks) {
      if (updates.has(task.id)) {
        task.completion_timings = { ...task.completion_timings, delivery_ms: updates.get(task.id) };
      }
    }
  });
}

function activeTaskException(db, taskId) {
  const last = db.taskExceptions?.[taskId]?.rows.at(-1);
  return last && last.ended_at == null ? last : null;
}

function closeExceptionOnTermination(db, task, user, actorName, at) {
  const activeException = activeTaskException(db, task.id);
  if (activeException) {
    const start = Date.parse(activeException.started_at);
    const end = Math.max(start, at);
    const frozenMs = workingDuration(start, end);
    Object.assign(activeException, {
      ended_at: new Date(end).toISOString(),
      outcome: 'resolved',
      closed_by_id: user.id,
      closed_by_name: actorName,
      note: '任务已终止，异常自动关闭。',
      frozen_ms: frozenMs,
      applied_ms: 0
    });
    const log = db.taskExceptions[task.id];
    if (log) log.frozen_ms += frozenMs;
  }
}

function closePendingExtensions(db, taskId, { reason, closedById = null, closedByName = '系统' }) {
  const at = now();
  const closed = [];
  for (const app of db.taskExtensions ?? []) {
    if (app.task_id !== taskId || app.status !== 'pending') continue;
    Object.assign(app, {
      status: 'rejected',
      reviewed_by_id: closedById,
      reviewed_by_name: closedByName,
      reviewed_at: at,
      updated_at: at,
      reject_reason: reason
    });
    closed.push(app);
  }
  return closed;
}

function recordTaskOverdue(db, task, at = Date.now()) {
  Object.assign(task, calculateTaskOverdue({ ...task, exception_active: activeTaskException(db, task.id) }, at));
}

function migrateTaskOverdue(store) {
  const snapshot = store.read();
  const retiredReminders = snapshot.taskPlanningReminders ||
    snapshot.wecomDirectDeliveries?.some(job => job.planningReminder && job.status === 'pending');
  if (snapshot.taskOverdueRulesStartedAt && !retiredReminders &&
      snapshot.tasks.every(task => Object.hasOwn(task, 'overdue_ms'))) return;

  store.update(db => {
    const enabledAt = db.taskOverdueRulesStartedAt ??= now();
    delete db.taskPlanningReminders;
    if (retiredReminders && db.wecomDirectDeliveries) {
      db.wecomDirectDeliveries = db.wecomDirectDeliveries.filter(job => !job.planningReminder || job.status !== 'pending');
    }
    for (const task of db.tasks) {
      if (Object.hasOwn(task, 'overdue_ms')) continue;
      // Earlier workbook imports have no priority and their creation time is the import time.
      if (task.task_kind === 'W' && !task.pri) task.historical_import = true;
      const pending = task.status === '待规划';
      const assignedAt = firstTaskAssignment(task);
      const responseStart = Number.isFinite(Date.parse(assignedAt)) ? assignedAt
        : pending && validId(task.assignee_id) ? enabledAt : null;
      setTaskResponseDeadline(task, responseStart);
      const start = task.planning_confirmed_at ?? task.started_at;
      const due = pending ? null : plannedCompletion(start, task.planned_hours);
      if (due) {
        const applied = db.taskExceptions?.[task.id]?.applied_ms ?? 0;
        task.planned_due_at = addWorkingDuration(Date.parse(due), applied) ?? due;
        const oldStart = Date.parse(task.started_at);
        const oldOriginal = Date.parse(task.original_planned_due_at);
        const buffer = legacyPriorityBufferHours[normalizeTaskPriority(task.pri)] ?? legacyPriorityBufferHours[legacyPriorityFallback];
        const originalBudget = workingDuration(oldStart, oldOriginal) - buffer * 3_600_000;
        task.original_planned_due_at = originalBudget > 0
          ? addWorkingDuration(Date.parse(start), originalBudget) ?? due : due;
      }
      delete task.overdue_clock_anchor_at;
      recordTaskOverdue(db, task);
    }
  });
}

function migrateDevelopmentTasksToPlanning(store) {
  if (store.read().developmentPlanningReset) return;
  store.update(db => {
    const at = now();
    const atMs = Date.parse(at);
    const previousPlans = {};
    const clearedFields = [
      ...taskScheduleFields, 'planning_confirmed_at', 'original_planned_due_at',
      'overdue_clock_anchor_at', 'completion_timings'
    ];
    const systemActor = { name: '系统' };

    for (const task of db.tasks) {
      if (task.status === '已完成' && task.due && !task.planned_due_at) {
        recordTaskOverdue(db, task, atMs);
      }
      if (task.status !== '开发中') continue;

      previousPlans[task.id] = Object.fromEntries(
        ['status', 'pri', 'response_due_at', 'is_overdue', 'overdue_ms', ...clearedFields]
          .filter(field => Object.hasOwn(task, field)).map(field => [field, task[field]])
      );
      const oldDue = formatPlanningTime(task.planned_due_at) || task.due || '—';
      const active = activeTaskException(db, task.id);
      const exceptions = db.taskExceptions?.[task.id];
      if (active) {
        const startMs = Date.parse(active.started_at);
        const endMs = Number.isFinite(startMs) ? Math.max(startMs, atMs) : atMs;
        const frozenMs = workingDuration(startMs, endMs);
        Object.assign(active, {
          ended_at: new Date(endMs).toISOString(), outcome: 'replanned', closed_by_id: null,
          closed_by_name: '系统', note: '任务批量退回待规划，结束本次异常。', frozen_ms: frozenMs,
          applied_ms: 0, final_due_at: null
        });
        exceptions.frozen_ms += frozenMs;
      }
      task.exception_applied_before_replan_ms = exceptions?.applied_ms ?? 0;

      for (const field of clearedFields) delete task[field];
      task.status = '待规划';
      task.pri = '低';
      setTaskResponseDeadline(task, task.response_started_at ?? firstTaskAssignment(task));
      task.updated_at = at;
      task.revision = (task.revision ?? 0) + 1;
      recordTaskOverdue(db, task, atMs);
      appendTaskHistory(db, systemActor, task.id, `批量退回待规划，优先级设为低，原计划完成时间 ${oldDue}。`);
    }

    for (const application of db.taskExtensions ?? []) {
      if (application.status !== 'pending' || !Object.hasOwn(previousPlans, application.task_id)) continue;
      Object.assign(application, {
        status: 'rejected', reviewed_by_id: null, reviewed_by_name: '系统',
        reviewed_at: at, updated_at: at, reject_reason: '任务已退回待规划，原延期申请已结束。'
      });
    }
    db.developmentPlanningReset = { applied_at: at, previous_plans: previousPlans };
  });
}

function canReportTaskException(user, task) {
  if (task.assignee_id !== user.id) return false;
  if (['待规划', '已规划'].includes(task.status)) return true;
  return ACTIVE_TASK_STATUSES.includes(task.status) &&
    Number.isFinite(Date.parse(task.started_at)) && Number.isFinite(Date.parse(task.planned_due_at));
}

function canTerminateTask(user, task) {
  if (!task || isClosedTask(task)) return false;
  if (isPrimaryAdmin(user) || canApproveWorkflows(user)) return true;
  return (task.creator_id ?? task.owner_id) === user.id;
}

function requireUnfrozenTask(db, task) {
  if (activeTaskException(db, task.id)) {
    throw new RequestError(409, '任务处于异常冻结中，请先解除或驳回异常。');
  }
}

function taskAttachments(db, task, index = null) {
  const direct = index
    ? (index.taskFiles.get(task.id) ?? [])
    : db.attachments.filter(file => file.task_id === task.id && file.state === 'bound');
  if (task.demand_id == null) return direct;
  const shared = index
    ? (index.demandRequirementFiles.get(task.demand_id) ?? [])
    : db.attachments.filter(file => file.demand_id === task.demand_id && file.task_id == null &&
        file.kind === 'requirement' && file.state === 'bound');
  return shared.length ? [...direct, ...shared] : direct;
}

function publicTask(db, user, task, demand = db.demands.find(row => row.id === task.demand_id),
  files = taskAttachments(db, task)) {
  const { title, dispatch_key, collaborators, transfer_history, revision, requirement_owner_id, category, deps,
    last_assigned_at, historical_import, ...row } = task;
  if (Object.hasOwn(row, 'pri')) row.pri = normalizeTaskPriority(row.pri);
  if (demand) row.proj = demand.proj ?? null;
  if (dispatch_key || row.demand_id != null || Object.hasOwn(row, 'initial_receiver_id')) {
    row.dispatched_at = row.created_at ?? null;
    const dispatcherId = task.creator_id ?? task.owner_id;
    const dispatcher = db.users.find(account => account.id === dispatcherId);
    row.dispatched_by_name = dispatcher ? displayName(db, dispatcher)
      : db.profiles.find(profile => profile.owner_id === dispatcherId)?.display_name || null;
  }
  const handledAt = taskHandledAt(user, task);
  const resolvedProject = resolveProjectForRecord(db, row.project_id ?? demand?.project_id, row.proj);
  const hasPendingExtension = (db.taskExtensions ?? []).some(item => item.task_id === task.id && item.status === 'pending');
  let demandCreatorName = null;
  if (demand) {
    const demandCreatorId = demand.creator_id ?? demand.owner_id;
    const demandCreator = db.users.find(account => account.id === demandCreatorId);
    demandCreatorName = demandCreator ? displayName(db, demandCreator)
      : db.profiles.find(profile => profile.owner_id === demandCreatorId)?.display_name || demand.owner_name || null;
  }
  const historyCount = (db.taskHistory?.[task.id]?.rows ?? []).length;
  const exceptions = db.taskExceptions?.[task.id];
  const activeException = activeTaskException(db, task.id);
  const overdue = task.status === terminatedTaskStatus
    ? { is_overdue: false, overdue_ms: 0 }
    : task.status === '已完成'
      ? { is_overdue: task.is_overdue, overdue_ms: task.overdue_ms }
      : calculateTaskOverdue({ ...task, exception_active: activeException });
  const predecessorTasks = Array.isArray(task.workflow_predecessors) && task.workflow_predecessors.length
    ? task.workflow_predecessors
        .map(predId => db.tasks.find(item => item.id === predId))
        .filter(Boolean)
        .sort((a, b) => String(a.code ?? '').localeCompare(String(b.code ?? '')) || a.id - b.id)
        .map(pred => ({
          code: pred.code,
          status: pred.status,
          owner_name: taskOwnerName(db, pred),
          ...(readableTask(db, user, pred) ? { id: pred.id } : {})
        }))
    : [];
  const helperIds = Array.isArray(task.helper_ids) ? task.helper_ids.filter(validId) : [];
  const helpers = helperIds.map(uid => {
    const profile = db.profiles.find(item => item.owner_id === uid);
    const account = db.users.find(item => item.id === uid);
    return { id: uid, name: profile?.display_name || account?.name || String(uid) };
  });
  const helperExcludedIds = [...taskHelperExcludedIds(db, task)];
  const uploaderName = uid => {
    if (!validId(uid)) return null;
    return db.profiles.find(item => item.owner_id === uid)?.display_name ||
      db.users.find(item => item.id === uid)?.name || null;
  };
  return { ...row, ...taskTimingFields(db, task), ...overdue, owner_name: taskOwnerName(db, task), version: revision ?? 0,
    workflow_predecessor_tasks: predecessorTasks,
    helper_ids: helperIds,
    helpers,
    is_helper: isTaskHelper(user, task) && task.assignee_id !== user.id,
    canReschedule: !activeException && task.status === '已规划' && canManageSchedule(user, task),
    canChangePriority: !activeException && ['待规划', '已规划', blockedTaskStatus].includes(task.status) && canManageSchedule(user, task),
    canManageHelpers: canManageTaskHelpers(user, task),
    helper_excluded_ids: helperExcludedIds,
    attachments: files.map(file => ({
      id: file.id,
      kind: file.kind,
      name: file.name,
      size: file.size,
      created_at: file.created_at ?? null,
      uploader_name: uploaderName(file.uploaded_by),
      canDelete: file.kind === 'delivery' && canDeleteDeliveryAttachment(user, task, file)
    })),
    canAppendRequirement: canAppendAttachment(db, user, task, 'requirement', demand),
    canAppendDelivery: canAppendAttachment(db, user, task, 'delivery'),
    canDeleteDelivery: canDeleteDeliveryAttachment(user, task),
    canExtend: !activeException && canExtendTask(db, user, task),
    canEditEstimatedHours: canEditEstimatedHours(db, user, task),
    hasPendingExtension,
    history_count: historyCount,
    original_planned_due_at: row.original_planned_due_at ?? row.planned_due_at ?? null,
    exception_count: exceptions?.rows.length ?? 0,
    exception_active: activeException ? {
      id: activeException.id, started_at: activeException.started_at, overdue_ms: activeException.overdue_ms
    } : null,
    canReportException: !activeException && canReportTaskException(user, task),
    canTerminate: canTerminateTask(user, task),
    canResolveException: Boolean(activeException && task.assignee_id === user.id),
    canRejectException: Boolean(activeException && canApproveWorkflows(user)),
    project_stage: resolvedProject ? (resolvedProject.stage || defaultProjectStage) : null,
    project_type: row.project_type ?? demand?.project_type ?? resolvedProject?.project_type ?? null,
    demand_code: demand?.code ?? null,
    demand_proposer: demand?.proposer ?? null,
    demand_creator_name: demandCreatorName,
    handled_by_me: handledAt !== null, handled_at: handledAt || null };
}

function directoryProfile({ id, display_name, emp_no, team, role, status }) {
  return { id, display_name, emp_no, team, role, status };
}

function demandRequirementAttachments(db, demandId, linkedTasks) {
  const linkedIds = new Set(linkedTasks.map(task => task.id));
  return db.attachments.filter(file => file.state === 'bound' && file.kind === 'requirement' &&
    (file.demand_id === demandId || linkedIds.has(file.task_id)));
}

function demandApproverIds(db) {
  return db.users.filter(user => canApproveWorkflows(user)).map(user => user.id);
}

function demandApproverId(db, demand) {
  if (!demand) return null;
  if (validId(demand.approved_by_id)) return demand.approved_by_id;
  if (demandApprovalStatus(demand) === 'approved') {
    const creator = db.users.find(user => user.id === (demand.creator_id ?? demand.owner_id));
    if (creator && (canApproveWorkflows(creator) || canAutoApprove(creator))) return creator.id;
  }
  return null;
}

function taskDemandApproverId(db, task) {
  if (task?.demand_id == null) return null;
  const demand = db.demands.find(row => row.id === task.demand_id);
  return demandApproverId(db, demand);
}

function appendMessages(db, recipientIds, { category, event, title, body, actor_name = null, target_type = null, target_id = null }, enqueueDirectMessage) {
  const uniqueIds = [...new Set(recipientIds.filter(validId))];
  if (!uniqueIds.length) return;
  db.messages ??= [];
  db.seq.message ??= 1;
  const timestamp = now();
  for (const recipientId of uniqueIds) {
    const message = {
      id: db.seq.message++,
      recipient_id: recipientId,
      category,
      event,
      title,
      body,
      actor_name,
      target_type,
      target_id,
      read_at: null,
      created_at: timestamp
    };
    db.messages.unshift(message);
    enqueueDirectMessage?.(db, message);
  }
}

function canEditEstimatedHours(db, user, task) {
  if (task.status !== '待规划' && task.status !== blockedTaskStatus) return false;
  if (canApproveWorkflows(user)) return true;
  if ((task.creator_id ?? task.owner_id) === user.id) return true;
  if (canManageProjects(user) || canManageTasks(user)) {
    const project = resolveProjectForRecord(db, task.project_id, task.proj);
    if (project && validId(project.npi_manager_id) && project.npi_manager_id === user.id) return true;
  }
  return false;
}

function canExtendTask(db, user, task) {
  if (!ACTIVE_TASK_STATUSES.includes(task.status) || !task.planned_due_at) return false;
  if (canApproveWorkflows(user)) return true;
  if ((task.creator_id ?? task.owner_id) === user.id) return true;
  if (canManageProjects(user) || canManageTasks(user)) {
    const project = resolveProjectForRecord(db, task.project_id, task.proj);
    if (project && validId(project.npi_manager_id) && project.npi_manager_id === user.id) return true;
  }
  return false;
}

function publicTaskExtension(db, app) {
  const task = db.tasks.find(item => item.id === app.task_id);
  const pendingDue = app.status === 'pending' ? task?.planned_due_at : null;
  return {
    id: app.id,
    task_id: app.task_id,
    task_exception_active: Boolean(task && activeTaskException(db, task.id)),
    task_code: task?.code ?? app.task_code,
    proj: task?.proj ?? app.proj ?? null,
    owner_name: task ? (taskOwnerName(db, task) || null) : (app.owner_name ?? null),
    extend_hours: app.extend_hours,
    reason: app.reason ?? '',
    prev_planned_hours: app.prev_planned_hours ?? null,
    new_planned_hours: app.new_planned_hours ?? null,
    prev_planned_due_at: pendingDue ?? app.prev_planned_due_at ?? null,
    new_planned_due_at: pendingDue
      ? addWorkingDuration(Date.parse(pendingDue), Math.round(app.extend_hours * 60) * 60_000)
      : app.new_planned_due_at ?? null,
    applicant_id: app.applicant_id ?? null,
    applicant_name: app.applicant_name ?? null,
    status: app.status || 'pending',
    reviewed_by_name: app.reviewed_by_name ?? null,
    reviewed_at: app.reviewed_at ?? null,
    reject_reason: app.reject_reason ?? null,
    created_at: app.created_at ?? null
  };
}

function publicProjectApplication(db, app) {
  return {
    id: app.id,
    kind: app.kind === 'advance' ? 'advance' : app.kind === 'push_requirement' ? 'push_requirement' : 'create',
    project_id: app.project_id ?? null,
    from_stage: app.from_stage ?? null,
    to_stage: app.to_stage ?? null,
    stage: app.stage ?? null,
    requirement_code: app.requirement_code ?? null,
    requirement_summary: app.requirement_summary ?? null,
    name: app.name,
    device_type: app.device_type ?? null,
    project_type: app.project_type || DEFAULT_PROJECT_TYPE,
    project_manager: app.project_manager ?? null,
    npi_manager_id: validId(app.npi_manager_id) ? app.npi_manager_id : null,
    npi_manager: npiManagerNameById(db, app.npi_manager_id),
    initiation_files: app.initiation_files ?? {},
    initiation_requirements: app.initiation_requirements ?? [],
    applicant_id: app.applicant_id,
    applicant_name: app.applicant_name,
    status: app.status || 'pending',
    reviewed_by_name: app.reviewed_by_name ?? null,
    reviewed_at: app.reviewed_at ?? null,
    reject_reason: app.reject_reason ?? null,
    created_project_id: app.created_project_id ?? null,
    created_at: app.created_at ?? null
  };
}

function activeAdmins(db) {
  const profilesByOwner = new Map(db.profiles.map(profile => [profile.owner_id, profile]));
  return db.users
    .filter(user => {
      if (!canManageDemands(user)) return false;
      const profile = profilesByOwner.get(user.id);
      return !profile || profile.status !== '已离职';
    })
    .map(user => {
      const profile = profilesByOwner.get(user.id);
      return {
        id: user.id,
        name: profile?.display_name || user.name,
        emp_no: profile?.emp_no || user.account,
        is_primary_admin: isPrimaryAdmin(user)
      };
    });
}

function demandApprovalStatus(row) {
  return row?.approval_status || 'approved';
}

const isMemberDemand = row => row?.submission_kind === 'member';
const isMemberProjectDemand = row => isMemberDemand(row) && row.project_npi_dispatch === true;
const isDirectProjectDemand = row => row?.submission_kind === 'direct_project';
const demandCreatorId = row => row.creator_id ?? row.owner_id;

function demandTaskDescription(row) {
  return row.delivery_description ? `${row.descr}\n\n交付内容：${row.delivery_description}` : row.descr ?? null;
}

function demandTaskKind(demand, task) {
  if (!isMemberProjectDemand(demand)) return taskKind(task);
  if (task.task_kind != null && task.task_kind !== 'P') throw new RequestError(400, '这类需求只能派发项目任务。');
  return 'P';
}

function demandDispatcherId(row) {
  return row?.dispatcher_id ?? row?.creator_id ?? row?.owner_id ?? null;
}

function demandDispatcherName(db, row) {
  const id = demandDispatcherId(row);
  if (validId(id)) {
    const user = db.users.find(account => account.id === id);
    if (user) return displayName(db, user);
    const profile = db.profiles.find(item => item.owner_id === id);
    if (profile?.display_name) return profile.display_name;
  }
  return row?.dispatcher_name || row?.owner_name || null;
}

function canDispatchDemand(db, user, row) {
  if (demandApprovalStatus(row) !== 'approved' || isDirectProjectDemand(row)) return false;
  if (isMemberProjectDemand(row)) return isPrimaryAdmin(user) || isMemberProjectDispatcher(db, user, row);
  if (isMemberDemand(row)) {
    return isPrimaryAdmin(user) || (demandDispatcherId(row) === user.id && canManageDemands(user) &&
      !db.profiles.some(profile => profile.owner_id === user.id && profile.status === '已离职'));
  }
  if (canApproveWorkflows(user)) return true;
  return canManageDemands(user) && demandDispatcherId(row) === user.id;
}

function isMemberProjectDispatcher(db, user, row) {
  return isMemberProjectDemand(row) && demandDispatcherId(row) === user.id &&
    db.profiles.some(profile => profile.owner_id === user.id && profile.status !== '已离职' && profile.display_name);
}

function requireDemandDispatch(db, user, row) {
  if (!row || (isMemberDemand(row) && demandCreatorId(row) !== user.id &&
      !canManageDemands(user) && !canApproveWorkflows(user) && !isMemberProjectDispatcher(db, user, row))) {
    throw new RequestError(404, '未找到此需求。');
  }
  if (demandApprovalStatus(row) !== 'approved') throw new RequestError(409, '该需求尚未审核通过，暂不能派发。');
  if (!canDispatchDemand(db, user, row)) throw new RequestError(403, '当前账号无权派发此需求。');
}

function canManageDemandFiles(db, user, row) {
  if (canApproveWorkflows(user)) return true;
  if (isMemberDemand(row)) return canDispatchDemand(db, user, row);
  if (!canManageDemands(user)) return false;
  return demandDispatcherId(row) === user.id || demandCreatorId(row) === user.id;
}

function canDeleteDemand(db, user, row, linkedTasks) {
  return canDeleteDemands(user) && (demandCreatorId(row) === user.id ||
    readableDemand(db, user, row, linkedTasks ?? db.tasks.filter(task => task.demand_id === row.id)));
}

function canTerminateDemand(db, user, row, linkedTasks = []) {
  const status = demandApprovalStatus(row);
  if (status === terminatedDemandStatus) return false;
  if (!linkedTasks.length && demandCreatorId(row) === user.id) return true;
  if (isPrimaryAdmin(user) || canApproveWorkflows(user)) return true;
  return canManageDemands(user) && demandDispatcherId(row) === user.id;
}

const demandActiveTask = task => ACTIVE_TASK_STATUSES.includes(task.status) || task.status === blockedTaskStatus;

function canResubmitDemand(user, row) {
  if (demandApprovalStatus(row) !== 'rejected') return false;
  if (isMemberDemand(row)) return demandCreatorId(row) === user.id;
  return canApproveWorkflows(user) || (canManageDemands(user) && demandCreatorId(row) === user.id);
}

function demandDescriptionFields(input) {
  const descr = optionalText(input.descr, fields.demands.descr);
  const delivery = optionalText(input.delivery_description, fields.tasks.desc);
  if (!descr || !delivery) throw new RequestError(400, '请填写需求说明和交付内容。');
  const details = { descr, delivery_description: delivery };
  if (demandTaskDescription(details).length > fields.tasks.desc) {
    throw new RequestError(400, '需求说明和交付内容合计过长，请缩短后再提交。');
  }
  return details;
}

function memberDemandFields(db, user, input, { useProjectNpi = false } = {}) {
  const project = validId(input.project_id) && (db.projects ?? []).find(row => row.id === input.project_id);
  if (!project) throw new RequestError(409, '请选择现有项目。');
  const people = activePeople(db);
  const dispatcher = useProjectNpi
    ? people.find(item => item.id === project.npi_manager_id)
    : activeAdmins(db).find(item => item.id === input.dispatcher_id && !item.is_primary_admin);
  if (!dispatcher && useProjectNpi) throw new RequestError(409, '该项目暂无有效的 NPI，请联系项目管理员配置。');
  if (!dispatcher) throw new RequestError(409, '请选择在职且有需求管理权限的派发人。');
  const suggestedId = input.suggested_assignee_id ?? null;
  if (suggestedId !== null) {
    const assignee = people.find(item => item.id === suggestedId);
    if (!assignee || isPrimaryAdmin(db.users.find(item => item.id === suggestedId))) {
      throw new RequestError(409, '建议负责人已不可选，请重新选择。');
    }
  }
  return {
    ...demandDescriptionFields(input), submission_kind: 'member',
    project_id: project.id, proj: project.name, project_type: project.project_type ?? null,
    proposer: optionalText(input.proposer, fields.demands.proposer) || displayName(db, user),
    dispatcher_id: dispatcher.id, suggested_assignee_id: suggestedId
  };
}

function publicDemand(db, user, row, linkedTasks) {
  const assigned = db.profiles.find(profile => profile.owner_id === row.responsible_id);
  const files = demandRequirementAttachments(db, row.id, linkedTasks);
  const resolvedProject = resolveProjectForRecord(db, row.project_id ?? row.source_project_id, row.proj);
  const status = demandApprovalStatus(row);
  const dispatcherId = demandDispatcherId(row);
  return { ...row,
    approval_status: status,
    dispatcher_id: dispatcherId,
    dispatcher_name: demandDispatcherName(db, row),
    approved_by_name: row.approved_by_name ?? null,
    approved_at: row.approved_at ?? null,
    reject_reason: row.reject_reason ?? null,
    can_dispatch: canDispatchDemand(db, user, row),
    can_manage_files: canManageDemandFiles(db, user, row),
    can_delete: canDeleteDemand(db, user, row, linkedTasks),
    can_resubmit: canResubmitDemand(user, row),
    can_terminate: canTerminateDemand(db, user, row, linkedTasks),
    open_task_count: linkedTasks.filter(task => !isClosedTask(task)).length,
    ...(isMemberDemand(row) ? {
      dispatch_description: demandTaskDescription(row),
      suggested_assignee_name: db.profiles.find(profile => profile.owner_id === row.suggested_assignee_id)?.display_name ?? null
    } : {}),
    can_terminate_tasks: linkedTasks.some(task => canTerminateTask(user, task)),
    project_stage: resolvedProject ? (resolvedProject.stage || defaultProjectStage) : null,
    project_type: row.project_type ?? resolvedProject?.project_type ?? null,
    responsible: assigned?.display_name || row.responsible || null,
    is_project_demand: isProjectDemand(row),
    planned_hours: row.planned_hours ?? null,
    project_device_type: resolvedProject?.device_type ?? null,
    project_npi_manager_id: validId(resolvedProject?.npi_manager_id) ? resolvedProject.npi_manager_id : null,
    attachments: files.map(({ id, kind, name, size, created_at }) => ({ id, kind, name, size, created_at: created_at ?? null })),
    linked_tasks: (linkedTasks.length > 1
      ? linkedTasks.slice().sort((a, b) => String(a.code ?? '').localeCompare(String(b.code ?? '')) || a.id - b.id)
      : linkedTasks
    ).map(task => {
      const attachment_count = db.attachments.filter(file =>
        file.task_id === task.id && file.state === 'bound' && (file.kind === 'delivery' || file.kind === 'legacy')
      ).length;
      const summary = {
        owner_name: taskOwnerName(db, task),
        initial_receiver_name: task.initial_receiver_name,
        status: task.status,
        dispatched_at: task.created_at ?? null,
        attachment_count
      };
      return readableTask(db, user, task) ? { ...summary, id: task.id, code: task.code } : summary;
    }) };
}

function taskMember(db, id, label) {
  const profile = db.profiles.find(person => person.owner_id === id && person.status !== '已离职');
  if (!profile?.display_name || !db.users.some(user => user.id === id)) {
    throw new RequestError(409, label + '已不可选，请重新选择。');
  }
  return { id, name: profile.display_name };
}

function applyTaskAssignee(db, task, patch) {
  if (Object.hasOwn(patch, 'assignee_id') && patch.assignee_id !== task.assignee_id) {
    const owner = patch.assignee_id === null ? null : taskMember(db, patch.assignee_id, '负责人');
    task.assignee_id = owner?.id ?? null;
    task.owner_name = owner?.name ?? null;
  } else if (!Object.hasOwn(patch, 'assignee_id') && Object.hasOwn(patch, 'owner_name')) {
    // Older task clients may submit a name or login account when creating a task.
    assignTask(db, task, patch.owner_name);
    if (task.demand_id != null && task.assignee_id != null) taskMember(db, task.assignee_id, '负责人');
  }
  if (task.demand_id != null && !task.assignee_id) throw new RequestError(400, '派发任务需要选择负责人。');
  delete patch.owner_name;
  delete patch.assignee_id;
}

function checkTaskPeople(payload, creating) {
  if (retiredCollaboratorFields.some(field => Object.hasOwn(payload, field))) {
    throw new RequestError(400, '任务已停用合作者。');
  }
  if (!creating && ['assignee_id', 'owner_name'].some(field => Object.hasOwn(payload, field))) {
    throw new RequestError(400, '请通过转交负责人变更任务负责人。');
  }
}

function managesRecord(user, row) {
  return canManageTasks(user) || (row.creator_id ?? row.owner_id) === user.id;
}

const canViewAllTasks = user => canManageTasks(user) || canViewOverview(user);
const canViewAllDemands = user => canManageDemands(user) || canApproveWorkflows(user) || canViewOverview(user);

function visibleTask(user, task) {
  return canViewAllTasks(user) || managesRecord(user, task) || task.requirement_owner_id === user.id || taskHandledAt(user, task) !== null;
}

function isProjectTask(db, task) {
  if (!task) return false;
  if (task.demand_id == null) return task.task_kind === 'P';
  const demand = db.demands.find(row => row.id === task.demand_id);
  return !isMemberProjectDemand(demand) && !isDirectProjectDemand(demand) &&
    (task.task_kind === 'P' || isProjectDemand(demand));
}

function isTaskHelper(user, task) {
  return Boolean(Array.isArray(task?.helper_ids) && task.helper_ids.includes(user.id));
}

function canManageTaskHelpers(user, task) {
  return task.assignee_id === user.id && ACTIVE_TASK_STATUSES.includes(task.status);
}

function taskHelperExcludedIds(db, task) {
  const excluded = new Set();
  if (validId(task.assignee_id)) excluded.add(task.assignee_id);
  if (task.demand_id != null) {
    for (const row of db.tasks) {
      if (row.demand_id === task.demand_id && validId(row.assignee_id)) excluded.add(row.assignee_id);
    }
  }
  return excluded;
}

function sameWorkflowBatch(db, user, task) {
  if (!task?.workflow_batch_id) return false;
  return db.tasks.some(row => row.workflow_batch_id === task.workflow_batch_id && visibleTask(user, row));
}

function readableTask(db, user, task) {
  return visibleTask(user, task) || isTaskHelper(user, task) || isProjectTask(db, task) || sameWorkflowBatch(db, user, task);
}

function groupByKey(rows, keyFor) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    if (key == null) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

// Store updates publish a new snapshot. Only index published snapshots, never transaction drafts.
const readIndexes = new WeakMap();
function readIndex(db) {
  if (!readIndexes.has(db)) {
    const byId = rows => new Map(rows.map(row => [row.id, row]));
    const files = db.attachments.filter(file => file.state === 'bound');
    readIndexes.set(db, {
      tasks: byId(db.tasks),
      tasksByAssignee: groupByKey(db.tasks, task => task.assignee_id),
      tasksByDemand: groupByKey(db.tasks, task => task.demand_id),
      demands: byId(db.demands),
      demandOrder: new Map(db.demands.map((row, position) => [row.id, position])),
      demandsByProject: groupByKey(db.demands, demand => demand.source_project_id ?? demand.source_project),
      projects: byId(db.projects ?? []),
      projectsByName: groupByKey(db.projects ?? [], project => project.name),
      users: byId(db.users),
      profiles: new Map(db.profiles.map(row => [row.owner_id, row])),
      taskFiles: groupByKey(files, file => file.task_id),
      demandRequirementFiles: groupByKey(files.filter(file => file.kind === 'requirement' && file.task_id == null), file => file.demand_id),
      messagesByRecipient: groupByKey(db.messages ?? [], item => item.recipient_id)
    });
  }
  return readIndexes.get(db);
}

const taskPageSize = 10;
const timingSortFields = new Set(['response_ms', 'execution_ms', 'delivery_ms', 'exception_ms']);
const taskSortFields = new Set(['project_stage', 'pri', 'startTime', 'dueTime', 'endTime', 'is_overdue', 'overdue_ms', ...timingSortFields]);
const taskQuickFilters = ['planning', 'overdue', 'exception', 'high_priority', 'dispatched'];
const roundHours = hours => Math.round(hours * 100) / 100;

function pageOf(rows, requestedPage) {
  const value = Number(requestedPage);
  const wanted = Number.isSafeInteger(value) && value > 0 ? value : 1;
  const page = Math.min(wanted, Math.max(1, Math.ceil(rows.length / taskPageSize)));
  return { items: rows.slice((page - 1) * taskPageSize, page * taskPageSize), page, total: rows.length };
}

function indexedTaskFields(db, index, task) {
  const demand = index.demands.get(task.demand_id);
  const proj = demand ? demand.proj ?? null : task.proj;
  const projectId = task.project_id ?? demand?.project_id;
  const matches = index.projectsByName.get(proj);
  const project = validId(projectId) ? index.projects.get(projectId) : matches?.length === 1 ? matches[0] : null;
  const profile = index.profiles.get(task.assignee_id);
  const assignee = index.users.get(task.assignee_id);
  const exception = activeTaskException(db, task.id);
  return {
    proj,
    project_stage: project ? project.stage || defaultProjectStage : null,
    owner_name: assignee ? profile?.display_name || assignee.name : task.owner_name,
    team: profile?.team,
    emp_no: profile?.emp_no,
    demand_code: demand?.code ?? null,
    exception_active: exception ? { id: exception.id, started_at: exception.started_at, overdue_ms: exception.overdue_ms } : null
  };
}

function taskListRow(db, index, task, facts = indexedTaskFields(db, index, task)) {
  const { id, code, task_kind, status, pri, assignee_id, creator_id, owner_id, demand_id, device_type, desc, result,
    started_at, planned_due_at, completed_at, planning_confirmed_at, response_due_at, due, start, end,
    start_time, end_time, created_at, blocked, completion_timings, is_overdue, overdue_ms, exception_applied_before_replan_ms,
    workflow_batch_id, workflow_node_key, workflow_predecessors, workflow_template_id, auto_planned, early_started } = task;
  const demand = index.demands.get(demand_id);
  const files = taskAttachments(db, task, index);
  const dispatcherId = creator_id ?? owner_id;
  const personName = personId => index.profiles.get(personId)?.display_name || index.users.get(personId)?.name || null;
  const dispatched = task.dispatch_key || demand_id != null || Object.hasOwn(task, 'initial_receiver_id');
  const { proj, project_stage, owner_name, demand_code, exception_active } = facts;
  return {
    id, code, task_kind, status, pri, assignee_id, creator_id, owner_id, demand_id, device_type, desc, result,
    started_at, planned_due_at, completed_at, planning_confirmed_at, response_due_at, due, start, end, start_time, end_time,
    created_at, blocked, completion_timings, is_overdue, overdue_ms, exception_applied_before_replan_ms,
    workflow_batch_id, workflow_node_key, workflow_predecessors, workflow_template_id, auto_planned: Boolean(auto_planned),
    early_started: Boolean(early_started),
    helper_ids: Array.isArray(task.helper_ids) ? task.helper_ids.filter(validId) : [],
    proj, project_stage, owner_name, demand_code, exception_active, version: task.revision ?? 0,
    demand_proposer: demand?.proposer ?? null,
    demand_creator_name: demand ? personName(demand.creator_id ?? demand.owner_id) || demand.owner_name || null : null,
    dispatched_by_name: dispatched ? personName(dispatcherId) : null,
    ...taskTimingFields(db, task),
    planned_start_at: task.planned_start_at, schedule_origin_at: task.schedule_origin_at,
    schedule_due_at: task.schedule_due_at, schedule_frozen_ms: task.schedule_frozen_ms,
    previous_planning_ms: task.previous_planning_ms, previous_delivery_ms: task.previous_delivery_ms,
    start_delayed_at: task.start_delayed_at, planning_cutoff_at: task.planning_cutoff_at,
    history_count: db.taskHistory?.[id]?.rows.length ?? 0,
    exception_count: db.taskExceptions?.[id]?.rows.length ?? 0,
    has_requirement_files: files.some(file => file.kind === 'requirement'),
    has_delivery_files: files.some(file => file.kind === 'delivery')
  };
}

function taskPriorityIndex(task) {
  const index = TASK_PRIORITIES.indexOf(normalizeTaskPriority(task.pri));
  return index < 0 ? TASK_PRIORITIES.indexOf(legacyPriorityFallback) : index;
}

function queryTaskRows(db, user, params, at, sort = true) {
  const index = readIndex(db);
  const canViewAll = canViewAllTasks(user);
  const canSeeDispatched = canViewAll || canManageDemands(user);
  const mineOrHelper = [
    ...(index.tasksByAssignee.get(user.id) ?? []),
    ...db.tasks.filter(task => task.assignee_id !== user.id && isTaskHelper(user, task))
  ];
  const scoped = canViewAll && params.scope !== 'mine' ? db.tasks : mineOrHelper;
  const quick = taskQuickFilters.includes(params.quick) && (params.quick !== 'dispatched' || canSeeDispatched) ? params.quick : '';
  const query = String(params.q ?? '').slice(0, 200).trim().toLocaleLowerCase();
  const counts = Object.fromEntries(taskQuickFilters.filter(key => key !== 'dispatched' || canSeeDispatched).map(key => [key, 0]));
  const stages = new Set();
  const rows = [];
  const candidates = (canViewAll && sort) || (canSeeDispatched && (sort || quick === 'dispatched')) ? db.tasks : scoped;
  for (const task of candidates) {
    const isHelperOnly = task.assignee_id !== user.id && isTaskHelper(user, task);
    const inScope = scoped === db.tasks || task.assignee_id === user.id || isHelperOnly;
    const countInPersonalQuick = scoped === db.tasks || task.assignee_id === user.id;
    const dispatched = canSeeDispatched && !isClosedTask(task) && (task.creator_id ?? task.owner_id) === user.id;
    if (dispatched) counts.dispatched++;
    if (!inScope && !(quick === 'dispatched' && dispatched)) continue;
    const facts = indexedTaskFields(db, index, task);
    const active = !isClosedTask(task);
    const actionable = active && task.status !== blockedTaskStatus;
    const overdue = active ? calculateTaskOverdue({ ...task, exception_active: facts.exception_active }, at) : task;
    const flags = {
      planning: task.status === '待规划', overdue: actionable && overdue.is_overdue === true, exception: Boolean(facts.exception_active),
      high_priority: actionable && taskPriorityIndex(task) >= TASK_PRIORITIES.indexOf('高'), dispatched
    };
    if (inScope) {
      if (facts.project_stage) stages.add(facts.project_stage);
      if (countInPersonalQuick) {
        for (const key of taskQuickFilters.slice(0, 4)) if (flags[key]) counts[key]++;
      }
    }
    if (quick ? (!flags[quick] || (quick !== 'dispatched' && !countInPersonalQuick)) : (
      (params.status && (params.status === '未完成' ? !active : task.status !== params.status)) ||
      (params.kind && task.task_kind !== params.kind) ||
      (params.priority && TASK_PRIORITIES[taskPriorityIndex(task)] !== params.priority) ||
      (params.stage && facts.project_stage !== params.stage) ||
      (canViewAll && params.team && facts.team !== params.team)
    )) continue;
    const terms = [task.code, facts.demand_code, task.desc, facts.proj, task.device_type];
    if (canViewAll) terms.push(facts.owner_name, facts.emp_no);
    if (query && !terms.join(' ').toLocaleLowerCase().includes(query)) continue;
    rows.push({ task, facts, overdue, late: flags.overdue });
  }
  if (sort) {
    const key = taskSortFields.has(params.sort) ? params.sort : '';
    const compare = (a, b) => typeof a === 'number' ? a - b : a.localeCompare(b, 'zh-CN');
    const direction = params.direction === 'ascending' ? 1 : -1;
    for (const row of rows) {
      const { task, facts, overdue } = row;
      const needsDeadline = key === 'dueTime' || (!key && !isClosedTask(task));
      const dates = needsDeadline || key === 'startTime' || key === 'endTime' ? taskDateFields(task, at) : {};
      const deadline = needsDeadline ? taskDeadlineMs({ ...task, ...dates, exception_active: facts.exception_active }, at) : null;
      if (!key) {
        row.deadline = deadline ?? Infinity;
        row.rank = task.status === terminatedTaskStatus ? 5 : task.status === '已完成' ? 4 : task.status === blockedTaskStatus ? 3 : row.late ? 0 : deadline !== null ? 1 : 2;
        row.created = Date.parse(task.created_at) || 0;
      } else if (timingSortFields.has(key)) {
        row.value = taskTimings({ ...task, ...taskTimingFields(db, task), exception_active: facts.exception_active }, at)[key];
      } else {
        const fields = { ...dates, project_stage: facts.project_stage, pri: taskPriorityIndex(task), dueTime: deadline,
          overdue_ms: overdue.overdue_ms, is_overdue: overdue.is_overdue == null ? null : Number(overdue.is_overdue) };
        row.value = fields[key] === '' ? null : fields[key] ?? null;
      }
    }
    rows.sort(key ? (a, b) => {
      if (a.value == null || b.value == null) return Number(a.value == null) - Number(b.value == null) || b.task.id - a.task.id;
      return direction * compare(a.value, b.value) || b.task.id - a.task.id;
    } : (a, b) => a.rank - b.rank || (a.rank < 2 ? a.deadline - b.deadline : 0) || b.created - a.created || b.task.id - a.task.id);
  }
  const teams = canViewAll ? [...new Set(db.profiles.map(row => row.team).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN')) : [];
  return { rows, counts, stages: [...stages].sort((a, b) => a.localeCompare(b, 'zh-CN')), teams };
}

function summedGroups(rows, label, value) {
  const totals = new Map();
  for (const row of rows) {
    const key = label(row);
    totals.set(key, (totals.get(key) ?? 0) + value(row));
  }
  return [...totals].map(([key, total]) => [key, roundHours(total)]).sort((a, b) => b[1] - a[1]);
}

function isProjectDemand(demand) {
  return isMemberProjectDemand(demand) ||
    Boolean(demand && !isMemberDemand(demand) && (demand.is_project_demand || demand.proposer === '项目'));
}

function visibleDemandInList(user, linkedTasks) {
  if (canViewAllDemands(user)) return true;
  return linkedTasks.some(task => task.assignee_id === user.id);
}

function readableDemand(db, user, demand, linkedTasks) {
  if (canViewAllDemands(user)) return true;
  if ((isMemberDemand(demand) || isDirectProjectDemand(demand)) && demandCreatorId(demand) === user.id) return true;
  if (isMemberProjectDispatcher(db, user, demand)) return true;
  if (!isMemberDemand(demand) && !isDirectProjectDemand(demand) && isProjectDemand(demand)) return true;
  return linkedTasks.some(task => task.assignee_id === user.id || taskHandledAt(user, task) !== null);
}

function canAppendAttachment(db, user, task, kind, demand) {
  if (kind === 'requirement') {
    if (isMemberDemand(demand)) return canManageDemandFiles(db, user, demand);
    const fromDemand = task.demand_id != null || Object.hasOwn(task, 'initial_receiver_id');
    return fromDemand && (canManageDemands(user) || canApproveWorkflows(user) || task.requirement_owner_id === user.id);
  }
  if (task.assignee_id === user.id) {
    return task.status === '已完成' || ACTIVE_TASK_STATUSES.includes(task.status);
  }
  return ACTIVE_TASK_STATUSES.includes(task.status) && isTaskHelper(user, task);
}

function canDeleteDeliveryAttachment(user, task, file = null) {
  if (task.status !== '已完成' && !ACTIVE_TASK_STATUSES.includes(task.status)) return false;
  if (isPrimaryAdmin(user) || task.assignee_id === user.id) return true;
  if (isTaskHelper(user, task)) return file ? file.uploaded_by === user.id : true;
  return false;
}

function taskForComments(db, user, taskId) {
  const task = db.tasks.find(row => row.id === taskId);
  if (!task || !readableTask(db, user, task)) throw new RequestError(404, '未找到此任务。');
  return task;
}

function canCommentOnTask(db, user, task) {
  return !isClosedTask(task) && changeable(db, user, 'tasks', task, 'update', {});
}

function changeable(db, user, table, row, op, patch) {
  if (table === 'demands') {
    if (op === 'update') return false;
    if (op === 'delete') return canDeleteDemand(db, user, row);
    return canManageDemands(user);
  }
  if (table === 'profiles') {
    if (row.owner_id === user.id) return op !== 'delete';
    return canManagePeople(user) && !db.users.some(account => account.id === row.owner_id && isPrimaryAdmin(account));
  }
  if (table === 'tasks' && op === 'delete') {
    return canDeleteTasks(user) && readableTask(db, user, row);
  }
  if (table === 'tasks' && op === 'update' && taskClassificationFields.some(field => Object.hasOwn(patch, field))) {
    const source = row.demand_id == null ? null : db.demands.find(demand => demand.id === row.demand_id);
    if (!managesRecord(user, source ?? row)) return false;
  }
  if (managesRecord(user, row)) return true;
  return table === 'tasks' && op === 'update' && row.assignee_id === user.id &&
    Object.keys(patch).every(field => taskProgressFields.has(field) || taskClassificationFields.includes(field));
}

function newTaskPatch(patch) {
  for (const field of [...taskScheduleFields, 'status', 'hours', 'result']) delete patch[field];
  return patch;
}

function checkTaskSchedule(payload) {
  if (taskScheduleFields.some(field => Object.hasOwn(payload, field))) {
    throw new RequestError(400, '任务时间和计划投入工时由任务流程记录。');
  }
}

function publicRecord(db, user, table, row) {
  if (table === 'tasks') return publicTask(db, user, row);
  if (table === 'demands') {
    return publicDemand(db, user, row, db.tasks.filter(task => task.demand_id === row.id));
  }
  return row;
}

function insertRecord(db, user, table, patch, recordTaskChange, extra = {}) {
  if (table === 'profiles' && db.profiles.some(row => row.owner_id === user.id)) {
    throw new RequestError(409, '你的个人档案已经存在。');
  }
  const row = { id: db.seq[sequence[table]]++, owner_id: user.id, owner_name: displayName(db, user), created_at: now(), ...extra };
  if (table !== 'profiles') row.creator_id = user.id;
  if (table === 'demands') assignCode(db.demandCodeSequences ??= {}, row, demandCodePrefix, Date.now());
  if (table === 'tasks') {
    Object.assign(row, { owner_name: null, assignee_id: null, status: row.status ?? statuses[0], pri: DEFAULT_TASK_PRIORITY });
    // Workflow nodes carry their batch code; they must not consume the normal task sequence.
    if (!row.workflow_batch_id) assignCode(db.taskCodeSequences ??= {}, row, row.task_kind, Date.now());
  }
  const result = applyPatch(db, user, table, row, patch, recordTaskChange, true);
  db[table].unshift(row);
  return result;
}

export function insertHistoricalTask(db, admin, member, fields) {
  // Keep the full workbook log, including cells longer than the web form limit.
  const { desc, project_stage, ...attributes } = fields;
  const patch = { ...cleanFields('tasks', attributes), desc, project_stage: optionalText(project_stage) };
  const { row } = insertRecord(db, admin, 'tasks', patch, undefined, { task_kind: 'W', historical_import: true });
  // Match the existing account even when the member has since left the team.
  row.assignee_id = member.id;
  row.owner_name = member.name;
  delete row.pri;
  return row;
}

const shareTitleMax = 120;
const shareBodyMax = 20000;
const shareQueryMax = 200;
const shareTagNameMax = 20;
const shareTagLimit = 80;
const shareTagsPerShare = 8;
const shareSorts = new Set(['latest', 'likes', 'favorites']);

function shareRows(db) {
  return Array.isArray(db.shares) ? db.shares : [];
}

function shareTagRows(db) {
  return Array.isArray(db.shareTags) ? db.shareTags : [];
}

function ensureShares(db) {
  if (!Array.isArray(db.shares)) db.shares = [];
  if (!Number.isSafeInteger(db.seq.share) || db.seq.share < 1) db.seq.share = 1;
  return db.shares;
}

function ensureShareTags(db) {
  if (!Array.isArray(db.shareTags)) db.shareTags = [];
  if (!Number.isSafeInteger(db.seq.shareTag) || db.seq.shareTag < 1) db.seq.shareTag = 1;
  return db.shareTags;
}

function shareIdList(value) {
  return Array.isArray(value) ? value.filter(id => Number.isSafeInteger(id) && id > 0) : [];
}

function ensureShareSocial(share) {
  share.tag_ids = shareIdList(share.tag_ids);
  share.liked_by = shareIdList(share.liked_by);
  share.favorited_by = shareIdList(share.favorited_by);
  return share;
}

function shareTagName(value) {
  const name = optionalText(value, shareTagNameMax)?.replace(/\s+/g, ' ');
  if (!name) throw new RequestError(400, '请填写标签名称。');
  return name;
}

function shareTagKey(name) {
  return name.normalize('NFKC').toLowerCase();
}

function canDeleteShareTag(user, tag) {
  return tag.creator_id === user.id || isPrimaryAdmin(user);
}

function publicShareTag(db, user, tag) {
  return {
    id: tag.id,
    name: tag.name,
    creator_id: tag.creator_id,
    usage_count: shareRows(db).filter(share => shareIdList(share.tag_ids).includes(tag.id)).length,
    can_delete: canDeleteShareTag(user, tag)
  };
}

function resolveShareTagIds(db, tagIds) {
  if (tagIds == null) return [];
  if (!Array.isArray(tagIds) || tagIds.length > shareTagsPerShare) {
    throw new RequestError(400, '每条分享最多选择 8 个标签。');
  }
  const ids = [];
  for (const value of tagIds) {
    const id = recordId(value);
    if (ids.includes(id)) continue;
    if (!shareTagRows(db).some(tag => tag.id === id)) throw new RequestError(400, '所选标签不存在，请刷新后重试。');
    ids.push(id);
  }
  return ids;
}

function toggleShareUser(list, userId) {
  const index = list.indexOf(userId);
  if (index >= 0) list.splice(index, 1);
  else list.push(userId);
  return index < 0;
}

function shareAttachments(db, shareId) {
  return db.attachments.filter(file => file.kind === 'share' && file.share_id === shareId && file.state === 'bound');
}

function canManageShare(user, share) {
  return share.author_id === user.id || isPrimaryAdmin(user);
}

function shareAuthorName(db, share) {
  const author = db.users.find(row => row.id === share.author_id);
  return author ? displayName(db, author) : share.author_name;
}

function shareExcerpt(body) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim();
  return text.length > 140 ? text.slice(0, 140) + '…' : text;
}

function publicShare(db, user, share, { detail = false } = {}) {
  const files = shareAttachments(db, share.id).map(file => ({
    id: file.id, name: file.name, size: file.size, created_at: file.created_at, uploaded_by: file.uploaded_by
  }));
  const tagIds = shareIdList(share.tag_ids);
  const likedBy = shareIdList(share.liked_by);
  const favoritedBy = shareIdList(share.favorited_by);
  const tags = tagIds.map(id => shareTagRows(db).find(tag => tag.id === id)).filter(Boolean)
    .map(tag => ({ id: tag.id, name: tag.name }));
  return {
    id: share.id,
    title: share.title,
    body: detail ? share.body : undefined,
    excerpt: shareExcerpt(share.body),
    author_id: share.author_id,
    author_name: shareAuthorName(db, share),
    created_at: share.created_at,
    updated_at: share.updated_at,
    file_count: files.length,
    files: detail ? files : files.map(file => ({ id: file.id, name: file.name })),
    tags,
    like_count: likedBy.length,
    liked: likedBy.includes(user.id),
    favorite_count: favoritedBy.length,
    favorited: favoritedBy.includes(user.id),
    can_edit: canManageShare(user, share)
  };
}

function shareSearchText(db, share) {
  const files = shareAttachments(db, share.id);
  const author = shareAuthorName(db, share);
  const tags = shareIdList(share.tag_ids).map(id => shareTagRows(db).find(tag => tag.id === id)?.name).filter(Boolean);
  return [
    share.title, share.body, author, share.author_name,
    ...files.map(file => file.name),
    ...tags,
    pinyinSearchText(share.title), pinyinSearchText(author),
    ...tags.map(name => pinyinSearchText(name))
  ].filter(Boolean).join('\n').toLowerCase();
}

function shareListCatalog(db, user) {
  return shareTagRows(db)
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN') || a.id - b.id)
    .map(tag => publicShareTag(db, user, tag));
}

function shareAuthorCatalog(db) {
  const authors = new Map();
  for (const share of shareRows(db)) {
    const current = authors.get(share.author_id) ?? {
      id: share.author_id,
      name: shareAuthorName(db, share),
      share_count: 0,
      like_count: 0,
      favorite_count: 0
    };
    current.name = shareAuthorName(db, share);
    current.share_count += 1;
    current.like_count += shareIdList(share.liked_by).length;
    current.favorite_count += shareIdList(share.favorited_by).length;
    authors.set(share.author_id, current);
  }
  return [...authors.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN') || a.id - b.id);
}

function compareShares(sort) {
  const latest = (a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')) || b.id - a.id;
  if (sort === 'likes') {
    return (a, b) => shareIdList(b.liked_by).length - shareIdList(a.liked_by).length || latest(a, b);
  }
  if (sort === 'favorites') {
    return (a, b) => shareIdList(b.favorited_by).length - shareIdList(a.favorited_by).length || latest(a, b);
  }
  return latest;
}

function requireShareText(value, maximum, emptyMessage) {
  const text = optionalText(value, maximum);
  if (!text) throw new RequestError(400, emptyMessage);
  return text;
}

export function openRecords(store, { recordTaskChange, cleanupAttachments, enqueueDirectMessage } = {}) {
  const notifyUsers = (db, recipients, message) => appendMessages(db, recipients, message, enqueueDirectMessage);
  const projectNotifications = { recordTaskChange, notifyUsers };
  const planningKey = randomBytes(32);

  function createDispatchedTask(db, user, source, dispatchKey, kind, patch, files, estimatedHours) {
    const details = { desc: demandTaskDescription(source), ...patch, proj: source.proj ?? null, estimated_hours: estimatedHours ?? null };
    const row = insertRecord(db, user, 'tasks', details, recordTaskChange, {
      demand_id: source.id,
      project_id: source.project_id ?? source.source_project_id ?? null,
      project_type: source.project_type ?? null,
      dispatch_key: dispatchKey, task_kind: kind,
      requirement_owner_id: source.creator_id ?? source.owner_id
    }).row;
    bindAttachments(db, user, row, 'requirement', files, { extra: { demand_id: source.id } });
    for (const file of db.attachments) {
      if (file.demand_id === source.id && file.kind === 'requirement' && file.state === 'bound' && file.task_id == null) {
        file.task_id = row.id;
      }
    }
    row.initial_receiver_id = row.assignee_id;
    row.initial_receiver_name = row.owner_name;
    const filePart = files?.length ? `；上传需求文件：${files.map(file => file.name).join('、')}` : '';
    appendTaskHistory(db, user, row.id, `从需求派发任务（负责人：${row.owner_name || '未分配'}${filePart}）`);
    if (validId(row.assignee_id) && row.assignee_id !== user.id) {
      const actorName = displayName(db, user);
      notifyUsers(db, [row.assignee_id], {
        category: 'task_notice',
        event: 'assigned',
        title: `收到新任务：${row.code}`,
        body: `${actorName} 将需求「${source.code}」${source.proj ? `（${source.proj}）` : ''}派发给你，任务编号：${row.code}。${taskResponseNotice(row)}`,
        actor_name: actorName,
        target_type: 'task',
        target_id: row.id
      });
    }
    const approverId = demandApproverId(db, source);
    if (validId(approverId) && approverId !== user.id && approverId !== row.assignee_id) {
      const actorName = displayName(db, user);
      notifyUsers(db, [approverId], {
        category: 'task_notice',
        event: 'dispatched',
        title: `委托需求已派发：${row.code}`,
        body: `${actorName} 已将需求「${source.code}」${source.proj ? `（${source.proj}）` : ''}派发给 ${row.owner_name || '未分配'}，任务编号：${row.code}。`,
        actor_name: actorName,
        target_type: 'task',
        target_id: row.id
      });
    }
    return row;
  }

  function applyDemandReview(db, user, demand, decision, rejectReason = null) {
    const timestamp = now();
    demand.approval_status = decision === 'approve' ? 'approved' : 'rejected';
    demand.approved_by_id = user.id;
    demand.approved_by_name = displayName(db, user);
    demand.approved_at = timestamp;
    demand.reject_reason = rejectReason;
    demand.updated_at = timestamp;
    const recipientId = demandCreatorId(demand);
    const memberSubmission = isMemberDemand(demand);
    if (validId(recipientId)) {
      notifyUsers(db, [recipientId], {
        category: 'demand_approval',
        event: decision === 'approve' ? 'approved' : 'rejected',
        title: decision === 'approve' ? `需求申请已通过：${demand.code}` : `需求申请已驳回：${demand.code}`,
        body: decision === 'approve'
          ? `${demand.approved_by_name} 已审核通过你提交的需求「${demand.code}」（${demand.proj}），${memberSubmission ? '等待指定派发人派发' : '现在可以进行派发'}。`
          : `${demand.approved_by_name} 驳回了你提交的需求「${demand.code}」（${demand.proj}）${rejectReason ? `，驳回原因：${rejectReason}` : ''}。`,
        actor_name: demand.approved_by_name,
        target_type: 'demand',
        target_id: demand.id
      });
    }
    if (memberSubmission && decision === 'approve') {
      const confirmed = activeAdmins(db).find(item => item.id === demand.dispatcher_id);
      const dispatcherId = confirmed?.id ?? db.users.find(isPrimaryAdmin)?.id;
      notifyUsers(db, [dispatcherId], {
        category: 'demand_approval', event: 'delegated',
        title: `收到委托待派发需求：${demand.code}`,
        body: confirmed
          ? `需求「${demand.code}」（${demand.proj}）已审核通过，请在需求中心的「待我派发」中处理。`
          : `需求「${demand.code}」（${demand.proj}）已审核通过，原派发人已不可用，请协助派发。`,
        actor_name: demand.approved_by_name, target_type: 'demand', target_id: demand.id
      });
    }
  }

  function planningTask(db, user, id) {
    const task = db.tasks.find(row => row.id === id);
    if (!task) throw new RequestError(404, '未找到此任务。');
    if (task.assignee_id !== user.id) throw new RequestError(403, '只有当前任务负责人可以开始任务。');
    if (!['待规划', '已规划', blockedTaskStatus].includes(task.status)) {
      throw new RequestError(409, '当前任务无法开始，请刷新后查看。');
    }
    requireUnfrozenTask(db, task);
    return task;
  }

  function cleanWorkflowDispatch(db, input) {
    if (!input || typeof input !== 'object') throw new RequestError(400, '请选择标准工作流。');
    const templateId = Number(input.template_id);
    const template = (db.workflowTemplates ?? []).find(row => row.id === templateId && !row.deleted_at);
    if (!template) throw new RequestError(404, '未找到这个标准工作流。');
    if (template.enabled === false) throw new RequestError(409, '这个标准工作流已停用，请重新选择。');
    const supplied = Array.isArray(input.nodes) ? input.nodes : [];
    const byKey = new Map();
    for (const row of supplied) {
      const key = String(row?.key ?? '');
      if (!key || byKey.has(key)) throw new RequestError(400, '工作流任务信息无效，请刷新后重新选择。');
      byKey.set(key, row);
    }
    const templateKeys = new Set(template.nodes.map(node => node.key));
    if (byKey.size !== templateKeys.size || [...byKey.keys()].some(key => !templateKeys.has(key))) {
      throw new RequestError(409, '这个工作流已被管理员修改，请刷新后重新选择。');
    }
    const nodes = template.nodes.map(node => {
      const row = byKey.get(node.key) ?? {};
      const assigneeId = Number(row.assignee_id);
      if (!Number.isSafeInteger(assigneeId) || assigneeId < 1) {
        throw new RequestError(400, `请为「${node.title}」选择负责人。`);
      }
      const pri = row.pri ?? template.default_pri ?? node.pri ?? DEFAULT_TASK_PRIORITY;
      if (!TASK_PRIORITIES.includes(pri)) throw new RequestError(400, `请为「${node.title}」选择优先级。`);
      const hours = row.estimated_hours;
      if (hours != null && (!Number.isFinite(hours) || hours < 0.01 || hours > 9999 ||
          hours !== Number(hours.toFixed(2)) || !plannedCompletion(now(), hours))) {
        throw new RequestError(400, `「${node.title}」的预计工时无效，最小 0.01 小时，最大 9999 小时，最多两位小数。`);
      }
      const desc = optionalText(row.desc, 10000);
      if (!desc) throw new RequestError(400, `请填写「${node.title}」的任务描述。`);
      return { ...node, assignee_id: assigneeId, pri, estimated_hours: hours ?? null, desc };
    });
    return { template, nodes };
  }

  function dispatchWorkflowBatch(db, user, demandId, dispatchKey, input) {
    const source = db.demands.find(row => row.id === demandId);
    requireDemandDispatch(db, user, source);
    const existing = db.tasks.filter(row => row.demand_id === demandId);
    if (existing.length) {
      if (existing.every(row => row.creator_id === user.id && row.dispatch_key === dispatchKey)) {
        return {
          tasks: existing.slice().sort((a, b) => String(a.code ?? '').localeCompare(String(b.code ?? '')) || a.id - b.id)
        };
      }
      throw new RequestError(409, '这条需求已经派发。');
    }
    const { template, nodes } = cleanWorkflowDispatch(db, input);
    // Device type follows the requirement's project, the same way the single-task form does.
    const project = resolveProjectForRecord(db, source.project_id ?? source.source_project_id, source.proj);
    const deviceType = project?.device_type ?? source.device_type ?? null;
    const order = workflowOrder(template.nodes);
    if (order.length !== template.nodes.length) throw new RequestError(409, '这个标准工作流的结构无效，请让管理员检查。');
    const baseCode = nextWorkflowCode(db);
    const batchId = randomUUID();
    const byKey = new Map(nodes.map(node => [node.key, node]));
    const idByKey = new Map();
    const created = [];
    order.forEach((key, index) => {
      const node = byKey.get(key);
      const root = node.predecessors.length === 0;
      const patch = newTaskPatch(cleanFields('tasks', {
        assignee_id: node.assignee_id,
        proj: source.proj ?? null,
        device_type: deviceType,
        pri: node.pri,
        desc: `${node.title}\n\n${node.desc}`,
        estimated_hours: node.estimated_hours
      }));
      const row = insertRecord(db, user, 'tasks', patch, recordTaskChange, {
        code: baseCode + workflowLetters[index],
        status: root ? statuses[0] : blockedTaskStatus,
        demand_id: demandId,
        project_id: source.project_id ?? source.source_project_id ?? null,
        project_type: source.project_type ?? null,
        task_kind: isMemberProjectDemand(source) ? 'P' : 'W',
        requirement_owner_id: source.creator_id ?? source.owner_id,
        dispatch_key: dispatchKey,
        workflow_batch_id: batchId,
        workflow_template_id: template.id,
        workflow_node_key: key,
        workflow_predecessors: []
      }).row;
      row.initial_receiver_id = row.assignee_id;
      row.initial_receiver_name = row.owner_name;
      if (!root) {
        row.first_assigned_at = null;
        row.response_started_at = null;
        row.response_due_at = null;
      }
      idByKey.set(key, row.id);
      created.push(row);
    });
    for (const key of order) {
      const node = byKey.get(key);
      created.find(item => item.workflow_node_key === key).workflow_predecessors =
        node.predecessors.map(parent => idByKey.get(parent));
    }
    const actorName = displayName(db, user);
    created.forEach((row, index) => {
      const node = byKey.get(order[index]);
      const waiting = node.predecessors.length
        ? `，等待 ${node.predecessors.map(parent => byKey.get(parent).title).join('、')}` : '';
      appendTaskHistory(db, user, row.id,
        `从需求按标准工作流「${template.name}」派发（第 ${index + 1} 步 · ${row.code}，负责人：${row.owner_name || '未分配'}${waiting}）`);
      if (!validId(row.assignee_id) || row.assignee_id === user.id || row.status !== '待规划') return;
      notifyUsers(db, [row.assignee_id], {
        category: 'task_notice',
        event: 'assigned',
        title: `收到新任务：${row.code}`,
        body: `${actorName} 将需求「${source.code}」${source.proj ? `（${source.proj}）` : ''}按标准工作流「${template.name}」派发给你，这是第 ${index + 1} 步。${taskResponseNotice(row)}`,
        actor_name: actorName,
        target_type: 'task',
        target_id: row.id
      });
    });
    const approverId = demandApproverId(db, source);
    if (validId(approverId) && approverId !== user.id &&
        !(created.length === 1 && created[0].assignee_id === approverId)) {
      const codeLabel = created.length > 1
        ? `${baseCode}A–${workflowLetters[created.length - 1]}（共 ${created.length} 个任务）`
        : created[0].code;
      notifyUsers(db, [approverId], {
        category: 'task_notice',
        event: 'dispatched',
        title: `委托需求已派发：${source.code}`,
        body: `${actorName} 已将需求「${source.code}」${source.proj ? `（${source.proj}）` : ''}按标准工作流「${template.name}」派发，任务编号：${codeLabel}。`,
        actor_name: actorName,
        target_type: 'demand',
        target_id: source.id
      });
    }
    return { tasks: created };
  }

  function dispatchTaskBatch(db, user, demandId, dispatchKey, input) {
    const source = db.demands.find(row => row.id === demandId);
    requireDemandDispatch(db, user, source);
    const existing = db.tasks.filter(row => row.demand_id === demandId);
    if (existing.length) {
      if (existing.every(row => row.creator_id === user.id && row.dispatch_key === dispatchKey)) {
        return {
          tasks: existing.slice().sort((a, b) => String(a.code ?? '').localeCompare(String(b.code ?? '')) || a.id - b.id)
        };
      }
      throw new RequestError(409, '这条需求已经派发。');
    }
    if (!input || typeof input !== 'object') throw new RequestError(400, '派发内容无效。');
    const kind = demandTaskKind(source, input);
    const pri = normalizeTaskPriority(optionalText(input.pri, fields.tasks.pri)) || DEFAULT_TASK_PRIORITY;
    if (!TASK_PRIORITIES.includes(pri)) throw new RequestError(400, '请选择优先级。');
    const project = resolveProjectForRecord(db, source.project_id ?? source.source_project_id, source.proj);
    const deviceType = optionalText(input.device_type, fields.tasks.device_type) ?? project?.device_type ?? source.device_type ?? null;
    if (!deviceType) throw new RequestError(400, '请填写设备类型。');
    const rawItems = Array.isArray(input.items) ? input.items : [];
    if (!rawItems.length) throw new RequestError(400, '请至少添加一位负责人。');
    if (rawItems.length > workflowLetters.length) {
      throw new RequestError(400, `一次最多派发 ${workflowLetters.length} 条任务。`);
    }
    const items = rawItems.map((item, index) => {
      const label = `第 ${index + 1} 条任务`;
      const assigneeId = Number(item?.assignee_id);
      if (!Number.isSafeInteger(assigneeId) || assigneeId < 1) {
        throw new RequestError(400, `请为${label}选择负责人。`);
      }
      const hours = item?.estimated_hours;
      if (hours != null && (!Number.isFinite(hours) || hours < 0.01 || hours > 9999 ||
          hours !== Number(hours.toFixed(2)) || !plannedCompletion(now(), hours))) {
        throw new RequestError(400, `${label}的预计工时无效，最小 0.01 小时，最大 9999 小时，最多两位小数。`);
      }
      const title = optionalText(item?.title, 60);
      const desc = optionalText(item?.desc, 10000);
      if (!desc) throw new RequestError(400, `请填写${label}的任务描述。`);
      return { assignee_id: assigneeId, estimated_hours: hours ?? null, desc: title ? `【${title}】${desc}` : desc };
    });
    const templateId = Number(input.template_id);
    const template = Number.isSafeInteger(templateId) && templateId > 0
      ? (db.workflowTemplates ?? []).find(row => row.id === templateId && !row.deleted_at) ?? null
      : null;
    const baseCode = nextWorkflowCode(db, 'WS');
    const batchId = randomUUID();
    const created = [];
    items.forEach((item, index) => {
      const patch = newTaskPatch(cleanFields('tasks', {
        assignee_id: item.assignee_id,
        proj: source.proj ?? null,
        device_type: deviceType,
        pri,
        desc: item.desc,
        estimated_hours: item.estimated_hours
      }));
      const row = insertRecord(db, user, 'tasks', patch, recordTaskChange, {
        code: baseCode + workflowLetters[index],
        demand_id: demandId,
        project_id: source.project_id ?? source.source_project_id ?? null,
        project_type: source.project_type ?? null,
        task_kind: kind,
        requirement_owner_id: source.creator_id ?? source.owner_id,
        dispatch_key: dispatchKey,
        workflow_batch_id: batchId,
        workflow_template_id: template?.id ?? null,
        workflow_node_key: 'n' + (index + 1),
        workflow_predecessors: []
      }).row;
      row.initial_receiver_id = row.assignee_id;
      row.initial_receiver_name = row.owner_name;
      created.push(row);
    });
    const actorName = displayName(db, user);
    const templatePart = template ? `按任务模板「${template.name}」` : '';
    created.forEach((row, index) => {
      appendTaskHistory(db, user, row.id,
        `从需求${templatePart}派发任务（${row.code}，第 ${index + 1}/${created.length} 项，负责人：${row.owner_name || '未分配'}）`);
      if (!validId(row.assignee_id) || row.assignee_id === user.id) return;
      notifyUsers(db, [row.assignee_id], {
        category: 'task_notice',
        event: 'assigned',
        title: `收到新任务：${row.code}`,
        body: `${actorName} 将需求「${source.code}」${source.proj ? `（${source.proj}）` : ''}${templatePart}派发给你，任务编号：${row.code}。${taskResponseNotice(row)}`,
        actor_name: actorName,
        target_type: 'task',
        target_id: row.id
      });
    });
    const approverId = demandApproverId(db, source);
    if (validId(approverId) && approverId !== user.id &&
        !(created.length === 1 && created[0].assignee_id === approverId)) {
      const codeLabel = created.length > 1
        ? `${baseCode}A–${workflowLetters[created.length - 1]}（共 ${created.length} 个任务）`
        : created[0].code;
      notifyUsers(db, [approverId], {
        category: 'task_notice',
        event: 'dispatched',
        title: `委托需求已派发：${source.code}`,
        body: `${actorName} 已将需求「${source.code}」${source.proj ? `（${source.proj}）` : ''}${templatePart}派发，任务编号：${codeLabel}。`,
        actor_name: actorName,
        target_type: 'demand',
        target_id: source.id
      });
    }
    return { tasks: created };
  }

  function activateWorkflowSuccessors(db, batchId, actorName) {
    if (!batchId) return [];
    const batch = db.tasks.filter(task => task.workflow_batch_id === batchId);
    const activated = [];
    for (const task of batch) {
      const waitingBlocked = task.status === blockedTaskStatus;
      const waitingEarlyDeadline = ACTIVE_TASK_STATUSES.includes(task.status) && task.early_started === true && !task.planned_due_at;
      if (!waitingBlocked && !waitingEarlyDeadline) continue;
      const predecessors = task.workflow_predecessors ?? [];
      if (!predecessors.every(id => batch.find(row => row.id === id)?.status === '已完成')) continue;
      const at = now();
      if (waitingEarlyDeadline) {
        const due = plannedCompletion(at, task.planned_hours);
        if (!due) continue;
        task.planned_due_at = due;
        task.original_planned_due_at = due;
        task.predecessors_completed_at = at;
        task.updated_at = at;
        task.revision = (task.revision ?? 0) + 1;
        recordTaskOverdue(db, task, Date.parse(at));
        const dueLabel = formatPlanningTime(due, Date.parse(at));
        appendTaskHistory(db, { id: null, name: actorName }, task.id, `前置任务全部完成，已确定计划完成时间：${dueLabel}`);
        activated.push(task);
        if (validId(task.assignee_id)) {
          notifyUsers(db, [task.assignee_id], {
            category: 'task_notice',
            event: 'planned',
            title: `前置任务已完成，交期已确定：${task.code}`,
            body: `任务「${task.code}」${task.proj ? `（${task.proj}）` : ''}的前置任务已全部完成，计划完成时间已按 ${task.planned_hours}h 确定为 ${dueLabel}，请按期交付。`,
            actor_name: actorName,
            target_type: 'task',
            target_id: task.id
          });
        }
        continue;
      }
      task.status = '待规划';
      task.first_assigned_at = at;
      task.response_started_at = at;
      setTaskResponseDeadline(task, at);
      task.updated_at = at;
      task.revision = (task.revision ?? 0) + 1;
      recordTaskOverdue(db, task, Date.parse(at));
      recordTaskChange?.(db, task, { creating: false, owner: task.assignee_id, status: blockedTaskStatus });
      appendTaskHistory(db, { id: null, name: actorName }, task.id, '前置任务全部完成，自动激活');
      activated.push(task);
      if (validId(task.assignee_id)) {
        notifyUsers(db, [task.assignee_id], {
          category: 'task_notice',
          event: 'assigned',
          title: `前置任务已完成：${task.code}`,
          body: `任务「${task.code}」${task.proj ? `（${task.proj}）` : ''}的前置任务已完成，现在可以开始任务。${taskResponseNotice(task)}`,
          actor_name: actorName,
          target_type: 'task',
          target_id: task.id
        });
      }
    }
    return activated;
  }

  function reconnectWorkflowDependents(db, removed) {
    if (!removed?.workflow_batch_id) return;
    const batch = db.tasks.filter(task => task.workflow_batch_id === removed.workflow_batch_id);
    for (const task of batch) {
      const predecessors = task.workflow_predecessors ?? [];
      if (!predecessors.includes(removed.id)) continue;
      task.workflow_predecessors = [...new Set([
        ...predecessors.filter(id => id !== removed.id),
        ...(removed.workflow_predecessors ?? [])
      ])];
      task.updated_at = now();
    }
    activateWorkflowSuccessors(db, removed.workflow_batch_id, '系统');
  }

  function planningSignature(user, task, minute) {
    return createHmac('sha256', planningKey).update(JSON.stringify([user.id, task, minute])).digest();
  }

  const needsDemandCode = demand => !demand.code || legacyDemandPrefix.test(demand.code);
  const needsReceiver = task => task.demand_id != null && !Object.hasOwn(task, 'initial_receiver_id');
  const needsRequirementOwner = task => task.demand_id != null && !Object.hasOwn(task, 'requirement_owner_id');
  const needsTestingRename = task => task.status === '测试中';
  const { demands, tasks } = store.read();
  if (demands.some(needsDemandCode) || tasks.some(task => needsReceiver(task) || needsRequirementOwner(task) || !task.code || needsTestingRename(task))) {
    store.update(db => {
      const fallback = Date.now();
      for (const demand of db.demands.filter(needsDemandCode).sort((a, b) => a.id - b.id)) {
        if (demand.code) demand.code = demand.code.replace(legacyDemandPrefix, demandCodePrefix + '-');
        else assignCode(db.demandCodeSequences ??= {}, demand, demandCodePrefix, fallback);
      }
      backfillTaskCodes(db);
      for (const task of db.tasks.filter(needsReceiver)) {
        task.initial_receiver_id = task.assignee_id ?? null;
        task.initial_receiver_name = taskOwnerName(db, task) ?? null;
      }
      const sources = new Map(db.demands.map(demand => [demand.id, demand]));
      for (const task of db.tasks.filter(needsRequirementOwner)) {
        const source = sources.get(task.demand_id);
        task.requirement_owner_id = source?.creator_id ?? source?.owner_id ?? null;
      }
      for (const task of db.tasks.filter(needsTestingRename)) {
        task.status = '测试验证';
      }
    });
  }
  if (!Array.isArray(store.read().projects)) {
    store.update(db => {
      db.seq.project ??= 1;
      const legacyStages = db.projectStages ?? {};
      const legacyDescriptions = db.projectDescriptions ?? {};
      const legacyDeviceTypes = db.projectDeviceTypes ?? {};
      const legacyManagers = db.projectManagers ?? {};
      const legacyNpi = db.projectNpiManagers ?? {};
      const legacyReqs = db.projectRequirements ?? {};
      const nextReqs = {};
      const idByName = new Map();
      db.projects = [];
      for (const projName of [...new Set(db.demandOptions.proj)]) {
        const id = db.seq.project++;
        idByName.set(projName, id);
        db.projects.push({
          id,
          name: projName,
          stage: (Object.hasOwn(legacyStages, projName) && legacyStages[projName]) || defaultProjectStage,
          description: Object.hasOwn(legacyDescriptions, projName) ? legacyDescriptions[projName] : null,
          device_type: Object.hasOwn(legacyDeviceTypes, projName) ? legacyDeviceTypes[projName] : null,
          project_type: DEFAULT_PROJECT_TYPE,
          project_manager: Object.hasOwn(legacyManagers, projName) ? legacyManagers[projName] : null,
          npi_manager_id: Object.hasOwn(legacyNpi, projName) && validId(legacyNpi[projName]) ? legacyNpi[projName] : null
        });
        if (Object.hasOwn(legacyReqs, projName)) nextReqs[String(id)] = legacyReqs[projName];
      }
      db.projectRequirements = nextReqs;
      for (const file of db.attachments) {
        if (file.kind === 'project' && file.project_id == null && idByName.has(file.project_name)) {
          file.project_id = idByName.get(file.project_name);
        }
      }
      const demandProjectMap = new Map();
      for (const demand of db.demands) {
        const matchedName = demand.source_project || demand.proj;
        if (matchedName && idByName.has(matchedName)) {
          const pid = idByName.get(matchedName);
          demand.project_id ??= pid;
          demand.project_type ??= DEFAULT_PROJECT_TYPE;
          if (demand.source_project === matchedName) demand.source_project_id ??= pid;
          demandProjectMap.set(demand.id, pid);
        }
      }
      for (const task of db.tasks) {
        const pid = (task.demand_id != null && demandProjectMap.get(task.demand_id)) ||
          (task.proj && idByName.get(task.proj)) || null;
        if (pid != null) {
          task.project_id ??= pid;
          task.project_type ??= DEFAULT_PROJECT_TYPE;
        }
      }
      ensureProjectRequirementTemplates(db);
      syncDemandOptionProjects(db);
    });
  }
  if (store.read().projectNpiSeeded !== true) {
    const snapshot = store.read();
    const hong = activePeople(snapshot).find(person => person.emp_no === '801946' || person.name === '洪俊峰');
    if (hong) {
      store.update(db => {
        for (const project of db.projects ?? []) {
          if (!validId(project.npi_manager_id)) project.npi_manager_id = hong.id;
        }
        db.projectNpiSeeded = true;
      });
    }
  }
  migrateTaskOverdue(store);
  migrateDevelopmentTasksToPlanning(store);
  migrateTaskDeliveryDuration(store);
  if (!store.read().autoPlanRolloutAt) {
    store.update(db => {
      db.autoPlanRolloutAt ??= now();
    });
  }

  if (!store.read().scheduleRolloutAt) {
    store.update(db => {
      const at = db.scheduleRolloutAt = now();
      for (const task of db.tasks) {
        if (task.status !== '待规划' || task.pri !== '低' || !validId(task.assignee_id)) continue;
        resetScheduleWindow(task, at);
        task.revision = (task.revision ?? 0) + 1;
        recordTaskOverdue(db, task);
      }
    });
  }

  function reminderEvent(db, task, at) {
    if (!['待规划', '已规划'].includes(task.status) || !validId(task.assignee_id) || activeTaskException(db, task.id)) return null;
    if (task.status === '待规划' && task.pri === '低' && !task.schedule_reminded &&
        at > Date.parse(task.schedule_due_at)) return 'schedule_overdue';
    if (task.status === '已规划' && !task.start_delayed_at && at > Date.parse(task.planned_start_at)) return 'start_delayed';
    return null;
  }

  function recordReminder(db, task, at) {
    const event = reminderEvent(db, task, at);
    if (!event) return;
    const recipients = [task.assignee_id];
    if (event === 'schedule_overdue') {
      task.schedule_reminded = true;
      recipients.push(task.creator_id ?? task.owner_id);
    } else {
      task.start_delayed_at = task.planned_start_at;
    }
    const title = event === 'schedule_overdue' ? '任务排期逾期' : '任务未按计划开始';
    const body = event === 'schedule_overdue'
      ? `排期截止 ${formatPlanningTime(task.schedule_due_at)}，负责人：${taskOwnerName(db, task)}。`
      : `计划开始 ${formatPlanningTime(task.planned_start_at)}，交期 ${formatPlanningTime(task.planned_due_at)}。`;
    appendTaskHistory(db, { name: '系统' }, task.id, title + '，' + body);
    notifyUsers(db, recipients, { category: 'task_notice', event, title: title + '：' + task.code,
      body: `任务「${task.code}」${body}`, target_type: 'task', target_id: task.id });
  }

  function autoPlanCandidate(db, task, atMs) {
    if (task.pri === '低') return null;
    if (task.status !== '待规划' || !validId(task.assignee_id)) return null;
    const rolloutMs = Date.parse(db.autoPlanRolloutAt ?? '');
    const createdMs = Date.parse(task.created_at ?? '');
    if (!Number.isFinite(rolloutMs) || !Number.isFinite(createdMs) || createdMs < rolloutMs) return null;
    if (activeTaskException(db, task.id)) return null;
    const dueMs = Date.parse(task.response_due_at ?? '');
    if (!Number.isFinite(dueMs) || dueMs > atMs) return null;
    const account = db.users.find(item => item.id === task.assignee_id);
    const config = account?.auto_plan;
    if (!config || config.enabled !== true) return null;
    const enabledMs = Date.parse(config.enabled_at ?? '');
    if (Number.isFinite(enabledMs) && dueMs < enabledMs) return null;
    const profile = db.profiles.find(item => item.owner_id === task.assignee_id);
    if (profile && autoPlanExcludedMemberStatuses.has(profile.status)) return null;
    const hasEstimate = typeof task.estimated_hours === 'number' && Number.isFinite(task.estimated_hours) && task.estimated_hours >= 0.01;
    const defaultHours = typeof config.default_hours === 'number' && Number.isFinite(config.default_hours) &&
      config.default_hours >= 0.01 && config.default_hours <= autoPlanMaxDefaultHours
      ? config.default_hours
      : null;
    const plannedHours = hasEstimate ? task.estimated_hours : defaultHours;
    if (plannedHours == null) return null;
    const startedAt = new Date(Math.max(dueMs, Date.parse(task.planning_cutoff_at) || 0)).toISOString();
    const plannedDue = plannedCompletion(startedAt, plannedHours);
    if (!plannedDue) return null;
    return { account, plannedHours, fromEstimate: hasEstimate, startedAt, plannedDue };
  }

  return {
    updateAutoPlan(user, { enabled, default_hours: rawHours } = {}) {
      const nextEnabled = Boolean(enabled);
      let defaultHours = null;
      if (rawHours !== undefined && rawHours !== null && rawHours !== '') {
        const hours = Number(rawHours);
        if (!Number.isFinite(hours) || hours < 0.01 || hours > autoPlanMaxDefaultHours ||
            hours !== Number(hours.toFixed(2))) {
          throw new RequestError(400, `默认工时须在 0.01 到 ${autoPlanMaxDefaultHours} 小时之间，最多两位小数。`);
        }
        defaultHours = hours;
      }
      const autoPlan = store.update(db => {
        const account = db.users.find(item => item.id === user.id);
        if (!account) throw new RequestError(404, '未找到当前账号。');
        const wasEnabled = account.auto_plan?.enabled === true;
        const timestamp = now();
        account.auto_plan = {
          enabled: nextEnabled,
          default_hours: defaultHours,
          enabled_at: nextEnabled
            ? (wasEnabled && account.auto_plan?.enabled_at ? account.auto_plan.enabled_at : timestamp)
            : null,
          updated_at: timestamp
        };
        return publicAutoPlan(account);
      });
      return { auto_plan: autoPlan };
    },

    processScheduleReminders(at = Date.now()) {
      const snapshot = store.read();
      if (!snapshot.tasks.some(task => reminderEvent(snapshot, task, at))) return;
      store.update(db => {
        for (const task of db.tasks) recordReminder(db, task, at);
      });
    },

    processAutoPlans(at = Date.now()) {
      const snapshot = store.read();
      if (!snapshot.tasks.some(task => autoPlanCandidate(snapshot, task, at))) return [];
      return store.update(db => {
        const started = [];
        for (const task of db.tasks) {
          const match = autoPlanCandidate(db, task, at);
          if (!match) continue;
          const result = applyPatch(db, match.account, 'tasks', task, {
            status: '开发中',
            started_at: match.startedAt,
            planned_hours: match.plannedHours,
            planned_due_at: match.plannedDue,
            original_planned_due_at: match.plannedDue,
            planning_confirmed_at: match.startedAt,
            auto_planned: true
          }, recordTaskChange);
          const sourceText = match.fromEstimate
            ? `按派发人预计工时 ${match.plannedHours}h`
            : `按个人默认工时 ${match.plannedHours}h`;
          const dueText = formatPlanningTime(match.plannedDue, at);
          appendTaskHistory(db, { id: null, name: '系统' }, result.row.id,
            `系统自动规划（状态：待规划 → 开发中，${sourceText}自动开始，计划完成时间：${dueText}）`);
          const projPart = result.row.proj ? `（${result.row.proj}）` : '';
          notifyUsers(db, [result.row.assignee_id], {
            category: 'task_notice',
            event: 'auto_planned',
            title: `任务已自动开始规划：${result.row.code}`,
            body: `任务「${result.row.code}」${projPart}已到达响应截止时间，系统已${sourceText}自动进入开发中，计划完成时间 ${dueText}，请及时处理。`,
            actor_name: '系统',
            target_type: 'task',
            target_id: result.row.id
          });
          const dispatcherId = result.row.creator_id ?? result.row.owner_id;
          if (validId(dispatcherId) && dispatcherId !== result.row.assignee_id) {
            const ownerName = taskOwnerName(db, result.row) || match.account.name || '负责人';
            notifyUsers(db, [dispatcherId], {
              category: 'task_notice',
              event: 'auto_planned',
              title: `任务已自动开始规划：${result.row.code}`,
              body: `${ownerName} 负责的任务「${result.row.code}」${projPart}已到达响应截止时间，系统已${sourceText}自动进入开发中，计划完成时间 ${dueText}。`,
              actor_name: '系统',
              target_type: 'task',
              target_id: result.row.id
            });
          }
          started.push(result.row.id);
        }
        return started;
      });
    },

    taskList(user, params = {}) {
      const db = store.read();
      const index = readIndex(db);
      const { rows, counts, stages, teams } = queryTaskRows(db, user, params, Date.now());
      const page = pageOf(rows, params.page);
      return { ...page, items: page.items.map(({ task, facts }) => taskListRow(db, index, task, facts)), counts, stages, teams };
    },

    workspace(user, handledPage) {
      const db = store.read();
      const index = readIndex(db);
      const at = Date.now();
      const [from, to] = taskWeekRange(at);
      const mine = index.tasksByAssignee.get(user.id) ?? [];
      const active = mine.filter(task => !isClosedTask(task) && task.status !== blockedTaskStatus);
      const weekly = mine.filter(task => {
        if (task.status !== '已完成') return false;
        const { endDate } = taskDateFields(task, at);
        return endDate >= from && endDate <= to;
      });
      const deadlines = active.map(task => ({
        task,
        at: taskDeadlineMs({ ...task, ...taskDateFields(task, at), exception_active: activeTaskException(db, task.id) }, at) ?? Infinity
      }));
      const todo = deadlines.sort((a, b) => a.at - b.at).slice(0, 8).map(({ task }) => taskListRow(db, index, task));
      const handled = db.tasks
        .filter(task => task.status !== blockedTaskStatus || task.transfer_history?.some(entry => entry.from_id === user.id))
        .map(task => ({ task, at: taskHandledAt(user, task) }))
        .filter(row => row.at !== null)
        .sort((a, b) => b.at.localeCompare(a.at) || b.task.id - a.task.id);
      const page = pageOf(handled, handledPage);
      return {
        name: index.profiles.get(user.id)?.display_name || user.name,
        todo,
        handled: { ...page, items: page.items.map(({ task }) => taskListRow(db, index, task)) },
        stats: {
          active: active.length,
          overdue: active.filter(task => calculateTaskOverdue({ ...task, exception_active: activeTaskException(db, task.id) }, at).is_overdue).length,
          weeklyCompleted: weekly.length,
          weeklyHours: roundHours(weekly.reduce((sum, row) => sum + (Number(row.planned_hours ?? row.estimated_hours ?? row.hours) || 0), 0))
        }
      };
    },

    workspaceBadges(user) {
      const db = store.read();
      const messages = readIndex(db).messagesByRecipient.get(user.id) ?? [];
      const pending = items => (items ?? []).filter(item => item.status === 'pending').length;
      const approvals = canApproveWorkflows(user) ? {
        demands: db.demands.filter(demand => demandApprovalStatus(demand) === 'pending').length,
        projects: pending(db.projectApplications),
        extensions: pending(db.taskExtensions)
      } : null;
      return { unreadCount: messages.filter(item => !item.read_at).length, approvals };
    },

    workspaceOverview(user) {
      if (!canViewOverview(user)) throw new RequestError(403, '无管理总览权限。');
      const db = store.read();
      const index = readIndex(db);
      const at = Date.now();
      const [from, to] = taskWeekRange(at);
      const highPriorityIndex = TASK_PRIORITIES.indexOf('高');
      const pending = items => (items ?? []).filter(item => item.status === 'pending');
      const factsOf = task => indexedTaskFields(db, index, task);
      const overdueOf = (task, facts) => calculateTaskOverdue({ ...task, exception_active: facts.exception_active }, at);
      const openTasks = [];
      const attention = [];
      const projectOpen = new Map();
      let planning = 0, scheduled = 0, inProgress = 0, overdue = 0, exception = 0, highPriority = 0, waiting = 0;
      for (const task of db.tasks) {
        if (isClosedTask(task)) continue;
        const facts = factsOf(task);
        const overdueState = overdueOf(task, facts);
        const blocked = task.status === blockedTaskStatus;
        const actionable = !blocked;
        const isOverdue = actionable && overdueState.is_overdue === true;
        const isException = Boolean(facts.exception_active);
        const isHigh = actionable && taskPriorityIndex(task) >= highPriorityIndex;
        if (blocked) waiting++;
        else openTasks.push(task);
        if (task.status === '待规划') planning++;
        if (task.status === '已规划') scheduled++;
        if (ACTIVE_TASK_STATUSES.includes(task.status)) inProgress++;
        if (isOverdue) overdue++;
        if (isException) exception++;
        if (isHigh) highPriority++;
        const projectKey = facts.proj || '未分类';
        const bucket = projectOpen.get(projectKey) ?? { open: 0, overdue: 0, exception: 0 };
        if (actionable) bucket.open++;
        if (isOverdue) bucket.overdue++;
        if (isException) bucket.exception++;
        projectOpen.set(projectKey, bucket);
        if (isException || isOverdue || isHigh) {
          attention.push({
            task, facts, overdueState,
            rank: isException ? 0 : isOverdue ? 1 : 2,
            deadline: taskDeadlineMs({ ...task, ...taskDateFields(task, at), exception_active: facts.exception_active }, at) ?? Infinity
          });
        }
      }
      attention.sort((a, b) => a.rank - b.rank || a.deadline - b.deadline || b.task.id - a.task.id);
      const weekly = db.tasks.filter(task => {
        if (task.status !== '已完成') return false;
        const { endDate } = taskDateFields(task, at);
        return endDate >= from && endDate <= to;
      });
      const weeklyDue = weekly.map(deliveryResult).filter(result => result != null);
      const pendingDemands = db.demands.filter(demand => demandApprovalStatus(demand) === 'pending');
      const dispatchDemands = db.demands.filter(demand =>
        demandApprovalStatus(demand) === 'approved' && !(index.tasksByDemand.get(demand.id) ?? []).length);
      const demandItem = demand => ({
        id: demand.id, code: demand.code, proj: demand.proj ?? null,
        proposer: demand.proposer ?? null, descr: demand.descr ?? null,
        dispatcher_name: demandDispatcherName(db, demand),
        created_at: demand.created_at ?? null
      });
      const projects = (db.projects ?? []).map(project => {
        const summary = projectSummary(db, project, index);
        const load = projectOpen.get(project.name) ?? { open: 0, overdue: 0, exception: 0 };
        return { ...summary, ...load };
      }).filter(project => project.open || project.overdue || project.exception || project.unpushed_count || project.prior_incomplete_count)
        .sort((a, b) =>
          (b.overdue + b.exception + b.unpushed_count + b.prior_incomplete_count) -
          (a.overdue + a.exception + a.unpushed_count + a.prior_incomplete_count) ||
          b.open - a.open || a.name.localeCompare(b.name, 'zh-CN'));
      const workload = db.profiles
        .filter(profile => profile.status !== '已离职' && profile.display_name && !index.users.get(profile.owner_id)?.primary_admin)
        .map(profile => {
          const active = (index.tasksByAssignee.get(profile.owner_id) ?? [])
            .filter(task => !isClosedTask(task) && task.status !== blockedTaskStatus);
          return {
            id: profile.id, name: profile.display_name, team: profile.team ?? null,
            count: active.length,
            hours: roundHours(active.reduce((sum, task) => sum + (Number(task.planned_hours ?? task.estimated_hours ?? task.hours) || 0), 0)),
            overdue: active.filter(task => overdueOf(task, factsOf(task)).is_overdue === true).length
          };
        })
        .sort((a, b) => b.hours - a.hours || b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
      return {
        name: index.profiles.get(user.id)?.display_name || user.name,
        stats: {
          open: openTasks.length, inProgress, planning, scheduled, overdue, exception, highPriority, waiting,
          pendingApproval: pendingDemands.length, pendingDispatch: dispatchDemands.length,
          pendingProjects: pending(db.projectApplications).length,
          pendingExtensions: pending(db.taskExtensions).length,
          weeklyCompleted: weekly.length,
          weeklyHours: roundHours(weekly.reduce((sum, row) => sum + (Number(row.planned_hours ?? row.estimated_hours ?? row.hours) || 0), 0)),
          weeklyOnTime: weeklyDue.filter(Boolean).length,
          weeklyDue: weeklyDue.length,
          idlePeople: workload.filter(person => person.count === 0).length,
          activePeople: workload.length
        },
        attention: attention.slice(0, 12).map(({ task }) => taskListRow(db, index, task)),
        attentionTotal: attention.length,
        projects: projects.slice(0, 12),
        projectTotal: projects.length,
        workload: workload.slice(0, 8),
        pipeline: {
          pendingApproval: pendingDemands.slice(0, 6).map(demandItem),
          pendingDispatch: dispatchDemands.slice(0, 6).map(demandItem)
        }
      };
    },

    taskBoard(user) {
      const db = store.read();
      const index = readIndex(db);
      const tasks = canViewAllTasks(user)
        ? db.tasks
        : db.tasks.filter(task => managesRecord(user, task) || task.assignee_id === user.id);
      const done = tasks.filter(task => task.status === '已完成');
      const due = done.map(deliveryResult).filter(result => result != null);
      const active = tasks.filter(task => !isClosedTask(task) && task.status !== blockedTaskStatus);
      const project = task => index.demands.has(task.demand_id) ? index.demands.get(task.demand_id).proj : task.proj;
      const hours = task => Number(task.hours) || 0;
      const activeHours = task => Number(task.planned_hours ?? task.estimated_hours ?? task.hours) || 0;
      return {
        total: tasks.length, done: done.length, due: due.length, onTime: due.filter(Boolean).length,
        hours: roundHours(tasks.reduce((sum, task) => sum + hours(task), 0)),
        withAttachments: tasks.filter(task => index.taskFiles.has(task.id) || (task.attach && /^(?:[a-z]:[\\/]|[\\/])/i.test(task.attachPath))).length,
        projectHours: summedGroups(tasks, task => project(task) || '未分类', hours),
        workload: summedGroups(active, task => indexedTaskFields(db, index, task).owner_name || '未指定', activeHours),
        statuses: statuses.map(status => tasks.filter(task => task.status === status).length),
        recent: done.slice(0, 12).map(task => ({ id: task.id, code: task.code, endDate: taskDateFields(task).endDate, result: task.result }))
      };
    },

    peopleWorkload(user) {
      const db = store.read();
      const index = readIndex(db);
      const unassigned = groupByKey(db.tasks.filter(task => task.assignee_id == null), task => task.owner_name);
      const workload = {};
      for (const profile of db.profiles) {
        if (profile.owner_id !== user.id && ((!canManagePeople(user) && !canViewAllTasks(user)) || index.users.get(profile.owner_id)?.primary_admin)) continue;
        const active = [...(index.tasksByAssignee.get(profile.owner_id) ?? []), ...(unassigned.get(profile.display_name) ?? [])]
          .filter(task => !isClosedTask(task) && task.status !== blockedTaskStatus && visibleTask(user, task));
        workload[profile.id] = {
          count: active.length,
          hours: roundHours(active.reduce((sum, task) => sum + (Number(task.planned_hours ?? task.estimated_hours ?? task.hours) || 0), 0))
        };
      }
      return { workload };
    },

    taskExport(user, params = {}) {
      const db = store.read();
      const index = readIndex(db);
      const at = Date.now();
      const [from, to] = taskWeekRange(at);
      const inWeek = date => date >= from && date <= to;
      const { rows } = queryTaskRows(db, user, params, at, false);
      const candidates = rows.map(({ task, facts }) => ({ task, facts, ...taskDateFields(task, at) }));
      let selected = candidates.filter(task => inWeek(task.startDate) || inWeek(task.endDate));
      if (!selected.length) {
        selected = candidates.filter(({ task, facts, dueDate }) =>
          inWeek(formatPlanningTime(effectiveTaskDeadline({ ...task, exception_active: facts.exception_active }, at), at).slice(0, 10) || dueDate)
          || ACTIVE_TASK_STATUSES.includes(task.status));
      }
      return { from, to, items: selected.map(({ task }) =>
        publicTask(db, user, task, index.demands.get(task.demand_id) ?? null, taskAttachments(db, task, index))) };
    },

    query(user, { table, op, eq, payload }) {
      if (!Object.hasOwn(fields, table) || !['select', 'insert', 'update', 'delete'].includes(op)) {
        throw new RequestError(400, '不支持的数据操作。');
      }
      if (op === 'select') {
        const db = store.read();
        if (table === 'profiles') {
          const primaryId = db.users.find(isPrimaryAdmin)?.id;
          const canManage = canManagePeople(user);
          return {
            data: db.profiles.filter(row => row.owner_id !== primaryId || row.owner_id === user.id)
              .map(row => canManage || row.owner_id === user.id ? row : directoryProfile(row))
          };
        }
        if (table === 'tasks') {
          const index = readIndex(db);
          if (eq !== undefined) {
            const id = recordId(Array.isArray(eq) && eq[0] === 'id' ? eq[1] : null);
            const task = index.tasks.get(id);
            return { data: task && readableTask(db, user, task)
              ? [publicTask(db, user, task, index.demands.get(task.demand_id) ?? null, taskAttachments(db, task, index))] : [] };
          }
          return {
            data: db.tasks.filter(task => visibleTask(user, task))
              .map(task => publicTask(db, user, task, index.demands.get(task.demand_id) ?? null, taskAttachments(db, task, index)))
          };
        }
        if (table === 'demands') {
          if (eq !== undefined) {
            const id = recordId(Array.isArray(eq) && eq[0] === 'id' ? eq[1] : null);
            const index = readIndex(db);
            const demand = index.demands.get(id);
            if (!demand) return { data: [] };
            const linkedTasks = index.tasksByDemand.get(id) ?? [];
            return { data: readableDemand(db, user, demand, linkedTasks) ? [publicDemand(db, user, demand, linkedTasks)] : [] };
          }
          const links = readIndex(db).tasksByDemand;
          return {
            data: db.demands
              .filter(row => visibleDemandInList(user, links.get(row.id) || []))
              .map(row => publicDemand(db, user, row, links.get(row.id) || []))
          };
        }
        return { data: db[table] };
      }
      if (table === 'demands' && op !== 'delete' &&
          (op === 'insert' ? !canManageDemands(user) : (!canManageDemands(user) && !canApproveWorkflows(user)))) {
        throw new RequestError(403, '无需求管理权限。');
      }
      const id = op === 'insert' ? null : recordId(Array.isArray(eq) && eq[0] === 'id' ? eq[1] : null);
      const patch = op === 'delete' ? {} : cleanFields(table, payload);
      let extra;
      if (table === 'demands' && op !== 'delete') {
        if (op === 'update') throw new RequestError(403, '需求提交后项目、提出方和说明不可修改。');
        if (op === 'insert') {
          if (!patch.proj) throw new RequestError(400, '请填写项目。');
          if (!patch.proposer) throw new RequestError(400, '请选择需求提出方。');
          if (!patch.descr) throw new RequestError(400, '请填写需求说明。');
        }
      }
      if (table === 'tasks' && op !== 'delete') {
        checkTaskPeople(payload, op === 'insert');
        if (op === 'update') {
          checkTaskSchedule(payload);
          if (Object.hasOwn(patch, 'pri')) throw new RequestError(400, '任务派发后优先级不可修改。');
          if (Object.hasOwn(patch, 'device_type')) throw new RequestError(400, '任务派发后设备类型不可修改。');
          if (Object.hasOwn(patch, 'hours')) throw new RequestError(400, '任务用时由系统计算。');
          if (Object.hasOwn(patch, 'result')) throw new RequestError(400, '完成结果请在完成任务时填写。');
        } else {
          extra = { task_kind: taskKind(payload) };
          if (!patch.desc) throw new RequestError(400, '请填写任务描述。');
          newTaskPatch(patch);
        }
      }
      const { row } = store.update(db => {
        const list = db[table];
        if (id !== null) {
          const index = list.findIndex(item => item.id === id);
          if (index === -1) throw new RequestError(404, '未找到此记录。');
          if (!changeable(db, user, table, list[index], op, patch)) {
            if (op === 'delete' && table === 'tasks') throw new RequestError(403, '无权限删除此任务。');
            if (op === 'delete' && table === 'demands') throw new RequestError(403, '无权限删除此需求。');
            throw new RequestError(403, '你没有权限修改或删除这条记录。');
          }
          if (table === 'tasks' && op === 'update' && isClosedTask(list[index])) {
            throw new RequestError(409, list[index].status === terminatedTaskStatus ? '任务已终止，无法修改。' : '任务已完成，无法修改。');
          }
          if (op === 'delete') {
            if (table === 'tasks') requireUnfrozenTask(db, list[index]);
            if (table === 'demands') {
              if (db.tasks.some(task => task.demand_id === id)) {
                throw new RequestError(409, '该需求已关联任务，无法删除。');
              }
              for (const file of db.attachments) {
                if (file.demand_id === id && file.task_id == null) file.state = 'deleting';
              }
            }
            const [row] = list.splice(index, 1);
            if (table === 'tasks') {
              if (row.code) {
                if (!Array.isArray(db.deletedTasks)) db.deletedTasks = [];
                db.deletedTasks.push({
                  code: row.code,
                  owner_name: taskOwnerName(db, row) ?? null,
                  assignee_id: row.assignee_id ?? null,
                  deleted_at: now()
                });
                if (db.deletedTasks.length > 2000) db.deletedTasks = db.deletedTasks.slice(-2000);
              }
              delete db.taskComments?.[row.id];
              delete db.taskHistory?.[row.id];
              delete db.taskExceptions?.[row.id];
              for (const file of db.attachments) {
                if (file.task_id !== row.id) continue;
                if (file.demand_id != null && file.kind === 'requirement') file.task_id = null;
                else file.state = 'deleting';
              }
              const actorName = displayName(db, user);
              closePendingExtensions(db, row.id, {
                reason: '关联任务已删除，该延期申请已自动关闭。',
                closedById: user.id,
                closedByName: actorName
              });
              if (row.status !== '已完成' && validId(row.assignee_id) && row.assignee_id !== user.id) {
                notifyUsers(db, [row.assignee_id], {
                  category: 'task_notice',
                  event: 'deleted',
                  title: `任务已删除：${row.code}`,
                  body: `${actorName} 已删除分配给你的任务「${row.code}」${row.proj ? `（${row.proj}）` : ''}。`,
                  actor_name: actorName,
                  target_type: null,
                  target_id: null
                });
              }
              reconnectWorkflowDependents(db, row);
            }
            return { row };
          }
          let taskBefore = null;
          if (table === 'tasks') {
            const current = list[index].status;
            if (Object.hasOwn(patch, 'estimated_hours')) {
              if (!canEditEstimatedHours(db, user, list[index])) {
                throw new RequestError(403, '仅任务派发人或审核人可在待规划阶段修改预计工时。');
              }
              if (patch.estimated_hours != null &&
                  !plannedCompletion(now(), patch.estimated_hours)) {
                throw new RequestError(400, '请填写有效的预计工时，最小 0.01 小时，最多两位小数。');
              }
            }
            if (Object.hasOwn(patch, 'status') && patch.status !== current) {
              if (list[index].assignee_id !== user.id) {
                throw new RequestError(403, '只有当前任务负责人可以切换任务状态。');
              }
              if (!(ACTIVE_TASK_STATUSES.includes(current) && ACTIVE_TASK_STATUSES.includes(patch.status))) {
                throw new RequestError(409, '任务状态只能在开发中和测试验证中切换。开始任务请使用开始规划。');
              }
            }
            const t = list[index];
            taskBefore = {
              proj: t.proj, device_type: t.device_type, pri: normalizeTaskPriority(t.pri),
              status: t.status, estimated_hours: t.estimated_hours ?? null, desc: t.desc
            };
          }
          const updated = applyPatch(db, user, table, list[index], patch, recordTaskChange);
          if (taskBefore) {
            const diffs = taskFieldDiffs(taskBefore, { ...updated.row, pri: normalizeTaskPriority(updated.row.pri) });
            if (diffs.length) appendTaskHistory(db, user, updated.row.id, diffs.join('；'));
            if ((taskBefore.desc ?? null) !== (updated.row.desc ?? null) &&
                updated.row.status !== blockedTaskStatus &&
                validId(updated.row.assignee_id) && updated.row.assignee_id !== user.id) {
              const actorName = displayName(db, user);
              notifyUsers(db, [updated.row.assignee_id], {
                category: 'task_notice',
                event: 'desc_updated',
                title: `任务描述已更新：${updated.row.code}`,
                body: `${actorName} 更新了任务「${updated.row.code}」${updated.row.proj ? `（${updated.row.proj}）` : ''}的任务描述，请及时查看。`,
                actor_name: actorName,
                target_type: 'task',
                target_id: updated.row.id
              });
            }
            if ((taskBefore.estimated_hours ?? null) !== (updated.row.estimated_hours ?? null) &&
                updated.row.status !== blockedTaskStatus &&
                validId(updated.row.assignee_id) && updated.row.assignee_id !== user.id) {
              const actorName = displayName(db, user);
              const nextEst = updated.row.estimated_hours;
              notifyUsers(db, [updated.row.assignee_id], {
                category: 'task_notice',
                event: 'estimated_hours_updated',
                title: `任务预计工时已更新：${updated.row.code}`,
                body: nextEst != null
                  ? `${actorName} 已将任务「${updated.row.code}」的预计工时设为 ${nextEst}h，开始规划时将按此工时锁定。`
                  : `${actorName} 已清空任务「${updated.row.code}」的预计工时，开始规划时可由你自行填写。`,
                actor_name: actorName,
                target_type: 'task',
                target_id: updated.row.id
              });
            }
          }
          return updated;
        }
        if (table === 'demands' && op === 'insert') {
          if (patch.proposer && !db.demandOptions.proposer.includes(patch.proposer)) {
            db.demandOptions.proposer.push(patch.proposer);
          }
          const autoApprove = canAutoApprove(user);
          let dispatcherId = user.id;
          if ((autoApprove || canApproveWorkflows(user)) && patch.dispatcher_id != null) {
            const candidate = activeAdmins(db).find(adminUser => adminUser.id === patch.dispatcher_id);
            if (!candidate) throw new RequestError(409, '所选委托派发人无需求管理权限，请重新选择。');
            dispatcherId = candidate.id;
          }
          delete patch.dispatcher_id;
          extra = {
            ...extra,
            approval_status: autoApprove ? 'approved' : 'pending',
            dispatcher_id: dispatcherId
          };
        }
        const inserted = insertRecord(db, user, table, patch, recordTaskChange, extra);
        if (table === 'demands' && op === 'insert' && inserted.row.approval_status === 'pending') {
          const applicantName = displayName(db, user);
          notifyUsers(db, demandApproverIds(db), {
            category: 'demand_approval',
            event: 'submitted',
            title: `新的待审核需求：${inserted.row.code}`,
            body: `${applicantName} 提交了「${inserted.row.proj}」的需求申请（提出方：${inserted.row.proposer}），请到「审核事项」处理。`,
            actor_name: applicantName,
            target_type: 'demand',
            target_id: inserted.row.id
          });
        } else if (table === 'demands' && op === 'insert' && inserted.row.approval_status === 'approved' &&
            validId(inserted.row.dispatcher_id) && inserted.row.dispatcher_id !== user.id) {
          const creatorName = displayName(db, user);
          notifyUsers(db, [inserted.row.dispatcher_id], {
            category: 'demand_approval',
            event: 'delegated',
            title: `收到委托待派发需求：${inserted.row.code}`,
            body: `${creatorName} 创建了「${inserted.row.proj}」的需求「${inserted.row.code}」并委托你进行派发。`,
            actor_name: creatorName,
            target_type: 'demand',
            target_id: inserted.row.id
          });
        }
        if (table === 'tasks') {
          appendTaskHistory(db, user, inserted.row.id,
            inserted.row.owner_name ? `创建任务（负责人：${inserted.row.owner_name}）` : '创建任务');
          if (validId(inserted.row.assignee_id) && inserted.row.assignee_id !== user.id) {
            const task = inserted.row;
            const actorName = displayName(db, user);
            notifyUsers(db, [task.assignee_id], {
              category: 'task_notice',
              event: 'assigned',
              title: `收到新任务：${task.code}`,
              body: `${actorName} 将任务「${task.code}」派发给你。${taskResponseNotice(task)}`,
              actor_name: actorName,
              target_type: 'task',
              target_id: task.id
            });
          }
        }
        return inserted;
      });
      if ((table === 'tasks' || table === 'demands') && op === 'delete') void cleanupAttachments?.();
      return { data: [publicRecord(store.read(), user, table, row)] };
    },

    listTaskComments(user, { taskId, before }) {
      const db = store.read();
      const task = taskForComments(db, user, recordId(taskId));
      const cursor = before == null ? null : recordId(before);
      const rows = db.taskComments?.[task.id]?.rows ?? [];
      const end = cursor === null ? rows.length : rows.findLastIndex(row => row.id < cursor) + 1;
      const recent = rows.slice(Math.max(0, end - taskCommentPageSize), end).reverse();
      const canComment = canCommentOnTask(db, user, task);
      return {
        comments: recent.map(({ author_id, ...row }) => ({
          ...row,
          canEdit: canComment && author_id === user.id,
          canDelete: canComment && (author_id === user.id || canManageTasks(user))
        })),
        before: end > taskCommentPageSize ? recent.at(-1).id : null,
        canComment
      };
    },

    changeTaskComment(user, { taskId, action, commentId, expectedVersion, body }) {
      const id = recordId(taskId);
      if (!['create', 'update', 'delete'].includes(action)) throw new RequestError(400, '评论操作无效。');
      const message = action === 'delete' ? null : optionalText(body, 2000);
      if (action !== 'delete' && !message) throw new RequestError(400, '请填写评论。');
      return store.update(db => {
        const task = taskForComments(db, user, id);
        if (!canCommentOnTask(db, user, task)) throw new RequestError(403, '你目前没有权限修改此任务的评论。');
        if (action === 'create') {
          db.taskComments ??= {};
          const thread = (db.taskComments[id] ??= { nextId: 1, rows: [] });
          thread.rows.push({ id: thread.nextId++, author_id: user.id, author_name: displayName(db, user),
            body: message, created_at: now(), edited_at: null, version: 0 });
          return {};
        }
        const rows = db.taskComments?.[id]?.rows ?? [];
        const comment = recordId(commentId);
        const index = rows.findIndex(row => row.id === comment);
        if (index === -1) throw new RequestError(404, '找不到这条评论。');
        const row = rows[index];
        if (row.author_id !== user.id && (action !== 'delete' || !canManageTasks(user))) {
          throw new RequestError(403, '你没有权限操作这条评论。');
        }
        if (row.version !== expectedVersion) throw new RequestError(409, '评论已变化，请刷新后重试。');
        if (action === 'delete') rows.splice(index, 1);
        else if (row.body !== message) Object.assign(row, { body: message, edited_at: now(), version: row.version + 1 });
        return {};
      });
    },

    rescheduleTask(user, { taskId, expectedVersion, plannedStart, priority, reason }) {
      const id = recordId(taskId);
      const task = store.update(db => {
        const row = taskForComments(db, user, id);
        if (!canManageSchedule(user, row)) throw new RequestError(403, '仅派发人或审核人可以调整。');
        if ((row.revision ?? 0) !== expectedVersion) throw new RequestError(409, '任务已更新，请刷新后重试。');
        requireUnfrozenTask(db, row);
        const note = optionalText(reason, 500);
        if (!note) throw new RequestError(400, '请填写调整原因。');
        const at = now();
        recordReminder(db, row, Date.parse(at));
        let summary;
        if (priority != null) {
          if (!['待规划', '已规划', blockedTaskStatus].includes(row.status) ||
              !TASK_PRIORITIES.includes(priority) || priority === row.pri || plannedStart != null) {
            throw new RequestError(400, '请选择不同的有效优先级，且仅可在开工前调整。');
          }
          const old = row.pri;
          summary = `调整优先级：${old} → ${priority}`;
          if (row.status === '待规划' && validId(row.assignee_id)) {
            const elapsed = planningOverdueMs(row, Date.parse(at)) || 0;
            row.previous_planning_ms = (row.previous_planning_ms || 0) + elapsed;
            const origin = old === '低' ? at : row.schedule_origin_at || row.response_started_at || row.first_assigned_at || at;
            row.pri = priority;
            row.schedule_origin_at = origin;
            row.schedule_due_at = null;
            const frozen = old === '低' ? 0 : row.schedule_frozen_ms ?? taskTimingFields(db, row).planning_exception_applied_ms;
            setTaskResponseDeadline(row, origin);
            row.schedule_frozen_ms = frozen;
            const field = priority === '低' ? 'schedule_due_at' : 'response_due_at';
            row[field] = addWorkingDuration(Date.parse(row[field]), frozen);
            row.planning_cutoff_at = at;
            summary += '，' + taskResponseNotice(row);
          } else row.pri = priority;
        } else {
          if (row.status !== '已规划') throw new RequestError(409, '仅已规划且尚未开工的任务可以改期。');
          const start = futureStart(plannedStart);
          const due = plannedCompletion(start, row.planned_hours);
          if (!due || start === row.planned_start_at) throw new RequestError(400, '请选择不同的有效开始时间。');
          summary = `调整排期：开始 ${formatPlanningTime(row.planned_start_at)} → ${formatPlanningTime(start)}，交期 ${formatPlanningTime(row.planned_due_at)} → ${formatPlanningTime(due)}`;
          row.previous_delivery_ms = (row.previous_delivery_ms || 0) + (taskDeliveryOverdue(row) || 0);
          row.planned_start_at = start;
          row.planned_due_at = due;
          row.start_delayed_at = null;
        }
        row.updated_at = at;
        row.revision = (row.revision ?? 0) + 1;
        recordTaskOverdue(db, row);
        appendTaskHistory(db, user, id, summary + '，原因：' + note);
        if (row.assignee_id !== user.id) notifyUsers(db, [row.assignee_id], {
          category: 'task_notice', event: 'schedule_changed', title: '任务安排已调整：' + row.code,
          body: summary + '，原因：' + note, actor_name: displayName(db, user), target_type: 'task', target_id: id
        });
        return row;
      });
      return { task: publicTask(store.read(), user, task) };
    },

    previewTaskPlan(user, { taskId }) {
      const db = store.read();
      const task = planningTask(db, user, recordId(taskId));
      const at = Date.now();
      const minute = Math.floor(at / 60_000);
      const startToken = `${minute}.${planningSignature(user, task, minute).toString('hex')}`;
      return { startToken, startedAt: new Date(at).toISOString(), task: publicTask(db, user, task) };
    },

    startTask(user, { taskId, startToken, plannedHours, plannedStart, changes = {} }) {
      const id = recordId(taskId);
      const token = typeof startToken === 'string' && /^(\d{1,10})\.([a-f0-9]{64})$/.exec(startToken);
      if (!token) throw new RequestError(400, '规划凭证无效，请重新打开开始规划。');
      const [, minuteText, signature] = token;
      const minute = Number(minuteText);
      const patch = cleanFields('tasks', changes);
      checkTaskSchedule(changes);
      checkTaskPeople(changes, false);
      if (Object.hasOwn(patch, 'pri')) throw new RequestError(400, '开始规划时优先级为只读。');
      if (Object.hasOwn(patch, 'device_type')) throw new RequestError(400, '任务派发后设备类型不可修改。');
      if (['status', 'hours', 'result', 'estimated_hours'].some(field => Object.hasOwn(patch, field))) {
        throw new RequestError(400, '开始任务时只填写计划投入工时。');
      }
      const { row } = store.update(db => {
        const task = planningTask(db, user, id);
        if (!timingSafeEqual(planningSignature(user, task, minute), Buffer.from(signature, 'hex'))) {
          throw new RequestError(409, '规划凭证已失效，请刷新并重新打开开始规划。');
        }
        if (!changeable(db, user, 'tasks', task, 'update', patch)) throw new RequestError(403, '你没有权限修改这些任务信息。');
        if (task.estimated_hours != null && plannedHours !== task.estimated_hours) {
          throw new RequestError(400, '该任务的计划投入工时已由派发人设定并锁定，如需调整请联系派发人修改。');
        }
        const startedAt = now();
        const scheduled = task.status === '已规划';
        if (scheduled && plannedHours !== task.planned_hours) throw new RequestError(409, '已确认的计划工时不可修改。');
        if (plannedStart != null && (task.status !== '待规划' || task.pri !== '低')) {
          throw new RequestError(409, '只有待规划的低优先级任务可提前排期。');
        }
        const start = plannedStart == null ? startedAt : futureStart(plannedStart);
        const due = scheduled ? task.planned_due_at : plannedCompletion(start, plannedHours);
        if (!due) throw new RequestError(400, '请填写有效的计划投入工时，至少为 1 分钟。');
        const isEarly = task.status === blockedTaskStatus;
        const before = { proj: task.proj, device_type: task.device_type, desc: task.desc };
        recordReminder(db, task, Date.parse(startedAt));
        if (plannedStart != null) {
          Object.assign(patch, { status: '已规划', planned_hours: plannedHours, planned_start_at: start,
            planned_due_at: due, original_planned_due_at: due, planning_confirmed_at: startedAt });
          const result = applyPatch(db, user, 'tasks', task, patch, recordTaskChange);
          const summary = `计划开始 ${formatPlanningTime(start)}，投入 ${plannedHours}h，计划完成 ${formatPlanningTime(due)}`;
          appendTaskHistory(db, user, id, ['接收并规划：' + summary, ...taskFieldDiffs(before, task, ['proj','desc'])].join('；'));
          const actor = displayName(db, user);
          notifyUsers(db, [task.creator_id ?? task.owner_id], {
            category: 'task_notice', event: 'scheduled', title: '任务已接收并排期：' + task.code,
            body: `${actor} 已接收任务「${task.code}」，${summary}。`, actor_name: actor, target_type: 'task', target_id: id
          });
          return result;
        }
        if (scheduled) {
          Object.assign(patch, { status: '开发中', started_at: startedAt,
            exception_applied_before_replan_ms: (db.taskExceptions?.[id]?.rows ?? [])
              .filter(item => item.phase === 'scheduled').reduce((sum, item) => sum + (item.applied_ms || 0), 0) });
        } else Object.assign(patch, isEarly
          ? {
              status: '开发中', started_at: startedAt, planned_hours: plannedHours,
              planned_due_at: null, original_planned_due_at: null, planning_confirmed_at: startedAt,
              first_assigned_at: startedAt, response_started_at: startedAt, response_due_at: null,
              early_started: true
            }
          : {
              status: '开发中', started_at: startedAt, planned_hours: plannedHours,
              planned_due_at: due, original_planned_due_at: due, planning_confirmed_at: startedAt
            });
        const result = applyPatch(db, user, 'tasks', task, patch, recordTaskChange);
        const diffs = taskFieldDiffs(before, result.row, ['proj', 'device_type', 'desc']);
        appendTaskHistory(db, user, result.row.id, [
          isEarly
            ? `提前开始任务（前置任务尚未完成，状态：等待前置 → 开发中，计划投入工时：${plannedHours}h，交期将在前置全部完成后起算）`
            : `开始任务（状态：${scheduled ? '已规划' : '待规划'} → 开发中，计划投入工时：${plannedHours}h）`,
          ...diffs
        ].join('；'));
        const dispatcherId = result.row.creator_id ?? result.row.owner_id;
        if (validId(dispatcherId) && dispatcherId !== user.id) {
          const actorName = displayName(db, user);
          notifyUsers(db, [dispatcherId], {
            category: 'task_notice',
            event: 'planned',
            title: isEarly ? `任务已提前开始：${result.row.code}` : `任务已开始：${result.row.code}`,
            body: isEarly
              ? `${actorName} 已提前开始任务「${result.row.code}」${result.row.proj ? `（${result.row.proj}）` : ''}，计划投入 ${plannedHours}h，计划完成时间将在前置任务全部完成后起算。`
              : `${actorName} 已开始任务「${result.row.code}」${result.row.proj ? `（${result.row.proj}）` : ''}，计划投入 ${plannedHours}h，计划完成时间 ${formatPlanningTime(due)}。`,
            actor_name: actorName,
            target_type: 'task',
            target_id: result.row.id
          });
        }
        return result;
      });
      return { task: publicTask(store.read(), user, row) };
    },

    completeTask(user, { taskId, expectedVersion, changes, files }) {
      const id = recordId(taskId);
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
        throw new RequestError(400, '请刷新任务后重试。');
      }
      const patch = cleanFields('tasks', changes);
      checkTaskSchedule(changes);
      checkTaskPeople(changes, false);
      if (!patch.result) throw new RequestError(400, '请填写完成结果。');
      if (Object.hasOwn(patch, 'pri')) throw new RequestError(400, '任务派发后优先级不可修改。');
      if (Object.hasOwn(patch, 'device_type')) throw new RequestError(400, '任务派发后设备类型不可修改。');
      if (Object.hasOwn(patch, 'status') || Object.hasOwn(patch, 'hours') || Object.hasOwn(patch, 'estimated_hours')) {
        throw new RequestError(400, '任务状态和用时由完成操作记录。');
      }

      const { row } = store.update(db => {
        const task = db.tasks.find(item => item.id === id);
        if (!task || !visibleTask(user, task)) throw new RequestError(404, '未找到此任务。');
        if (task.assignee_id !== user.id) {
          throw new RequestError(403, '只有当前任务负责人可以完成任务。');
        }
        if (!changeable(db, user, 'tasks', task, 'update', patch)) {
          throw new RequestError(403, '你没有权限完成此任务或修改这些任务信息。');
        }
        if (!ACTIVE_TASK_STATUSES.includes(task.status)) {
          throw new RequestError(409, '只有开发中或测试验证的任务可以完成，请刷新后查看。');
        }
        requireUnfrozenTask(db, task);
        if ((task.revision ?? 0) !== expectedVersion) throw new RequestError(409, '任务已变化，请重新打开更新任务后重试。');
        const prevStatus = task.status;
        const before = { proj: task.proj, device_type: task.device_type, pri: normalizeTaskPriority(task.pri), desc: task.desc };
        bindAttachments(db, user, task, 'delivery', files);
        const completedAt = now();
        const timings = taskTimings({
          ...task, ...taskTimingFields(db, task), status: '已完成', completed_at: completedAt
        });
        Object.assign(patch, { status: '已完成', completed_at: completedAt, completion_timings: timings });
        const result = applyPatch(db, user, 'tasks', task, patch, recordTaskChange);
        activateWorkflowSuccessors(db, result.row.workflow_batch_id, '系统');
        const deliveryLabel = timings.delivery_ms == null ? '' : `，交付总用时 ${formatWorkingDuration(timings.delivery_ms)}`;
        const diffs = taskFieldDiffs(before, { ...result.row, pri: normalizeTaskPriority(result.row.pri) }, ['proj', 'device_type', 'pri', 'desc']);
        const filePart = files?.length ? [`上传交付文件：${files.map(file => file.name).join('、')}`] : [];
        appendTaskHistory(db, user, result.row.id,
          [`完成任务（状态：${prevStatus} → 已完成${deliveryLabel}）`, ...diffs, ...filePart].join('；'));
        const operatorName = displayName(db, user);
        const closedExtensions = closePendingExtensions(db, result.row.id, {
          reason: '任务已完成，延期申请已自动关闭。',
          closedById: user.id,
          closedByName: operatorName
        });
        if (closedExtensions.length) {
          appendTaskHistory(db, user, result.row.id, `关闭 ${closedExtensions.length} 条待审核的延期申请。`);
          const applicants = [...new Set(closedExtensions
            .map(app => app.applicant_id)
            .filter(uid => validId(uid) && uid !== user.id))];
          if (applicants.length) {
            notifyUsers(db, applicants, {
              category: 'task_notice',
              event: 'extension_closed',
              title: `延期申请已自动关闭：${result.row.code}`,
              body: `${operatorName} 已完成任务「${result.row.code}」${result.row.proj ? `（${result.row.proj}）` : ''}，你提交的延期申请已自动关闭。`,
              actor_name: operatorName,
              target_type: 'task',
              target_id: result.row.id
            });
          }
        }
        const dispatcherId = result.row.creator_id ?? result.row.owner_id;
        const approverId = taskDemandApproverId(db, result.row);
        const recipients = [...new Set([dispatcherId, approverId].filter(uid => validId(uid) && uid !== user.id))];
        if (recipients.length) {
          const actorName = displayName(db, user);
          notifyUsers(db, recipients, {
            category: 'task_notice',
            event: 'completed',
            title: `任务已完成：${result.row.code}`,
            body: `${actorName} 已完成任务「${result.row.code}」${result.row.proj ? `（${result.row.proj}）` : ''}${deliveryLabel}，请及时查看验收。`,
            actor_name: actorName,
            target_type: 'task',
            target_id: result.row.id
          });
        }
        return result;
      });
      return { task: publicTask(store.read(), user, row) };
    },

    dispatchDemand(user, { demandId, dispatchKey, task, files, estimatedHours, workflow, batch }) {
      const id = recordId(demandId);
      if (typeof dispatchKey !== 'string' || !/^[a-f0-9-]{36}$/.test(dispatchKey)) throw new RequestError(400, '派发编号无效。');
      if (batch) {
        const { tasks } = store.update(db => dispatchTaskBatch(db, user, id, dispatchKey, batch));
        const db = store.read();
        const demand = db.demands.find(row => row.id === id);
        return {
          tasks: tasks.map(row => publicTask(db, user, row, demand)),
          demand: publicRecord(db, user, 'demands', demand)
        };
      }
      if (workflow) {
        const { tasks } = store.update(db => dispatchWorkflowBatch(db, user, id, dispatchKey, workflow));
        const db = store.read();
        const demand = db.demands.find(row => row.id === id);
        return {
          tasks: tasks.map(row => publicTask(db, user, row, demand)),
          demand: publicRecord(db, user, 'demands', demand)
        };
      }
      const patch = newTaskPatch(cleanFields('tasks', task));
      checkTaskPeople(task, true);
      if (!patch.assignee_id) throw new RequestError(400, '派发任务需要选择负责人。');
      patch.pri ??= DEFAULT_TASK_PRIORITY;
      if (!patch.device_type) throw new RequestError(400, '请填写设备类型。');
      if (estimatedHours != null && (!Number.isFinite(estimatedHours) || estimatedHours !== Number(estimatedHours.toFixed(2)) ||
          !plannedCompletion(now(), estimatedHours))) {
        throw new RequestError(400, '请填写有效的预计工时，最小 0.01 小时，最多两位小数。');
      }

      const { created, demand } = store.update(db => {
        const source = db.demands.find(row => row.id === id);
        requireDemandDispatch(db, user, source);
        const kind = demandTaskKind(source, task);
        const existing = db.tasks.find(row => row.demand_id === id);
        if (existing) {
          if (existing.creator_id === user.id && existing.dispatch_key === dispatchKey) return { created: existing, demand: source };
          throw new RequestError(409, '这条需求已经派发。');
        }
        const row = createDispatchedTask(db, user, source, dispatchKey, kind, patch, files, estimatedHours);
        return { created: row, demand: source };
      });
      const db = store.read();
      return { task: publicTask(db, user, created, demand), demand: publicRecord(db, user, 'demands', demand) };
    },

    transferTask(user, { taskId, assignee_id: assigneeId, expectedVersion }) {
      if (!canManageTasks(user)) throw new RequestError(403, '无任务管理权限，无法转交任务。');
      const id = recordId(taskId);
      if (!validId(assigneeId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
        throw new RequestError(400, '请选择接手人并刷新任务后重试。');
      }
      const { row } = store.update(db => {
        const task = db.tasks.find(item => item.id === id);
        if (!task || !visibleTask(user, task)) throw new RequestError(404, '未找到此任务。');
        if ((task.revision ?? 0) !== expectedVersion) throw new RequestError(409, '任务已变化，请刷新后重新转交。');
        if (isClosedTask(task)) throw new RequestError(409, '已完成或已终止的任务不能转交。');
        if (task.assignee_id === assigneeId) throw new RequestError(400, '请选择其他成员接手任务。');
        const prevAssigneeId = task.assignee_id ?? null;
        const prevOwner = taskOwnerName(db, task) || '未分配';
        recordReminder(db, task, Date.now());
        let transferNote = '';
        const transfer = { from_id: prevAssigneeId, to_id: assigneeId, at: now() };
        if (task.status === '待规划' && task.pri === '低') {
          const freeze = activeTaskException(db, task.id);
          const elapsed = (task.previous_planning_ms || 0) + (planningOverdueMs({ ...task, exception_active: freeze }) || 0);
          transfer.planning_overdue_ms = elapsed;
          if (elapsed) transferNote = '，原负责人排期逾期 ' + formatWorkingDuration(elapsed);
          resetScheduleWindow(task, transfer.at);
          task.previous_planning_ms = 0;
          task.planning_cutoff_at = null;
        }
        task.transfer_history ??= [];
        task.transfer_history.push(transfer);
        if (Array.isArray(task.helper_ids) && task.helper_ids.includes(assigneeId)) {
          task.helper_ids = task.helper_ids.filter(uid => uid !== assigneeId);
        }
        const result = applyPatch(db, user, 'tasks', task, { assignee_id: assigneeId }, recordTaskChange);
        const nextOwner = taskOwnerName(db, result.row) || '未分配';
        appendTaskHistory(db, user, result.row.id, `转交负责人：${prevOwner} → ${nextOwner}${transferNote}`);
        const actorName = displayName(db, user);
        if (validId(assigneeId) && assigneeId !== user.id) {
          const statusHint = result.row.status === '待规划'
            ? taskResponseNotice(result.row)
            : result.row.status === '已规划' ? `沿用已确认排期，计划开始 ${formatPlanningTime(result.row.planned_start_at)}，交期 ${formatPlanningTime(result.row.planned_due_at)}。`
            : result.row.status === blockedTaskStatus
              ? '该任务目前正在等待前置任务完成，前置完成后将自动激活。'
              : '';
          notifyUsers(db, [assigneeId], {
            category: 'task_notice',
            event: 'transferred_in',
            title: `收到转交任务：${result.row.code}`,
            body: `${actorName} 将任务「${result.row.code}」${result.row.proj ? `（${result.row.proj}）` : ''}从 ${prevOwner} 转交给你负责。${statusHint}`,
            actor_name: actorName,
            target_type: 'task',
            target_id: result.row.id
          });
        }
        if (validId(prevAssigneeId) && prevAssigneeId !== user.id && prevAssigneeId !== assigneeId) {
          notifyUsers(db, [prevAssigneeId], {
            category: 'task_notice',
            event: 'transferred_out',
            title: `任务已转出：${result.row.code}`,
            body: `${actorName} 已将任务「${result.row.code}」${result.row.proj ? `（${result.row.proj}）` : ''}转交给 ${nextOwner} 负责。`,
            actor_name: actorName,
            target_type: 'task',
            target_id: result.row.id
          });
        }
        const approverId = taskDemandApproverId(db, result.row);
        if (validId(approverId) && approverId !== user.id && approverId !== assigneeId && approverId !== prevAssigneeId) {
          notifyUsers(db, [approverId], {
            category: 'task_notice',
            event: 'transferred_notice',
            title: `任务已转交：${result.row.code}`,
            body: `${actorName} 将任务「${result.row.code}」${result.row.proj ? `（${result.row.proj}）` : ''}负责人由 ${prevOwner} 转交给 ${nextOwner}。`,
            actor_name: actorName,
            target_type: 'task',
            target_id: result.row.id
          });
        }
        return result;
      });
      return { task: publicTask(store.read(), user, row) };
    },

    demandChoices() {
      const db = store.read();
      return { options: db.demandOptions, people: activePeople(db), admins: activeAdmins(db) };
    },

    memberDemandChoices(user) {
      const db = store.read();
      const primaryId = db.users.find(isPrimaryAdmin)?.id;
      const people = activePeople(db);
      const activeNpis = new Map(people.map(person => [person.id, person]));
      return {
        projects: (db.projects ?? []).map(({ id, name, project_type, stage, npi_manager_id }) => ({
          id, name, project_type, stage: stage || defaultProjectStage,
          npi_id: activeNpis.get(npi_manager_id)?.id ?? null,
          npi_name: activeNpis.get(npi_manager_id)?.name ?? null
        })),
        dispatchers: activeAdmins(db).filter(item => !item.is_primary_admin)
          .map(({ id, name, emp_no }) => ({ id, name, emp_no })),
        people: people.filter(item => item.id !== primaryId),
        ...(canCreateProjectDemands(user) ? { projectAssignees: people } : {}),
        proposers: db.demandOptions.proposer
      };
    },

    myDemands(user) {
      const db = store.read();
      const links = readIndex(db).tasksByDemand;
      return {
        data: db.demands.filter(row => demandCreatorId(row) === user.id || isMemberProjectDispatcher(db, user, row))
          .map(row => publicDemand(db, user, row, links.get(row.id) ?? []))
      };
    },

    createProjectDemand(user, input = {}) {
      if (!canCreateProjectDemands(user)) throw new RequestError(403, '无新建项目需求权限。');
      const { dispatchKey, files } = input;
      if (typeof dispatchKey !== 'string' || !/^[a-f0-9-]{36}$/.test(dispatchKey)) {
        throw new RequestError(400, '派发编号无效。');
      }
      const { demand, task } = store.update(db => {
        const existing = db.demands.find(row =>
          isDirectProjectDemand(row) && demandCreatorId(row) === user.id && row.dispatch_key === dispatchKey);
        if (existing) {
          return { demand: existing, task: db.tasks.find(row => row.demand_id === existing.id) };
        }
        const project = validId(input.project_id) && db.projects?.find(row => row.id === input.project_id);
        if (!project) throw new RequestError(409, '请选择现有项目。');
        const assigneeId = input.assignee_id ?? project.npi_manager_id;
        if (!validId(assigneeId)) throw new RequestError(409, '请选择在职的任务负责人。');
        const proposer = optionalText(input.proposer, fields.demands.proposer);
        if (!proposer) throw new RequestError(400, '请填写需求提出方。');
        const details = { ...demandDescriptionFields(input), proj: project.name, proposer };
        const { row: demand } = insertRecord(db, user, 'demands', details, recordTaskChange, {
          project_id: project.id, project_type: project.project_type || DEFAULT_PROJECT_TYPE,
          is_project_demand: true, submission_kind: 'direct_project', approval_status: 'approved',
          dispatcher_id: user.id, dispatch_key: dispatchKey
        });
        const task = createDispatchedTask(db, user, demand, dispatchKey, 'P', {
          assignee_id: assigneeId, device_type: project.device_type ?? null, pri: '低'
        }, files);
        return { demand, task };
      });
      const db = store.read();
      return { demand: publicRecord(db, user, 'demands', demand), task: task ? publicTask(db, user, task, demand) : null };
    },

    submitMemberDemand(user, input) {
      const row = store.update(db => {
        const { descr, proj, proposer, ...details } = memberDemandFields(db, user, input, { useProjectNpi: true });
        const { row } = insertRecord(db, user, 'demands', { descr, proj, proposer }, recordTaskChange, {
          ...details, project_npi_dispatch: true, approval_status: 'approved'
        });
        bindAttachments(db, user, row, 'requirement', input.files, { targetKey: 'demand_id' });
        const applicantName = displayName(db, user);
        notifyUsers(db, [row.dispatcher_id], {
          category: 'demand_approval', event: 'delegated',
          title: `收到待派发项目需求：${row.code}`,
          body: `${applicantName} 提交了「${row.proj}」的项目需求，请在需求中心的「待我派发」中处理。`,
          actor_name: applicantName, target_type: 'demand', target_id: row.id
        });
        return row;
      });
      return { demand: publicRecord(store.read(), user, 'demands', row) };
    },

    reviewDemand(user, { demandId, decision, reason }) {
      const id = recordId(demandId);
      if (!['approve', 'reject'].includes(decision)) throw new RequestError(400, '审核操作无效。');
      const rejectReason = decision === 'reject' ? optionalText(reason, 500) : null;
      const row = store.update(db => {
        if (!canApproveWorkflows(user)) throw new RequestError(403, '无审核权限。');
        const demand = db.demands.find(item => item.id === id);
        if (!demand) throw new RequestError(404, '未找到此需求。');
        if (demandApprovalStatus(demand) !== 'pending') throw new RequestError(409, '该需求已审核，无需重复操作。');
        if (isMemberDemand(demand) && decision === 'reject' && !rejectReason) {
          throw new RequestError(400, '请填写驳回原因，方便提交人修改后重提。');
        }
        applyDemandReview(db, user, demand, decision, rejectReason);
        return demand;
      });
      return { demand: publicRecord(store.read(), user, 'demands', row) };
    },

    approveDemands(user, { demandIds }) {
      if (!canApproveWorkflows(user)) throw new RequestError(403, '无审核权限。');
      if (!Array.isArray(demandIds) || !demandIds.length || !demandIds.every(validId)) {
        throw new RequestError(400, '请选择要审核的需求。');
      }
      const ids = new Set(demandIds);
      return store.update(db => {
        let approvedCount = 0;
        for (const demand of db.demands) {
          if (!ids.has(demand.id) || demandApprovalStatus(demand) !== 'pending' ||
              isMemberProjectDemand(demand) || isDirectProjectDemand(demand)) continue;
          applyDemandReview(db, user, demand, 'approve');
          approvedCount++;
        }
        return { approvedCount, skippedCount: ids.size - approvedCount };
      });
    },

    resubmitDemand(user, input) {
      const id = recordId(input.demandId);
      const row = store.update(db => {
        const demand = db.demands.find(item => item.id === id);
        if (!demand || (isMemberDemand(demand) && demandCreatorId(demand) !== user.id)) {
          throw new RequestError(404, '未找到此需求。');
        }
        if (demandApprovalStatus(demand) !== 'rejected') throw new RequestError(409, '只有已驳回的需求可以修改重提。');
        if (!canResubmitDemand(user, demand)) throw new RequestError(403, '仅需求提交人或审核人可以修改重提。');
        const memberSubmission = isMemberDemand(demand);
        const autoApprove = !memberSubmission && canAutoApprove(user);
        let patch;
        if (memberSubmission) {
          patch = memberDemandFields(db, user, input);
          bindAttachments(db, user, demand, 'requirement', input.files, { targetKey: 'demand_id' });
        } else {
          const { proj, proposer, descr, dispatcher_id: dispatcherInput } = input;
          patch = cleanFields('demands', { proj, proposer, descr });
          if (!patch.proj) throw new RequestError(400, '请填写项目。');
          if (!patch.proposer) throw new RequestError(400, '请选择需求提出方。');
          if (!patch.descr) throw new RequestError(400, '请填写需求说明。');
          if (!db.demandOptions.proposer.includes(patch.proposer)) db.demandOptions.proposer.push(patch.proposer);
          patch.dispatcher_id = demandCreatorId(demand) ?? user.id;
          if ((autoApprove || canApproveWorkflows(user)) && dispatcherInput != null) {
            const candidate = activeAdmins(db).find(adminUser => adminUser.id === dispatcherInput);
            if (!candidate) throw new RequestError(409, '所选委托派发人无需求管理权限，请重新选择。');
            patch.dispatcher_id = candidate.id;
          }
        }
        const timestamp = now();
        Object.assign(demand, patch, {
          approval_status: autoApprove ? 'approved' : 'pending',
          approved_by_id: null,
          approved_by_name: null,
          approved_at: null,
          reject_reason: null,
          updated_at: timestamp
        });
        const actorName = displayName(db, user);
        if (demand.approval_status === 'pending') {
          notifyUsers(db, demandApproverIds(db), {
            category: 'demand_approval',
            event: 'submitted',
            title: `重新提交需求审核：${demand.code}`,
            body: `${actorName} 修改并重新提交了「${demand.proj}」的需求申请（提出方：${demand.proposer}），请到「审核事项」处理。`,
            actor_name: actorName,
            target_type: 'demand',
            target_id: demand.id
          });
        } else if (validId(demand.dispatcher_id) && demand.dispatcher_id !== user.id) {
          notifyUsers(db, [demand.dispatcher_id], {
            category: 'demand_approval',
            event: 'delegated',
            title: `收到委托待派发需求：${demand.code}`,
            body: `${actorName} 重新提交了「${demand.proj}」的需求「${demand.code}」并委托你进行派发。`,
            actor_name: actorName,
            target_type: 'demand',
            target_id: demand.id
          });
        }
        return demand;
      });
      return { demand: publicRecord(store.read(), user, 'demands', row) };
    },

    projectCatalog: () => projectCatalog(store.read()),

    projectExportData(user) {
      if (!isPrimaryAdmin(user)) throw new RequestError(403, '仅超级管理员可以导出项目台账模板。');
      const db = store.read();
      const catalog = projectCatalog(db);
      const stagesByType = {};
      for (const type of PROJECT_TYPES) {
        stagesByType[type] = type === 'CKD' ? projectTemplateStages('CKD') : projectStageOptions(db, null);
      }
      return {
        projects: catalog.projects,
        deviceTypes: catalog.deviceTypes ?? [],
        projectManagers: catalog.projectManagers ?? [],
        people: catalog.people ?? [],
        stagesByType
      };
    },

    previewProjectImport(user, { rows = [], parseErrors = [] } = {}) {
      if (!isPrimaryAdmin(user)) throw new RequestError(403, '仅超级管理员可以批量同步项目。');
      const db = store.read();
      return evaluateProjectImport(db, rows, parseErrors);
    },

    applyProjectImport(user, { rows = [], parseErrors = [] } = {}) {
      if (!isPrimaryAdmin(user)) throw new RequestError(403, '仅超级管理员可以批量同步项目。');
      return store.update(db => {
        const plan = evaluateProjectImport(db, rows, parseErrors);
        if (plan.errors.length) {
          const shown = plan.errors.slice(0, 12).map(item => item.message);
          if (plan.errors.length > 12) shown.push(`另有 ${plan.errors.length - 12} 处问题。`);
          throw new RequestError(422, ['同步未执行，请先修正以下问题：', ...shown].join('\n'));
        }
        const timestamp = now();
        for (const item of plan.creates) {
          const project = {
            id: db.seq.project++,
            name: item.name,
            stage: item.stage,
            description: item.description,
            device_type: item.device_type,
            project_type: item.project_type,
            project_manager: item.project_manager,
            npi_manager_id: item.npi_manager_id
          };
          db.projects.push(project);
          initializeProjectRequirements(db, project.id, project.project_type);
        }
        for (const item of plan.updates) {
          const project = db.projects.find(p => p.id === item.id);
          if (!project) continue;
          const oldName = project.name;
          project.name = item.name;
          project.stage = item.stage;
          project.device_type = item.device_type;
          project.project_manager = item.project_manager;
          project.npi_manager_id = item.npi_manager_id;
          project.description = item.description;
          if (oldName !== item.name) {
            for (const file of db.attachments) {
              if (file.kind === 'project' && file.project_id === project.id) file.project_name = item.name;
            }
            for (const task of db.tasks) {
              if (task.project_id === project.id) {
                task.proj = item.name;
                task.revision = (task.revision ?? 0) + 1;
                task.updated_at = timestamp;
              }
            }
            for (const demand of db.demands) {
              if (demand.project_id === project.id || demand.source_project_id === project.id) {
                demand.proj = item.name;
                if (demand.source_project === oldName) demand.source_project = item.name;
                demand.updated_at = timestamp;
              }
            }
          }
        }
        syncDemandOptionProjects(db);
        return {
          created: plan.creates.length,
          updated: plan.updates.length,
          unchanged: plan.summary.unchanged,
          ...projectCatalog(db)
        };
      });
    },

    listMyProjectApplications(user, id) {
      const db = store.read();
      const selectedId = id == null ? null : recordId(id);
      const projectIds = new Set((db.projects ?? []).map(project => project.id));
      const applications = (db.projectApplications ?? [])
        .filter(app => app.applicant_id === user.id && (app.kind ?? 'create') === 'create' &&
          (selectedId == null || app.id === selectedId))
        .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '') || b.id - a.id)
        .map(app => ({
          ...publicProjectApplication(db, app),
          created_project_id: projectIds.has(app.created_project_id) ? app.created_project_id : null
        }));
      return { applications };
    },

    projectDetail(query) {
      const db = store.read();
      const index = readIndex(db);
      const project = findProject(db, query, index);
      if (!project) throw new RequestError(404, '未找到此项目。');
      return {
        project: projectSummary(db, project, index),
        stages: projectStageOptions(db, project),
        deviceTypes: db.demandOptions.device_type,
        projectTypes: PROJECT_TYPES,
        projectManagers: db.demandOptions.project_manager ?? [],
        people: activePeople(db),
        attachments: projectAttachments(db, project),
        requirements: enrichedProjectRequirements(db, project, index)
      };
    },

    changeProjectRequirement: input => store.update(db => {
      const project = findProject(db, input);
      if (!project) throw new RequestError(404, '未找到此项目。');
      changeProjectRequirement(db, { ...input, projectKey: project.id });
      return { requirements: enrichedProjectRequirements(db, project) };
    }),

    pushProjectRequirement(user, { projectId, id, name, stage, code }) {
      if (typeof stage !== 'string' || !stage || typeof code !== 'string' || !code) {
        throw new RequestError(400, '推送参数无效。');
      }
      const current = store.read();
      const currentProject = findProject(current, { projectId, id, name });
      if (!currentProject) throw new RequestError(404, '未找到此项目。');
      const existingRow = current.projectRequirements?.[String(currentProject.id)]?.[stage]?.rows?.find(item => item.code === code);
      if (!existingRow) throw new RequestError(404, '未找到这条阶段需求，请刷新后重试。');
      if (projectDemandAlreadyPushed(current, currentProject, existingRow)) {
        return { alreadyPushed: true, requirements: enrichedProjectRequirements(current, currentProject) };
      }
      const result = store.update(db => {
        const project = findProject(db, { projectId: currentProject.id });
        if (!project) throw new RequestError(404, '未找到此项目。');
        const row = db.projectRequirements?.[String(project.id)]?.[stage]?.rows?.find(item => item.code === code);
        if (!row) throw new RequestError(404, '未找到这条阶段需求，请刷新后重试。');
        if (projectDemandAlreadyPushed(db, project, row)) {
          return { alreadyPushed: true, pendingApproval: false, demand: null, task: null, application: null, requirements: enrichedProjectRequirements(db, project) };
        }
        db.projectApplications ??= [];
        const hasPending = db.projectApplications.some(item =>
          item.kind === 'push_requirement' && item.project_id === project.id &&
          item.stage === stage && item.requirement_code === row.code && item.status === 'pending');
        const autoApprove = canAutoApprove(user);
        if (hasPending) {
          throw new RequestError(409, canApproveWorkflows(user)
            ? '该条阶段需求已有待审核的推送申请，请先到「审核事项」处理。'
            : '该条阶段需求已有待审核的推送申请，请等待审核完成后再操作。');
        }
        if (!autoApprove) {
          db.seq.projectApplication ??= 1;
          const timestamp = now();
          const applicantName = displayName(db, user);
          const reqSummary = [row.step_name, row.description, row.deliverable].filter(Boolean).join(' · ') || row.code;
          const app = {
            id: db.seq.projectApplication++,
            kind: 'push_requirement',
            project_id: project.id,
            stage,
            requirement_code: row.code,
            requirement_summary: reqSummary,
            name: project.name,
            device_type: project.device_type ?? null,
            project_type: project.project_type || DEFAULT_PROJECT_TYPE,
            project_manager: project.project_manager ?? null,
            npi_manager_id: validId(project.npi_manager_id) ? project.npi_manager_id : null,
            initiation_files: {},
            initiation_requirements: [],
            applicant_id: user.id,
            applicant_name: applicantName,
            status: 'pending',
            reviewed_by_id: null,
            reviewed_by_name: null,
            reviewed_at: null,
            reject_reason: null,
            created_project_id: null,
            created_at: timestamp,
            updated_at: timestamp
          };
          db.projectApplications.unshift(app);
          notifyUsers(db, demandApproverIds(db), {
            category: 'project_approval',
            event: 'push_submitted',
            title: `新的阶段需求推送申请：${project.name}`,
            body: `${applicantName} 申请推送「${project.name} · ${stage}」的阶段需求「${row.code}」（${reqSummary}），请到「审核事项」处理。`,
            actor_name: applicantName,
            target_type: 'project_application',
            target_id: app.id
          });
          return { alreadyPushed: false, pendingApproval: true, demand: null, task: null, application: publicProjectApplication(db, app), requirements: enrichedProjectRequirements(db, project) };
        }
        const entry = pushSingleProjectRequirement(db, project, row, projectNotifications);
        return { alreadyPushed: false, pendingApproval: false, demand: entry?.demand ?? null, task: entry?.task ?? null, application: null, requirements: enrichedProjectRequirements(db, project) };
      });
      const db = store.read();
      return {
        alreadyPushed: result.alreadyPushed,
        pendingApproval: result.pendingApproval,
        application: result.application,
        demand: result.demand ? publicRecord(db, user, 'demands', result.demand) : null,
        task: result.task ? publicTask(db, user, result.task, result.demand) : null,
        requirements: result.requirements
      };
    },

    pushProjectStageRequirements(user, { projectId, id, name, stage }) {
      if (typeof stage !== 'string' || !stage) {
        throw new RequestError(400, '推送参数无效。');
      }
      const result = store.update(db => {
        if (!canAutoApprove(user)) {
          throw new RequestError(403, '仅超级管理员或已授权自动审核的成员可以一键推送阶段需求。');
        }
        const project = findProject(db, { projectId, id, name });
        if (!project) throw new RequestError(404, '未找到此项目。');
        const created = syncProjectStageDemands(db, project, stage, projectNotifications);
        return { created, requirements: enrichedProjectRequirements(db, project) };
      });
      const db = store.read();
      return {
        pushedCount: result.created.length,
        demands: result.created.map(({ demand }) => publicRecord(db, user, 'demands', demand)),
        tasks: result.created.filter(({ task }) => task).map(({ demand, task }) => publicTask(db, user, task, demand)),
        requirements: result.requirements
      };
    },

    pushProjectPendingRequirements(user, { projectId, id, name }) {
      const result = store.update(db => {
        if (!canAutoApprove(user)) {
          throw new RequestError(403, '仅超级管理员或已授权自动审核的成员可以一键推送未部署任务。');
        }
        const project = findProject(db, { projectId, id, name });
        if (!project) throw new RequestError(404, '未找到此项目。');
        const stages = projectStageOptions(db, project);
        const current = project.stage || stages[0];
        const currentIdx = Math.max(0, stages.indexOf(current));
        const silentNotifications = { recordTaskChange, notifyUsers: () => {} };
        const created = [];
        const touchedStages = [];
        for (let i = 0; i <= currentIdx && i < stages.length; i++) {
          const st = stages[i];
          const entries = syncProjectStageDemands(db, project, st, silentNotifications);
          if (entries.length) {
            touchedStages.push(st);
            created.push(...entries);
          }
        }
        if (created.length && validId(project.npi_manager_id) && project.npi_manager_id !== user.id) {
          const activeNpi = db.profiles.some(p => p.owner_id === project.npi_manager_id && p.status !== '已离职');
          if (activeNpi) {
            const actorName = displayName(db, user);
            const stageLabel = touchedStages.length > 1
              ? `${touchedStages[0]}～${touchedStages.at(-1)}`
              : touchedStages[0];
            notifyUsers(db, [project.npi_manager_id], {
              category: 'task_notice',
              event: 'assigned',
              title: `收到项目未部署任务：${project.name}（共 ${created.length} 项）`,
              body: `${actorName} 已将项目「${project.name}」${stageLabel} 阶段共 ${created.length} 项未部署任务推送给你（低优先级，请按需安排）。`,
              actor_name: actorName,
              target_type: 'task',
              target_id: created[0].task?.id ?? null
            });
          }
        }
        return {
          created,
          project: projectSummary(db, project),
          requirements: enrichedProjectRequirements(db, project)
        };
      });
      const db = store.read();
      return {
        pushedCount: result.created.length,
        project: result.project,
        demands: result.created.map(({ demand }) => publicRecord(db, user, 'demands', demand)),
        tasks: result.created.filter(({ task }) => task).map(({ demand, task }) => publicTask(db, user, task, demand)),
        requirements: result.requirements
      };
    },

    projectRequirementTemplate: () => ({
      templates: allProjectTemplateRows(store.read()),
      projectTypes: PROJECT_TYPES
    }),

    changeProjectTemplateRequirement: input => store.update(db => changeProjectTemplateRequirement(db, input)),

    changeProject(user, {
      action, projectId, id, name, stage, newName, description, device_type: deviceType, project_type: projectType,
      project_manager: manager, npi_manager_id: npiId, initiation_files: initiationFiles, initiation_requirements: initiationRequirements = []
    } = {}) {
      if (!['create', 'update', 'rename', 'remove'].includes(action)) throw new RequestError(400, '项目操作无效。');
      if (action === 'remove') {
        if (!canDeleteProjects(user)) throw new RequestError(403, '无删除项目权限。');
      } else if (!canManageProjects(user)) {
        throw new RequestError(403, '无项目管理权限。');
      }
      if (action === 'create') {
        name = optionalText(name);
        deviceType = optionalText(deviceType);
        projectType = optionalText(projectType) || DEFAULT_PROJECT_TYPE;
        manager = optionalText(manager);
        if (!name) throw new RequestError(400, '请填写项目名称。');
        if (!deviceType) throw new RequestError(400, '请填写或选择设备类型。');
        if (!PROJECT_TYPES.includes(projectType)) throw new RequestError(400, '请选择有效的项目类型。');
        if (!manager) throw new RequestError(400, '请选择项目经理。');
        if (!validId(npiId)) throw new RequestError(400, '请选择 NPI。');
        if (initiationFiles !== undefined && (!initiationFiles || typeof initiationFiles !== 'object' || Array.isArray(initiationFiles))) {
          throw new RequestError(400, '立项文件参数无效。');
        }
        if (!Array.isArray(initiationRequirements) || (projectType === 'SKD' && initiationRequirements.length)) {
          throw new RequestError(400, '新增立项需求参数无效。');
        }
      }
      let nextName;
      if (action === 'rename') {
        nextName = optionalText(newName, 100);
        if (!nextName) throw new RequestError(400, '请填写新的项目名称。');
      }
      if (action === 'update') {
        if (stage !== undefined) {
          if (stage !== null && typeof stage !== 'string') throw new RequestError(400, '请选择项目阶段。');
        }
        if (description !== undefined) description = optionalText(description, 10000);
        if (deviceType !== undefined) deviceType = optionalText(deviceType);
        if (projectType !== undefined) {
          projectType = optionalText(projectType) || DEFAULT_PROJECT_TYPE;
          if (!PROJECT_TYPES.includes(projectType)) throw new RequestError(400, '请选择有效的项目类型。');
        }
        if (manager !== undefined) manager = optionalText(manager);
        if (npiId !== undefined && npiId !== null && !validId(npiId)) throw new RequestError(400, 'NPI 人员编号无效。');
      }
      let removedAttachments = false;
      const result = store.update(db => {
        db.projects ??= [];
        db.seq.project ??= 1;
        if (action === 'create') {
          const tuple = projectTupleKey(name, projectType);
          if (db.projects.some(item => projectTupleKey(item.name, item.project_type) === tuple) ||
              (db.projectApplications ?? []).some(item => item.status === 'pending' && (item.kind ?? 'create') === 'create' && projectTupleKey(item.name, item.project_type) === tuple)) {
            throw new RequestError(409, '相同项目名称和项目类型的项目或待审核申请已存在。');
          }
          if (!(db.demandOptions.project_manager ?? []).includes(manager)) {
            throw new RequestError(409, '项目经理已不可选，请刷新后重试。');
          }
          taskMember(db, npiId, 'NPI');
          const firstStage = projectTemplateStages(projectType)[0];
          if (!canAutoApprove(user)) {
            db.projectApplications ??= [];
            db.seq.projectApplication ??= 1;
            const appId = db.seq.projectApplication++;
            const cleanedReqs = [];
            for (const item of initiationRequirements) {
              if (!item || typeof item !== 'object' || Array.isArray(item) ||
                  (item.files !== undefined && !Array.isArray(item.files))) {
                throw new RequestError(400, '新增立项需求或交付文件参数无效。');
              }
              const { description: reqDesc, deliverable, planned_hours, step_name, files = [] } = item;
              if (files.length) bindAttachments(db, user, { id: appId }, 'delivery', files, { targetKey: 'project_application_id' });
              cleanedReqs.push({ description: reqDesc ?? '', deliverable: deliverable ?? '', planned_hours: planned_hours ?? null, step_name: step_name ?? '', files });
            }
            const boundInitFiles = {};
            for (const [code, files] of Object.entries(initiationFiles ?? {})) {
              if (!Array.isArray(files) || !files.length) continue;
              bindAttachments(db, user, { id: appId }, 'delivery', files, { targetKey: 'project_application_id' });
              boundInitFiles[code] = files;
            }
            const timestamp = now();
            const applicantName = displayName(db, user);
            const app = {
              id: appId,
              name,
              device_type: deviceType,
              project_type: projectType,
              project_manager: manager,
              npi_manager_id: npiId,
              initiation_files: boundInitFiles,
              initiation_requirements: cleanedReqs,
              applicant_id: user.id,
              applicant_name: applicantName,
              status: 'pending',
              reviewed_by_id: null,
              reviewed_by_name: null,
              reviewed_at: null,
              reject_reason: null,
              created_project_id: null,
              created_at: timestamp,
              updated_at: timestamp
            };
            db.projectApplications.unshift(app);
            notifyUsers(db, demandApproverIds(db), {
              category: 'project_approval',
              event: 'submitted',
              title: `新的项目创建申请：${name}`,
              body: `${applicantName} 申请新建${projectType}「${name}（${deviceType}）」，请到「审核事项」处理。`,
              actor_name: applicantName,
              target_type: 'project_application',
              target_id: app.id
            });
            return { ...projectCatalog(db), pendingApproval: true, application: publicProjectApplication(db, app) };
          }
          const project = {
            id: db.seq.project++,
            name,
            stage: firstStage,
            description: null,
            device_type: deviceType,
            project_type: projectType,
            project_manager: manager,
            npi_manager_id: npiId
          };
          db.projects.push(project);
          syncDemandOptionProjects(db);
          const lists = initializeProjectRequirements(db, project.id, project.project_type);
          const filesByCode = { ...initiationFiles };
          for (const item of initiationRequirements) {
            if (!item || typeof item !== 'object' || Array.isArray(item) ||
                (item.files !== undefined && !Array.isArray(item.files))) {
              throw new RequestError(400, '新增立项需求或交付文件参数无效。');
            }
            const { description, deliverable, planned_hours, step_name, files } = item;
            changeProjectRequirement(db, { projectKey: project.id, stage: firstStage, action: 'add',
              description, deliverable, planned_hours, step_name });
            filesByCode[lists[firstStage].rows.at(-1).code] = files;
          }
          syncProjectStageDemands(db, project, firstStage, projectNotifications, filesByCode, user);
        } else {
          const project = findProject(db, { projectId, id, name });
          if (!project) throw new RequestError(404, '未找到这个项目，请刷新后重试。');
          if (action === 'update') {
            const nextDevice = deviceType !== undefined ? deviceType : project.device_type;
            if (projectType !== undefined && projectType !== (project.project_type || DEFAULT_PROJECT_TYPE)) {
              throw new RequestError(400, '项目创建后项目类型不可修改。');
            }
            const nextType = project.project_type || DEFAULT_PROJECT_TYPE;
            const tuple = projectTupleKey(project.name, nextType);
            if (db.projects.some(item => item.id !== project.id && projectTupleKey(item.name, item.project_type) === tuple)) {
              throw new RequestError(409, '相同项目名称和项目类型的项目已存在。');
            }
            if (description !== undefined) project.description = description;
            if (deviceType !== undefined) project.device_type = deviceType;
            if (manager !== undefined) {
              if (manager !== null && manager !== project.project_manager && !(db.demandOptions.project_manager ?? []).includes(manager)) {
                throw new RequestError(409, '项目经理已不可选，请刷新后重试。');
              }
              project.project_manager = manager;
            }
            if (npiId !== undefined) {
              if (npiId === null) {
                project.npi_manager_id = null;
              } else {
                if (npiId !== project.npi_manager_id) taskMember(db, npiId, 'NPI');
                project.npi_manager_id = npiId;
              }
            }
            if (stage !== undefined) {
              const allowedStages = projectStageOptions(db, project);
              const nextStage = stage ?? allowedStages[0];
              if (!allowedStages.includes(nextStage)) {
                throw new RequestError(409, '项目阶段已不可选，请刷新后重试。');
              }
              const prevStage = project.stage || allowedStages[0];
              if (nextStage !== prevStage) {
                db.projectApplications ??= [];
                const hasPendingAdvance = db.projectApplications.some(item =>
                  item.kind === 'advance' && item.project_id === project.id && item.status === 'pending');
                if (canAutoApprove(user)) {
                  if (hasPendingAdvance) {
                    throw new RequestError(409, '该项目已有待审核的推进申请，请先到「审核事项」处理。');
                  }
                  project.stage = nextStage;
                  syncProjectStageDemands(db, project, nextStage, projectNotifications);
                } else {
                  if (hasPendingAdvance) {
                    throw new RequestError(409, '该项目已有待审核的推进申请，请等待审核完成后再操作。');
                  }
                  db.seq.projectApplication ??= 1;
                  const timestamp = now();
                  const applicantName = displayName(db, user);
                  const app = {
                    id: db.seq.projectApplication++,
                    kind: 'advance',
                    project_id: project.id,
                    from_stage: prevStage,
                    to_stage: nextStage,
                    name: project.name,
                    device_type: project.device_type ?? null,
                    project_type: project.project_type || DEFAULT_PROJECT_TYPE,
                    project_manager: project.project_manager ?? null,
                    npi_manager_id: validId(project.npi_manager_id) ? project.npi_manager_id : null,
                    initiation_files: {},
                    initiation_requirements: [],
                    applicant_id: user.id,
                    applicant_name: applicantName,
                    status: 'pending',
                    reviewed_by_id: null,
                    reviewed_by_name: null,
                    reviewed_at: null,
                    reject_reason: null,
                    created_project_id: null,
                    created_at: timestamp,
                    updated_at: timestamp
                  };
                  db.projectApplications.unshift(app);
                  notifyUsers(db, demandApproverIds(db), {
                    category: 'project_approval',
                    event: 'advance_submitted',
                    title: `新的项目推进申请：${project.name}`,
                    body: `${applicantName} 申请将${app.project_type}「${project.name}${project.device_type ? `（${project.device_type}）` : ''}」从「${prevStage}」推进至「${nextStage}」，请到「审核事项」处理。`,
                    actor_name: applicantName,
                    target_type: 'project_application',
                    target_id: app.id
                  });
                  return { pendingApproval: true, application: publicProjectApplication(db, app), ...projectCatalog(db) };
                }
              }
            }
          } else if (action === 'rename') {
            if (!isPrimaryAdmin(user)) throw new RequestError(403, '仅超级管理员可以重命名项目。');
            if (nextName !== project.name) {
              const tuple = projectTupleKey(nextName, project.project_type);
              if (db.projects.some(item => item.id !== project.id && projectTupleKey(item.name, item.project_type) === tuple)) {
                throw new RequestError(409, '相同项目名称和项目类型的项目已存在。');
              }
              const oldName = project.name;
              project.name = nextName;
              syncDemandOptionProjects(db);
              for (const file of db.attachments) {
                if (file.kind === 'project' && file.project_id === project.id) file.project_name = nextName;
              }
              const timestamp = now();
              for (const task of db.tasks) {
                if (task.project_id === project.id) {
                  task.proj = nextName;
                  task.revision = (task.revision ?? 0) + 1;
                  task.updated_at = timestamp;
                }
              }
              for (const demand of db.demands) {
                if (demand.project_id === project.id || demand.source_project_id === project.id) {
                  demand.proj = nextName;
                  if (demand.source_project === oldName) demand.source_project = nextName;
                  demand.updated_at = timestamp;
                }
              }
            }
          } else if (action === 'remove') {
            db.projects = db.projects.filter(item => item.id !== project.id);
            syncDemandOptionProjects(db);
            if (db.projectRequirements) delete db.projectRequirements[String(project.id)];
            for (const file of db.attachments) {
              if (file.kind === 'project' && file.project_id === project.id && file.state === 'bound') {
                file.state = 'deleting';
                removedAttachments = true;
              }
            }
          }
        }
        return projectCatalog(db);
      });
      if (removedAttachments) void cleanupAttachments?.();
      return result;
    },

    listProjectApplications(user, id) {
      const db = store.read();
      if (!canApproveWorkflows(user)) throw new RequestError(403, '无审核权限。');
      const selectedId = id == null ? null : recordId(id);
      const applications = (db.projectApplications ?? []).filter(app => selectedId == null || app.id === selectedId)
        .map(app => publicProjectApplication(db, app))
        .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '') || b.id - a.id);
      return { applications };
    },

    reviewProjectApplication(user, { applicationId, decision, reason }) {
      const id = recordId(applicationId);
      if (!['approve', 'reject'].includes(decision)) throw new RequestError(400, '审核操作无效。');
      const rejectReason = decision === 'reject' ? optionalText(reason, 500) : null;
      let removedAttachments = false;
      const result = store.update(db => {
        if (!canApproveWorkflows(user)) throw new RequestError(403, '无审核权限。');
        const app = (db.projectApplications ?? []).find(item => item.id === id);
        if (!app) throw new RequestError(404, '未找到这条项目申请。');
        if (app.status !== 'pending') throw new RequestError(409, '这条项目申请已审核，无需重复操作。');
        const timestamp = now();
        const reviewerName = displayName(db, user);
        const isAdvance = app.kind === 'advance';
        const isPushRequirement = app.kind === 'push_requirement';
        let createdProject = null;
        if (isPushRequirement) {
          if (decision === 'approve') {
            const project = (db.projects ?? []).find(item => item.id === app.project_id);
            if (!project) throw new RequestError(409, '关联项目已不存在，无法审核通过，请驳回该申请。');
            const row = db.projectRequirements?.[String(project.id)]?.[app.stage]?.rows?.find(item => item.code === app.requirement_code);
            if (!row) throw new RequestError(409, '关联阶段需求已不存在，无法审核通过，请驳回该申请。');
            if (projectDemandAlreadyPushed(db, project, row)) {
              throw new RequestError(409, '该阶段需求已被推送，无需重复操作，请驳回该申请。');
            }
            pushSingleProjectRequirement(db, project, row, projectNotifications);
            createdProject = projectSummary(db, project);
          }
          app.status = decision === 'approve' ? 'approved' : 'rejected';
          app.reviewed_by_id = user.id;
          app.reviewed_by_name = reviewerName;
          app.reviewed_at = timestamp;
          app.reject_reason = rejectReason;
          app.updated_at = timestamp;
          if (validId(app.applicant_id) && app.applicant_id !== user.id) {
            const projectExists = (db.projects ?? []).some(item => item.id === app.project_id);
            notifyUsers(db, [app.applicant_id], {
              category: 'project_approval',
              event: decision === 'approve' ? 'push_approved' : 'push_rejected',
              title: decision === 'approve' ? `阶段需求推送已通过：${app.name}` : `阶段需求推送已驳回：${app.name}`,
              body: decision === 'approve'
                ? `${reviewerName} 已审核通过你推送「${app.name} · ${app.stage}」阶段需求「${app.requirement_code}」的申请，需求与任务已自动派发给 NPI。`
                : `${reviewerName} 驳回了你推送「${app.name} · ${app.stage}」阶段需求「${app.requirement_code}」的申请${rejectReason ? `，驳回原因：${rejectReason}` : ''}。`,
              actor_name: reviewerName,
              target_type: projectExists ? 'project' : 'project_application',
              target_id: projectExists ? app.project_id : app.id
            });
          }
          return {
            application: publicProjectApplication(db, app),
            project: createdProject,
            catalog: projectCatalog(db)
          };
        }
        if (isAdvance) {
          if (decision === 'approve') {
            const project = (db.projects ?? []).find(item => item.id === app.project_id);
            if (!project) throw new RequestError(409, '关联项目已不存在，无法审核通过，请驳回该申请。');
            const allowedStages = projectStageOptions(db, project);
            if (!allowedStages.includes(app.to_stage)) {
              throw new RequestError(409, '目标阶段已不可选，无法审核通过，请驳回该申请。');
            }
            if ((project.stage || allowedStages[0]) === app.to_stage) {
              throw new RequestError(409, '该项目已处于目标阶段，无需重复推进，请驳回该申请。');
            }
            project.stage = app.to_stage;
            syncProjectStageDemands(db, project, app.to_stage, projectNotifications);
            createdProject = projectSummary(db, project);
          }
          app.status = decision === 'approve' ? 'approved' : 'rejected';
          app.reviewed_by_id = user.id;
          app.reviewed_by_name = reviewerName;
          app.reviewed_at = timestamp;
          app.reject_reason = rejectReason;
          app.updated_at = timestamp;
          if (validId(app.applicant_id) && app.applicant_id !== user.id) {
            const projectExists = (db.projects ?? []).some(item => item.id === app.project_id);
            notifyUsers(db, [app.applicant_id], {
              category: 'project_approval',
              event: decision === 'approve' ? 'advance_approved' : 'advance_rejected',
              title: decision === 'approve' ? `推进项目申请已通过：${app.name}` : `推进项目申请已驳回：${app.name}`,
              body: decision === 'approve'
                ? `${reviewerName} 已审核通过你将「${app.name}」从「${app.from_stage}」推进至「${app.to_stage}」的申请，新阶段需求与任务已自动派发。`
                : `${reviewerName} 驳回了你将「${app.name}」从「${app.from_stage}」推进至「${app.to_stage}」的申请${rejectReason ? `，驳回原因：${rejectReason}` : ''}。`,
              actor_name: reviewerName,
              target_type: projectExists ? 'project' : 'project_application',
              target_id: projectExists ? app.project_id : app.id
            });
          }
          return {
            application: publicProjectApplication(db, app),
            project: createdProject,
            catalog: projectCatalog(db)
          };
        }
        if (decision === 'approve') {
          db.projects ??= [];
          db.seq.project ??= 1;
          const tuple = projectTupleKey(app.name, app.project_type);
          if (db.projects.some(item => projectTupleKey(item.name, item.project_type) === tuple)) {
            throw new RequestError(409, '相同项目名称和项目类型的项目已存在。');
          }
          taskMember(db, app.npi_manager_id, 'NPI');
          const firstStage = projectTemplateStages(app.project_type)[0];
          const project = {
            id: db.seq.project++,
            name: app.name,
            stage: firstStage,
            description: null,
            device_type: app.device_type,
            project_type: app.project_type,
            project_manager: app.project_manager,
            npi_manager_id: app.npi_manager_id
          };
          db.projects.push(project);
          syncDemandOptionProjects(db);
          const lists = initializeProjectRequirements(db, project.id, project.project_type);
          const filesByCode = { ...(app.initiation_files ?? {}) };
          for (const item of app.initiation_requirements ?? []) {
            const { description: reqDesc, deliverable, planned_hours, step_name, files } = item;
            changeProjectRequirement(db, { projectKey: project.id, stage: firstStage, action: 'add',
              description: reqDesc, deliverable, planned_hours, step_name });
            filesByCode[lists[firstStage].rows.at(-1).code] = files;
          }
          syncProjectStageDemands(db, project, firstStage, projectNotifications, filesByCode, user);
          app.created_project_id = project.id;
          createdProject = projectSummary(db, project);
        } else {
          for (const file of db.attachments) {
            if (file.project_application_id === app.id && file.state === 'bound') {
              file.state = 'deleting';
              removedAttachments = true;
            }
          }
        }
        app.status = decision === 'approve' ? 'approved' : 'rejected';
        app.reviewed_by_id = user.id;
        app.reviewed_by_name = reviewerName;
        app.reviewed_at = timestamp;
        app.reject_reason = rejectReason;
        app.updated_at = timestamp;
        if (validId(app.applicant_id)) {
          notifyUsers(db, [app.applicant_id], {
            category: 'project_approval',
            event: decision === 'approve' ? 'approved' : 'rejected',
            title: decision === 'approve' ? `新建项目申请已通过：${app.name}` : `新建项目申请已驳回：${app.name}`,
            body: decision === 'approve'
              ? `${reviewerName} 已审核通过你申请新建的${app.project_type}「${app.name}（${app.device_type}）」，项目已自动创建并派发立项任务。`
              : `${reviewerName} 驳回了你申请新建的${app.project_type}「${app.name}（${app.device_type}）」${rejectReason ? `，驳回原因：${rejectReason}` : ''}。`,
            actor_name: reviewerName,
            target_type: decision === 'approve' ? 'project' : 'project_application',
            target_id: decision === 'approve' ? app.created_project_id : app.id
          });
        }
        return {
          application: publicProjectApplication(db, app),
          project: createdProject,
          catalog: projectCatalog(db)
        };
      });
      if (removedAttachments) void cleanupAttachments?.();
      return result;
    },

    extendTask(user, { taskId, extendHours, reason, expectedVersion }) {
      const id = recordId(taskId);
      const hours = Number(extendHours);
      if (!Number.isFinite(hours) || hours < 0.01 || hours !== Number(hours.toFixed(2))) {
        throw new RequestError(400, '请填写有效的延长小时数，最小 0.01 小时，最多两位小数。');
      }
      const extReason = optionalText(reason, 500);
      if (!extReason) throw new RequestError(400, '请填写延期原因。');
      const result = store.update(db => {
        const task = db.tasks.find(item => item.id === id);
        if (!task || !visibleTask(user, task)) throw new RequestError(404, '未找到此任务。');
        if (!canExtendTask(db, user, task)) {
          throw new RequestError(403, '仅该任务的派发人或审核人可以延长交期，且任务须处于进行中并已规划。');
        }
        requireUnfrozenTask(db, task);
        if (expectedVersion != null && Number.isSafeInteger(expectedVersion) && (task.revision ?? 0) !== expectedVersion) {
          throw new RequestError(409, '任务已变化，请刷新后重试。');
        }
        db.taskExtensions ??= [];
        const hasPending = db.taskExtensions.some(item => item.task_id === task.id && item.status === 'pending');
        const autoApprove = canAutoApprove(user);
        if (hasPending) {
          throw new RequestError(409, canApproveWorkflows(user)
            ? '该任务已有待审核的延期申请，请先到「审核事项」处理。'
            : '该任务已有待审核的延期申请，请等待审核完成后再操作。');
        }
        const prevDue = task.planned_due_at;
        const newDue = addWorkingDuration(Date.parse(prevDue), Math.round(hours * 60) * 60_000);
        if (!newDue) throw new RequestError(400, '延长时间超出可计算范围，请重新填写。');
        const prevPlannedHours = Number(task.planned_hours) || 0;
        const newPlannedHours = Number((prevPlannedHours + hours).toFixed(2));
        const timestamp = now();
        const actorName = displayName(db, user);

        if (autoApprove) {
          task.planned_hours = newPlannedHours;
          task.original_planned_due_at ??= prevDue;
          task.planned_due_at = newDue;
          recordTaskOverdue(db, task, Date.parse(timestamp));
          task.revision = (task.revision ?? 0) + 1;
          task.updated_at = timestamp;
          appendTaskHistory(db, user, task.id,
            `延长交期（+${hours}h，计划投入工时：${prevPlannedHours}h → ${newPlannedHours}h，计划完成时间：${formatPlanningTime(prevDue)} → ${formatPlanningTime(newDue)}，原因：${extReason}）`);
          if (validId(task.assignee_id) && task.assignee_id !== user.id) {
            notifyUsers(db, [task.assignee_id], {
              category: 'task_notice',
              event: 'extended',
              title: `任务交期已延长：${task.code}`,
              body: `${actorName} 已将任务「${task.code}」${task.proj ? `（${task.proj}）` : ''}交期延长 ${hours}h，新计划完成时间：${formatPlanningTime(newDue)}，原因：${extReason}。`,
              actor_name: actorName,
              target_type: 'task',
              target_id: task.id
            });
          }
          return { applied: true, task: publicTask(db, user, task) };
        }

        db.seq.taskExtension ??= 1;
        const app = {
          id: db.seq.taskExtension++,
          task_id: task.id,
          task_code: task.code,
          proj: task.proj ?? null,
          owner_name: taskOwnerName(db, task) || null,
          assignee_id: task.assignee_id ?? null,
          extend_hours: hours,
          reason: extReason,
          prev_planned_hours: prevPlannedHours,
          new_planned_hours: newPlannedHours,
          prev_planned_due_at: prevDue,
          new_planned_due_at: newDue,
          applicant_id: user.id,
          applicant_name: actorName,
          status: 'pending',
          reviewed_by_id: null,
          reviewed_by_name: null,
          reviewed_at: null,
          reject_reason: null,
          created_at: timestamp,
          updated_at: timestamp
        };
        db.taskExtensions.unshift(app);
        notifyUsers(db, demandApproverIds(db), {
          category: 'task_extension',
          event: 'submitted',
          title: `新的延期申请：${task.code}`,
          body: `${actorName} 申请将任务「${task.code}」${task.proj ? `（${task.proj}）` : ''}交期延长 ${hours}h（预计调整至 ${formatPlanningTime(newDue)}），原因：${extReason}，请到「审核事项」处理。`,
          actor_name: actorName,
          target_type: 'task_extension',
          target_id: app.id
        });
        return { applied: false, application: publicTaskExtension(db, app), task: publicTask(db, user, task) };
      });
      return result;
    },

    listTaskExtensions(user, id) {
      const db = store.read();
      if (!canApproveWorkflows(user)) throw new RequestError(403, '无审核权限。');
      const selectedId = id == null ? null : recordId(id);
      const applications = (db.taskExtensions ?? []).filter(app => selectedId == null || app.id === selectedId)
        .map(app => publicTaskExtension(db, app))
        .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '') || b.id - a.id);
      return { applications };
    },

    reviewTaskExtension(user, { applicationId, decision, reason }) {
      const id = recordId(applicationId);
      if (!['approve', 'reject'].includes(decision)) throw new RequestError(400, '审核操作无效。');
      const rejectReason = decision === 'reject' ? optionalText(reason, 500) : null;
      return store.update(db => {
        if (!canApproveWorkflows(user)) throw new RequestError(403, '无审核权限。');
        const app = (db.taskExtensions ?? []).find(item => item.id === id);
        if (!app) throw new RequestError(404, '未找到这条延期申请。');
        if (app.status !== 'pending') throw new RequestError(409, '这条延期申请已审核，无需重复操作。');
        const timestamp = now();
        const reviewerName = displayName(db, user);
        let updatedTask = null;
        if (decision === 'approve') {
          const task = db.tasks.find(item => item.id === app.task_id);
          if (!task) throw new RequestError(409, '关联任务已不存在，无法通过延期，请驳回该申请。');
          if (!ACTIVE_TASK_STATUSES.includes(task.status) || !task.planned_due_at) {
            throw new RequestError(409, '关联任务已不在进行中状态，无法通过延期，请驳回该申请。');
          }
          requireUnfrozenTask(db, task);
          const prevDue = task.planned_due_at;
          const newDue = addWorkingDuration(Date.parse(prevDue), Math.round(app.extend_hours * 60) * 60_000);
          if (!newDue) throw new RequestError(400, '延长时间超出可计算范围，请驳回该申请。');
          const prevPlannedHours = Number(task.planned_hours) || 0;
          const newPlannedHours = Number((prevPlannedHours + app.extend_hours).toFixed(2));
          task.planned_hours = newPlannedHours;
          task.original_planned_due_at ??= prevDue;
          task.planned_due_at = newDue;
          recordTaskOverdue(db, task, Date.parse(timestamp));
          task.revision = (task.revision ?? 0) + 1;
          task.updated_at = timestamp;
          app.prev_planned_hours = prevPlannedHours;
          app.new_planned_hours = newPlannedHours;
          app.prev_planned_due_at = prevDue;
          app.new_planned_due_at = newDue;
          appendTaskHistory(db, user, task.id,
            `延长交期（+${app.extend_hours}h，计划投入工时：${prevPlannedHours}h → ${newPlannedHours}h，计划完成时间：${formatPlanningTime(prevDue)} → ${formatPlanningTime(newDue)}，申请人：${app.applicant_name || '—'}，审核人：${reviewerName}，原因：${app.reason}）`);
          updatedTask = task;
        }
        app.status = decision === 'approve' ? 'approved' : 'rejected';
        app.reviewed_by_id = user.id;
        app.reviewed_by_name = reviewerName;
        app.reviewed_at = timestamp;
        app.reject_reason = rejectReason;
        app.updated_at = timestamp;

        if (decision === 'approve') {
          if (validId(app.applicant_id) && app.applicant_id !== user.id) {
            notifyUsers(db, [app.applicant_id], {
              category: 'task_extension',
              event: 'approved',
              title: `延期申请已通过：${app.task_code}`,
              body: `${reviewerName} 已通过你对任务「${app.task_code}」${app.proj ? `（${app.proj}）` : ''}的延期申请（+${app.extend_hours}h），新计划完成时间：${formatPlanningTime(app.new_planned_due_at)}。`,
              actor_name: reviewerName,
              target_type: 'task',
              target_id: app.task_id
            });
          }
          if (updatedTask && validId(updatedTask.assignee_id) && updatedTask.assignee_id !== user.id && updatedTask.assignee_id !== app.applicant_id) {
            notifyUsers(db, [updatedTask.assignee_id], {
              category: 'task_notice',
              event: 'extended',
              title: `任务交期已延长：${updatedTask.code}`,
              body: `${app.applicant_name || '管理员'} 申请并经 ${reviewerName} 审核通过，任务「${updatedTask.code}」${updatedTask.proj ? `（${updatedTask.proj}）` : ''}交期延长 ${app.extend_hours}h，新计划完成时间：${formatPlanningTime(app.new_planned_due_at)}，原因：${app.reason}。`,
              actor_name: reviewerName,
              target_type: 'task',
              target_id: updatedTask.id
            });
          }
        } else if (validId(app.applicant_id) && app.applicant_id !== user.id) {
          const taskExists = db.tasks.some(t => t.id === app.task_id);
          notifyUsers(db, [app.applicant_id], {
            category: 'task_extension',
            event: 'rejected',
            title: `延期申请已驳回：${app.task_code}`,
            body: `${reviewerName} 驳回了你对任务「${app.task_code}」${app.proj ? `（${app.proj}）` : ''}的延期申请（+${app.extend_hours}h）${rejectReason ? `，驳回原因：${rejectReason}` : ''}。`,
            actor_name: reviewerName,
            target_type: taskExists ? 'task' : null,
            target_id: taskExists ? app.task_id : null
          });
        }
        return {
          application: publicTaskExtension(db, app),
          task: updatedTask ? publicTask(db, user, updatedTask) : null
        };
      });
    },

    listMessages(user) {
      const db = store.read();
      const messages = (readIndex(db).messagesByRecipient.get(user.id) ?? [])
        .toSorted((a, b) => (b.created_at || '').localeCompare(a.created_at || '') || b.id - a.id);
      const unreadCount = messages.filter(item => !item.read_at).length;
      return { messages, unreadCount };
    },

    markMessagesRead(user, { id, all } = {}) {
      const targetId = id != null ? recordId(id) : null;
      return store.update(db => {
        const timestamp = now();
        for (const item of db.messages ?? []) {
          if (item.recipient_id !== user.id || item.read_at) continue;
          if (all === true || (targetId != null && item.id === targetId)) {
            item.read_at = timestamp;
          }
        }
        const unreadCount = (db.messages ?? []).filter(item => item.recipient_id === user.id && !item.read_at).length;
        return { unreadCount };
      });
    },

    appendProjectAttachments(user, { projectId, id, name, files }) {
      if (!canManageProjects(user)) throw new RequestError(403, '无项目管理权限。');
      if (!Array.isArray(files) || !files.length) throw new RequestError(400, '请至少选择一个文件。');
      const project = store.update(db => {
        const found = findProject(db, { projectId, id, name });
        if (!found) throw new RequestError(404, '未找到此项目。');
        bindAttachments(db, user, { id: found.id }, 'project', files, { targetKey: 'project_id', extra: { project_name: found.name } });
        return found;
      });
      return { attachments: projectAttachments(store.read(), project) };
    },

    deleteProjectAttachment(user, { projectId, id, name, fileId }) {
      if (!canManageProjects(user)) throw new RequestError(403, '无项目管理权限。');
      if (typeof fileId !== 'string' || !fileId.trim()) throw new RequestError(400, '文件编号无效。');
      const project = store.update(db => {
        const found = findProject(db, { projectId, id, name });
        if (!found) throw new RequestError(404, '未找到此项目。');
        const file = db.attachments.find(item => item.kind === 'project' &&
          (item.project_id === found.id || (item.project_id == null && item.project_name === found.name)) &&
          item.id === fileId && item.state === 'bound');
        if (!file) throw new RequestError(404, '未找到这份项目文件。');
        file.state = 'deleting';
        return found;
      });
      void cleanupAttachments?.();
      return { attachments: projectAttachments(store.read(), project) };
    },

    projectAttachmentForDownload(_user, fileId) {
      const file = store.read().attachments.find(item => item.kind === 'project' && item.id === fileId && item.state === 'bound');
      if (!file) throw new RequestError(404, '未找到这份项目文件。');
      return file;
    },

    changeDemandOptions({ kind, action, name }) {
      if (!catalogKinds.has(kind) || !['add', 'remove'].includes(action)) {
        throw new RequestError(400, '基础配置选项操作无效。');
      }
      name = optionalText(name);
      if (!name) throw new RequestError(400, '请填写名称。');
      return store.update(db => {
        const list = (db.demandOptions[kind] ??= []);
        const index = list.indexOf(name);
        if (action === 'add') {
          if (index !== -1) throw new RequestError(409, '这个选项已存在。');
          list.push(name);
        } else if (index !== -1) {
          list.splice(index, 1);
        }
        return { options: db.demandOptions };
      });
    },

    workflowTemplates() {
      return { workflows: listWorkflows(store.read()) };
    },

    changeWorkflowTemplate(user, body) {
      const workflow = store.update(db => changeWorkflow(db, user, body));
      return { workflow, workflows: listWorkflows(store.read()) };
    },

    workflowChoices() {
      return { workflows: listWorkflows(store.read()).filter(row => row.enabled) };
    },

    updateTaskHelpers(user, { taskId, helper_ids: rawHelpers } = {}) {
      const id = recordId(taskId);
      if (!Array.isArray(rawHelpers)) throw new RequestError(400, '合作人列表格式无效。');
      const requestedIds = [...new Set(rawHelpers.map(Number))];
      if (requestedIds.some(uid => !validId(uid))) throw new RequestError(400, '合作人编号无效。');
      const row = store.update(db => {
        const task = db.tasks.find(item => item.id === id);
        if (!task || !readableTask(db, user, task)) throw new RequestError(404, '未找到此任务。');
        if (task.assignee_id !== user.id) throw new RequestError(403, '只有当前任务负责人可以管理合作人。');
        if (!ACTIVE_TASK_STATUSES.includes(task.status)) {
          throw new RequestError(409, '只有进行中的任务可以添加或移除合作人。');
        }
        const excluded = taskHelperExcludedIds(db, task);
        for (const uid of requestedIds) {
          if (excluded.has(uid)) {
            throw new RequestError(400, '不能选择当前任务或当前需求的其他负责人作为合作人。');
          }
          taskMember(db, uid, '合作人');
        }
        const prevIds = Array.isArray(task.helper_ids) ? task.helper_ids.filter(validId) : [];
        const prevSet = new Set(prevIds);
        const nextSet = new Set(requestedIds);
        const added = requestedIds.filter(uid => !prevSet.has(uid));
        const removed = prevIds.filter(uid => !nextSet.has(uid));
        if (!added.length && !removed.length) return task;
        task.helper_ids = requestedIds;
        task.revision = (task.revision ?? 0) + 1;
        task.updated_at = now();
        const nameOf = uid => db.profiles.find(p => p.owner_id === uid)?.display_name ||
          db.users.find(u => u.id === uid)?.name || String(uid);
        const parts = [];
        if (added.length) parts.push(`添加合作人：${added.map(nameOf).join('、')}`);
        if (removed.length) parts.push(`移除合作人：${removed.map(nameOf).join('、')}`);
        appendTaskHistory(db, user, task.id, parts.join('；'));
        if (added.length) {
          const actorName = displayName(db, user);
          notifyUsers(db, added, {
            category: 'task_notice',
            event: 'helper_added',
            title: `收到任务协助邀请：${task.code}`,
            body: `${actorName} 邀请你作为合作人协助任务「${task.code}」${task.proj ? `（${task.proj}）` : ''}，你可以在任务进程查看详情并上传交付文件。`,
            actor_name: actorName,
            target_type: 'task',
            target_id: task.id
          });
        }
        return task;
      });
      return { task: publicTask(store.read(), user, row) };
    },

    appendTaskAttachments(user, { taskId, kind, files }) {
      const id = recordId(taskId);
      attachmentKind(kind);
      if (!Array.isArray(files) || !files.length) throw new RequestError(400, '请至少选择一个文件。');
      const task = store.update(db => {
        const row = db.tasks.find(item => item.id === id && readableTask(db, user, item));
        if (!row) throw new RequestError(404, '未找到此任务。');
        const demand = kind === 'requirement' ? db.demands.find(item => item.id === row.demand_id) : null;
        if (!canAppendAttachment(db, user, row, kind, demand)) throw new RequestError(403, '你没有权限补传此类文件。');
        bindAttachments(db, user, row, kind, files);
        const label = kind === 'requirement' ? '需求文件' : '交付文件';
        const names = files.map(file => file.name).join('、');
        const byHelper = kind === 'delivery' && isTaskHelper(user, row) && row.assignee_id !== user.id;
        appendTaskHistory(db, user, row.id, `${byHelper ? '合作人' : ''}上传${label}：${names}`);
        if (byHelper && validId(row.assignee_id)) {
          const actorName = displayName(db, user);
          notifyUsers(db, [row.assignee_id], {
            category: 'task_notice',
            event: 'helper_files_added',
            title: `合作人上传了交付文件：${row.code}`,
            body: `合作人 ${actorName} 为你负责的任务「${row.code}」${row.proj ? `（${row.proj}）` : ''}上传了交付文件：${names}。`,
            actor_name: actorName,
            target_type: 'task',
            target_id: row.id
          });
        }
        return row;
      });
      return { task: publicTask(store.read(), user, task) };
    },

    deleteTaskAttachment(user, { taskId, fileId }) {
      const id = recordId(taskId);
      if (typeof fileId !== 'string' || !fileId.trim()) throw new RequestError(400, '文件编号无效。');
      const task = store.update(db => {
        const row = db.tasks.find(item => item.id === id && readableTask(db, user, item));
        if (!row) throw new RequestError(404, '未找到此任务。');
        const file = db.attachments.find(item => item.task_id === id && item.id === fileId &&
          item.kind === 'delivery' && item.state === 'bound');
        if (!file) throw new RequestError(404, '未找到这份交付文件。');
        if (!canDeleteDeliveryAttachment(user, row, file)) throw new RequestError(403, '你没有权限删除这份交付文件。');
        if (row.status === '已完成' && !db.attachments.some(item =>
          item.task_id === id && item.kind === 'delivery' && item.state === 'bound' && item.id !== fileId
        )) {
          throw new RequestError(409, '已完成任务需保留至少一份交付文件，请先由任务负责人补传正确文件，再删除这份文件。');
        }
        file.state = 'deleting';
        row.revision = (row.revision ?? 0) + 1;
        row.updated_at = now();
        appendTaskHistory(db, user, row.id, `删除交付文件：${file.name}`);
        return row;
      });
      void cleanupAttachments?.();
      return { task: publicTask(store.read(), user, task) };
    },

    listTaskHistory(user, { taskId }) {
      const db = store.read();
      const task = taskForComments(db, user, recordId(taskId));
      const rows = db.taskHistory?.[task.id]?.rows ?? [];
      return { history: [...rows].reverse() };
    },

    listTaskExceptions(user, { taskId }) {
      const db = store.read();
      const task = taskForComments(db, user, recordId(taskId));
      const log = db.taskExceptions?.[task.id];
      return {
        history: log?.rows.toReversed() ?? [],
        frozen_ms: log?.frozen_ms ?? 0,
        applied_ms: log?.applied_ms ?? 0,
        original_planned_due_at: task.original_planned_due_at ?? task.planned_due_at ?? null,
        planned_due_at: task.planned_due_at ?? null
      };
    },

    changeTaskException(user, { taskId, action, expectedVersion, exceptionId, note }) {
      const id = recordId(taskId);
      if (!['report', 'resolve', 'reject'].includes(action)) throw new RequestError(400, '无效的异常操作。');
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
        throw new RequestError(400, '请刷新任务后重试。');
      }
      const reporting = action === 'report';
      const rejecting = action === 'reject';
      const activeId = reporting ? null : recordId(exceptionId);
      const message = optionalText(note, 1000);
      if (reporting && !message) throw new RequestError(400, '请填写异常原因。');

      const updated = store.update(db => {
        const task = taskForComments(db, user, id);
        if (rejecting ? !canApproveWorkflows(user) : task.assignee_id !== user.id) {
          throw new RequestError(403, rejecting ? '只有审核人可以驳回异常。' : '只有当前任务负责人可以上报或解除异常。');
        }
        if ((task.revision ?? 0) !== expectedVersion) {
          throw new RequestError(409, '任务已变化，请查看最新状态后重试。');
        }
        const active = activeTaskException(db, task.id);
        if (reporting && (active || !canReportTaskException(user, task))) {
          throw new RequestError(409, '任务当前状态不支持上报异常。');
        }
        if (!reporting && active?.id !== activeId) {
          throw new RequestError(409, '这次异常已变化，请查看最新状态。');
        }

        const timestamp = now();
        const at = Date.parse(timestamp);
        const actorName = displayName(db, user);
        const isPlanningPhase = reporting ? task.status === '待规划' : (active.phase === 'planning' || task.status === '待规划');
        const previousDue = isPlanningPhase ? (task.schedule_due_at ?? task.response_due_at ?? null) : task.planned_due_at;
        if (!isPlanningPhase && previousDue) task.original_planned_due_at ??= previousDue;
        db.taskExceptions ??= {};
        const log = (db.taskExceptions[task.id] ??= {
          task_code: task.code, rows: [], frozen_ms: 0, applied_ms: 0
        });

        if (reporting) {
          recordReminder(db, task, at);
          log.rows.push({
            id: log.rows.length + 1,
            phase: isPlanningPhase ? 'planning' : task.status === '已规划' ? 'scheduled' : 'execution',
            reason: message,
            reported_by_id: user.id,
            reported_by_name: actorName,
            started_at: timestamp,
            previous_due_at: previousDue,
            overdue_ms: isPlanningPhase ? calculateTaskOverdue({ ...task, exception_active: null }, at).overdue_ms : taskDeliveryOverdue(task, at)
          });
        } else {
          const start = Date.parse(active.started_at);
          const end = Math.max(start, at);
          const frozenMs = workingDuration(start, end);
          const appliedMs = rejecting ? 0 : isPlanningPhase && task.schedule_origin_at
            ? workingDuration(Math.max(start, Date.parse(task.schedule_origin_at)), end) : frozenMs;
          if (!rejecting) {
            if (isPlanningPhase) {
              if (previousDue) {
                const due = addWorkingDuration(Date.parse(previousDue), appliedMs);
                if (!due) throw new RequestError(409, '顺延后的响应时间超出可计算范围，请由审核人处理该异常。');
                if (task.schedule_due_at) {
                  task.schedule_due_at = due;
                  task.schedule_frozen_ms += appliedMs;
                } else {
                  task.response_due_at = due;
                  if (task.schedule_origin_at) task.schedule_frozen_ms += appliedMs;
                }
              }
            } else {
              const due = addWorkingDuration(Date.parse(previousDue), appliedMs);
              if (!due) throw new RequestError(409, '顺延后的交期超出可计算范围，请由审核人处理该异常。');
              if (task.status === '已规划' && Date.parse(task.planned_start_at) >= start) {
                task.planned_start_at = addWorkingDuration(Date.parse(task.planned_start_at), appliedMs);
              }
              task.planned_due_at = due;
            }
          }
          Object.assign(active, {
            ended_at: new Date(end).toISOString(),
            outcome: rejecting ? 'rejected' : 'resolved',
            closed_by_id: user.id,
            closed_by_name: actorName,
            note: message,
            frozen_ms: frozenMs,
            applied_ms: appliedMs,
            final_due_at: isPlanningPhase ? (task.schedule_due_at ?? task.response_due_at ?? null) : task.planned_due_at
          });
          log.frozen_ms += frozenMs;
          log.applied_ms += appliedMs;
        }
        task.revision = (task.revision ?? 0) + 1;
        task.updated_at = timestamp;
        recordTaskOverdue(db, task, at);

        const title = reporting ? '任务已上报异常' : rejecting ? '任务异常已驳回' : '任务异常已解除';
        const approverId = taskDemandApproverId(db, task);
        const approver = db.users.find(account => account.id === approverId && canApproveWorkflows(account));
        const recipients = [task.creator_id ?? task.owner_id, ...(approver ? [approver.id] : demandApproverIds(db))];
        if (rejecting) recipients.push(task.assignee_id);
        const update = isPlanningPhase && task.schedule_due_at
          ? (reporting ? '排期计时已冻结。' : `排期截止时间为 ${formatPlanningTime(task.schedule_due_at)}。`)
          : reporting
          ? (isPlanningPhase ? '响应计时已冻结。' : '交期已冻结。')
          : isPlanningPhase
            ? `${rejecting ? '本次顺延已撤销' : '响应计时已恢复'}${task.response_due_at ? `，响应截止时间为 ${formatPlanningTime(task.response_due_at)}` : ''}。`
            : `${rejecting ? '本次顺延已撤销' : '交期已恢复'}，计划完成时间为 ${formatPlanningTime(task.planned_due_at)}。`;
        const noteLabel = reporting ? '异常原因' : rejecting ? '驳回原因' : '处理说明';
        const notePart = message ? `${noteLabel}：${message}` : '';
        notifyUsers(db, recipients.filter(recipientId => recipientId !== user.id), {
          category: 'task_notice',
          event: `exception_${action}`,
          title: `${title}：${task.code}`,
          body: `${actorName} 已对任务「${task.code}」${reporting ? '上报' : rejecting ? '驳回' : '解除'}异常。${update}${notePart}`,
          actor_name: actorName,
          target_type: 'task',
          target_id: task.id
        });
        return task;
      });
      return { task: publicTask(store.read(), user, updated) };
    },

    terminateTask(user, { taskId, reason, expectedVersion }) {
      const id = recordId(taskId);
      const note = optionalText(reason, 500);
      if (!note) throw new RequestError(400, '请填写终止原因。');
      const terminated = store.update(db => {
        const task = db.tasks.find(row => row.id === id);
        if (!task || !readableTask(db, user, task)) throw new RequestError(404, '未找到此任务。');
        if (isClosedTask(task)) throw new RequestError(409, task.status === terminatedTaskStatus ? '该任务已终止，无需重复操作。' : '已完成的任务不可终止。');
        if (!canTerminateTask(user, task)) throw new RequestError(403, '仅派发人、审核人或超级管理员可以终止此任务。');
        if (expectedVersion != null && Number.isSafeInteger(expectedVersion) && (task.revision ?? 0) !== expectedVersion) {
          throw new RequestError(409, '任务已变化，请刷新后重试。');
        }
        const timestamp = now();
        const at = Date.parse(timestamp);
        const actorName = displayName(db, user);
        const prevStatus = task.status;
        closeExceptionOnTermination(db, task, user, actorName, at);
        task.status = terminatedTaskStatus;
        task.terminated_at = timestamp;
        task.terminated_by_id = user.id;
        task.terminated_by_name = actorName;
        task.terminate_reason = note;
        task.is_overdue = false;
        task.overdue_ms = 0;
        task.revision = (task.revision ?? 0) + 1;
        task.updated_at = timestamp;
        appendTaskHistory(db, user, task.id, `终止任务（状态：${prevStatus} → 已终止，原因：${note}）`);
        const closedExtensions = closePendingExtensions(db, task.id, {
          reason: '任务已终止，延期申请已自动关闭。',
          closedById: user.id,
          closedByName: actorName
        });
        for (const app of closedExtensions) {
          if (validId(app.applicant_id) && app.applicant_id !== user.id) {
            notifyUsers(db, [app.applicant_id], {
              category: 'task_extension',
              event: 'closed',
              title: `延期申请已关闭：${task.code}`,
              body: `${actorName} 已终止任务「${task.code}」${task.proj ? `（${task.proj}）` : ''}，你提交的延期申请已自动关闭。`,
              actor_name: actorName,
              target_type: 'task',
              target_id: task.id
            });
          }
        }
        const recipients = [task.assignee_id, ...(Array.isArray(task.helper_ids) ? task.helper_ids : [])]
          .filter(uid => validId(uid) && uid !== user.id);
        notifyUsers(db, recipients, {
          category: 'task_notice',
          event: 'terminated',
          title: `任务已终止：${task.code}`,
          body: `${actorName} 已终止任务「${task.code}」${task.proj ? `（${task.proj}）` : ''}，无需继续推进。终止原因：${note}`,
          actor_name: actorName,
          target_type: 'task',
          target_id: task.id
        });
        return task;
      });
      const db = store.read();
      const demand = terminated.demand_id != null ? db.demands.find(row => row.id === terminated.demand_id) : null;
      return {
        task: publicTask(db, user, terminated, demand),
        demand: demand ? publicRecord(db, user, 'demands', demand) : null
      };
    },

    terminateDemandTasks(user, { demandId, reason }) {
      const id = recordId(demandId);
      const note = optionalText(reason, 500);
      if (!note) throw new RequestError(400, '请填写终止原因。');
      const { terminatedIds } = store.update(db => {
        const demand = db.demands.find(row => row.id === id);
        if (!demand) throw new RequestError(404, '未找到此需求。');
        const linked = db.tasks.filter(row => row.demand_id === id);
        const openTasks = linked.filter(row => !isClosedTask(row));
        if (!openTasks.length) throw new RequestError(409, '该需求下没有可终止的未完成任务。');
        const allowed = openTasks.filter(row => canTerminateTask(user, row));
        if (!allowed.length) throw new RequestError(403, '你没有权限终止该需求下的任务。');
        const timestamp = now();
        const at = Date.parse(timestamp);
        const actorName = displayName(db, user);
        for (const task of allowed) {
          const prevStatus = task.status;
          closeExceptionOnTermination(db, task, user, actorName, at);
          task.status = terminatedTaskStatus;
          task.terminated_at = timestamp;
          task.terminated_by_id = user.id;
          task.terminated_by_name = actorName;
          task.terminate_reason = note;
          task.is_overdue = false;
          task.overdue_ms = 0;
          task.revision = (task.revision ?? 0) + 1;
          task.updated_at = timestamp;
          appendTaskHistory(db, user, task.id, `终止任务（状态：${prevStatus} → 已终止，原因：${note}）`);
          const closedExtensions = closePendingExtensions(db, task.id, {
            reason: '任务已终止，延期申请已自动关闭。',
            closedById: user.id,
            closedByName: actorName
          });
          for (const app of closedExtensions) {
            if (validId(app.applicant_id) && app.applicant_id !== user.id) {
              notifyUsers(db, [app.applicant_id], {
                category: 'task_extension',
                event: 'closed',
                title: `延期申请已关闭：${task.code}`,
                body: `${actorName} 已终止任务「${task.code}」${task.proj ? `（${task.proj}）` : ''}，你提交的延期申请已自动关闭。`,
                actor_name: actorName,
                target_type: 'task',
                target_id: task.id
              });
            }
          }
          const recipients = [task.assignee_id, ...(Array.isArray(task.helper_ids) ? task.helper_ids : [])]
            .filter(uid => validId(uid) && uid !== user.id);
          notifyUsers(db, recipients, {
            category: 'task_notice',
            event: 'terminated',
            title: `任务已终止：${task.code}`,
            body: `${actorName} 已终止需求「${demand.code}」下的任务「${task.code}」，无需继续推进。终止原因：${note}`,
            actor_name: actorName,
            target_type: 'task',
            target_id: task.id
          });
        }
        return { terminatedIds: allowed.map(t => t.id) };
      });
      const db = store.read();
      const demand = db.demands.find(row => row.id === id);
      const tasks = db.tasks.filter(row => terminatedIds.includes(row.id)).map(row => publicTask(db, user, row, demand));
      return { count: tasks.length, tasks, demand: publicRecord(db, user, 'demands', demand) };
    },

    terminateDemand(user, { demandId, reason }) {
      const id = recordId(demandId);
      const note = optionalText(reason, 500);
      if (!note) throw new RequestError(400, '请填写终止原因。');
      const { demand, cascaded } = store.update(db => {
        const row = db.demands.find(item => item.id === id);
        if (!row) throw new RequestError(404, '未找到此需求。');
        const linked = db.tasks.filter(task => task.demand_id === id);
        if (!readableDemand(db, user, row, linked)) throw new RequestError(404, '未找到此需求。');
        if (demandApprovalStatus(row) === terminatedDemandStatus) throw new RequestError(409, '该需求已终止，无需重复操作。');
        if (!canTerminateDemand(db, user, row, linked)) throw new RequestError(403, '你没有权限终止此需求。');
        const active = linked.filter(demandActiveTask);
        if (active.length) {
          throw new RequestError(409, `该需求还有 ${active.length} 个进行中的任务，请先终止任务后再终止需求。`);
        }
        const pendingTasks = linked.filter(task => ['待规划', '已规划'].includes(task.status));
        if (pendingTasks.some(task => !canTerminateTask(user, task))) {
          throw new RequestError(403, '你没有权限终止该需求下的任务。');
        }
        const timestamp = now();
        const actorName = displayName(db, user);
        for (const task of pendingTasks) {
          closeExceptionOnTermination(db, task, user, actorName, Date.parse(timestamp));
          task.status = terminatedTaskStatus;
          task.terminated_at = timestamp;
          task.terminated_by_id = user.id;
          task.terminated_by_name = actorName;
          task.terminate_reason = `需求已终止：${note}`;
          task.is_overdue = false;
          task.overdue_ms = 0;
          task.revision = (task.revision ?? 0) + 1;
          task.updated_at = timestamp;
          appendTaskHistory(db, user, task.id, `随需求终止（状态：未开工 → 已终止，原因：${note}）`);
          notifyUsers(db, [task.assignee_id].filter(uid => validId(uid) && uid !== user.id), {
            category: 'task_notice', event: 'terminated',
            title: `任务已随需求终止：${task.code}`,
            body: `${actorName} 终止了需求「${row.code}」，其下的任务「${task.code}」已归档为「已终止」。终止原因：${note}`,
            actor_name: actorName, target_type: 'task', target_id: task.id
          });
        }
        row.approval_status = terminatedDemandStatus;
        row.terminate_reason = note;
        row.terminated_by_id = user.id;
        row.terminated_by_name = actorName;
        row.terminated_at = timestamp;
        row.updated_at = timestamp;
        resetProjectRequirementPush(db, row);
        const recipients = [...new Set([demandCreatorId(row), demandDispatcherId(row)]
          .filter(uid => validId(uid) && uid !== user.id))];
        notifyUsers(db, recipients, {
          category: 'demand_approval', event: 'terminated',
          title: `需求已终止：${row.code}`,
          body: `${actorName} 已终止需求「${row.code}」${row.proj ? `（${row.proj}）` : ''}，无需继续跟进。终止原因：${note}`,
          actor_name: actorName, target_type: 'demand', target_id: row.id
        });
        return { demand: row, cascaded: pendingTasks };
      });
      const db = store.read();
      return {
        demand: publicRecord(db, user, 'demands', demand),
        tasks: cascaded.map(task => publicTask(db, user, task, demand)),
        count: cascaded.length
      };
    },

    appendDemandAttachments(user, { demandId, files }) {
      const id = recordId(demandId);
      if (!Array.isArray(files) || !files.length) throw new RequestError(400, '请至少选择一个文件。');
      const demand = store.update(db => {
        const row = db.demands.find(item => item.id === id);
        if (!row) throw new RequestError(404, '未找到此需求。');
        if (demandApprovalStatus(row) === terminatedDemandStatus) throw new RequestError(409, '需求已终止，无法再上传需求文件。');
        if (!canManageDemandFiles(db, user, row)) throw new RequestError(403, '只有委托派发人、创建人或有审核权限的成员可以上传需求文件。');
        const linkedTasks = db.tasks.filter(task => task.demand_id === id);
        const workflowBatch = linkedTasks.length > 1 || linkedTasks.some(task => task.workflow_batch_id);
        const singleTask = !workflowBatch ? linkedTasks[0] ?? null : null;
        bindAttachments(db, user, row, 'requirement', files, {
          targetKey: 'demand_id',
          extra: singleTask ? { task_id: singleTask.id } : {}
        });
        if (linkedTasks.length) {
          const names = files.map(file => file.name).join('、');
          const actorName = displayName(db, user);
          for (const linkedTask of linkedTasks) {
            appendTaskHistory(db, user, linkedTask.id, `上传需求文件：${names}`);
          }
          if (singleTask) {
            if (validId(singleTask.assignee_id) && singleTask.assignee_id !== user.id) {
              notifyUsers(db, [singleTask.assignee_id], {
                category: 'task_notice',
                event: 'demand_files_added',
                title: `需求补传了新文件：${row.code}`,
                body: `${actorName} 为你负责的任务「${singleTask.code}」关联需求「${row.code}」补传了文件：${names}。`,
                actor_name: actorName,
                target_type: 'task',
                target_id: singleTask.id
              });
            }
          } else {
            const notified = new Set();
            const ordered = linkedTasks.slice().sort((a, b) => String(a.code ?? '').localeCompare(String(b.code ?? '')) || a.id - b.id);
            for (const linkedTask of ordered) {
              if (linkedTask.status === '已完成' || linkedTask.status === blockedTaskStatus) continue;
              if (!validId(linkedTask.assignee_id) || linkedTask.assignee_id === user.id || notified.has(linkedTask.assignee_id)) continue;
              notified.add(linkedTask.assignee_id);
              notifyUsers(db, [linkedTask.assignee_id], {
                category: 'task_notice',
                event: 'demand_files_added',
                title: `需求补传了新文件：${row.code}`,
                body: `${actorName} 为你负责的任务「${linkedTask.code}」关联需求「${row.code}」补传了文件：${names}。`,
                actor_name: actorName,
                target_type: 'task',
                target_id: linkedTask.id
              });
            }
          }
        }
        return row;
      });
      return { demand: publicRecord(store.read(), user, 'demands', demand) };
    },

    deleteDemandAttachment(user, { demandId, fileId }) {
      const id = recordId(demandId);
      if (typeof fileId !== 'string' || !fileId.trim()) throw new RequestError(400, '文件编号无效。');
      const demand = store.update(db => {
        const row = db.demands.find(item => item.id === id);
        if (!row) throw new RequestError(404, '未找到此需求。');
        if (!canManageDemandFiles(db, user, row)) throw new RequestError(403, '只有委托派发人、创建人或有审核权限的成员可以删除需求文件。');
        const linkedTasks = db.tasks.filter(task => task.demand_id === id);
        const linkedIds = new Set(linkedTasks.map(task => task.id));
        const file = db.attachments.find(item => item.id === fileId && item.kind === 'requirement' && item.state === 'bound' &&
          (item.demand_id === id || linkedIds.has(item.task_id)));
        if (!file) throw new RequestError(404, '未找到这份需求文件。');
        file.state = 'deleting';
        for (const task of linkedTasks) {
          if (file.task_id === task.id || (file.task_id == null && file.demand_id === id)) {
            task.revision = (task.revision ?? 0) + 1;
            task.updated_at = now();
            appendTaskHistory(db, user, task.id, `删除需求文件：${file.name}`);
          }
        }
        return row;
      });
      void cleanupAttachments?.();
      return { demand: publicRecord(store.read(), user, 'demands', demand) };
    },

    demandAttachmentForDownload(user, demandId, fileId) {
      const id = recordId(demandId);
      const db = store.read();
      const demand = db.demands.find(row => row.id === id);
      const linkedTasks = demand ? db.tasks.filter(task => task.demand_id === id) : [];
      if (!demand || !readableDemand(db, user, demand, linkedTasks)) throw new RequestError(404, '未找到此需求。');
      const file = demandRequirementAttachments(db, id, linkedTasks).find(row => row.id === fileId);
      if (!file) throw new RequestError(404, '这条需求没有这份可下载的文件。');
      return file;
    },

    attachmentForDownload(user, taskId, fileId) {
      const id = recordId(taskId);
      const db = store.read();
      const task = db.tasks.find(row => row.id === id && readableTask(db, user, row));
      const file = task && db.attachments.find(row => row.state === 'bound' && (
        (row.task_id === id && (fileId ? row.id === fileId : row.kind === 'legacy' && row.id === task.attachment_path)) ||
        (fileId && row.id === fileId && task.demand_id != null && row.demand_id === task.demand_id &&
          row.task_id == null && row.kind === 'requirement')
      ));
      if (!file) throw new RequestError(404, '这条任务没有这份可下载的文件。');
      return file;
    },

    listShares(user, params = {}) {
      const db = store.read();
      const query = String(params.q ?? '').trim().slice(0, shareQueryMax).toLowerCase();
      const scope = params.scope === 'mine' || params.scope === 'favorites' ? params.scope : 'all';
      const sort = shareSorts.has(params.sort) ? params.sort : 'latest';
      const tagId = params.tag ? recordId(params.tag) : null;
      const authorId = params.author ? recordId(params.author) : null;
      const rows = shareRows(db)
        .filter(share => scope !== 'mine' || share.author_id === user.id)
        .filter(share => scope !== 'favorites' || shareIdList(share.favorited_by).includes(user.id))
        .filter(share => tagId == null || shareIdList(share.tag_ids).includes(tagId))
        .filter(share => authorId == null || share.author_id === authorId)
        .filter(share => !query || shareSearchText(db, share).includes(query))
        .sort(compareShares(sort));
      const page = pageOf(rows, params.page);
      return {
        ...page,
        items: page.items.map(share => publicShare(db, user, share)),
        tags: shareListCatalog(db, user),
        authors: shareAuthorCatalog(db),
        sort
      };
    },

    shareDetail(user, shareId) {
      const id = recordId(shareId);
      const db = store.read();
      const share = shareRows(db).find(row => row.id === id);
      if (!share) throw new RequestError(404, '未找到这条经验分享。');
      return { share: publicShare(db, user, share, { detail: true }) };
    },

    createShare(user, { title, body, files, tag_ids } = {}) {
      const share = store.update(db => {
        const rows = ensureShares(db);
        const row = {
          id: db.seq.share,
          title: requireShareText(title, shareTitleMax, '请填写分享标题。'),
          body: requireShareText(body, shareBodyMax, '请填写分享内容。'),
          author_id: user.id,
          author_name: displayName(db, user),
          tag_ids: resolveShareTagIds(db, tag_ids),
          liked_by: [],
          favorited_by: [],
          created_at: now(),
          updated_at: now()
        };
        db.seq.share = row.id + 1;
        rows.push(row);
        bindAttachments(db, user, row, 'share', files ?? [], { targetKey: 'share_id' });
        return row;
      });
      return { share: publicShare(store.read(), user, share, { detail: true }) };
    },

    updateShare(user, { id, title, body, files, tag_ids } = {}) {
      const shareId = recordId(id);
      const share = store.update(db => {
        const row = ensureShareSocial(ensureShares(db).find(item => item.id === shareId) ?? {});
        if (!row.id) throw new RequestError(404, '未找到这条经验分享。');
        if (!canManageShare(user, row)) throw new RequestError(403, '只能修改自己发布的经验分享。');
        row.title = requireShareText(title, shareTitleMax, '请填写分享标题。');
        row.body = requireShareText(body, shareBodyMax, '请填写分享内容。');
        if (tag_ids !== undefined) row.tag_ids = resolveShareTagIds(db, tag_ids);
        row.updated_at = now();
        bindAttachments(db, user, row, 'share', files ?? [], { targetKey: 'share_id' });
        return row;
      });
      return { share: publicShare(store.read(), user, share, { detail: true }) };
    },

    deleteShare(user, { id } = {}) {
      const shareId = recordId(id);
      store.update(db => {
        const rows = ensureShares(db);
        const index = rows.findIndex(item => item.id === shareId);
        if (index < 0) throw new RequestError(404, '未找到这条经验分享。');
        if (!canManageShare(user, rows[index])) throw new RequestError(403, '只能删除自己发布的经验分享。');
        rows.splice(index, 1);
        for (const file of db.attachments) {
          if (file.kind === 'share' && file.share_id === shareId && file.state === 'bound') file.state = 'deleting';
        }
      });
      void cleanupAttachments?.();
      return {};
    },

    deleteShareAttachment(user, { shareId, fileId } = {}) {
      const id = recordId(shareId);
      if (typeof fileId !== 'string' || !fileId.trim()) throw new RequestError(400, '文件编号无效。');
      const share = store.update(db => {
        const row = ensureShares(db).find(item => item.id === id);
        if (!row) throw new RequestError(404, '未找到这条经验分享。');
        ensureShareSocial(row);
        if (!canManageShare(user, row)) throw new RequestError(403, '只能删除自己分享里的文件。');
        const file = shareAttachments(db, id).find(item => item.id === fileId);
        if (!file) throw new RequestError(404, '未找到这份分享文件。');
        file.state = 'deleting';
        row.updated_at = now();
        return row;
      });
      void cleanupAttachments?.();
      return { share: publicShare(store.read(), user, share, { detail: true }) };
    },

    shareAttachmentForDownload(user, shareId, fileId) {
      const id = recordId(shareId);
      const db = store.read();
      const share = shareRows(db).find(row => row.id === id);
      if (!share) throw new RequestError(404, '未找到这条经验分享。');
      const file = shareAttachments(db, id).find(row => row.id === fileId);
      if (!file) throw new RequestError(404, '这条分享没有这份可下载的文件。');
      return file;
    },

    createShareTag(user, { name } = {}) {
      const tag = store.update(db => {
        const tags = ensureShareTags(db);
        if (tags.length >= shareTagLimit) throw new RequestError(400, '标签数量已达上限。');
        const label = shareTagName(name);
        const key = shareTagKey(label);
        if (tags.some(row => shareTagKey(row.name) === key)) throw new RequestError(409, '这个标签已存在。');
        const row = {
          id: db.seq.shareTag,
          name: label,
          creator_id: user.id,
          creator_name: displayName(db, user),
          created_at: now()
        };
        db.seq.shareTag = row.id + 1;
        tags.push(row);
        return row;
      });
      return { tag: publicShareTag(store.read(), user, tag), tags: shareListCatalog(store.read(), user) };
    },

    deleteShareTag(user, { id, force } = {}) {
      const tagId = recordId(id);
      store.update(db => {
        const tags = ensureShareTags(db);
        const index = tags.findIndex(tag => tag.id === tagId);
        if (index < 0) throw new RequestError(404, '未找到这个标签。');
        if (!canDeleteShareTag(user, tags[index])) throw new RequestError(403, '只能删除自己新增的标签。');
        const used = ensureShares(db).filter(share => shareIdList(share.tag_ids).includes(tagId));
        if (used.length && force !== true) {
          throw new RequestError(409, `有 ${used.length} 条分享正在使用这个标签，确认后才会删除。`);
        }
        tags.splice(index, 1);
        for (const share of used) {
          ensureShareSocial(share);
          share.tag_ids = share.tag_ids.filter(item => item !== tagId);
        }
      });
      return { tags: shareListCatalog(store.read(), user) };
    },

    toggleShareLike(user, { id } = {}) {
      const shareId = recordId(id);
      const share = store.update(db => {
        const row = ensureShares(db).find(item => item.id === shareId);
        if (!row) throw new RequestError(404, '未找到这条经验分享。');
        ensureShareSocial(row);
        toggleShareUser(row.liked_by, user.id);
        return row;
      });
      return { share: publicShare(store.read(), user, share, { detail: true }) };
    },

    toggleShareFavorite(user, { id } = {}) {
      const shareId = recordId(id);
      const share = store.update(db => {
        const row = ensureShares(db).find(item => item.id === shareId);
        if (!row) throw new RequestError(404, '未找到这条经验分享。');
        ensureShareSocial(row);
        toggleShareUser(row.favorited_by, user.id);
        return row;
      });
      return { share: publicShare(store.read(), user, share, { detail: true }) };
    },

    openApiTasks(user, params = {}, constraints = {}) {
      const parseList = (value, maxItems = 200) => {
        if (value == null || value === '') return [];
        const raw = Array.isArray(value) ? value : String(value).split(',');
        const items = [...new Set(raw.map(item => String(item ?? '').trim()).filter(Boolean))];
        if (items.length > maxItems) throw new RequestError(400, `筛选列表最多支持 ${maxItems} 项。`);
        return items;
      };
      const parsePositiveInt = (value, fallback, min, max, label) => {
        if (value == null || value === '') return fallback;
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
          throw new RequestError(400, `${label}须为 ${min} 到 ${max} 之间的整数。`);
        }
        return parsed;
      };

      const ownerNames = parseList(params.owner_names, 100);
      const statusList = parseList(params.status, 50);
      const excludeCodes = new Set(parseList(params.exclude_codes, 2000));
      const page = parsePositiveInt(params.page, 1, 1, 100000, 'page ');
      const pageSize = parsePositiveInt(params.page_size, 100, 1, 500, 'page_size ');

      let updatedAfterMs = null;
      if (params.updated_after != null && String(params.updated_after).trim() !== '') {
        const parsed = Date.parse(String(params.updated_after).trim());
        if (!Number.isFinite(parsed)) {
          throw new RequestError(400, 'updated_after 须为有效的 ISO 时间格式。');
        }
        updatedAfterMs = parsed;
      }

      const allowedOwners = Array.isArray(constraints.allowedOwnerNames) && constraints.allowedOwnerNames.length
        ? new Set(constraints.allowedOwnerNames.map(item => String(item ?? '').trim()).filter(Boolean))
        : null;
      const requestedOwners = ownerNames.length ? new Set(ownerNames) : null;
      const requestedStatuses = statusList.length ? new Set(statusList) : null;

      const db = store.read();
      const index = readIndex(db);
      const existingCodes = new Set();
      const matched = [];
      for (const task of db.tasks) {
        if (task.code) existingCodes.add(task.code);
        if (!readableTask(db, user, task)) continue;
        const ownerName = taskOwnerName(db, task) ?? null;
        if (allowedOwners && !allowedOwners.has(ownerName)) continue;
        if (requestedOwners && !requestedOwners.has(ownerName)) continue;
        if (requestedStatuses && !requestedStatuses.has(task.status)) continue;
        if (task.code && excludeCodes.has(task.code)) continue;
        const effectiveUpdatedAt = task.updated_at || task.completed_at || task.terminated_at ||
          task.started_at || task.created_at || null;
        const updatedMs = effectiveUpdatedAt ? Date.parse(effectiveUpdatedAt) : NaN;
        if (updatedAfterMs !== null && (!Number.isFinite(updatedMs) || updatedMs <= updatedAfterMs)) continue;
        matched.push({ task, ownerName, effectiveUpdatedAt, updatedMs: Number.isFinite(updatedMs) ? updatedMs : -Infinity });
      }

      matched.sort((a, b) => {
        if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
        return (b.task.id ?? 0) - (a.task.id ?? 0);
      });

      const total = matched.length;
      const offset = (page - 1) * pageSize;
      const slice = matched.slice(offset, offset + pageSize);
      const items = slice.map(({ task, ownerName, effectiveUpdatedAt }) => {
        const demand = index.demands.get(task.demand_id) ?? null;
        const files = taskAttachments(db, task, index);
        const pub = publicTask(db, user, task, demand, files);
        const activeException = activeTaskException(db, task.id);
        return {
          id: task.id,
          code: task.code ?? null,
          proj: pub.proj ?? null,
          project_stage: pub.project_stage ?? null,
          device_type: pub.device_type ?? null,
          task_kind: pub.task_kind ?? null,
          status: pub.status ?? null,
          pri: pub.pri ?? null,
          desc: pub.desc ?? null,
          owner_name: ownerName,
          started_at: pub.started_at ?? null,
          planned_due_at: pub.planned_due_at ?? null,
          completed_at: pub.completed_at ?? null,
          end_time: pub.end_time ?? null,
          terminated_at: pub.terminated_at ?? null,
          created_at: pub.created_at ?? null,
          updated_at: effectiveUpdatedAt,
          planned_hours: pub.planned_hours ?? null,
          estimated_hours: pub.estimated_hours ?? null,
          result: pub.result ?? null,
          version: task.revision ?? 0,
          is_overdue: Boolean(pub.is_overdue),
          overdue_ms: Number(pub.overdue_ms) || 0,
          exception_frozen: Boolean(activeException),
          exception_active: activeException ? {
            started_at: activeException.started_at ?? null,
            note: activeException.reason ?? null
          } : null,
          exception_frozen_ms: Number(pub.exception_frozen_ms) || 0,
          exception_count: Number(pub.exception_count) || 0,
          has_delivery_files: files.some(file => file.kind === 'delivery'),
          is_deleted: false,
          deleted_at: null
        };
      });

      const deletedCodes = [];
      if (updatedAfterMs !== null) {
        const seen = new Set();
        const canSeeAll = canViewAllTasks(user);
        for (const entry of db.deletedTasks ?? []) {
          if (!entry?.code || existingCodes.has(entry.code) || seen.has(entry.code)) continue;
          const deletedMs = Date.parse(entry.deleted_at);
          if (!Number.isFinite(deletedMs) || deletedMs <= updatedAfterMs) continue;
          if (!canSeeAll && entry.assignee_id !== user.id) continue;
          if (allowedOwners && !allowedOwners.has(entry.owner_name)) continue;
          if (requestedOwners && !requestedOwners.has(entry.owner_name)) continue;
          if (excludeCodes.has(entry.code)) continue;
          seen.add(entry.code);
          deletedCodes.push(entry.code);
        }
      }

      return {
        total,
        page,
        page_size: pageSize,
        has_more: offset + slice.length < total,
        deleted_codes: deletedCodes,
        items
      };
    },

    openApiWorkload(user, params = {}, constraints = {}) {
      const parseList = (value, maxItems = 100) => {
        if (value == null || value === '') return [];
        const raw = Array.isArray(value) ? value : String(value).split(',');
        const items = [...new Set(raw.map(item => String(item ?? '').trim()).filter(Boolean))];
        if (items.length > maxItems) throw new RequestError(400, `筛选列表最多支持 ${maxItems} 项。`);
        return items;
      };
      const ownerNames = parseList(params.owner_names, 100);
      const allowedOwners = Array.isArray(constraints.allowedOwnerNames) && constraints.allowedOwnerNames.length
        ? new Set(constraints.allowedOwnerNames.map(item => String(item ?? '').trim()).filter(Boolean))
        : null;
      const requestedOwners = ownerNames.length ? new Set(ownerNames) : null;

      const db = store.read();
      const index = readIndex(db);
      const unassigned = groupByKey(db.tasks.filter(task => task.assignee_id == null), task => task.owner_name);
      const at = Date.now();
      const items = [];
      for (const profile of db.profiles) {
        if (profile.owner_id !== user.id && ((!canManagePeople(user) && !canViewAllTasks(user)) || index.users.get(profile.owner_id)?.primary_admin)) continue;
        const ownerName = profile.display_name ?? null;
        if (allowedOwners && !allowedOwners.has(ownerName)) continue;
        if (requestedOwners && !requestedOwners.has(ownerName)) continue;
        const assigned = [...(index.tasksByAssignee.get(profile.owner_id) ?? []), ...(unassigned.get(profile.display_name) ?? [])]
          .filter(task => visibleTask(user, task));
        const active = assigned.filter(task => !isClosedTask(task) && task.status !== blockedTaskStatus);
        const completedCount = assigned.filter(task => task.status === '已完成').length;
        const overdueCount = active.filter(task => calculateTaskOverdue({
          ...task,
          exception_active: activeTaskException(db, task.id)
        }, at).is_overdue).length;
        items.push({
          owner_name: ownerName,
          emp_no: profile.emp_no ?? null,
          team: profile.team ?? null,
          active_count: active.length,
          active_hours: roundHours(active.reduce((sum, task) => sum + (Number(task.planned_hours ?? task.estimated_hours ?? task.hours) || 0), 0)),
          completed_count: completedCount,
          overdue_count: overdueCount
        });
      }
      return { items };
    }
  };
}

function applyPatch(db, user, table, row, patch, recordTaskChange, creating = false) {
  const before = table === 'tasks' ? {
    creating, owner: row.assignee_id, status: row.status
  } : null;
  if (table === 'tasks') {
    applyTaskAssignee(db, row, patch);
    row.revision = (row.revision ?? 0) + 1;
    if (!creating && row.demand_id != null) delete patch.proj;
  }
  Object.assign(row, patch, { updated_at: now() });
  if (table === 'profiles') {
    if (!row.display_name) throw new RequestError(400, '请填写姓名。');
    row.owner_name = row.display_name;
  }
  if (before) {
    if (!statuses.includes(row.status)) throw new RequestError(400, '任务状态无效。');
    if (row.assignee_id !== before.owner && validId(row.assignee_id) && row.status !== blockedTaskStatus) {
      row.first_assigned_at ??= firstTaskAssignment(row) ?? row.updated_at;
      if (row.status === '待规划' && !row.response_started_at) {
        setTaskResponseDeadline(row, row.first_assigned_at);
      }
    }
    if (!creating || !row.historical_import) recordTaskOverdue(db, row, Date.parse(row.updated_at));
    recordTaskChange?.(db, row, before);
  }
  return { row };
}
