import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  canApproveWorkflows, canDeleteProjects, canManageConfig, canManagePeople, canManageProjects,
  isPrimaryAdmin, openAccounts, sessionSeconds
} from './backend/accounts.mjs';
import { loadAiHelp } from './backend/ai-help.mjs';
import { openAttachments } from './backend/attachments.mjs';
import { openOpenApi } from './backend/open-api.mjs';
import { openPersonalFiles } from './backend/personal-files.mjs';
import { MEMBER_IMPORT_LIMIT_BYTES, readMemberWorkbook } from './backend/member-import.mjs';
import { PROJECT_IMPORT_LIMIT_BYTES, buildProjectExportWorkbook, readProjectWorkbook } from './backend/project-import.mjs';
import { seedProjectRequirements, upgradeProjectRequirements } from './backend/project-requirements.mjs';
import { openRecords } from './backend/records.mjs';
import { openSftpStorage } from './backend/sftp-storage.mjs';
import { openStore, RequestError } from './backend/store.mjs';
import { openWecomDirectNotifications, readWecomDirectConfig } from './backend/wecom-direct-notifications.mjs';
import { openWecomNotifications } from './backend/wecom-notifications.mjs';

const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';
const secureCookie = process.env.SECURE_COOKIE === '1' ? '; Secure' : '';
const trustProxy = process.env.TRUST_PROXY === '1';
const sessionCookie = 'fae_console_session';
const dataDirectory = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : fileURLToPath(new URL('./data/', import.meta.url));
const store = openStore(dataDirectory);
upgradeProjectRequirements(store);
if (!store.read().projectRequirementTemplate) {
  await readFile(resolve(dataDirectory, 'npi-stage-seed.json'), 'utf8')
    .then(source => seedProjectRequirements(store, JSON.parse(source)))
    .catch(error => {
      if (error.code !== 'ENOENT') console.error('NPI 项目清单初始化失败：', error.code || error.message);
    });
}
const guidelinesFile = process.env.CREDENTIALS_DIRECTORY
  ? resolve(process.env.CREDENTIALS_DIRECTORY, 'guidelines.json')
  : new URL('./private/guidelines.json', import.meta.url);
const guidelines = await readFile(guidelinesFile, 'utf8').then(source => {
  const document = JSON.parse(source);
  if (document === null) return null;
  if (!document?.title || !Array.isArray(document.sections) || !document.sections.length) {
    throw new Error('行为规范内容不完整');
  }
  return document;
}).catch(error => {
  if (error.code !== 'ENOENT') console.error('行为规范加载失败：', error.code || error.name);
  return null;
});
const accounts = openAccounts(store, process.env, { guidelinesEnabled: guidelines !== null });
const aiHelp = await loadAiHelp(process.env);
const aiHelpCapability = aiHelp ? { aiHelpEnabled: true } : {};
const storage = openSftpStorage(process.env);
const attachments = openAttachments(store, storage);
const personalFiles = openPersonalFiles(store, { cleanupAttachments: attachments.cleanup });
let directConfig;
try { directConfig = readWecomDirectConfig(process.env); }
catch (error) { console.error('企微私聊未启用：', error.message); }
const direct = directConfig ? openWecomDirectNotifications(store, directConfig) : null;
const records = openRecords(store, {
  ...openWecomNotifications(store, process.env.WECOM_GROUP_WEBHOOK_URL), cleanupAttachments: attachments.cleanup,
  enqueueDirectMessage: direct?.enqueue
});
const openApi = openOpenApi(store, records);
records.processAutoPlans();
records.processScheduleReminders();
setInterval(() => {
  try { records.processAutoPlans(); records.processScheduleReminders(); }
  catch (error) { console.error('自动规划巡检失败：', error.message); }
}, 30_000).unref();

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/ai-help.mjs', ['ai-help.mjs', 'text/javascript; charset=utf-8']],
  ['/task-planning.mjs', ['task-planning.mjs', 'text/javascript; charset=utf-8']],
  ['/pinyin.mjs', ['pinyin.mjs', 'text/javascript; charset=utf-8']],
  ['/export.mjs', ['export.mjs', 'text/javascript; charset=utf-8']]
]);
const appVersion = await (async () => {
  const hash = createHash('sha256');
  for (const [, [filename]] of assets) {
    hash.update(filename).update('\0');
    hash.update(await readFile(new URL('./public/' + filename, import.meta.url)));
  }
  return hash.digest('hex').slice(0, 16);
})();
const apiRoutes = new Map([
  ['/api/version', 'GET'],
  ['/api/auth-options', 'GET'], ['/api/login', 'POST'], ['/api/register', 'POST'], ['/api/logout', 'POST'],
  ['/api/me', 'GET'], ['/api/password', 'POST'], ['/api/first-password', 'POST'],
  ['/api/ai/help', 'POST'],
  ['/api/switch-users', 'GET'], ['/api/switch-user', 'POST'],
  ['/api/guidelines', 'GET'], ['/api/guidelines/acknowledge', 'POST'],
  ['/api/admin/accounts', 'GET'], ['/api/admin/add-member', 'POST'],
  ['/api/admin/member-import-template', 'GET'], ['/api/admin/import-members', 'POST'],
  ['/api/admin/reset-account', 'POST'], ['/api/admin/delete-account', 'POST'],
  ['/api/admin/member-wecom', 'POST'],
  ['/api/projects', 'GET'], ['/api/projects/detail', 'GET'],
  ['/api/projects/my-applications', 'GET'],
  ['/api/admin/member-role', 'POST'], ['/api/admin/member-permissions', 'POST'], ['/api/admin/projects', 'GET'], ['/api/admin/projects/change', 'POST'],
  ['/api/admin/open-api-tokens', 'GET'], ['/api/admin/open-api-tokens/create', 'POST'], ['/api/admin/open-api-tokens/revoke', 'POST'],
  ['/api/admin/projects/export-template', 'GET'], ['/api/admin/projects/import-preview', 'POST'], ['/api/admin/projects/import-apply', 'POST'],
  ['/api/admin/projects/detail', 'GET'], ['/api/admin/projects/requirements/change', 'POST'],
  ['/api/admin/projects/requirements/push', 'POST'],
  ['/api/admin/projects/requirements/push-stage', 'POST'],
  ['/api/admin/projects/requirements/push-pending', 'POST'],
  ['/api/admin/projects/attachments', 'POST'], ['/api/admin/projects/attachments/delete', 'POST'],
  ['/api/admin/projects/requirement-template', 'GET'], ['/api/admin/projects/requirement-template/change', 'POST'],
  ['/api/demand-options', 'GET'], ['/api/admin/demand-options', 'POST'], ['/api/demands/dispatch', 'POST'],
  ['/api/demands/mine', 'GET'], ['/api/demands/submission-options', 'GET'], ['/api/demands/submit', 'POST'],
  ['/api/demands/create-project', 'POST'],
  ['/api/admin/workflows', 'GET'], ['/api/admin/workflows/change', 'POST'], ['/api/workflows', 'GET'],
  ['/api/demands/resubmit', 'POST'],
  ['/api/admin/demands/review', 'POST'],
  ['/api/admin/demands/approve-batch', 'POST'],
  ['/api/admin/project-applications', 'GET'], ['/api/admin/project-applications/review', 'POST'],
  ['/api/admin/task-extensions', 'GET'], ['/api/admin/task-extensions/review', 'POST'],
  ['/api/messages', 'GET'], ['/api/messages/read', 'POST'],
  ['/api/workspace', 'GET'], ['/api/workspace/badges', 'GET'], ['/api/workspace/overview', 'GET'], ['/api/people/workload', 'GET'],
  ['/api/tasks/list', 'GET'], ['/api/tasks/board', 'GET'], ['/api/tasks/export', 'GET'],
  ['/api/shares', 'GET'], ['/api/shares/detail', 'GET'],
  ['/api/shares/create', 'POST'], ['/api/shares/update', 'POST'], ['/api/shares/delete', 'POST'],
  ['/api/shares/attachments/delete', 'POST'],
  ['/api/shares/tags', 'POST'], ['/api/shares/tags/delete', 'POST'],
  ['/api/shares/like', 'POST'], ['/api/shares/favorite', 'POST'],
  ['/api/personal-files', 'GET'], ['/api/personal-files/add', 'POST'],
  ['/api/personal-files/rename', 'POST'], ['/api/personal-files/move', 'POST'], ['/api/personal-files/delete', 'POST'],
  ['/api/personal-folders', 'POST'], ['/api/personal-folders/rename', 'POST'],
  ['/api/personal-folders/move', 'POST'], ['/api/personal-folders/delete', 'POST'],
  ['/api/demands/attachments', 'POST'], ['/api/demands/attachments/delete', 'POST'],
  ['/api/tasks/reschedule', 'POST'], ['/api/tasks/plan-preview', 'POST'], ['/api/tasks/start', 'POST'], ['/api/tasks/complete', 'POST'], ['/api/tasks/terminate', 'POST'], ['/api/demands/terminate', 'POST'], ['/api/demands/close', 'POST'], ['/api/tasks/transfer', 'POST'], ['/api/tasks/extend', 'POST'], ['/api/tasks/auto-plan', 'POST'], ['/api/tasks/helpers', 'POST'],
  ['/api/tasks/attachments', 'POST'], ['/api/tasks/attachments/delete', 'POST'], ['/api/tasks/history', 'POST'], ['/api/tasks/comments', 'POST'], ['/api/tasks/comments/change', 'POST'],
  ['/api/tasks/exceptions', 'POST'], ['/api/tasks/exceptions/change', 'POST'],
  ['/api/db', 'POST'], ['/api/upload', 'POST'], ['/api/upload/discard', 'POST']
]);
let importingMembers = false;

class RateLimit {
  constructor() {
    this.entries = new Map();
    this.window = 10 * 60 * 1000;
    const cleanup = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.entries) if (entry.expires <= now) this.entries.delete(key);
    }, this.window);
    cleanup.unref();
  }

  attempt(key, limit) {
    const now = Date.now();
    let entry = this.entries.get(key);
    if (!entry || entry.expires <= now) {
      if (this.entries.size >= 10000 && !entry) throw new RequestError(429, '请求过于频繁，请稍后再试。');
      entry = { count: 0, expires: now + this.window };
      this.entries.set(key, entry);
    }
    if (entry.count >= limit) throw new RequestError(429, '请求过于频繁，请稍后再试。');
    entry.count++;
  }

  clear(key) {
    this.entries.delete(key);
  }
}
const authAttempts = new RateLimit();
const aiHelpAttempts = aiHelp ? new RateLimit() : null;

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}

async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw new RequestError(413, '请求内容超过大小限制。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new RequestError(413, '请求内容超过大小限制。');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, limit = 128 * 1024) {
  const raw = await readBody(req, limit);
  try {
    const data = raw.length ? JSON.parse(raw) : {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new RequestError(400, '无法读取请求内容。');
  }
}

function sessionHeader(token = '') {
  return sessionCookie + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + (token ? sessionSeconds : 0) + secureCookie;
}

function sessionToken(req) {
  const cookie = (req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(sessionCookie + '='));
  return cookie?.slice(sessionCookie.length + 1) || '';
}

function checkOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '请从工作台页面发起操作。');
  if (!req.headers.origin) return;
  let origin;
  try { origin = new URL(req.headers.origin); }
  catch { throw new RequestError(403, '请求来源无效。'); }
  if (origin.host !== req.headers.host) throw new RequestError(403, '请从工作台页面发起操作。');
}

function clientAddress(req) {
  const address = req.socket.remoteAddress;
  if (trustProxy && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) {
    return req.headers['x-forwarded-for'] || address;
  }
  return address;
}

function checkAdminRoutePermission(path, user) {
  if (!path.startsWith('/api/admin/')) return;
  if (path === '/api/admin/member-role' || path === '/api/admin/member-permissions' ||
      path === '/api/admin/projects/export-template' || path === '/api/admin/projects/import-preview' ||
      path === '/api/admin/projects/import-apply' ||
      path === '/api/admin/open-api-tokens' || path === '/api/admin/open-api-tokens/create' ||
      path === '/api/admin/open-api-tokens/revoke') {
    if (!isPrimaryAdmin(user)) throw new RequestError(403, '仅超级管理员可以执行此操作。');
    return;
  }
  if ([
    '/api/admin/accounts', '/api/admin/add-member', '/api/admin/member-import-template',
    '/api/admin/import-members', '/api/admin/reset-account', '/api/admin/delete-account',
    '/api/admin/member-wecom'
  ].includes(path)) {
    if (!canManagePeople(user)) throw new RequestError(403, '无人员管理权限。');
    return;
  }
  if ([
    '/api/admin/demand-options', '/api/admin/workflows', '/api/admin/workflows/change',
    '/api/admin/projects/requirement-template/change'
  ].includes(path)) {
    if (!canManageConfig(user)) throw new RequestError(403, '无基础配置权限。');
    return;
  }
  if (path === '/api/admin/projects/requirement-template') {
    if (!canManageConfig(user) && !canManageProjects(user)) throw new RequestError(403, '无基础配置或项目管理权限。');
    return;
  }
  if (path === '/api/admin/projects/change') {
    if (!canManageProjects(user) && !canDeleteProjects(user)) throw new RequestError(403, '无项目管理或删除项目权限。');
    return;
  }
  if ([
    '/api/admin/projects', '/api/admin/projects/detail',
    '/api/admin/projects/requirements/change', '/api/admin/projects/requirements/push',
    '/api/admin/projects/requirements/push-stage', '/api/admin/projects/requirements/push-pending', '/api/admin/projects/attachments',
    '/api/admin/projects/attachments/delete'
  ].includes(path)) {
    if (!canManageProjects(user)) throw new RequestError(403, '无项目管理权限。');
    return;
  }
  if ([
    '/api/admin/demands/review', '/api/admin/demands/approve-batch', '/api/admin/project-applications', '/api/admin/project-applications/review',
    '/api/admin/task-extensions', '/api/admin/task-extensions/review'
  ].includes(path)) {
    if (!canApproveWorkflows(user)) throw new RequestError(403, '无审核权限。');
    return;
  }
  if (!isPrimaryAdmin(user)) throw new RequestError(403, '仅超级管理员可以执行此操作。');
}

function sessionFor(req, path) {
  const session = accounts.getSession(sessionToken(req));
  if (path === '/api/logout') return session;
  if (!session) throw new RequestError(401, '请先登录。');
  if (!session.impersonating && session.user.must_change_pwd && !['/api/me', '/api/first-password'].includes(path)) {
    throw new RequestError(403, '请先设置首次登录密码。');
  }
  checkAdminRoutePermission(path, session.user);
  return session;
}

function disposition(name) {
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  return "attachment; filename*=UTF-8''" + encoded;
}

async function streamResponse(res, work) {
  const controller = new AbortController();
  const abort = () => { if (!res.writableFinished) controller.abort(); };
  res.once('close', abort);
  try { return await work(controller.signal); }
  finally { res.off('close', abort); }
}

async function download(res, file) {
  await streamResponse(res, signal => storage.read(file, async (stream, transferSignal) => {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': file.size,
      'Content-Disposition': disposition(file.name),
      'Cache-Control': 'private, no-store'
    });
    await pipeline(stream, res, { signal: transferSignal });
  }, signal));
}

function privateApi(url, session, body) {
  const path = url.pathname;
  switch (path) {
    case '/api/me': return { ...accounts.me(session), ...aiHelpCapability };
    case '/api/switch-users': return accounts.listSwitchUsers(session);
    case '/api/switch-user': return { ...accounts.switchUser(session, body), ...aiHelpCapability };
    case '/api/guidelines': return { guidelines };
    case '/api/guidelines/acknowledge':
      accounts.acknowledgeGuidelines(session);
      return {};
    case '/api/password':
    case '/api/first-password':
      accounts.changePassword(session, body, path === '/api/first-password');
      return {};
    case '/api/admin/accounts': return accounts.list(session.user);
    case '/api/admin/member-wecom': return accounts.setWecomUserId(session.user, body);
    case '/api/admin/member-role': return accounts.setAdminRole(session.user, body);
    case '/api/admin/member-permissions': return accounts.setPermissions(session.user, body);
    case '/api/admin/open-api-tokens': return openApi.listTokens(session.user);
    case '/api/admin/open-api-tokens/create': return openApi.createToken(session.user, body);
    case '/api/admin/open-api-tokens/revoke': return openApi.revokeToken(session.user, body);
    case '/api/projects':
    case '/api/admin/projects': return records.projectCatalog();
    case '/api/projects/my-applications': return records.listMyProjectApplications(session.user, url.searchParams.get('id'));
    case '/api/projects/detail':
    case '/api/admin/projects/detail': return records.projectDetail({ id: url.searchParams.get('id'), name: url.searchParams.get('name') });
    case '/api/admin/projects/change': return records.changeProject(session.user, body);
    case '/api/admin/projects/requirements/change': return records.changeProjectRequirement(body);
    case '/api/admin/projects/requirements/push': return records.pushProjectRequirement(session.user, body);
    case '/api/admin/projects/requirements/push-stage': return records.pushProjectStageRequirements(session.user, body);
    case '/api/admin/projects/requirements/push-pending': return records.pushProjectPendingRequirements(session.user, body);
    case '/api/admin/projects/attachments': return records.appendProjectAttachments(session.user, body);
    case '/api/admin/projects/attachments/delete': return records.deleteProjectAttachment(session.user, body);
    case '/api/admin/projects/requirement-template': return records.projectRequirementTemplate();
    case '/api/admin/projects/requirement-template/change': return records.changeProjectTemplateRequirement(body);
    case '/api/demand-options': return records.demandChoices();
    case '/api/admin/demand-options': return records.changeDemandOptions(body);
    case '/api/admin/workflows': return records.workflowTemplates();
    case '/api/admin/workflows/change': return records.changeWorkflowTemplate(session.user, body);
    case '/api/workflows': return records.workflowChoices();
    case '/api/demands/mine': return records.myDemands(session.user);
    case '/api/demands/submission-options': return records.memberDemandChoices(session.user);
    case '/api/demands/submit': return records.submitMemberDemand(session.user, body);
    case '/api/demands/create-project': return records.createProjectDemand(session.user, body);
    case '/api/demands/dispatch': return records.dispatchDemand(session.user, body);
    case '/api/demands/resubmit': return records.resubmitDemand(session.user, body);
    case '/api/admin/demands/review': return records.reviewDemand(session.user, body);
    case '/api/admin/demands/approve-batch': return records.approveDemands(session.user, body);
    case '/api/admin/project-applications': return records.listProjectApplications(session.user, url.searchParams.get('id'));
    case '/api/admin/project-applications/review': return records.reviewProjectApplication(session.user, body);
    case '/api/admin/task-extensions': return records.listTaskExtensions(session.user, url.searchParams.get('id'));
    case '/api/admin/task-extensions/review': return records.reviewTaskExtension(session.user, body);
    case '/api/messages': return records.listMessages(session.user);
    case '/api/workspace': return records.workspace(session.user, url.searchParams.get('handledPage'));
    case '/api/workspace/badges': return records.workspaceBadges(session.user);
    case '/api/workspace/overview': return records.workspaceOverview(session.user);
    case '/api/people/workload': return records.peopleWorkload(session.user);
    case '/api/tasks/list': return records.taskList(session.user, Object.fromEntries(url.searchParams));
    case '/api/shares': return records.listShares(session.user, Object.fromEntries(url.searchParams));
    case '/api/shares/detail': return records.shareDetail(session.user, url.searchParams.get('id'));
    case '/api/shares/create': return records.createShare(session.user, body);
    case '/api/shares/update': return records.updateShare(session.user, body);
    case '/api/shares/delete': return records.deleteShare(session.user, body);
    case '/api/shares/attachments/delete': return records.deleteShareAttachment(session.user, body);
    case '/api/shares/tags': return records.createShareTag(session.user, body);
    case '/api/shares/tags/delete': return records.deleteShareTag(session.user, body);
    case '/api/shares/like': return records.toggleShareLike(session.user, body);
    case '/api/shares/favorite': return records.toggleShareFavorite(session.user, body);
    case '/api/personal-files': return personalFiles.list(session.user, Object.fromEntries(url.searchParams));
    case '/api/personal-files/add': return personalFiles.addFiles(session.user, body);
    case '/api/personal-files/rename': return personalFiles.renameFile(session.user, body);
    case '/api/personal-files/move': return personalFiles.moveFile(session.user, body);
    case '/api/personal-files/delete': return personalFiles.deleteFile(session.user, body);
    case '/api/personal-folders': return personalFiles.createFolder(session.user, body);
    case '/api/personal-folders/rename': return personalFiles.renameFolder(session.user, body);
    case '/api/personal-folders/move': return personalFiles.moveFolder(session.user, body);
    case '/api/personal-folders/delete': return personalFiles.deleteFolder(session.user, body);
    case '/api/tasks/board': return records.taskBoard(session.user);
    case '/api/tasks/export': return records.taskExport(session.user, Object.fromEntries(url.searchParams));
    case '/api/messages/read': return records.markMessagesRead(session.user, body);
    case '/api/demands/attachments': return records.appendDemandAttachments(session.user, body);
    case '/api/demands/attachments/delete': return records.deleteDemandAttachment(session.user, body);
    case '/api/tasks/reschedule': return records.rescheduleTask(session.user, body);
    case '/api/tasks/plan-preview': return records.previewTaskPlan(session.user, body);
    case '/api/tasks/start': return records.startTask(session.user, body);
    case '/api/tasks/complete': return records.completeTask(session.user, body);
    case '/api/tasks/terminate': return records.terminateTask(session.user, body);
    case '/api/demands/terminate': return records.terminateDemandTasks(session.user, body);
    case '/api/demands/close': return records.terminateDemand(session.user, body);
    case '/api/upload/discard': return attachments.discard(session.user, body);
    case '/api/tasks/attachments': return records.appendTaskAttachments(session.user, body);
    case '/api/tasks/attachments/delete': return records.deleteTaskAttachment(session.user, body);
    case '/api/tasks/history': return records.listTaskHistory(session.user, body);
    case '/api/tasks/exceptions': return records.listTaskExceptions(session.user, body);
    case '/api/tasks/exceptions/change': return records.changeTaskException(session.user, body);
    case '/api/tasks/transfer': return records.transferTask(session.user, body);
    case '/api/tasks/extend': return records.extendTask(session.user, body);
    case '/api/tasks/auto-plan': return records.updateAutoPlan(session.user, body);
    case '/api/tasks/helpers': return records.updateTaskHelpers(session.user, body);
    case '/api/tasks/comments': return records.listTaskComments(session.user, body);
    case '/api/tasks/comments/change': return records.changeTaskComment(session.user, body);
    case '/api/admin/add-member': return accounts.addMember(body);
    case '/api/admin/reset-account': return accounts.resetMember(session.user, body);
    case '/api/admin/delete-account':
      accounts.deleteMember(session.user, body.userId);
      void attachments.cleanup();
      return {};
    case '/api/db': return records.query(session.user, body);
    default: throw new RequestError(404, '接口不存在。');
  }
}

async function handleApi(req, res, url, attachmentRoute, demandAttachmentRoute, projectAttachmentRoute, shareAttachmentRoute, personalAttachmentRoute) {
  const path = url.pathname;
  if (path === '/api/version') {
    return sendJson(res, 200, { ok: true, version: appVersion });
  }
  if (path === '/api/auth-options') {
    return sendJson(res, 200, { ok: true, registrationEnabled: accounts.registrationEnabled });
  }
  if (path === '/api/login' || path === '/api/register') {
    const body = await readJson(req);
    const key = path + ':' + clientAddress(req);
    const signIn = path === '/api/login';
    authAttempts.attempt(key, signIn ? 30 : 10);
    const { token, user, guidelinesPending } = signIn ? accounts.signIn(body) : accounts.register(body);
    if (signIn) authAttempts.clear(key);
    return sendJson(res, 200, { ok: true, user, guidelinesPending, ...aiHelpCapability }, { 'Set-Cookie': sessionHeader(token) });
  }

  const session = sessionFor(req, path);
  if (path === '/api/logout') {
    accounts.signOut(session);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionHeader() });
  }
  if (path === '/api/ai/help') {
    if (!aiHelp) throw new RequestError(404, 'AI 问答尚未启用。');
    const { messages } = await readJson(req, 160 * 1024);
    const current = sessionFor(req, path);
    if (res.destroyed) return;
    aiHelpAttempts.attempt(current.actorUser.id, 30);
    const result = await streamResponse(res, signal => aiHelp(current.user, messages, signal));
    if (!res.destroyed) return sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (attachmentRoute) return await download(res, records.attachmentForDownload(session.user, attachmentRoute[1], attachmentRoute[2]));
  if (demandAttachmentRoute) return await download(res, records.demandAttachmentForDownload(session.user, demandAttachmentRoute[1], demandAttachmentRoute[2]));
  if (projectAttachmentRoute) return await download(res, records.projectAttachmentForDownload(session.user, projectAttachmentRoute[1]));
  if (shareAttachmentRoute) return await download(res, records.shareAttachmentForDownload(session.user, shareAttachmentRoute[1], shareAttachmentRoute[2]));
  if (personalAttachmentRoute) return await download(res, personalFiles.fileForDownload(session.user, personalAttachmentRoute[1]));
  if (path === '/api/admin/projects/export-template') {
    const workbook = await buildProjectExportWorkbook(records.projectExportData(session.user));
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Length': workbook.length,
      'Content-Disposition': disposition('项目台账模板.xlsx'),
      'Cache-Control': 'private, no-store'
    });
    return res.end(workbook);
  }
  if (path === '/api/admin/projects/import-preview' || path === '/api/admin/projects/import-apply') {
    const file = await readBody(req, PROJECT_IMPORT_LIMIT_BYTES);
    sessionFor(req, path);
    const parsed = await readProjectWorkbook(file);
    if (res.destroyed) return;
    sessionFor(req, path);
    const data = path === '/api/admin/projects/import-preview'
      ? records.previewProjectImport(session.user, parsed)
      : records.applyProjectImport(session.user, parsed);
    return sendJson(res, 200, { ok: true, ...data });
  }
  if (path === '/api/admin/member-import-template') {
    const template = await readFile(new URL('./backend/templates/member-import.xlsx', import.meta.url));
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Length': template.length,
      'Content-Disposition': disposition('人员导入模板.xlsx'),
      'Cache-Control': 'private, no-store'
    });
    return res.end(template);
  }
  if (path === '/api/admin/import-members') {
    const file = await readBody(req, MEMBER_IMPORT_LIMIT_BYTES);
    sessionFor(req, path);
    if (importingMembers) throw new RequestError(409, '已有人员导入正在处理，请稍后再试。');
    importingMembers = true;
    try {
      const prepared = await accounts.prepareMemberImport(await readMemberWorkbook(file));
      if (res.destroyed) return;
      sessionFor(req, path);
      return sendJson(res, 200, { ok: true, members: accounts.importMembers(prepared) });
    } finally {
      importingMembers = false;
    }
  }
  if (path === '/api/upload') {
    try {
      const result = await streamResponse(res, signal => attachments.upload(
        session.user, url.searchParams.get('kind'), req, signal, () => sessionFor(req, path), url.searchParams.get('id')
      ));
      return sendJson(res, 200, { ok: true, ...result });
    } finally {
      if (!req.readableEnded) req.resume();
    }
  }

  const body = req.method === 'POST' ? await readJson(req) : undefined;
  const current = req.method === 'POST' ? sessionFor(req, path) : session;
  return sendJson(res, 200, { ok: true, ...privateApi(url, current, body) });
}

const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (path === '/favicon.ico' && req.method === 'GET') {
      res.writeHead(204);
      return res.end();
    }
    const asset = assets.get(path);
    if (asset && ['GET', 'HEAD'].includes(req.method)) {
      const [filename, type] = asset;
      const content = await readFile(new URL('./public/' + filename, import.meta.url));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'Content-Length': content.length });
      return res.end(req.method === 'HEAD' ? undefined : content);
    }
    if (path.startsWith('/api/open/v1/')) {
      if (req.method !== 'GET') throw new RequestError(405, '开放 API 仅支持只读 GET 请求。');
      if (path === '/api/open/v1/health') {
        return sendJson(res, 200, { ok: true, ...openApi.health() });
      }
      const auth = openApi.authenticate(req, clientAddress(req));
      const params = Object.fromEntries(url.searchParams);
      if (path === '/api/open/v1/me') {
        return sendJson(res, 200, { ok: true, ...openApi.me(auth) });
      }
      if (path === '/api/open/v1/tasks') {
        return sendJson(res, 200, { ok: true, ...openApi.tasks(auth, params) });
      }
      if (path === '/api/open/v1/workload') {
        return sendJson(res, 200, { ok: true, ...openApi.workload(auth, params) });
      }
      throw new RequestError(404, '开放 API 接口不存在。');
    }
    const attachmentRoute = path.match(/^\/api\/attachments\/(\d+)(?:\/([a-f0-9-]{36}))?$/);
    const demandAttachmentRoute = path.match(/^\/api\/demand-attachments\/(\d+)\/([a-f0-9-]{36})$/);
    const projectAttachmentRoute = path.match(/^\/api\/(?:admin\/)?project-attachments\/([a-f0-9-]{36})$/);
    const shareAttachmentRoute = path.match(/^\/api\/share-attachments\/(\d+)\/([a-f0-9-]{36})$/);
    const personalAttachmentRoute = path.match(/^\/api\/personal-attachments\/([a-f0-9-]{36})$/);
    const method = apiRoutes.get(path) || (attachmentRoute || demandAttachmentRoute || projectAttachmentRoute || shareAttachmentRoute || personalAttachmentRoute ? 'GET' : undefined);
    if (!method) throw new RequestError(404, '页面或接口不存在。');
    if (req.method !== method) throw new RequestError(405, '请求方法不受支持。');
    if (method === 'POST') checkOrigin(req);

    await handleApi(req, res, url, attachmentRoute, demandAttachmentRoute, projectAttachmentRoute, shareAttachmentRoute, personalAttachmentRoute);
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    const known = error instanceof RequestError;
    const status = known ? error.status : 500;
    const message = known ? error.message : '服务暂时不可用，请稍后再试。';
    if (!known) console.error('请求处理失败：', error.code || error.message);
    const isOpenApiPath = String(req.url || '').startsWith('/api/open/v1/');
    const clearCookie = status === 401 && !isOpenApiPath && !['/api/login', '/api/register'].includes(req.url);
    const headers = {
      ...(clearCookie ? { 'Set-Cookie': sessionHeader() } : {}),
      ...(error?.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {})
    };
    sendJson(res, status, { ok: false, error: message, message }, headers);
  }
});

server.listen(port, host, () => {
  console.log('工程小管家 Web · http://' + host + ':' + server.address().port);
});

if (direct) {
  const base = '/internal/wecom-dm/' + directConfig.mode;
  const notificationServer = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    try {
      if (req.url !== base + '/claim' && req.url !== base + '/ack') throw new RequestError(404, '接口不存在。');
      if (req.method !== 'POST') throw new RequestError(405, '请求方法不受支持。');
      if (!direct.authorize(req.headers.authorization)) throw new RequestError(401, '通知接口认证失败。');
      const body = await readJson(req);
      const result = req.url === base + '/claim' ? direct.claim() : direct.acknowledge(body);
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      if (res.destroyed) return;
      if (!(error instanceof RequestError)) console.error('企微私聊请求失败：', error.code || error.name);
      sendJson(res, error instanceof RequestError ? error.status : 500, { ok: false });
    }
  });
  notificationServer.on('error', error => console.error('企微私聊接口无法监听：', error.code || error.name));
  notificationServer.listen(directConfig.port, '127.0.0.1');
}
