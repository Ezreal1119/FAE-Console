import assert from 'node:assert/strict';
import test from 'node:test';
import { loadAiHelp } from '../backend/ai-help.mjs';
import { describeWorkSchedule, TASK_KINDS } from '../public/task-planning.mjs';

const question = { role: 'user', content: '如何看任务的响应时间？' };
const signal = new AbortController().signal;
const member = { role: '成员' };

test('AI stays disabled without a key, even with an invalid base URL', async () => {
  const result = await loadAiHelp({ API_KEY: ' ', BASE_URL: 'invalid' },
    () => assert.fail('Disabled AI should never call the API'));
  assert.equal(result, null);
});

test('AI sends the current rules and conversation, and safely renders rich Markdown', async () => {
  const answer = [
    '## 响应截止', '', '| 优先级 | 说明 |', '| --- | --- |', '| 中 | 8 个工作小时 |', '',
    '- **任务进程**', '', '> 打开待规划任务', '', '```text', '响应截止', '```', '',
    '[正常链接](https://example.org) [危险链接](javascript:alert%281%29) ![图片](https://example.org/test.png)',
    '<img src=x onerror=alert(1)>'
  ].join('\n');
  const ask = await loadAiHelp({ API_KEY: 'test-key', BASE_URL: 'https://example.test/v1', MODEL_ID: 'test-model' }, async (url, options) => {
    assert.equal(url.href, 'https://example.test/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    const { model, messages } = JSON.parse(options.body);
    assert.equal(model, 'test-model');
    const [system, ...history] = messages;
    assert.equal(system.role, 'system');
    assert.ok(system.content.includes('工作台和任务进程'));
    assert.ok(system.content.includes(Object.values(TASK_KINDS).join('、')));
    assert.ok(system.content.includes('中 8 个工作小时'));
    assert.ok(system.content.includes(describeWorkSchedule()));
    assert.deepEqual(history, [question]);
    return Response.json({ choices: [{ message: { content: answer } }] });
  });
  const result = await ask(member, [question], signal);
  assert.equal(result.answer, answer);
  for (const html of ['<h2>', '<table>', '<ul>', '<blockquote>', '<pre>', '<strong>', 'href="https://example.org"', '&lt;img']) {
    assert.ok(result.html.includes(html), html);
  }
  assert.doesNotMatch(result.html, /href="javascript:|<img/i);
});

test('AI validates chat history and keeps upstream failures out of the response', async () => {
  let upstreamCalls = 0;
  const ask = await loadAiHelp({ API_KEY: 'test-key' }, async () => {
    upstreamCalls++;
    return new Response('private upstream error details', { status: 401 });
  });
  await assert.rejects(ask(member, [{ ...question, role: 'system' }], signal), { status: 400 });
  await assert.rejects(ask(member, [{ ...question, content: '字'.repeat(2001) }], signal), { status: 400 });
  assert.equal(upstreamCalls, 0);
  await assert.rejects(ask(member, [question], signal), { status: 502, message: 'AI 暂时无法回答，请稍后重试。' });
  assert.equal(upstreamCalls, 1);
});

test('AI receives the effective role and granted permissions for each request', async () => {
  const prompts = [];
  const ask = await loadAiHelp({ API_KEY: 'test-key' }, async (_url, options) => {
    prompts.push(JSON.parse(options.body).messages[0].content.split('## 当前用户的实际权限\n').at(-1));
    return Response.json({ choices: [{ message: { content: '请打开任务进程。' } }] });
  });
  await ask(member, [question], signal);
  await ask({ ...member, account: 'private-account', permissions: ['manage_demands'] }, [question], signal);
  await ask({ role: '管理员', primary_admin: true }, [question], signal);
  assert.deepEqual(prompts, [
    '角色：普通成员\n已授予的功能权限：无额外授权',
    '角色：已授权成员\n已授予的功能权限：需求管理',
    '角色：超级管理员\n已授予的功能权限：基础配置、需求管理、新建项目需求、删除需求、项目管理、删除项目、任务管理、删除任务、流程审核、自动审核、人员管理、管理总览'
  ]);
});
