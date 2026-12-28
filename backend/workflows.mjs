import { randomUUID } from 'node:crypto';
import { now } from './accounts.mjs';
import { RequestError } from './store.mjs';
import { DEFAULT_TASK_PRIORITY, TASK_PRIORITIES } from '../public/task-planning.mjs';

export const MAX_WORKFLOW_NODES = 26;
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const nameLimit = 60;
const descriptionLimit = 500;
const nodeDescriptionLimit = 2000;
const nodeTitleLimit = 60;
const nodeKeyPattern = /^n[1-9]\d{0,3}$/;

function requiredText(value, limit, message) {
  if (typeof value !== 'string') throw new RequestError(400, message);
  const text = value.trim();
  if (!text || text.length > limit) throw new RequestError(400, message);
  return text;
}

function optionalText(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function cleanHours(value, message) {
  if (value === null || value === undefined || value === '') return null;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < 0.01 || hours > 9999 || hours !== Number(hours.toFixed(2))) {
    throw new RequestError(400, message);
  }
  return hours;
}

function cleanAssigneeId(value) {
  if (value === null || value === undefined || value === '') return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new RequestError(400, '默认负责人编号无效。');
  return id;
}

function cleanNode(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new RequestError(400, '任务模板条目格式无效。');
  }
  const key = typeof node.key === 'string' ? node.key.trim() : '';
  if (!nodeKeyPattern.test(key)) throw new RequestError(400, '任务模板条目编号无效，请重新打开后再保存。');
  const title = requiredText(node.title, nodeTitleLimit, '请为每个任务填写标题，最多 60 字。');
  const description = requiredText(node.desc, nodeDescriptionLimit, `任务「${title}」需要填写描述，最多 2000 字。`);
  const pri = node.pri == null || node.pri === '' ? DEFAULT_TASK_PRIORITY : node.pri;
  if (!TASK_PRIORITIES.includes(pri)) throw new RequestError(400, `请为任务「${title}」选择优先级。`);
  const hours = cleanHours(node.estimated_hours, `任务「${title}」的预计工时无效，最小 0.01 小时，最多两位小数。`);
  const assigneeId = cleanAssigneeId(node.assignee_id);
  return {
    key,
    title,
    desc: description,
    pri,
    estimated_hours: hours,
    assignee_id: assigneeId,
    predecessors: Array.isArray(node.predecessors) ? node.predecessors.map(String) : []
  };
}

function validateDependencies(nodes) {
  const keys = new Set();
  for (const node of nodes) {
    if (keys.has(node.key)) throw new RequestError(409, '工作流任务编号重复，请重新打开后再保存。');
    keys.add(node.key);
  }
  for (const node of nodes) {
    node.predecessors = [...new Set(node.predecessors)];
    for (const key of node.predecessors) {
      if (!keys.has(key)) throw new RequestError(400, '工作流依赖指向了不存在的任务，请重新打开后再保存。');
      if (key === node.key) throw new RequestError(400, '任务不能依赖自己。');
    }
  }
}

// Stable order: ready nodes are released in the order they appear in the template,
// so the A/B/C letters a dispatcher sees match the editor's left-to-right layout.
export function workflowOrder(nodes) {
  const index = new Map(nodes.map((node, position) => [node.key, position]));
  const children = new Map(nodes.map(node => [node.key, []]));
  const indegree = new Map(nodes.map(node => [node.key, node.predecessors.length]));
  for (const node of nodes) {
    for (const key of node.predecessors) children.get(key)?.push(node.key);
  }
  const ready = nodes.filter(node => indegree.get(node.key) === 0).map(node => node.key);
  const order = [];
  while (ready.length) {
    const key = ready.shift();
    order.push(key);
    for (const child of children.get(key) ?? []) {
      const remaining = indegree.get(child) - 1;
      indegree.set(child, remaining);
      if (remaining !== 0) continue;
      const position = ready.findIndex(candidate => index.get(candidate) > index.get(child));
      if (position === -1) ready.push(child);
      else ready.splice(position, 0, child);
    }
  }
  return order;
}

export function workflowLevels(nodes) {
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const depth = new Map();
  for (const key of workflowOrder(nodes)) {
    const node = byKey.get(key);
    depth.set(key, node.predecessors.length
      ? Math.max(...node.predecessors.map(parent => (depth.get(parent) ?? 0) + 1))
      : 0);
  }
  return depth;
}

export function workflowCriticalHours(nodes) {
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const finish = new Map();
  for (const key of workflowOrder(nodes)) {
    const node = byKey.get(key);
    const start = node.predecessors.reduce((latest, parent) => Math.max(latest, finish.get(parent) ?? 0), 0);
    finish.set(key, start + (Number(node.estimated_hours) || 0));
  }
  return Math.round(Math.max(0, ...finish.values()) * 100) / 100;
}

export function normalizeWorkflow(input) {
  const name = requiredText(input?.name, nameLimit, '请填写模板名称，最多 60 字。');
  const description = optionalText(input?.description, descriptionLimit);
  const rawPri = input?.default_pri;
  let defaultPri = null;
  if (rawPri !== undefined && rawPri !== null && rawPri !== '') {
    if (!TASK_PRIORITIES.includes(rawPri)) throw new RequestError(400, '请选择有效的默认优先级。');
    defaultPri = rawPri;
  }
  const source = input?.nodes;
  if (!Array.isArray(source) || !source.length) throw new RequestError(400, '模板至少需要一个任务。');
  if (source.length > MAX_WORKFLOW_NODES) {
    throw new RequestError(400, `一个模板最多 ${MAX_WORKFLOW_NODES} 个任务，编号字母只到 Z。`);
  }
  const nodes = source.map(cleanNode);
  validateDependencies(nodes);
  if (workflowOrder(nodes).length !== nodes.length) {
    throw new RequestError(400, '工作流存在循环依赖，请重新调整任务顺序。');
  }
  return { name, description, default_pri: defaultPri, nodes };
}

export function publicWorkflow(row, db = null) {
  const nodes = row.nodes ?? [];
  const order = workflowOrder(nodes);
  const marks = new Map(order.map((key, position) => [key, letters[position] ?? '']));
  const names = db ? new Map((db.profiles ?? []).map(p => [p.owner_id, p.status === '已离职' ? null : p.display_name])) : null;
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    default_pri: row.default_pri ?? null,
    enabled: row.enabled !== false,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    node_count: nodes.length,
    duration_hours: workflowCriticalHours(nodes),
    nodes: nodes.map(node => ({
      ...node,
      assignee_id: node.assignee_id ?? null,
      assignee_name: node.assignee_id != null && names ? (names.get(node.assignee_id) ?? null) : null,
      letter: marks.get(node.key) ?? ''
    }))
  };
}

export function listWorkflows(db) {
  return (db.workflowTemplates ?? [])
    .filter(row => !row.deleted_at)
    .slice()
    .sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')) || b.id - a.id)
    .map(row => publicWorkflow(row, db));
}

export function changeWorkflow(db, user, input = {}) {
  db.workflowTemplates ??= [];
  db.seq.workflow ??= 1;
  const { action } = input;
  const id = Number(input.id);
  if (action === 'add') {
    const at = now();
    const row = {
      id: db.seq.workflow++,
      ...normalizeWorkflow(input),
      enabled: true,
      deleted_at: null,
      created_at: at,
      updated_at: at,
      creator_id: user.id,
      revision: randomUUID()
    };
    db.workflowTemplates.unshift(row);
    return publicWorkflow(row);
  }
  if (!Number.isSafeInteger(id) || id < 1) throw new RequestError(400, '工作流编号无效。');
  const row = db.workflowTemplates.find(item => item.id === id && !item.deleted_at);
  if (!row) throw new RequestError(404, '未找到此工作流。');
  if (action === 'remove') {
    const at = now();
    row.deleted_at = at;
    row.updated_at = at;
    return publicWorkflow(row);
  }
  if (row.revision !== input.revision) {
    throw new RequestError(409, '这个工作流已被其他人修改，请刷新后重试。');
  }
  if (action === 'toggle') {
    row.enabled = row.enabled === false;
    row.updated_at = now();
    row.revision = randomUUID();
    return publicWorkflow(row);
  }
  if (action !== 'update') throw new RequestError(400, '工作流操作无效。');
  Object.assign(row, normalizeWorkflow(input), { updated_at: now(), revision: randomUUID() });
  return publicWorkflow(row);
}
