import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_WORKFLOW_NODES, changeWorkflow, listWorkflows, normalizeWorkflow, publicWorkflow,
  workflowCriticalHours, workflowOrder
} from '../backend/workflows.mjs';

const user = { id: 7 };

const node = (key, predecessors = [], hours = 1) => ({
  key, title: '任务 ' + key, desc: '描述 ' + key, pri: '中', estimated_hours: hours, predecessors
});

const workflow = nodes => ({ name: '测试工作流', description: '', nodes });

const database = () => ({ workflowTemplates: [], seq: { workflow: 1 } });

function diamond() {
  return [node('n1', [], 2), node('n2', ['n1'], 6), node('n3', ['n1'], 4), node('n4', ['n2', 'n3'], 8)];
}

test('orders a diamond serially and lets the parallel branches meet again', () => {
  const nodes = normalizeWorkflow(workflow(diamond())).nodes;
  assert.deepEqual(workflowOrder(nodes), ['n1', 'n2', 'n3', 'n4']);
  assert.equal(workflowCriticalHours(nodes), 16);
});

test('assigns letters by execution order, not by array position', () => {
  const nodes = normalizeWorkflow(workflow([node('n3', ['n1']), node('n1', []), node('n2', ['n1'])])).nodes;
  const row = publicWorkflow({ id: 1, name: '顺序', nodes, revision: 'r' });
  const letters = Object.fromEntries(row.nodes.map(item => [item.key, item.letter]));
  assert.deepEqual(letters, { n3: 'B', n1: 'A', n2: 'C' });
  assert.equal(row.node_count, 3);
});

test('rejects a workflow with more nodes than the alphabet allows', () => {
  const nodes = Array.from({ length: MAX_WORKFLOW_NODES + 1 }, (_, index) => node('n' + (index + 1)));
  assert.throws(() => normalizeWorkflow(workflow(nodes)), /最多 26 个任务/);
  assert.equal(normalizeWorkflow(workflow(nodes.slice(0, MAX_WORKFLOW_NODES))).nodes.length, MAX_WORKFLOW_NODES);
});

test('rejects a circular dependency', () => {
  assert.throws(() => normalizeWorkflow(workflow([node('n1', ['n2']), node('n2', ['n1'])])), /循环依赖/);
});

test('rejects a dependency that points at a missing node', () => {
  assert.throws(() => normalizeWorkflow(workflow([node('n1', ['n9'])])), /不存在的任务/);
});

test('requires a description and a valid estimate on every node', () => {
  assert.throws(() => normalizeWorkflow(workflow([{ ...node('n1'), desc: '  ' }])), /需要填写描述/);
  assert.throws(() => normalizeWorkflow(workflow([{ ...node('n1'), estimated_hours: 0 }])), /预计工时无效/);
  assert.throws(() => normalizeWorkflow(workflow([{ ...node('n1'), estimated_hours: 1.234 }])), /预计工时无效/);
  assert.throws(() => normalizeWorkflow(workflow([{ ...node('n1'), pri: '加急' }])), /选择优先级/);
});

test('creates, updates, toggles and soft deletes a workflow with revision checks', () => {
  const db = database();
  const created = changeWorkflow(db, user, { action: 'add', ...workflow(diamond()) });
  assert.equal(created.id, 1);
  assert.equal(created.node_count, 4);
  assert.equal(created.enabled, true);
  assert.equal(listWorkflows(db).length, 1);

  const updated = changeWorkflow(db, user, {
    action: 'update', id: created.id, revision: created.revision,
    ...workflow([node('n1', []), node('n2', ['n1'])]), name: '改名后'
  });
  assert.equal(updated.name, '改名后');
  assert.equal(updated.node_count, 2);
  assert.notEqual(updated.revision, created.revision);

  assert.throws(() => changeWorkflow(db, user, {
    action: 'update', id: created.id, revision: created.revision, ...workflow([node('n1')])
  }), /已被其他人修改/);

  const toggled = changeWorkflow(db, user, { action: 'toggle', id: updated.id, revision: updated.revision });
  assert.equal(toggled.enabled, false);

  changeWorkflow(db, user, { action: 'remove', id: toggled.id });
  assert.equal(listWorkflows(db).length, 0);
});
