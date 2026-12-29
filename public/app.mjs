import { attachmentLabels, exportWeek } from './export.mjs';
import { bindAiHelp } from './ai-help.mjs';
import {
  ACTIVE_TASK_STATUSES, addWorkingDuration, calculateTaskOverdue, effectiveScheduleDeadline, effectiveResponseDeadline, effectiveTaskDeadline, planningOverdueMs, formatPlanningTime,
  DEFAULT_TASK_PRIORITY, formatWorkingDuration, normalizeTaskPriority, plannedCompletion, PRIORITY_RESPONSE_HOURS, TASK_PRIORITIES as PRIORITY,
  TASK_KINDS, taskDateFields, taskDeadlineMs, taskResponseDeadline, taskTimings, WORKDAY_HOURS, workingDuration
} from './task-planning.mjs';
import { pinyinSearchText } from './pinyin.mjs';

const $ = selector => document.querySelector(selector);
const content = $('#content');
const dialog = $('#dialog');
const projectTemplateConfirmDialog = $('#project-template-confirm-dialog');
const taskStartDialog = $('#task-start-dialog');
const taskUploadHistoryDialog = $('#task-upload-history-dialog');
const taskHistoryDialog = $('#task-history-dialog');
const taskExceptionDialog = $('#task-exception-dialog');
const taskExceptionHistoryDialog = $('#task-exception-history-dialog');
const taskTransferDialog = $('#task-transfer-dialog');
const guidelinesDialog = $('#guidelines-dialog');
const guidelinesBody = $('#guidelines-dialog-body');
const guidelinesConfirm = $('#confirm-guidelines');
const guidelinesScrollHint = $('#guidelines-scroll-hint');
const STATUS = ['待规划', '已规划', ...ACTIVE_TASK_STATUSES, '已完成', '已终止', '等待前置'];
const TASK_STATUS_FILTERS = ['待规划', '已规划', ...ACTIVE_TASK_STATUSES, '未完成', '已完成', '已终止', '等待前置'];
const isClosedTask = task => task?.status === '已完成' || task?.status === '已终止';
const setAiHelpEnabled = bindAiHelp(request);
const MEMBER_STATUS = ['在职', '开发中', '会议中', '请假', '出差', '调岗', '已离职'];
const dispatchTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const PAGE_TITLES = { home: '工作台', tasks: '任务进程', taskLink: '任务详情', demands: '需求中心', demandApprovals: '审核事项', messages: '消息中心', projects: '项目管理', projectDetail: '项目详情', projectConfig: '项目配置', demandCatalog: '基础配置', workflowEditor: '任务模板配置', people: '人员中心', board: '数据看板', guidelines: '行为规范', shares: '经验分享', extras: '其他功能', personalFiles: '个人文件存储' };
const attachmentMaxBytes = 100 * 1024 * 1024;
const attachmentMaxLabel = '100 MB';
const dictionaries = { teams: '团队', roles: '岗位' };
const catalogLabels = { proposer: '需求提出方', device_type: '设备类型', project_stage: '项目阶段', task_status: '任务状态', project_manager: '项目经理' };
const catalogTabs = [...Object.entries(catalogLabels).filter(([key]) => key !== 'project_manager'), ['workflow', '任务模板配置']];
const PROJECT_TYPES = ['标准项目', 'SKD', 'CKD'];
const PROJECT_TYPE_CONFIG_LABELS = { 标准项目: '标准项目配置', SKD: 'SKD项目配置', CKD: 'CKD项目配置' };
const projectPages = ['projects', 'projectDetail', 'projectConfig'];
const pageQueryKeys = { taskLink: 'task', projectDetail: 'project', projectConfig: 'project-config' };
const colors = ['#8c9eb9', '#5879e4', '#cc912d', '#26a980', '#8f7ad1'];
const defaultFilters = {
  taskQuery: '', taskStatus: '', taskKind: '', taskPriority: '', taskStage: '', taskTeam: '', taskScope: 'mine', taskQuick: '',
  demandQuery: '', demandProgress: '', demandType: '', demandScope: '', approvalQuery: '', approvalStatus: '待审核',
  projectApprovalQuery: '', projectApprovalStatus: '', projectQuery: '', projectGap: '',
  extensionApprovalQuery: '', extensionApprovalStatus: '',
  messageQuery: '', messageCategory: '',
  peopleQuery: '', peopleTeam: '',
  shareQuery: '', shareScope: 'all', shareTag: '', shareAuthor: '', shareSort: 'latest'
};
const listPageSize = 10;
const firstListPages = { home: 1, tasks: 1, demands: 1, demandApprovals: 1, projectApprovals: 1, extensionApprovals: 1, messages: 1, shares: 1 };
const state = {
  user: null, tasks: [], demands: [], profiles: [], accounts: [], messages: [], unreadMessages: 0, projectApplications: [], taskExtensions: [],
  page: 'home', mode: 'login', approvalTab: 'demands',
  registrationEnabled: false,
  filters: { ...defaultFilters },
  listPages: { ...firstListPages },
  taskSort: null,
  hiddenTaskFields: new Set(),
  catalog: { teams: [], roles: [] },
  demandCatalog: null, demandCatalogError: '', demandCatalogKind: 'proposer',
  openApiTokens: null, openApiUsers: [], openApiTokensError: '',
  workflows: null, workflowError: '', workflowDraft: null, workflowSelected: null, workflowPeople: [],
  projectCatalog: null, projectCatalogError: '', projectDetail: null, projectDetailError: '', projectStageTab: null,
  projectCenterTab: 'list', myProjectApplications: null, myProjectApplicationsError: '',
  projectTemplate: null, projectTemplateError: '', projectTemplateType: '标准项目',
  guidelines: undefined, guidelinesError: '', guidelinesPending: false,
  loadWarnings: [], workspace: null, overview: null, taskList: null, shareList: null, board: null, workload: {}, approvals: null,
  shareExpanded: new Set(),
  personalFolderId: null, personalDrive: null, personalTransfers: []
};
let toastTimer;
let demandCatalogLoad;
let projectCatalogLoad;
let myProjectApplicationsLoad;
let projectDetailLoad;
let projectTemplateLoad;
let guidelinesLoad;
let guidelinesReachedEnd = false;
let refreshVersion = 0;
let taskSearchTimer;
let shareSearchTimer;
let pageRefreshTimer;
const resourceCache = new Map();
const taskDetailsCache = new Map();
const demandDetailsCache = new Map();
const shareDetailCache = new Map();
const pageCacheMs = 30_000;
let authOptionsVersion = 0;
let linkedTaskOpenVersion = 0;

function text(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
const shown = value => text(value == null || value === '' ? '—' : value);
const PERMISSION_ITEMS = [
  { key: 'manage_config', label: '授权基础配置', desc: '访问基础配置，维护选项、任务模板、项目经理名单、项目标准需求模板及团队/岗位选项' },
  { key: 'manage_demands', label: '授权需求管理', desc: '访问需求中心，查看需求、新建需求、派发任务及管理需求文件' },
  { key: 'delete_demands', label: '授权删除需求', desc: '删除可查看且尚未关联任务的需求' },
  { key: 'manage_projects', label: '授权项目管理', desc: '新建项目、推进项目阶段、维护/推送项目需求及管理项目文件' },
  { key: 'delete_projects', label: '授权删除项目', desc: '删除项目及其阶段需求清单和项目文件，已有任务和需求会保留' },
  { key: 'create_project_demands', label: '授权新建项目需求', desc: '在需求中心创建项目需求并免审核派发项目任务' },
  { key: 'manage_tasks', label: '授权任务管理', desc: '查看全员任务、转交任务、删除他人评论' },
  { key: 'delete_tasks', label: '授权删除任务', desc: '删除可查看的任务，异常冻结期间需先处理异常' },
  { key: 'approve_workflows', label: '授权审核', desc: '在「审核事项」处理需求、项目和延期申请，驳回任务异常并接收审核通知' },
  { key: 'auto_approve', label: '授权自动审核', desc: '自己发起的需求、项目、延期等所有流程无需审核，直接通过' },
  { key: 'manage_people', label: '授权人员管理', desc: '添加/导入成员、编辑他人档案、标记离职、删档案、重置密码、绑定企微 ID' },
  { key: 'view_overview', label: '授权管理总览', desc: '登录后工作台改为全局总览，可查看全部任务、需求、项目进展和团队负载' }
];
const primaryAdmin = () => state.user?.is_primary_admin === true;
const hasPerm = key => primaryAdmin() || Boolean(state.user?.permissions?.includes(key));
const canManageConfig = () => hasPerm('manage_config');
const canManageDemands = () => hasPerm('manage_demands');
const canCreateProjectDemands = () => hasPerm('create_project_demands');
const canManageProjects = () => hasPerm('manage_projects');
const canDeleteProjects = () => hasPerm('delete_projects');
const canManageTasks = () => hasPerm('manage_tasks');
const canDeleteTasks = () => hasPerm('delete_tasks');
const demandApprover = () => hasPerm('approve_workflows');
const canAutoApprove = () => hasPerm('auto_approve');
const canManagePeople = () => hasPerm('manage_people');
const canViewOverview = () => hasPerm('view_overview');
const canViewAllTasks = () => canManageTasks() || canViewOverview();
const canViewAllDemands = () => canManageDemands() || demandApprover() || canViewOverview();
const admin = () => canViewAllTasks();
const canSwitchUser = () => state.user?.can_switch_user === true;
const isImpersonating = () => Boolean(state.user?.impersonating);
const accountRole = account => account.is_primary_admin
  ? '超级管理员'
  : (account.permissions?.length ? `已授权 (${account.permissions.length} 项)` : '成员');
const same = (a, b) => a != null && b != null && String(a) === String(b);
const mineProfile = () => state.profiles.find(person => same(person.owner_id, state.user?.id));
const myName = () => mineProfile()?.display_name || state.workspace?.name || state.user?.name || '';
const sortZh = (a, b) => a.localeCompare(b, 'zh-CN');
const unique = values => [...new Set(values.filter(Boolean))].sort(sortZh);
const trimmed = value => String(value ?? '').trim();
const optional = value => trimmed(value) || null;
const taskPriority = value => {
  const priority = normalizeTaskPriority(value);
  return PRIORITY.includes(priority) ? priority : '中';
};
const withHours = value => value == null || value === '' ? '—' : value + 'h';
const hasText = (query, ...fields) => fields.join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
const personFor = account => state.profiles.find(person => same(person.owner_id, account.id));

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5500);
}

async function request(url, options = {}) {
  const session = state.user;
  const response = await fetch(url, {
    method: options.method || 'GET',
    signal: options.signal,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.file || (options.body ? JSON.stringify(options.body) : undefined)
  }).catch(() => { throw new Error('无法连接工作台服务，请稍后再试。'); });
  const type = response.headers.get('Content-Type') || '';
  const data = type.includes('application/json') ? await response.json().catch(() => null) : null;
  if (session !== state.user) throw new Error('登录状态已改变，请重试。');
  if (response.status === 401 && state.user && !options.silentSession) {
    showAuth();
    toast('登录已失效，请重新登录。');
  }
  if (!response.ok || data?.error || data?.ok === false) {
    if (options.silentSession && response.status === 401) return null;
    const error = new Error(data?.message || data?.error || '操作失败，请稍后再试。');
    error.status = response.status;
    throw error;
  }
  if (options.method === 'POST' && session) invalidateWrite(url, options.body);
  return options.download ? response.blob() : data;
}
const post = (url, body = {}) => request(url, { method: 'POST', body });
function db(table, op, payload, id) {
  return post('/api/db', { table, op, payload, eq: id == null ? undefined : ['id', id] });
}
function saveRow(table, row, id) {
  return db(table, id == null ? 'insert' : 'update', row, id).then(result => {
    if (!result?.data?.length) throw new Error('服务器没有保存这条记录，请刷新后重试。');
    return result.data[0];
  });
}

function isoDate(date = new Date()) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part, index) => String(part).padStart(index ? 2 : 4, '0')).join('-');
}
function normalizeTask(row) {
  const originalLocalFile = row.attachPath && /^(?:[a-z]:[\\/]|[\\/])/i.test(row.attachPath);
  const attachments = row.attachments ?? [];
  const files = originalLocalFile && row.attach && !attachments.some(file => file.kind === 'legacy')
    ? [...attachments, { id: null, kind: 'legacy', name: row.attach }]
    : attachments;
  return { ...row, ...taskDateFields(row), attachments: files };
}
function taskDueText(task, at = Date.now()) {
  return formatPlanningTime(effectiveTaskDeadline(task, at), at) || task.dueTime;
}
function overdueParts(task, at = Date.now()) {
  if (blocked(task) || task.status === '已终止') return { planning: null, delivery: null };
  const planning = (task.previous_planning_ms || 0) + (planningOverdueMs(task, at) || 0);
  const total = taskOverdueState(task, at).overdue_ms;
  return { planning, delivery: total == null ? null : Math.max(0, total - planning) };
}
function taskOverdueState(task, at) {
  return task.status === '已完成' ? { is_overdue: task.is_overdue, overdue_ms: task.overdue_ms } : calculateTaskOverdue(task, at);
}
function overdue(task, at = Date.now()) {
  return task.status !== '已完成' && taskOverdueState(task, at).is_overdue === true;
}
function assignedToMe(task) { return same(task.assignee_id, state.user.id); }
function isHelperOnTask(task) {
  return Boolean(Array.isArray(task?.helper_ids) && task.helper_ids.some(uid => same(uid, state.user?.id)) && !assignedToMe(task));
}
function canEditTask(task) { return canManageTasks() || same(task.creator_id ?? task.owner_id, state.user.id); }
function canUpdateTaskProgress(task) { return canEditTask(task) || assignedToMe(task); }
function blocked(task) { return task?.status === '等待前置'; }
function canTransferTask(task) { return !isClosedTask(task) && canManageTasks(); }
function canEditProfile(person) {
  return same(person.owner_id, state.user.id) ||
    (canManagePeople() && !state.accounts.some(account => account.is_primary_admin && same(account.id, person.owner_id)));
}
function canEditTaskClassification(task) {
  return task.demand_id != null ? canManageTasks() : canEditTask(task);
}

function loadCatalog() {
  try {
    const saved = JSON.parse(localStorage.getItem('yxt-web-catalog-' + state.user.id) || '{}');
    return { teams: Array.isArray(saved?.teams) ? saved.teams : [], roles: Array.isArray(saved?.roles) ? saved.roles : [] };
  } catch { return { teams: [], roles: [] }; }
}
function storeCatalog() { localStorage.setItem('yxt-web-catalog-' + state.user.id, JSON.stringify(state.catalog)); }

function showAuth(error = '') {
  const entering = $('#auth-view').hidden;
  setAiHelpEnabled(false);
  cancelPersonalTransfers({ silent: true });
  state.user = null;
  state.tasks = [];
  state.demands = [];
  state.profiles = [];
  state.accounts = [];
  state.messages = [];
  state.unreadMessages = 0;
  state.projectApplications = [];
  state.taskExtensions = [];
  state.approvalTab = 'demands';
  state.demandCatalog = null;
  state.demandCatalogError = '';
  state.demandCatalogKind = 'proposer';
  state.openApiTokens = null;
  state.openApiUsers = [];
  state.openApiTokensError = '';
  state.projectCatalog = null;
  state.projectCatalogError = '';
  state.projectDetail = null;
  state.projectDetailError = '';
  state.projectStageTab = null;
  state.projectTemplate = null;
  state.projectTemplateError = '';
  state.projectTemplateType = '标准项目';
  state.guidelines = undefined;
  state.guidelinesError = '';
  state.guidelinesPending = false;
  guidelinesLoad = undefined;
  state.loadWarnings = [];
  resetPageData();
  state.page = 'home';
  state.filters = { ...defaultFilters };
  state.listPages = { ...firstListPages };
  state.taskSort = null;
  state.hiddenTaskFields.clear();
  document.title = '工程小管家';
  if (projectTemplateConfirmDialog.open) projectTemplateConfirmDialog.close('cancel');
  if (taskStartDialog.open) taskStartDialog.close('cancel');
  if (taskUploadHistoryDialog.open) taskUploadHistoryDialog.close();
  if (taskHistoryDialog.open) taskHistoryDialog.close();
  if (taskExceptionDialog.open) taskExceptionDialog.close();
  if (taskExceptionHistoryDialog.open) taskExceptionHistoryDialog.close();
  if (taskTransferDialog.open) taskTransferDialog.close('cancel');
  dialog.close();
  guidelinesDialog.close();
  content.replaceChildren();
  $('#loading-view').hidden = true;
  $('#workspace').hidden = true;
  $('#auth-view').hidden = false;
  const form = $('#auth-form');
  form.reset();
  setAuthMode('login');
  formError($('#auth-error'), error);
  if (entering) {
    state.registrationEnabled = false;
    $('#auth-tabs').hidden = true;
    void loadAuthOptions();
  }
}
async function loadAuthOptions() {
  const version = ++authOptionsVersion;
  const result = await request('/api/auth-options').catch(() => null);
  if (state.user || version !== authOptionsVersion) return;
  state.registrationEnabled = result?.registrationEnabled === true;
  $('#auth-tabs').hidden = !state.registrationEnabled;
  if (!state.registrationEnabled && state.mode === 'register') {
    const message = $('#auth-error').textContent;
    setAuthMode('login');
    formError($('#auth-error'), message);
  }
}
function setAuthMode(mode) {
  const register = mode === 'register' && state.registrationEnabled;
  state.mode = register ? 'register' : 'login';
  const form = $('#auth-form');
  $('#auth-name').hidden = !register;
  form.elements.name.disabled = !register;
  form.elements.name.required = register;
  form.elements.password.minLength = register ? 6 : 1;
  form.elements.password.autocomplete = register ? 'new-password' : 'current-password';
  $('#auth-title').textContent = register ? '注册工作台账号' : '登录工作台';
  $('#auth-submit').textContent = register ? '注册并登录' : '登录';
  document.querySelectorAll('[data-auth]').forEach(button => {
    const active = button.dataset.auth === state.mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  formError($('#auth-error'), '');
}
function updateSidebarBadges() {
  const msgBadge = $('#nav-messages-badge');
  if (msgBadge) {
    const unread = state.unreadMessages || 0;
    msgBadge.hidden = unread <= 0;
    msgBadge.textContent = unread > 99 ? '99+' : String(unread);
  }
  const appBadge = $('#nav-approvals-badge');
  if (appBadge) {
    const total = demandApprover() ? Object.values(state.approvals ?? {}).reduce((sum, count) => sum + count, 0) : 0;
    appBadge.hidden = total <= 0;
    appBadge.textContent = total > 99 ? '99+' : String(total);
  }
}

function showWorkspace() {
  $('#loading-view').hidden = true;
  $('#auth-view').hidden = true;
  $('#workspace').hidden = false;
  $('[data-page="demandCatalog"]').hidden = !canManageConfig();
  $('[data-page="demandApprovals"]').hidden = !demandApprover();
  $('#sidebar-switch-user').hidden = !canSwitchUser();
  updateSidebarBadges();
  const label = myName() || state.user.name || state.user.account;
  $('#user-name').textContent = label;
  $('#user-account').textContent = state.user.account || '';
  $('#sidebar-password').hidden = primaryAdmin() || isImpersonating();
  const banner = $('#impersonation-banner');
  if (banner) {
    const info = state.user?.impersonating;
    banner.hidden = !info;
    banner.innerHTML = info
      ? `<div class="impersonation-banner-info">
          <span class="impersonation-pill">调试视角</span>
          <span>当前正以 <strong>${text(label)}</strong>（${text(state.user.account)} · ${text(accountRole(state.user))}）身份查看与操作（对方无感知）</span>
        </div>
        <div class="impersonation-banner-actions">
          <button type="button" class="button" data-action="switch-user">切换其他用户</button>
          <button type="button" class="button primary" data-action="switch-user-restore">切回超级管理员</button>
        </div>`
      : '';
  }
  $('#today').dateTime = isoDate();
  $('#today').textContent = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full' }).format(new Date());
}
function linkedTaskId() {
  return new URLSearchParams(location.search).get('task');
}
function linkedShareId() {
  return new URLSearchParams(location.search).get('share');
}
function sharePageUrl(id) {
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('share', String(id));
  return url.href;
}
function setShareLink(id) {
  const url = new URL(location.href);
  if (url.searchParams.get('share') === String(id)) return;
  url.searchParams.set('share', String(id));
  history.replaceState(null, '', url);
}
function clearShareLink() {
  const url = new URL(location.href);
  if (!url.searchParams.has('share')) return;
  url.searchParams.delete('share');
  history.replaceState(null, '', url);
}
function linkedProjectName() {
  return new URLSearchParams(location.search).get('project');
}
function linkedProjectPage() {
  const params = new URLSearchParams(location.search);
  if (params.has('project')) return 'projectDetail';
  if (params.get('project-config') === '1') return 'projectConfig';
  return null;
}
function requestedDeepLink() {
  const params = new URLSearchParams(location.search);
  return {
    page: params.get('page'),
    tab: params.get('tab'),
    demand: params.get('demand'),
    projectApp: params.get('projectApp'),
    extensionApp: params.get('extensionApp')
  };
}
function clearDeepLinkParams() {
  const url = new URL(location.href);
  let changed = false;
  for (const key of ['page', 'tab', 'demand', 'projectApp', 'extensionApp']) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) history.replaceState(null, '', url);
}
async function enter({ user, guidelinesPending, aiHelpEnabled }) {
  state.user = user;
  setAiHelpEnabled(aiHelpEnabled === true);
  state.filters.taskScope = admin() ? 'all' : 'mine';
  state.guidelinesPending = guidelinesPending === true;
  state.catalog = loadCatalog();
  state.hiddenTaskFields = loadHiddenTaskFields();
  if (user.must_change_pwd) {
    $('#loading-view').hidden = true;
    $('#auth-view').hidden = true;
    forcePassword();
    return;
  }
  await enterWorkspace();
}
const UPDATE_POLL_MS = 60_000;
const UPDATE_IDLE_MS = 60_000;
const UPDATE_RESTORE_PAGE_KEY = 'fae-console-restore-page';
let currentAppVersion = null;
let updateAvailable = false;
let lastActivityAt = Date.now();
let reloadingForUpdate = false;

function consumeRestorePage() {
  try {
    const saved = sessionStorage.getItem(UPDATE_RESTORE_PAGE_KEY);
    if (!saved) return null;
    sessionStorage.removeItem(UPDATE_RESTORE_PAGE_KEY);
    if (!Object.hasOwn(pages, saved)) return null;
    if ((saved === 'demandCatalog' || saved === 'projectConfig') && !canManageConfig()) return null;
    if (saved === 'demandApprovals' && !demandApprover()) return null;
    return saved;
  } catch {
    return null;
  }
}

function applyAppUpdate() {
  if (reloadingForUpdate) return;
  reloadingForUpdate = true;
  if (state.user && !['taskLink', 'projectDetail', 'projectConfig'].includes(state.page)) {
    try { sessionStorage.setItem(UPDATE_RESTORE_PAGE_KEY, state.page); } catch {}
  }
  location.reload();
}

function canAutoReloadForUpdate() {
  if (!updateAvailable || reloadingForUpdate) return false;
  if (Date.now() - lastActivityAt < UPDATE_IDLE_MS) return false;
  if (document.querySelector('dialog[open]')) return false;
  if (state.page === 'projectDetail' && state.projectDetail) {
    const stageForm = $('#project-stage-form');
    if (stageForm && Object.keys(projectConfigChanges(stageForm, state.projectDetail.project)).length) return false;
  }
  if (!state.user) {
    const authForm = $('#auth-form');
    if (authForm && [...authForm.elements].some(el => el.tagName === 'INPUT' && el.value.trim())) return false;
  }
  return true;
}

function maybeAutoUpdate() {
  if (canAutoReloadForUpdate()) applyAppUpdate();
}

async function checkAppVersion() {
  if (reloadingForUpdate) return;
  try {
    const response = await fetch('/api/version', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json().catch(() => null);
    const version = data?.version;
    if (typeof version !== 'string' || !version) return;
    if (currentAppVersion === null) {
      currentAppVersion = version;
      return;
    }
    if (version !== currentAppVersion) {
      updateAvailable = true;
      const updateBox = $('#sidebar-update');
      if (updateBox) updateBox.hidden = false;
      maybeAutoUpdate();
    }
  } catch {}
}

async function enterWorkspace() {
  const linkedProj = linkedProjectPage();
  const deepLink = requestedDeepLink();
  if (linkedTaskId() !== null) state.page = 'taskLink';
  else if (linkedProj === 'projectDetail' || (linkedProj === 'projectConfig' && canManageConfig())) state.page = linkedProj;
  else if (linkedShareId() !== null) state.page = 'shares';
  else if (deepLink.page === 'demandApprovals' && demandApprover()) {
    state.page = 'demandApprovals';
    state.approvalTab = ['demands', 'projects', 'extensions'].includes(deepLink.tab) ? deepLink.tab : 'demands';
  } else if (deepLink.demand !== null) {
    state.page = 'demands';
  } else {
    const restored = consumeRestorePage();
    if (restored) state.page = restored;
  }
  showWorkspace();
  content.innerHTML = '<p class="empty">正在读取工作数据…</p>';
  if (state.guidelinesPending) openGuidelinesNotice();
  await openPage();
  if (state.user && !guidelinesDialog.open && linkedShareId() !== null) await openLinkedShare();
  if (!state.user || guidelinesDialog.open || (!deepLink.projectApp && !deepLink.extensionApp && !deepLink.demand)) return;
  clearDeepLinkParams();
  if (deepLink.projectApp && demandApprover()) await openLinkedApproval('projectApplications', deepLink.projectApp);
  else if (deepLink.extensionApp && demandApprover()) await openLinkedApproval('taskExtensions', deepLink.extensionApp);
  else if (deepLink.demand) await openLinkedDemand(deepLink.demand);
}

function readResource(key, load, force = false) {
  const current = resourceCache.get(key);
  if (current?.pending) return current.pending;
  if (!force && current && current.expires > Date.now()) return Promise.resolve(current.value);
  const entry = { value: current?.value, expires: 0 };
  entry.pending = load().then(value => {
    if (resourceCache.get(key) === entry) {
      entry.value = value;
      entry.expires = Date.now() + pageCacheMs;
    }
    return value;
  }).finally(() => { entry.pending = null; });
  resourceCache.delete(key);
  resourceCache.set(key, entry);
  if (resourceCache.size > 150) {
    const oldest = [...resourceCache].find(([candidate, cached]) => candidate !== key && !cached.pending)?.[0];
    if (oldest) resourceCache.delete(oldest);
  }
  return entry.pending;
}

function invalidateResources(...groups) {
  const active = state.page === 'home' ? ['workspace', 'overview']
    : state.page === 'taskLink' ? ['taskDetail']
    : state.page === 'people' ? ['profiles', 'accounts', 'workload']
    : state.page === 'demandApprovals' ? [state.approvalTab === 'projects' ? 'projectApplications'
      : state.approvalTab === 'extensions' ? 'taskExtensions' : 'demands'] : [state.page];
  const refreshPage = active.some(key => groups.includes(key));
  if (refreshPage) refreshVersion++;
  for (const key of resourceCache.keys()) {
    if (groups.includes(key.split(':', 1)[0])) resourceCache.delete(key);
  }
  if (refreshPage || groups.includes('badges')) {
    const session = state.user;
    const page = state.page;
    clearTimeout(pageRefreshTimer);
    pageRefreshTimer = setTimeout(() => {
      if (state.user !== session) return;
      if (refreshPage && page === state.page) void openPage();
      else if (groups.includes('badges')) void loadBadges();
    }, 30);
  }
}

function invalidateWrite(url, body) {
  if (url === '/api/db' && body?.op === 'select') return;
  if (url === '/api/db' && body?.op === 'delete') {
    if (body.table === 'tasks') taskDetailsCache.delete(String(body.eq?.[1]));
    if (body.table === 'demands') demandDetailsCache.delete(String(body.eq?.[1]));
  }
  if ((url === '/api/db' && body?.table === 'profiles') ||
      (url.startsWith('/api/admin/') && /(?:account|member)/.test(url))) {
    invalidateResources('profiles', 'accounts', 'tasks', 'workspace', 'overview', 'workload', 'projects', 'projectDetail', 'board');
    return;
  }
  if (url === '/api/messages/read') {
    if (state.page === 'messages') refreshVersion++;
    resourceCache.delete('messages');
    resourceCache.delete('badges');
    return;
  }
  if (['/api/tasks/history', '/api/tasks/exceptions', '/api/tasks/comments', '/api/tasks/plan-preview'].includes(url)) return;
  if (url.startsWith('/api/shares')) {
    invalidateResources('shares');
    return;
  }
  if (url.startsWith('/api/personal-')) {
    invalidateResources('personalDrive');
    return;
  }
  if (url.startsWith('/api/tasks/') || url.startsWith('/api/demands/') || url.startsWith('/api/admin/') || url === '/api/db') {
    invalidateResources('tasks', 'workspace', 'overview', 'board', 'workload', 'badges', 'messages', 'demands',
      'projectApplications', 'myProjectApplications', 'taskExtensions', 'projectDetail', 'projects', 'taskDetail', 'demandDetail');
    if (url.includes('requirement-template')) invalidateResources('projectTemplate');
    if (url.includes('demand-options')) invalidateResources('demandCatalog');
  }
}

function resetPageData() {
  cancelPersonalTransfers({ silent: true });
  clearTimeout(taskSearchTimer);
  clearTimeout(shareSearchTimer);
  clearTimeout(pageRefreshTimer);
  refreshVersion++;
  resourceCache.clear();
  taskDetailsCache.clear();
  demandDetailsCache.clear();
  shareDetailCache.clear();
  state.shareExpanded.clear();
  Object.assign(state, { workspace: null, overview: null, taskList: null, shareList: null, board: null, workload: {}, approvals: null, loadWarnings: [],
    projectCenterTab: 'list', myProjectApplications: null, myProjectApplicationsError: '', personalFolderId: null, personalDrive: null, personalTransfers: [] });
}

function taskQueryParams(scope = state.filters.taskScope) {
  const { taskQuery, taskStatus, taskKind, taskPriority, taskStage, taskTeam, taskQuick } = state.filters;
  return {
    q: taskQuery.trim().slice(0, 200), status: taskStatus, kind: taskKind, priority: taskPriority, stage: taskStage, team: taskTeam,
    scope, quick: taskQuick, sort: state.taskSort?.key ?? '', direction: state.taskSort?.direction ?? ''
  };
}

function workRequest(key, url, force) {
  return readResource(key, () => request(url, { signal: AbortSignal.timeout(15000) }), force);
}

function approvalSource(field) {
  return field === 'projectApplications' ? '/api/admin/project-applications' : '/api/admin/task-extensions';
}

function currentPageRequests(force) {
  const read = (key, url) => workRequest(key, url, force);
  const records = table => readResource(table, () => db(table, 'select'), force);
  switch (state.page) {
    case 'home': {
      if (canViewOverview()) return [['overview', '管理总览', read('overview', '/api/workspace/overview')]];
      const page = state.listPages.home;
      return [['workspace', '工作台', read('workspace:' + page, '/api/workspace?handledPage=' + page)]];
    }
    case 'tasks': {
      const params = new URLSearchParams({ ...taskQueryParams(), page: state.listPages.tasks });
      return [['taskList', '任务', read('tasks:' + params, '/api/tasks/list?' + params)]];
    }
    case 'taskLink': return [['taskLink', '任务', fetchTaskDetails(linkedTaskId(), force)]];
    case 'demands': return [['demands', '需求', canViewAllDemands() ? records('demands') : read('demands', '/api/demands/mine')]];
    case 'demandApprovals': {
      if (state.approvalTab === 'demands') return [['demands', '需求审核', records('demands')]];
      const field = state.approvalTab === 'projects' ? 'projectApplications' : 'taskExtensions';
      return [[field, '审核', read(field, approvalSource(field))]];
    }
    case 'messages': return [['messages', '消息', read('messages', '/api/messages')]];
    case 'shares': {
      const params = new URLSearchParams({
        q: state.filters.shareQuery.trim().slice(0, 200),
        scope: ['mine', 'favorites'].includes(state.filters.shareScope) ? state.filters.shareScope : 'all',
        tag: state.filters.shareTag,
        author: state.filters.shareAuthor,
        sort: ['likes', 'favorites'].includes(state.filters.shareSort) ? state.filters.shareSort : 'latest',
        page: state.listPages.shares
      });
      return [['shareList', '经验分享', read('shares:' + params, '/api/shares?' + params)]];
    }
    case 'personalFiles': {
      const params = new URLSearchParams();
      if (state.personalFolderId != null) params.set('folder_id', String(state.personalFolderId));
      return [['personalDrive', '个人文件存储', read('personalDrive:' + params, '/api/personal-files?' + params)]];
    }
    case 'people': return [
      ['profiles', '人员档案', records('profiles')],
      ['workload', '人员工作量', read('workload', '/api/people/workload')],
      ...(canManagePeople() ? [['accounts', '账号', read('accounts', '/api/admin/accounts')]] : [])
    ];
    case 'board': return [['board', '看板', read('board', '/api/tasks/board')]];
    default: return [];
  }
}

async function loadBadges(force = false) {
  const session = state.user;
  const pending = workRequest('badges', '/api/workspace/badges', force);
  try {
    const value = await pending;
    if (state.user !== session || resourceCache.get('badges')?.value !== value) return;
    const { unreadCount, approvals } = value;
    state.unreadMessages = unreadCount;
    state.approvals = approvals;
    updateSidebarBadges();
    for (const key of ['demands', 'projects', 'extensions']) {
      const tab = content.querySelector('[data-action=approval-tab][data-id=' + key + ']');
      if (tab) {
        tab.querySelector('.tab-badge')?.remove();
        if (approvals?.[key]) tab.insertAdjacentHTML('beforeend', approvalTabBadge(approvals[key]));
      }
    }
  } catch { /* Keep the most recent successful counts. */ }
}

async function loadPageData({ force = false, partial = false } = {}) {
  const session = state.user;
  const page = state.page;
  const version = ++refreshVersion;
  const requests = currentPageRequests(force);
  if (!requests.length) return;
  const results = await Promise.allSettled(requests.map(row => row[2]));
  if (!session || session !== state.user || page !== state.page || version !== refreshVersion) return;
  state.loadWarnings = [];
  results.forEach((result, index) => {
    const [field, label] = requests[index];
    if (result.status !== 'fulfilled') {
      state.loadWarnings.push(label);
      return;
    }
    const value = result.value;
    switch (field) {
      case 'taskList':
        state.taskList = value;
        state.listPages.tasks = value.page;
        state.tasks = value.items.map(normalizeTask);
        break;
      case 'workspace':
        state.workspace = value;
        state.listPages.home = value.handled.page;
        break;
      case 'overview':
        state.overview = value;
        break;
      case 'shareList':
        state.shareList = value;
        state.listPages.shares = value.page;
        for (const item of value.items ?? []) {
          const cached = shareDetailCache.get(String(item.id));
          if (cached && cached.updated_at !== item.updated_at) shareDetailCache.delete(String(item.id));
        }
        break;
      case 'taskLink': break;
      case 'profiles': state[field] = [...value.data]; break;
      case 'demands':
        state.demands = [...value.data];
        demandDetailsCache.clear();
        break;
      case 'projectApplications':
      case 'taskExtensions': state[field] = [...value.applications]; break;
      case 'accounts': state.accounts = [...value.accounts]; break;
      case 'messages':
        state.messages = value.messages.map(item => ({ ...item }));
        state.unreadMessages = value.unreadCount;
        break;
      case 'workload': state.workload = value.workload; break;
      default: state[field] = value;
    }
  });
  showWorkspace();
  if (partial && !state.loadWarnings.length && page === 'tasks' && $('#task-rows')) {
    syncTaskFilters();
    refreshTaskQuickFilterBar();
    updatePagedList('tasks');
  } else if (partial && !state.loadWarnings.length && page === 'shares' && $('#share-list')) {
    renderShareList();
    if (dialog.open && dialog.classList.contains('share-rank-dialog')) shareRankDialog();
  } else render();
}

async function openPage(force = false) {
  if (!state.user) return;
  void loadBadges(force);
  if (state.page === 'demandCatalog') {
    if (state.demandCatalogKind === 'open_api' && !primaryAdmin()) state.demandCatalogKind = 'proposer';
    if (state.demandCatalogKind === 'workflow') return loadWorkflows(force);
    if (state.demandCatalogKind === 'open_api') return loadOpenApiTokens(force);
    return loadDemandCatalog(force);
  }
  if (state.page === 'workflowEditor') { render(); return; }
  if (state.page === 'projects') return state.projectCenterTab === 'applications'
    ? loadMyProjectApplications(force) : loadProjects(force);
  if (state.page === 'projectDetail') return loadProjectDetail(force);
  if (state.page === 'projectConfig') return loadProjectTemplate(force);
  if (state.page === 'guidelines') {
    render();
    return loadGuidelines();
  }
  return loadPageData({ force });
}

function refresh() {
  clearTimeout(taskSearchTimer);
  clearTimeout(shareSearchTimer);
  demandDetailsCache.clear();
  taskDetailsCache.clear();
  for (const key of resourceCache.keys()) {
    if (key.startsWith('demandDetail:') || key.startsWith('taskDetail:')) resourceCache.delete(key);
  }
  return openPage(true);
}

function action(label, name, id = '', className = 'button') {
  return `<button type="button" class="${className}" data-action="${name}" data-id="${text(id)}">${text(label)}</button>`;
}
function codeCopyButton(code, type) {
  if (!code) return '';
  const label = text(`复制${type}编号`);
  return `<button type="button" class="record-code-copy" data-copy-code="${text(code)}" aria-label="${label}" title="${label}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>
    </svg>
  </button>`;
}
function copyableCode(code, type, markup = shown(code)) {
  return code ? `<span class="copyable-record-code">${markup}${codeCopyButton(code, type)}</span>` : markup;
}
function recordCodeText(code, type, before = '', after = '') {
  return { before, code, type, after };
}
function dialogDescription(description) {
  if (!description || typeof description !== 'object' || !Object.hasOwn(description, 'code')) return text(description);
  return text(description.before) + copyableCode(description.code, description.type) + text(description.after);
}
function heading(title, description = '', actions = '', badge = '') {
  return `<header class="page-header"><div><h1>${text(title)}${badge ? ' ' + badge : ''}</h1>${description ? '<p>' + text(description) + '</p>' : ''}</div><div class="actions">${actions}</div></header>`;
}
function panel(title, body, accessory = '') {
  return `<section class="panel"><header class="panel-header"><h2>${text(title)}</h2>${accessory}</header>${body}</section>`;
}
function stats(items) {
  return `<div class="stats">${items.map(([label, value, detail]) => `<div class="stat"><div class="stat-label">${text(label)}</div><div class="stat-value">${text(value)}</div>${detail ? '<div class="stat-detail">' + text(detail) + '</div>' : ''}</div>`).join('')}</div>`;
}
function tableHeader(header) {
  const { label, sortKey } = typeof header === 'string' ? { label: header } : header;
  if (!sortKey) return `<th scope="col">${text(label)}</th>`;
  const direction = state.taskSort?.key === sortKey ? state.taskSort.direction : null;
  return `<th scope="col"${direction ? ' aria-sort="' + direction + '"' : ''}>
    <button type="button" class="task-sort-button" data-task-sort="${sortKey}">${text(label)}<span class="sort-indicator" aria-hidden="true"></span></button></th>`;
}
function table(headers, rows, empty, bodyId = '') {
  return `<div class="table-wrap"><table><thead><tr>${headers.map(tableHeader).join('')}</tr></thead><tbody${bodyId ? ' id="' + bodyId + '"' : ''}>${rows || emptyRow(headers.length, empty)}</tbody></table></div>`;
}
function emptyRow(columns, message) { return `<tr><td colspan="${columns}" class="empty">${text(message)}</td></tr>`; }
function descCell(value) {
  const tooltip = value ? ` title="${text(value)}"` : '';
  return `<td class="list-desc-cell"><span class="list-desc"${tooltip}>${shown(value)}</span></td>`;
}
const statusVariants = { 已规划: 'pending-dispatch', 待派发: 'pending-dispatch', 开发中: 'start', 测试验证: 'test', 已完成: 'done', 已终止: 'terminated', 等待前置: 'blocked', 在职: 'done', 请假: 'test', 已离职: 'danger' };
function statusBadge(status) {
  return `<span class="tag ${statusVariants[status] || ''}">${shown(status)}</span>`;
}
function taskExceptionBadge(task) {
  return task.exception_active ? '<span class="tag danger task-exception-badge">异常中</span>' : '';
}
function canToggleTaskStatus(task) {
  return ACTIVE_TASK_STATUSES.includes(task.status) && assignedToMe(task);
}
function nextTaskStatus(task) {
  return task.status === '开发中' ? '测试验证' : '开发中';
}
function taskStatusBadges(task, interactive = false) {
  const next = interactive && canToggleTaskStatus(task) ? nextTaskStatus(task) : null;
  const status = next
    ? `<button type="button" class="tag ${statusVariants[task.status]} task-status-toggle" data-action="task-status-toggle" data-id="${text(task.id)}" title="切换为${next}" aria-label="${text(`${task.code} 当前状态为${task.status}，切换为${next}`)}">${text(task.status)}
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5h10m-3-3 3 3-3 3M13 11H3m3-3-3 3 3 3"/></svg>
      </button>`
    : statusBadge(task.status);
  return `<span class="task-status-badges">${status}${taskExceptionBadge(task)}</span>`;
}
function priorityBadge(value, label) {
  const priority = taskPriority(value);
  const variant = { 低: 'done', 中: 'start', 高: 'test', 很高: 'danger', 立即: 'immediate' }[priority];
  return `<span class="tag ${variant}">${text(label ?? priority)}</span>`;
}
function plannedHoursBadge(task, label = '') {
  const hours = withHours(task.planned_hours ?? task.estimated_hours);
  if (hours === '—') return label ? `<span class="tag">${text(label + hours)}</span>` : hours;
  return priorityBadge(task.pri, label + hours);
}
function option(value, selected, label = value) {
  return `<option value="${text(value)}"${value === selected ? ' selected' : ''}>${text(label)}</option>`;
}
function filterSelect(key, label, values, blank) {
  const choices = values.map(value => option(value, state.filters[key])).join('');
  return `<select aria-label="${text(label)}" data-filter="${key}">${option('', state.filters[key], blank)}${choices}</select>`;
}
function search(key, label) {
  return `<input type="search" aria-label="${text(label)}" placeholder="${text(label)}" data-filter="${key}" value="${text(state.filters[key])}">`;
}
function chart(rows, empty, unit = '') {
  if (!rows.length) return `<p class="empty">${text(empty)}</p>`;
  const max = Math.max(1, ...rows.map(([, value]) => value));
  return `<div class="chart-list">${rows.map(([name, value, color, pretty]) => `<div class="chart-row"><span>${text(name)}</span><div class="bar" aria-hidden="true"><i style="width:${Math.max(0, Number(value) / max * 100)}%;${color ? 'background:' + color : ''}"></i></div><span class="chart-value">${text(pretty ?? value + unit)}</span></div>`).join('')}</div>`;
}
function overviewRiskBadges(task) {
  const badges = [];
  if (task.exception_active) badges.push('<span class="tag danger">异常中</span>');
  if (overdue(task)) badges.push('<span class="tag danger">已逾期</span>');
  if (PRIORITY.indexOf(taskPriority(task.pri)) >= PRIORITY.indexOf('高')) badges.push(priorityBadge(task.pri));
  return badges.join('') || '—';
}
function overviewPage() {
  const overview = state.overview ?? { stats: {}, attention: [], projects: [], workload: [], pipeline: {} };
  const metrics = overview.stats ?? {};
  const {
    open = 0, overdue: late = 0, exception = 0, planning = 0, scheduled = 0, pendingDispatch = 0, pendingApproval = 0,
    weeklyCompleted = 0, weeklyHours = 0, weeklyOnTime = 0, weeklyDue = 0, idlePeople = 0, activePeople = 0,
    pendingProjects = 0, pendingExtensions = 0, highPriority = 0, waiting = 0, inProgress = 0
  } = metrics;
  const at = Date.now();
  const attentionRows = (overview.attention ?? []).map(normalizeTask).map(task => `<tr>
      <td>${action(task.code, 'task-detail', task.id, 'link task-code')}</td>
      <td>${shown(task.proj)}</td><td>${shown(task.owner_name)}</td>
      <td>${taskStatusBadges(task, true)}</td><td>${overviewRiskBadges(task)}</td>
      ${taskRemainingCell(task, at)}${descCell(task.desc)}
    </tr>`).join('');
  const projectRows = (overview.projects ?? []).map(project => `<tr>
      <td><a class="link" data-project-link="projectDetail" href="/?project=${encodeURIComponent(String(project.id))}">${text(project.name)}</a></td>
      <td>${shown(project.stage)}</td><td>${shown(project.npi_manager)}</td>
      <td>${project.open}</td><td class="${project.overdue ? 'text-red' : ''}">${project.overdue}</td>
      <td>${project.unpushed_count || '—'}</td><td>${project.prior_incomplete_count || '—'}</td>
    </tr>`).join('');
  const load = (overview.workload ?? []).map(person => [
    person.team ? person.name + ' · ' + person.team : person.name,
    person.hours,
    person.overdue || person.hours > 40 ? '#b02c42' : '#26a980',
    person.count + ' 项 · ' + person.hours + 'h' + (person.overdue ? ' · 逾期 ' + person.overdue : '')
  ]);
  const pipelineItems = [
    ['待审核需求', pendingApproval, 'demands:待审核'],
    ['待派发需求', pendingDispatch, 'demands:待派发'],
    ['项目申请', pendingProjects, demandApprover() ? 'approvals:projects' : 'projects'],
    ['延期申请', pendingExtensions, demandApprover() ? 'approvals:extensions' : 'tasks']
  ];
  const pipelineList = items => (items ?? []).map(item =>
    `<div class="detail-item overview-demand-item">${action(item.code || '需求', 'overview-demand', item.id, 'link')}<span class="muted text-small">${shown(item.proj)}</span><p class="muted text-small">${shown(item.descr)}</p></div>`
  ).join('');
  const pendingApprovalList = pipelineList(overview.pipeline?.pendingApproval);
  const pendingDispatchList = pipelineList(overview.pipeline?.pendingDispatch);
  const weeklyRate = weeklyDue ? Math.round(weeklyOnTime / weeklyDue * 100) + '%' : '—';
  return heading('工作台', (overview.name || myName() ? '你好，' + (overview.name || myName()) + '。' : '') + '当前为全局总览，可查看全部任务、需求、项目和团队负载。',
    action('数据看板', 'go', 'board') + action('刷新', 'refresh')) +
    `<div class="stats stats-overview">${[
      ['进行中任务', open, `已规划 ${scheduled} · 开发/测试 ${inProgress} · 等待前置 ${waiting}`, 'tasks:open'],
      ['逾期任务', late, highPriority ? `高优先级 ${highPriority} 项` : '当前无高优先级积压', 'tasks:overdue'],
      ['异常中', exception, '计时已冻结，需先处理异常', 'tasks:exception'],
      ['待规划', planning, '尚未确认投入工时', 'tasks:planning'],
      ['待派发需求', pendingDispatch, '已通过审核，等待派人', 'demands:待派发'],
      ['待审核', pendingApproval, pendingProjects || pendingExtensions ? `项目 ${pendingProjects} · 延期 ${pendingExtensions}` : '需求审核队列', 'demands:待审核']
    ].map(([label, value, detail, go]) => `<button type="button" class="stat stat-link" data-action="overview-go" data-id="${text(go)}">
      <div class="stat-label">${text(label)}</div>
      <div class="stat-value${(label !== '进行中任务' && Number(value) > 0) ? ' is-alert' : ''}">${text(value)}</div>
      <div class="stat-detail">${text(detail)}</div>
    </button>`).join('')}</div>` +
    `<div class="overview-summary">${[
      ['本周完成', weeklyCompleted + ' 项'],
      ['本周完成工时', weeklyHours + 'h'],
      ['本周按时交付', weeklyRate],
      ['空闲成员', idlePeople + ' / ' + activePeople]
    ].map(([label, value]) => `<div><span>${text(label)}</span><strong>${text(value)}</strong></div>`).join('')}</div>` +
    `<div class="grid-two">${panel('需要关注', table(['任务编号', '项目', '负责人', '状态', '风险', '剩余时间（规划/完成）', '任务描述'], attentionRows, '当前没有逾期、异常或高优先级任务。', 'overview-attention-rows'),
      `<span class="muted text-small">${overview.attentionTotal > (overview.attention ?? []).length ? `前 ${(overview.attention ?? []).length} / 共 ${overview.attentionTotal} 项` : `${overview.attentionTotal ?? 0} 项`}</span>`)}
    ${panel('待处理事项', `<div class="overview-pipeline">${pipelineItems.map(([label, value, go]) =>
      `<button type="button" class="overview-pipeline-item" data-action="overview-go" data-id="${text(go)}"><span>${text(label)}</span><strong>${text(value)}</strong></button>`).join('')}</div>` +
      (pendingApprovalList || pendingDispatchList
        ? `<div class="details-list">${pendingApprovalList}${pendingDispatchList}</div>`
        : '<p class="empty">当前没有待审核或待派发需求。</p>'))}</div>` +
    `<div class="grid-two">${panel('项目进展', table(['项目', '阶段', 'NPI', '进行中', '逾期', '未部署', '前置未完'], projectRows, '暂无项目。', 'overview-project-rows'),
      action('全部项目', 'go', 'projects', 'link'))}
    ${panel('团队负载', chart(load, '暂无在职成员。'), `<span class="muted text-small">按进行中计划/预计工时排序</span>`)}</div>`;
}
function workspacePage() {
  if (canViewOverview()) return overviewPage();
  const { stats: metrics, todo } = state.workspace ?? { stats: {}, todo: [] };
  const { active = 0, overdue: late = 0, weeklyCompleted = 0, weeklyHours = 0 } = metrics;
  const weeklyTotal = weeklyCompleted + active;
  const weeklyRate = weeklyTotal ? Math.round(weeklyCompleted / weeklyTotal * 100) + '%' : '—';
  const weeklyRateDetail = weeklyTotal ? `完成 ${weeklyCompleted} / 共 ${weeklyTotal} 项` : '本周暂无任务';
  const weeklyHoursDetail = weeklyCompleted ? `已完成 ${weeklyCompleted} 项 · 按规划工时` : '本周暂无已完成任务';
  const queue = todo.map(normalizeTask);
  const at = Date.now();
  const headers = ['任务编号', '项目', '项目阶段', '状态', '优先级', '剩余时间（规划/完成）', '任务描述'];
  const rows = queue.map(task => `<tr>
      <td>${action(task.code, 'task-detail', task.id, 'link task-code')}</td><td>${shown(task.proj)}</td>
      <td>${shown(task.project_stage)}</td><td>${taskStatusBadges(task, true)}</td><td>${priorityBadge(task.pri)}</td>
      ${taskRemainingCell(task, at)}
      ${descCell(task.desc)}
    </tr>`).join('');
  const todoCount = `<span class="muted text-small">${active > queue.length ? `前 ${queue.length} / 共 ${active} 项` : `${active} 项`}</span>`;
  return heading('工作台', myName() ? '你好，' + myName() : '', action('数据看板', 'go', 'board')) +
    stats([
      ['我的待办', active],
      ['我的逾期任务', late],
      ['本周完成工时', weeklyHours + 'h', weeklyHoursDetail],
      ['本周工作完成率', weeklyRate, weeklyRateDetail]
    ]) +
    panel('我的待办', table(headers, rows, '暂无待办任务', 'todo-rows'), todoCount) +
    pagedListPanel('home');
}

const taskTimingFields = [
  ['response_ms', '任务响应用时'],
  ['execution_ms', '执行用时'],
  ['delivery_ms', '交付总用时'],
  ['exception_ms', '累计异常时间']
];
const taskListTimingFields = [...taskTimingFields, ['is_overdue', '是否逾期'], ['overdue_ms', '累计逾期时间']];
function formatTaskTimingValue(key, value) {
  if (key === 'is_overdue') return value == null ? '—' : value ? '是' : '否';
  return formatWorkingDuration(value);
}
function taskTimingValue(task, key, value) {
  return `<span data-task-timing-id="${text(task.id)}" data-task-timing="${key}">${formatTaskTimingValue(key, value)}</span>`;
}
const taskColumns = [
  { key: 'code', label: '任务编号', cell: task => `<td>${action(task.code, 'task-detail', task.id, 'link task-code')}${isHelperOnTask(task) ? '<span class="tag start" style="margin-left:5px;">协助</span>' : ''}${task.blocked ? '<small class="text-red">阻塞</small>' : ''}</td>` },
  { key: 'proj', label: '项目', cell: task => `<td>${shown(task.proj)}</td>` },
  { key: 'project_stage', label: '项目阶段', sortKey: 'project_stage', cell: task => `<td>${shown(task.project_stage)}</td>` },
  { key: 'status', label: '状态', cell: task => `<td>${taskStatusBadges(task, true)}</td>` },
  { key: 'pri', label: '优先级', sortKey: 'pri', cell: task => `<td>${priorityBadge(task.pri)}</td>` },
  { key: 'owner_name', label: '负责人', adminOnly: true, cell: task => `<td>${shown(task.owner_name)}</td>` },
  { key: 'desc', label: '任务描述', cell: task => descCell(task.desc) },
  { key: 'plannedStart', label: '计划开始时间', cell: task => `<td class="task-date">${shown(formatPlanningTime(task.planned_start_at))}</td>` },
  { key: 'startTime', label: '实际开始时间', sortKey: 'startTime', cell: task => `<td class="task-date">${shown(task.startTime)}</td>` },
  { key: 'dueTime', label: '计划完成时间', sortKey: 'dueTime', cell: taskDeadlineCell },
  { key: 'endDate', label: '完成时间', sortKey: 'endTime', cell: task => `<td class="task-date">${shown(task.endTime)}</td>` },
  ...taskListTimingFields.map(([key, label]) => ({
    key, label, sortKey: key, cell: (task, _isOverdue, _at, timings) =>
      `<td class="task-date">${taskTimingValue(task, key, timings[key])}</td>`
  })),
  { key: 'demand_proposer', label: '需求来源', cell: task => `<td>${shown(task.demand_proposer)}</td>` },
  { key: 'demand_creator_name', label: '需求创建人', cell: task => `<td>${shown(task.demand_creator_name)}</td>` },
  { key: 'dispatched_by_name', label: '需求派发人', cell: task => `<td>${shown(task.dispatched_by_name)}</td>` },
  { key: 'requirement_files', label: '需求文件', cell: task => `<td>${task.has_requirement_files ? action('点击查看', 'task-req-files', task.id, 'link') : '<span class="muted">无</span>'}</td>` },
  { key: 'delivery_files', label: '交付文件', cell: task => `<td>${task.has_delivery_files ? action('点击查看', 'task-upload-history', task.id, 'link') : '<span class="muted">无</span>'}</td>` },
  { key: 'result', label: '完成结果', cell: task => descCell(task.result) },
  { key: 'history', label: '修改记录', cell: task => `<td>${(task.history_count ?? 0) > 0 ? action('点击查看', 'task-history', task.id, 'link') : '<span class="muted">无</span>'}</td>` },
  { key: 'exceptions', label: '异常记录', cell: task => `<td>${task.exception_count > 0 ? action('点击查看', 'task-exception-history', task.id, 'link') : '<span class="muted">无</span>'}</td>` }
];
const taskDisplayFields = taskColumns;
const requiredTaskFields = new Set(['code', 'proj', 'status']);
const taskDisplayStorageKey = () => 'yxt-web-task-display-' + state.user.id;
const taskSortDefaults = {
  project_stage: 'ascending', pri: 'descending', dueTime: 'ascending', startTime: 'ascending', endTime: 'ascending',
  ...Object.fromEntries(taskListTimingFields.map(([key]) => [key, 'descending']))
};

function loadHiddenTaskFields() {
  try {
    const saved = JSON.parse(localStorage.getItem(taskDisplayStorageKey()));
    if (Array.isArray(saved)) {
      return new Set(taskDisplayFields.filter(({ key }) => !requiredTaskFields.has(key) && saved.includes(key)).map(({ key }) => key));
    }
  } catch { /* The list can still be configured for this session. */ }
  return new Set(['endDate']);
}

function canShowTaskField(field) {
  return !field.adminOnly || admin();
}

function visibleTaskColumns() {
  return taskColumns.filter(column => canShowTaskField(column) &&
    (requiredTaskFields.has(column.key) || !state.hiddenTaskFields.has(column.key)));
}

function taskDisplayOptions() {
  const displayFields = taskDisplayFields.filter(canShowTaskField);
  const fields = displayFields.map(({ key, label }) => {
    const required = requiredTaskFields.has(key);
    return `<label>
      <input type="checkbox" name="${key}"${required || !state.hiddenTaskFields.has(key) ? ' checked' : ''}${required ? ' disabled' : ''}>
      <span>${text(label)}${required ? ' <small class="muted">始终显示</small>' : ''}</span>
    </label>`;
  }).join('');
  modalForm('显示选项', '', `<div class="form-grid task-display-options">${fields}</div>`, values => {
    for (const { key } of displayFields) {
      if (requiredTaskFields.has(key)) continue;
      if (Object.hasOwn(values, key)) state.hiddenTaskFields.delete(key);
      else state.hiddenTaskFields.add(key);
    }
    try { localStorage.setItem(taskDisplayStorageKey(), JSON.stringify([...state.hiddenTaskFields])); }
    catch { /* Keep the selected fields for this session. */ }
    const columns = visibleTaskColumns();
    if (state.taskSort && !columns.some(column => column.sortKey === state.taskSort.key)) {
      state.taskSort = null;
      state.listPages.tasks = 1;
    }
    $('#task-rows').closest('table').tHead.rows[0].innerHTML = columns.map(tableHeader).join('');
    updatePagedList('tasks');
  }, { submit: '应用' });
}

function taskAutoPlanDialog() {
  const current = state.user?.auto_plan ?? { enabled: false, default_hours: null };
  const fields = `<div class="stack">
    <label class="auto-plan-toggle">
      <input type="checkbox" name="enabled"${current.enabled ? ' checked' : ''}>
      <span><strong>开启自动规划</strong><small class="muted">响应截止时间结束时若仍未手动开始规划，自动进入开发中</small></span>
    </label>
    <div class="field auto-plan-field" data-auto-plan-field>
      ${workDurationField('未设定预计工时时的默认工时（选填，上限 8 小时）', 'default_hours', current.default_hours, {
        max: 8, placeholder: '留空则仅对派发人已设定预计工时的任务生效'
      })}
      <p class="muted text-small" style="margin:4px 0 0;">若派发人已设定预计工时，将优先按派发人设定的预计工时自动开始（不受 8 小时上限限制）；若派发人未设定，填写此处后将按默认工时自动开始，留空则不自动规划。</p>
    </div>
  </div>`;
  const form = modalForm('自动规划', '响应截止前未手动规划时由系统自动进入开发中', fields, async values => {
    const enabled = Object.hasOwn(values, 'enabled');
    const defaultHours = workDurationHours(form.elements.default_hours);
    if (defaultHours !== null) {
      if (!Number.isFinite(defaultHours) || defaultHours < 0.01 || defaultHours > 8 ||
          defaultHours !== Number(defaultHours.toFixed(2))) {
        throw new Error('默认工时须在 0.01 到 8 小时之间，最多两位小数。');
      }
    }
    const result = await post('/api/tasks/auto-plan', { enabled, default_hours: defaultHours });
    state.user = { ...state.user, auto_plan: result.auto_plan };
    render();
    toast(enabled ? '已开启自动规划。' : '已关闭自动规划。');
  }, { submit: '保存设置' });
  const enabledBox = form.elements.enabled;
  const defaultInput = form.elements.default_hours;
  const defaultWrap = form.querySelector('[data-auto-plan-field]');
  const syncState = () => {
    defaultInput.disabled = !enabledBox.checked;
    defaultWrap.querySelector('[data-work-duration-unit]').disabled = !enabledBox.checked;
    defaultWrap?.classList.toggle('is-dimmed', !enabledBox.checked);
  };
  enabledBox.addEventListener('change', syncState);
  syncState();
}

const desktopBlockedPreviewExtensions = new Set([
  '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.ps1', '.psm1', '.reg', '.app',
  '.command', '.sh', '.dll', '.cpl', '.hta', '.lnk', '.pif', '.msc',
  '.msp', '.mst', '.jar', '.jnlp', '.chm', '.url', '.scf',
  '.settingcontent-ms', '.library-ms', '.appref-ms', '.gadget',
  '.inf', '.ins', '.isp', '.iso', '.img', '.vhd', '.vhdx', '.dmg',
  '.pkg', '.action', '.workflow', '.applescript', '.scpt',
  '.html', '.htm', '.xhtml', '.mht', '.mhtml', '.svg', '.swf',
  '.apk', '.ipa', '.deb', '.rpm'
]);

function canDesktopPreviewAttachment(name) {
  if (typeof window.faeDesktop?.previewAttachment !== 'function') return false;
  const cleaned = String(name ?? '').trim().replace(/[. ]+$/g, '');
  const dot = cleaned.lastIndexOf('.');
  if (dot > 0 && desktopBlockedPreviewExtensions.has(cleaned.slice(dot).toLowerCase())) return false;
  return true;
}

function attachmentPreviewButton(url, name, cls = 'button') {
  if (!canDesktopPreviewAttachment(name)) return '';
  return `<button type="button" class="${cls}" data-action="attachment-preview" data-preview-url="${text(url)}" data-preview-name="${text(name || '')}">预览</button>`;
}

function attachmentUrl(taskId, fileId) {
  return '/api/attachments/' + encodeURIComponent(taskId) + '/' + encodeURIComponent(fileId);
}
function demandAttachmentUrl(demandId, fileId) {
  return '/api/demand-attachments/' + encodeURIComponent(demandId) + '/' + encodeURIComponent(fileId);
}
function taskFiles(task, kind, { allowAppend = true } = {}) {
  const links = task.attachments.filter(file => file.kind === kind).map(file => {
    if (!file.id) return `<div>${text(file.name)} <small class="muted">桌面本地附件</small></div>`;
    const url = attachmentUrl(task.id, file.id);
    const preview = attachmentPreviewButton(url, file.name, 'link');
    return `<div class="inline-file-row"><a class="link" href="${url}" download>${text(file.name)}</a>${preview}</div>`;
  });
  const canAppend = allowAppend && (kind === 'requirement' ? task.canAppendRequirement : kind === 'delivery' && task.canAppendDelivery);
  if (canAppend) links.push(action('补传' + attachmentLabels[kind], 'task-attachment-append', JSON.stringify([task.id, kind]), 'link'));
  return links.join('') || '—';
}
function taskDeliveryCountdownState(task, at = Date.now()) {
  const frozenAt = Date.parse(task.exception_active?.started_at);
  const paused = Number.isFinite(frozenAt) && frozenAt <= at;
  const clockAt = paused ? frozenAt : at;
  const deadline = taskDeadlineMs(task, clockAt);
  if (deadline == null) return null;
  const { label, overdue } = taskDeadlineCountdown(deadline, clockAt);
  return { label: `${paused ? '已暂停 · ' : ''}${label}`, overdue };
}
function taskRemainingState(task, at = Date.now()) {
  if (task.status === '待规划') {
    const due = Date.parse(effectiveScheduleDeadline(task, at) ?? effectiveResponseDeadline(task, at));
    if (!Number.isFinite(due)) return { text: '—', overdue: false };
    const { label, overdue } = taskDeadlineCountdown(due, at);
    return { text: (task.schedule_due_at ? '排期 ' : '') + label, overdue };
  }
  if (task.early_started && !task.planned_due_at && ACTIVE_TASK_STATUSES.includes(task.status)) {
    return { text: '待前置完成', overdue: false };
  }
  const countdown = taskDeliveryCountdownState(task, at);
  return countdown ? { text: countdown.label, overdue: countdown.overdue } : { text: '—', overdue: false };
}
function taskRemainingCell(task, at = Date.now()) {
  const { text: label, overdue: isOverdue } = taskRemainingState(task, at);
  return `<td data-task-remaining="${text(task.id)}" class="task-date${isOverdue ? ' task-due-date text-red' : ''}">${text(label)}</td>`;
}
function taskDeadlineMarkup(task, at = Date.now(), showCountdown = false) {
  if (task.early_started && !task.planned_due_at && ACTIVE_TASK_STATUSES.includes(task.status)) {
    const suffix = task.planned_hours != null ? ` +${task.planned_hours}h` : '';
    return `<span class="muted">前置完成后${text(suffix)}</span>`;
  }
  const due = task.status === '待规划' && task.schedule_due_at
    ? '排期截止 ' + formatPlanningTime(effectiveScheduleDeadline(task, at), at)
    : taskDueText(task, at);
  if (showCountdown && ACTIVE_TASK_STATUSES.includes(task.status)) {
    const countdown = taskDeliveryCountdownState(task, at);
    if (!countdown) return shown(due);
    return `${shown(due)}<small class="muted${countdown.overdue ? ' text-red' : ''}">（${text(countdown.label)}）</small>`;
  }
  const { is_overdue: isOverdue, overdue_ms: ms } = taskOverdueState(task, at);
  if (task.status !== '已完成' && isOverdue) {
    const label = task.status === '待规划' ? (task.schedule_due_at ? '排期逾期' : '规划逾期') : '累计逾期';
    if (task.schedule_origin_at && task.status !== '待规划') {
      const { planning, delivery } = overdueParts(task, at);
      const parts = [planning && '排期逾期 ' + formatWorkingDuration(planning),
        delivery && '交付逾期 ' + formatWorkingDuration(delivery)].filter(Boolean).join(' · ');
      return `<div class="task-due-wrap"><span>${shown(due)}</span><span class="overdue-badge">${text(parts)}</span></div>`;
    }
    const duration = ms == null ? '' : ` ${formatWorkingDuration(ms)}`;
    return `<div class="task-due-wrap"><span>${shown(due)}</span><span class="overdue-badge">${label}${duration}</span></div>`;
  }
  return shown(due);
}
function taskDeadlineCell(task, isOverdue, at = Date.now()) {
  return `<td data-task-deadline="${text(task.id)}" class="task-date task-due-date${isOverdue ? ' text-red' : ''}">${taskDeadlineMarkup(task, at)}</td>`;
}
function taskRows(tasks) {
  const columns = visibleTaskColumns();
  const at = Date.now();
  return tasks.map(task => {
    const overdueState = taskOverdueState(task, at);
    const isOverdue = task.status !== '已完成' && overdueState.is_overdue === true;
    const timings = { ...taskTimings(task, at), ...overdueState };
    return `<tr>${columns.map(column => column.cell(task, isOverdue, at, timings)).join('')}</tr>`;
  }).join('');
}
function taskQuickFilterBar() {
  const counts = state.taskList?.counts ?? {};
  const items = [
    { id: 'planning', label: '待规划', tone: '' },
    { id: 'overdue', label: '已逾期', tone: 'is-danger' },
    { id: 'exception', label: '异常中', tone: 'is-danger' },
    { id: 'high_priority', label: '高优先级', tone: 'is-warn' },
    ...(canManageTasks() || canManageDemands() ? [{ id: 'dispatched', label: '我派发的', tone: 'is-warn' }] : [])
  ];
  return `<div class="task-quick-filters" id="task-quick-filters" role="group" aria-label="快捷筛选">${items.map(({ id, label, tone }) => {
    const count = counts[id] ?? 0;
    const active = state.filters.taskQuick === id;
    const countClass = count === 0 ? 'is-zero' : tone;
    return `<button type="button" class="quick-filter-btn${tone ? ' ' + tone : ''}" data-action="task-quick-filter" data-id="${id}" aria-pressed="${active}"><span>${label}</span><span class="quick-filter-count${countClass ? ' ' + countClass : ''}">${count}</span></button>`;
  }).join('')}</div>`;
}
function refreshTaskQuickFilterBar() {
  const el = $('#task-quick-filters');
  if (el) el.outerHTML = taskQuickFilterBar();
}
function taskDeadlineCountdown(due, at) {
  const remainingMs = due - at;
  const overdue = remainingMs < 0;
  const totalMinutes = Math.floor(Math.abs(remainingMs) / 60_000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;
  const duration = [days && `${days}天`, hours && `${hours}小时`, `${minutes}分`].filter(Boolean).join('');
  return { label: `${overdue ? '已超时' : '剩余'} ${duration}`, overdue };
}
function updateTaskClocks() {
  if (!state.user) return;
  const at = Date.now();
  const clocks = document.querySelectorAll('[data-task-deadline], [data-task-remaining], [data-task-freeze-start], [data-task-timing], [data-task-response-due]');
  if (clocks.length) {
    const rows = [...state.tasks, ...(state.workspace?.todo ?? []).map(normalizeTask),
      ...(state.workspace?.handled.items ?? []).map(normalizeTask),
      ...(state.overview?.attention ?? []).map(normalizeTask), ...taskDetailsCache.values()];
    const tasks = new Map();
    for (const task of rows) {
      const key = String(task.id);
      const prev = tasks.get(key);
      if (!prev || (task.version ?? 0) >= (prev.version ?? 0)) tasks.set(key, task);
    }
    const timings = new Map();
    for (const clock of clocks) {
      if (clock.dataset.taskRemaining) {
        const task = tasks.get(clock.dataset.taskRemaining);
        if (!task) continue;
        const { text: label, overdue: isOverdue } = taskRemainingState(task, at);
        clock.textContent = label;
        clock.classList.toggle('task-due-date', isOverdue);
        clock.classList.toggle('text-red', isOverdue);
        continue;
      }
      if (clock.dataset.taskResponseDue) {
        const { label, overdue } = taskDeadlineCountdown(Number(clock.dataset.taskResponseDue), at);
        clock.textContent = `（${label}）`;
        clock.classList.toggle('text-red', overdue);
        continue;
      }
      if (clock.dataset.taskTiming) {
        const id = clock.dataset.taskTimingId;
        const task = tasks.get(id);
        if (!task) continue;
        if (!timings.has(id)) timings.set(id, { ...taskTimings(task, at), ...taskOverdueState(task, at) });
        const key = clock.dataset.taskTiming;
        clock.textContent = formatTaskTimingValue(key, timings.get(id)[key]);
        continue;
      }
      if (clock.dataset.taskFreezeStart) {
        const elapsed = workingDuration(Date.parse(clock.dataset.taskFreezeStart), at);
        clock.textContent = formatWorkingDuration(elapsed + Number(clock.dataset.taskFreezeBase || 0));
        continue;
      }
      const task = tasks.get(clock.dataset.taskDeadline);
      if (!task) continue;
      const showCountdown = clock.hasAttribute('data-task-delivery-countdown');
      clock.classList.toggle('text-red', !showCountdown && overdue(task, at));
      clock.innerHTML = taskDeadlineMarkup(task, at, showCountdown);
    }
  }
  if (taskStartDialog.open) updateStartDialogDuePreview();
}
function syncTaskFilters() {
  for (const [key, choices, label] of [
    ['taskStage', state.taskList?.stages, '全部阶段'],
    ['taskTeam', state.taskList?.teams, '全部团队']
  ]) {
    const select = content.querySelector('[data-filter=' + key + ']');
    if (!select) continue;
    const values = unique([...(choices ?? []), state.filters[key]]);
    const options = option('', state.filters[key], label) + values.map(value => option(value, state.filters[key])).join('');
    if (select.innerHTML !== options) select.innerHTML = options;
  }
}
function tasksPage() {
  const scope = admin() ? `<select aria-label="任务范围" data-filter="taskScope">${option('all', state.filters.taskScope, '所有任务')}${option('mine', state.filters.taskScope, '我负责的任务')}</select>` : '';
  const kind = `<select aria-label="按任务类型筛选" data-filter="taskKind">
    ${option('', state.filters.taskKind, '全部任务类型')}
    ${Object.entries(TASK_KINDS).map(([value, label]) => option(value, state.filters.taskKind, label)).join('')}
  </select>`;
  const priority = filterSelect('taskPriority', '按优先级筛选', PRIORITY, '全部优先级');
  const stage = filterSelect('taskStage', '按项目阶段筛选', unique([...(state.taskList?.stages ?? []), state.filters.taskStage]), '全部阶段');
  const team = admin() ? filterSelect('taskTeam', '按负责人团队筛选', unique([...(state.taskList?.teams ?? []), state.filters.taskTeam]), '全部团队') : '';
  const placeholder = admin() ? '搜索任务编号、需求编号、描述、项目、设备类型、负责人或工号' : '搜索任务编号、描述、项目或设备类型';
  const toolbar = `${taskQuickFilterBar()}<div class="toolbar">${search('taskQuery', placeholder)}${filterSelect('taskStatus', '按任务状态过滤', TASK_STATUS_FILTERS, '全部状态')}${kind}${priority}${stage}${team}${scope}</div>`;
  const autoPlanEnabled = state.user?.auto_plan?.enabled === true;
  const autoPlanBtn = `<button type="button" class="button${autoPlanEnabled ? ' primary' : ''}" data-action="task-auto-plan">${autoPlanEnabled ? '自动规划 · 已开启' : '自动规划'}</button>`;
  return heading(PAGE_TITLES.tasks, '跟进任务分工、进度和交付记录。', action('刷新', 'refresh') + action('显示选项', 'task-display-options') + autoPlanBtn
    /* + action('导出本周任务', 'export-week') + action('＋ 新建任务', 'task-new', '', 'button primary') */) +
    pagedListPanel('tasks', toolbar);
}

const demandHeaders = ['需求编码', '项目', '项目阶段', '任务进度', '当前负责人', '提出方', '派发人', '创建人', '需求说明'];
const approvalStatusLabels = { pending: '待审核', approved: '已通过', rejected: '已驳回', terminated: '已终止' };
const approvalStatusFilterMap = { 待审核: 'pending', 已通过: 'approved', 已驳回: 'rejected', 已终止: 'terminated' };
function approvalStatusBadge(status) {
  const key = status || 'approved';
  const cls = key === 'pending' ? 'test' : key === 'rejected' ? 'danger' : key === 'terminated' ? 'terminated' : 'done';
  return `<span class="tag ${cls}">${text(approvalStatusLabels[key] || '已通过')}</span>`;
}
function demandProgressLabel(demand) {
  if (demand.approval_status === 'terminated') return '已终止';
  if (demand.approval_status === 'pending') return '待审核';
  if (demand.approval_status === 'rejected') return '已驳回';
  const tasks = demand.linked_tasks ?? [];
  if (!tasks.length) return '待派发';
  if (tasks.every(task => task.status === '已完成')) return '已完成';
  const active = tasks.find(task => ACTIVE_TASK_STATUSES.includes(task.status));
  if (active) return active.status;
  if (tasks.some(task => task.status === '待规划')) return '待规划';
  if (tasks.some(task => task.status === '已规划')) return '已规划';
  return '等待前置';
}
function demandProgressBadge(demand) {
  if (demand.approval_status === 'terminated') return '<span class="tag terminated">已终止</span>';
  if (demand.approval_status === 'pending') return '<span class="tag test">待审核</span>';
  if (demand.approval_status === 'rejected') return '<span class="tag danger">已驳回</span>';
  const tasks = demand.linked_tasks ?? [];
  if (!tasks.length) return statusBadge('待派发');
  const done = tasks.filter(task => task.status === '已完成').length;
  const badge = statusBadge(demandProgressLabel(demand));
  return tasks.length > 1 ? `${badge}<span class="muted text-small"> ${done}/${tasks.length}</span>` : badge;
}
function demandOwner(taskOrTasks) {
  const list = (Array.isArray(taskOrTasks) ? taskOrTasks : taskOrTasks ? [taskOrTasks] : []).filter(Boolean);
  if (!list.length) return shown(null);
  const names = [...new Set(list.map(task => task.owner_name).filter(Boolean))];
  const label = names.length > 1 ? `${names[0]} 等 ${names.length} 人` : (names[0] || '');
  if (list.length > 1) return shown(label);
  const first = list[0];
  return first.id && canTransferTask(first) ? action(label || '设置负责人', 'task-transfer', first.id, 'link') : shown(label);
}
const isMemberDemandRow = row => row?.submission_kind === 'member';
const isMemberProjectDemandRow = row => row?.project_npi_dispatch === true;
const isDirectProjectDemandRow = row => row?.submission_kind === 'direct_project';
const isApprovalExemptProjectDemandRow = row => isMemberProjectDemandRow(row) || isDirectProjectDemandRow(row);
const isProjectDemandRow = row => Boolean(row?.is_project_demand) || (!isMemberDemandRow(row) && row?.proposer === '项目');
const canViewDispatchQueue = () => canManageDemands() || state.demands.some(row =>
  isMemberProjectDemandRow(row) && row.can_dispatch && same(row.dispatcher_id, state.user.id));
function filteredDemands() {
  return state.demands.filter(row => {
    if (state.filters.demandScope === 'dispatch') {
      if (!row.can_dispatch || row.linked_tasks?.length || !same(row.dispatcher_id, state.user.id)) return false;
    } else if ((!canViewAllDemands() || state.filters.demandScope === 'mine') && !same(row.creator_id ?? row.owner_id, state.user.id)) {
      return false;
    }
    if (state.filters.demandProgress && demandProgressLabel(row) !== state.filters.demandProgress) return false;
    if (state.filters.demandType === '项目需求' && !isProjectDemandRow(row)) return false;
    if (state.filters.demandType === '非项目需求' && isProjectDemandRow(row)) return false;
    return hasText(state.filters.demandQuery, row.code, row.title, row.proj, row.project_stage, row.descr, row.proposer, row.dispatcher_name, row.owner_name,
      ...(row.linked_tasks || []).flatMap(task => [task.owner_name, task.initial_receiver_name]));
  });
}
function demandCreator(demand) {
  const mine = same(demand.creator_id ?? demand.owner_id, state.user.id);
  return mine ? `${shown(demand.owner_name)}<span class="tag start self-tag">我</span>` : shown(demand.owner_name);
}
function demandDispatcher(demand) {
  const name = demand.dispatcher_name ?? demand.owner_name;
  const mine = same(demand.dispatcher_id ?? demand.creator_id ?? demand.owner_id, state.user.id);
  return mine ? `${shown(name)}<span class="tag start self-tag">我</span>` : shown(name);
}
function demandRows(demands) {
  return demands.map(demand => {
    const tasks = demand.linked_tasks ?? [];
    return `<tr>
    <td>${action(demand.code, 'demand-detail', demand.id, 'link')}</td><td>${shown(demand.proj)}</td>
    <td>${shown(demand.project_stage)}</td>
    <td>${demandProgressBadge(demand)}</td>
    <td>${demandOwner(tasks)}</td><td>${shown(demand.proposer)}</td><td>${demandDispatcher(demand)}</td><td>${demandCreator(demand)}</td>
    ${descCell(demand.descr)}</tr>`;
  }).join('');
}
function demandsPage() {
  const progressFilter = filterSelect('demandProgress', '按任务进度筛选', ['待审核', '待派发', '待规划', '已规划', ...ACTIVE_TASK_STATUSES, '已完成', '已终止', '已驳回', '等待前置'], '全部进度');
  const demandType = filterSelect('demandType', '按需求类型筛选', ['项目需求', '非项目需求'], '全部类型');
  const canViewAll = canViewAllDemands();
  const showDispatchQueue = canViewDispatchQueue();
  const scope = state.filters.demandScope || (canViewAll ? '' : 'mine');
  const scopeFilter = canViewAll || showDispatchQueue ? `<select aria-label="需求范围" data-filter="demandScope">
    ${canViewAll ? option('', scope, '全部需求') : ''}${option('mine', scope, '我提交的需求')}
    ${showDispatchQueue ? option('dispatch', scope, '待我派发') : ''}</select>` : '';
  const toolbar = `<div class="toolbar">${search('demandQuery', '搜索需求编码、项目、派发人或任务负责人')}${scopeFilter}${progressFilter}${demandType}</div>`;
  const actionsHtml = action('刷新', 'refresh') + (canManageDemands()
    ? action('新建需求', 'demand-new', '', 'button primary')
    : action('＋ 提交需求', 'member-demand-new', '', 'button primary')) +
    (canCreateProjectDemands() ? action('新建项目需求', 'project-demand-new', '', 'button primary') : '');
  return heading('需求中心', '登记需求、派发任务并跟踪进度。', actionsHtml) +
    pagedListPanel('demands', toolbar);
}

const demandApprovalHeaders = ['需求编码', '项目', '项目阶段', '提出方', '申请人', '提交时间', '审核状态', '需求说明', '操作'];
function filteredDemandApprovals() {
  const targetStatus = approvalStatusFilterMap[state.filters.approvalStatus] || '';
  return state.demands
    .filter(row => {
      if (isApprovalExemptProjectDemandRow(row)) return false;
      if (targetStatus && (row.approval_status || 'approved') !== targetStatus) return false;
      return hasText(state.filters.approvalQuery, row.code, row.proj, row.project_stage, row.proposer, row.owner_name, row.dispatcher_name, row.descr);
    })
    .toSorted((a, b) => (b.created_at || '').localeCompare(a.created_at || '') || b.id - a.id);
}
const pendingDemandApprovals = () => filteredDemandApprovals().filter(row => row.approval_status === 'pending');

function demandApprovalRows(demands) {
  return demands.map(demand => {
    const isPending = demand.approval_status === 'pending';
    const ops = isPending
      ? `<div class="row-actions">${action('通过', 'demand-approve', demand.id, 'link')}${action('驳回', 'demand-reject', demand.id, 'link danger')}</div>`
      : `<span class="muted text-small">${shown(demand.approval_status === 'terminated' ? demand.terminated_by_name : demand.approved_by_name)}</span>`;
    return `<tr>
      <td>${action(demand.code, 'demand-detail', demand.id, 'link')}</td>
      <td>${shown(demand.proj)}</td>
      <td>${shown(demand.project_stage)}</td>
      <td>${shown(demand.proposer)}</td>
      <td>${shown(demand.owner_name)}</td>
      <td class="task-date">${shown(attachmentUploadTime(demand.created_at))}</td>
      <td>${approvalStatusBadge(demand.approval_status)}</td>
      ${descCell(demand.descr)}
      <td>${ops}</td>
    </tr>`;
  }).join('');
}
const projectApprovalHeaders = ['申请类型', '项目名称', '项目类型', '设备类型', '阶段 / 经理', 'NPI', '申请人', '提交时间', '审核状态', '操作'];
function filteredProjectApprovals() {
  const targetStatus = approvalStatusFilterMap[state.filters.projectApprovalStatus] || '';
  return state.projectApplications
    .filter(row => {
      if (targetStatus && (row.status || 'pending') !== targetStatus) return false;
      const kindLabel = row.kind === 'advance' ? '推进阶段' : row.kind === 'push_requirement' ? '推送需求' : '新建项目';
      return hasText(state.filters.projectApprovalQuery, kindLabel, row.name, row.project_type, row.device_type, row.from_stage, row.to_stage, row.stage, row.requirement_code, row.requirement_summary, row.project_manager, row.npi_manager, row.applicant_name);
    })
    .toSorted((a, b) => (b.created_at || '').localeCompare(a.created_at || '') || b.id - a.id);
}
function projectApprovalRows(apps) {
  return apps.map(app => {
    const isPending = app.status === 'pending';
    const isAdvance = app.kind === 'advance';
    const isPush = app.kind === 'push_requirement';
    const kindTag = isAdvance
      ? '<span class="tag start">推进阶段</span>'
      : isPush
        ? '<span class="tag test">推送需求</span>'
        : '<span class="tag">新建项目</span>';
    const stageOrManager = isAdvance
      ? `${app.from_stage || '—'} → ${app.to_stage || '—'}`
      : isPush
        ? `${app.stage || '—'} · ${app.requirement_code || '—'}`
        : (app.project_manager || '—');
    const ops = isPending
      ? `<div class="row-actions">${action('通过', 'project-app-approve', app.id, 'link')}${action('驳回', 'project-app-reject', app.id, 'link danger')}</div>`
      : `<span class="muted text-small">${shown(app.reviewed_by_name)}</span>`;
    return `<tr>
      <td>${kindTag}</td>
      <td>${action(app.name, 'project-app-detail', app.id, 'link')}</td>
      <td>${shown(app.project_type)}</td>
      <td>${shown(app.device_type)}</td>
      <td>${shown(stageOrManager)}</td>
      <td>${shown(app.npi_manager)}</td>
      <td>${shown(app.applicant_name)}</td>
      <td class="task-date">${shown(attachmentUploadTime(app.created_at))}</td>
      <td>${approvalStatusBadge(app.status)}</td>
      <td>${ops}</td>
    </tr>`;
  }).join('');
}

const extensionApprovalHeaders = ['任务编号', '项目', '负责人', '延长工时', '调整后计划完成', '延期原因', '申请人', '提交时间', '审核状态', '操作'];
function filteredExtensionApprovals() {
  const targetStatus = approvalStatusFilterMap[state.filters.extensionApprovalStatus] || '';
  return state.taskExtensions
    .filter(row => {
      if (targetStatus && (row.status || 'pending') !== targetStatus) return false;
      return hasText(state.filters.extensionApprovalQuery, row.task_code, row.proj, row.owner_name, row.applicant_name, row.reason);
    })
    .toSorted((a, b) => (b.created_at || '').localeCompare(a.created_at || '') || b.id - a.id);
}
function extensionTaskFrozen(app) {
  const task = state.tasks.find(item => same(item.id, app.task_id));
  return task ? Boolean(task.exception_active) : app.task_exception_active;
}
function extensionApprovalRows(apps) {
  return apps.map(app => {
    const isPending = app.status === 'pending';
    const approve = extensionTaskFrozen(app) ? '<span class="muted text-small">异常冻结中</span>'
      : action('通过', 'task-ext-approve', app.id, 'link');
    const ops = isPending
      ? `<div class="row-actions">${approve}${action('驳回', 'task-ext-reject', app.id, 'link danger')}</div>`
      : `<span class="muted text-small">${shown(app.reviewed_by_name)}</span>`;
    return `<tr>
      <td>${action(app.task_code, 'task-ext-detail', app.id, 'link task-code')}</td>
      <td>${shown(app.proj)}</td>
      <td>${shown(app.owner_name)}</td>
      <td class="number">+${text(app.extend_hours)}h</td>
      <td class="task-date">${shown(app.new_planned_due_at ? formatPlanningTime(app.new_planned_due_at) : '—')}</td>
      ${descCell(app.reason)}
      <td>${shown(app.applicant_name)}</td>
      <td class="task-date">${shown(attachmentUploadTime(app.created_at))}</td>
      <td>${approvalStatusBadge(app.status)}</td>
      <td>${ops}</td>
    </tr>`;
  }).join('');
}

function approvalTabBadge(count) {
  return count ? `<span class="tab-badge">${count > 99 ? '99+' : count}</span>` : '';
}
function demandApprovalsPage() {
  const tab = state.approvalTab === 'projects' ? 'projects' : state.approvalTab === 'extensions' ? 'extensions' : 'demands';
  const demandBadge = approvalTabBadge(state.approvals?.demands);
  const projectBadge = approvalTabBadge(state.approvals?.projects);
  const extensionBadge = approvalTabBadge(state.approvals?.extensions);
  const tabs = `<div class="catalog-tabs" role="group" aria-label="审核类型">
    <button type="button" class="button" data-action="approval-tab" data-id="demands" aria-pressed="${tab === 'demands'}">需求审核${demandBadge}</button>
    <button type="button" class="button" data-action="approval-tab" data-id="projects" aria-pressed="${tab === 'projects'}">项目审核${projectBadge}</button>
    <button type="button" class="button" data-action="approval-tab" data-id="extensions" aria-pressed="${tab === 'extensions'}">延期审核${extensionBadge}</button>
  </div>`;
  const header = heading(PAGE_TITLES.demandApprovals, '集中处理需求、项目与任务延期审核，按提交时间倒序展示。', action('刷新', 'refresh')) + tabs;
  if (tab === 'projects') {
    const statusFilter = filterSelect('projectApprovalStatus', '按审核状态筛选', ['待审核', '已通过', '已驳回'], '全部状态');
    const toolbar = `<div class="toolbar">${search('projectApprovalQuery', '搜索项目名称、类型、设备类型、经理或申请人')}${statusFilter}</div>`;
    return header + pagedListPanel('projectApprovals', toolbar);
  }
  if (tab === 'extensions') {
    const statusFilter = filterSelect('extensionApprovalStatus', '按审核状态筛选', ['待审核', '已通过', '已驳回'], '全部状态');
    const toolbar = `<div class="toolbar">${search('extensionApprovalQuery', '搜索任务编号、项目、负责人、原因或申请人')}${statusFilter}</div>`;
    return header + pagedListPanel('extensionApprovals', toolbar);
  }
  const statusFilter = filterSelect('approvalStatus', '按审核状态筛选', ['待审核', '已通过', '已驳回', '已终止'], '全部状态');
  const approveButton = `<button type="button" class="button primary" data-action="demand-approve-batch"${pendingDemandApprovals().length ? '' : ' disabled'}>一键审核</button>`;
  const toolbar = `<div class="toolbar">${search('approvalQuery', '搜索需求编码、项目、申请人或说明')}${statusFilter}${approveButton}</div>`;
  return header + pagedListPanel('demandApprovals', toolbar);
}

const messageCategoryLabels = { task_notice: '任务通知', demand_approval: '需求审核', project_approval: '项目审核', task_extension: '延期审核' };
const messageCategoryFilterMap = { 任务通知: 'task_notice', 需求审核: 'demand_approval', 项目审核: 'project_approval', 延期审核: 'task_extension' };
const messageHeaders = ['状态', '类别', '消息内容', '时间', '操作'];
function filteredMessages() {
  const cat = messageCategoryFilterMap[state.filters.messageCategory] || '';
  return state.messages.filter(item => {
    if (cat && item.category !== cat) return false;
    return hasText(state.filters.messageQuery, item.title, item.body, item.actor_name, messageCategoryLabels[item.category]);
  });
}
function messageRows(list) {
  return list.map(item => {
    const unread = !item.read_at;
    const statusTag = unread ? '<span class="tag danger">未读</span>' : '<span class="tag">已读</span>';
    const viewBtn = (item.target_type === 'task' || item.target_type === 'demand' || item.target_type === 'project' ||
      ((item.target_type === 'project_application' || item.target_type === 'task_extension') && demandApprover()))
      ? action('查看', 'message-open', item.id, 'link') : '';
    const readBtn = unread ? action('标为已读', 'message-read', item.id, 'link') : '';
    const ops = (viewBtn || readBtn) ? `<div class="row-actions">${viewBtn}${readBtn}</div>` : '—';
    return `<tr class="${unread ? 'message-unread' : ''}">
      <td>${statusTag}</td>
      <td>${shown(messageCategoryLabels[item.category] || '系统通知')}</td>
      <td><div class="message-title">${text(item.title)}</div><div class="message-body">${text(item.body)}</div></td>
      <td class="task-date">${shown(attachmentUploadTime(item.created_at))}</td>
      <td>${ops}</td>
    </tr>`;
  }).join('');
}
function messagesPage() {
  const categoryFilter = filterSelect('messageCategory', '按消息类别筛选', ['任务通知', '需求审核', '项目审核', '延期审核'], '全部类别');
  const toolbar = `<div class="toolbar">${search('messageQuery', '搜索消息标题、内容或处理人')}${categoryFilter}</div>`;
  const readAllBtn = `<button type="button" class="button" data-action="messages-read-all"${state.unreadMessages ? '' : ' disabled'}>全部标为已读</button>`;
  return heading('消息中心', '记录任务派发、转交、完成及审核通知（永久留痕）。', action('刷新', 'refresh') + readAllBtn) +
    pagedListPanel('messages', toolbar);
}

function handledTaskRows(tasks) {
  const at = Date.now();
  return tasks.map(task => `<tr>
    <td>${action(task.code, 'task-detail', task.id, 'link task-code')}</td><td>${shown(task.proj)}</td>
    <td>${shown(task.project_stage)}</td><td>${taskStatusBadges(task)}</td><td>${priorityBadge(task.pri)}</td>
    ${taskDeadlineCell(task, overdue(task, at), at)}<td>${shown(task.owner_name)}</td>
    ${descCell(task.desc)}</tr>`).join('');
}
const pagedLists = {
  home: { id: 'handled', title: '我经手的任务', headers: ['任务编号', '项目', '项目阶段', '状态', '优先级', '计划完成', '当前负责人', '任务描述'], rows: handledTaskRows, empty: '暂无经手任务。' },
  tasks: { id: 'task', title: '任务列表', get headers() { return visibleTaskColumns(); }, rows: taskRows, empty: '没有匹配的任务。' },
  demands: { id: 'demand', get title() { return canViewAllDemands() || canViewDispatchQueue() ? '需求列表' : '我提交的需求'; }, headers: demandHeaders, items: filteredDemands, rows: demandRows, empty: '没有匹配的需求。' },
  demandApprovals: { id: 'approval', title: '需求审核列表', headers: demandApprovalHeaders, items: filteredDemandApprovals, rows: demandApprovalRows, empty: '暂无需求审核记录。' },
  projectApprovals: { id: 'project-approval', title: '项目审核列表', headers: projectApprovalHeaders, items: filteredProjectApprovals, rows: projectApprovalRows, empty: '暂无项目审核记录。' },
  extensionApprovals: { id: 'extension-approval', title: '延期审核列表', headers: extensionApprovalHeaders, items: filteredExtensionApprovals, rows: extensionApprovalRows, empty: '暂无延期审核记录。' },
  messages: { id: 'message', title: '消息列表', headers: messageHeaders, items: filteredMessages, rows: messageRows, empty: '暂无消息记录。' }
};
function activePagedListKey() {
  if (state.page === 'demandApprovals') {
    return state.approvalTab === 'projects' ? 'projectApprovals' : state.approvalTab === 'extensions' ? 'extensionApprovals' : 'demandApprovals';
  }
  return Object.hasOwn(pagedLists, state.page) ? state.page : null;
}
function listPage(key) {
  const { items, rows } = pagedLists[key];
  const remote = key === 'home' ? state.workspace?.handled : key === 'tasks' ? state.taskList : null;
  const matches = items?.() ?? [];
  const total = items ? matches.length : remote?.total ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / listPageSize));
  const page = items ? Math.min(Math.max(state.listPages[key], 1), lastPage) : remote?.page ?? 1;
  if (items) state.listPages[key] = page;
  const start = (page - 1) * listPageSize;
  const visible = items ? matches.slice(start, start + listPageSize)
    : key === 'tasks' ? state.tasks : (remote?.items ?? []).map(normalizeTask);
  return {
    countLabel: total + ' 项', pageLabel: `第 ${page} / ${lastPage} 页`,
    previousDisabled: page === 1, nextDisabled: page === lastPage, paginationHidden: lastPage === 1,
    rows: rows(visible)
  };
}
function pagedListPanel(key, toolbar = '') {
  const { id, title, headers, empty } = pagedLists[key];
  const page = listPage(key);
  const pagination = `<nav id="${id}-pagination" class="pagination" aria-label="${title}分页"${page.paginationHidden ? ' hidden' : ''}>
    <button type="button" class="button" data-list-step="-1"${page.previousDisabled ? ' disabled' : ''}>上一页</button>
    <span class="muted text-small" data-page-label>${page.pageLabel}</span>
    <button type="button" class="button" data-list-step="1"${page.nextDisabled ? ' disabled' : ''}>下一页</button>
  </nav>`;
  return panel(title, toolbar + table(headers, page.rows, empty, id + '-rows') + pagination,
    `<span id="${id}-count" class="muted text-small">${page.countLabel}</span>`);
}
function updatePagedList(key) {
  const { id, headers, empty } = pagedLists[key];
  const page = listPage(key);
  const pager = $('#' + id + '-pagination');
  $('#' + id + '-rows').innerHTML = page.rows || emptyRow(headers.length, empty);
  $('#' + id + '-count').textContent = page.countLabel;
  pager.hidden = page.paginationHidden;
  pager.querySelector('[data-page-label]').textContent = page.pageLabel;
  pager.querySelector('[data-list-step="-1"]').disabled = page.previousDisabled;
  pager.querySelector('[data-list-step="1"]').disabled = page.nextDisabled;
  if (key === 'demandApprovals') {
    const approveButton = content.querySelector('[data-action="demand-approve-batch"]');
    if (approveButton) approveButton.disabled = !pendingDemandApprovals().length;
  }
  return pager;
}

function toggleTaskSort(button) {
  clearTimeout(taskSearchTimer);
  const key = button.dataset.taskSort;
  const firstDirection = taskSortDefaults[key];
  const current = state.taskSort;
  let direction = firstDirection;
  if (current?.key === key) {
    const reverse = firstDirection === 'ascending' ? 'descending' : 'ascending';
    direction = current.direction === firstDirection ? reverse : null;
  }
  state.taskSort = direction ? { key, direction } : null;
  state.listPages.tasks = 1;
  content.querySelector('th[aria-sort]')?.removeAttribute('aria-sort');
  if (direction) button.closest('th').setAttribute('aria-sort', direction);
  void loadPageData({ partial: true });
}

function visibleCatalogTabs() {
  return primaryAdmin() ? [...catalogTabs, ['open_api', '开放 API 密钥']] : catalogTabs;
}

function demandCatalogPage() {
  const tabsList = visibleCatalogTabs();
  if (!tabsList.some(([key]) => key === state.demandCatalogKind)) state.demandCatalogKind = 'proposer';
  const kind = state.demandCatalogKind;
  const label = kind === 'workflow' ? '任务模板配置' : kind === 'open_api' ? '开放 API 密钥' : catalogLabels[kind];
  const tabs = tabsList.map(([key, title]) =>
    `<button type="button" class="button" data-action="demand-catalog-tab" data-id="${key}" aria-pressed="${key === kind}">${title}</button>`).join('');
  const subtitle = kind === 'workflow'
    ? '配置常用的并行任务模板（可预设默认负责人和预计工时），派发需求时可以直接套用。'
    : kind === 'open_api'
      ? '仅超级管理员可签发或吊销只读 Bearer Token，用于外部看板或 Agent 安全接入。'
      : '维护任务与需求表单中的下拉选项。';
  const header = heading(PAGE_TITLES.demandCatalog, subtitle) +
    `<div class="catalog-tabs" role="group" aria-label="配置类别">${tabs}</div>`;
  if (kind === 'workflow') return header + workflowPanel();
  if (kind === 'open_api') return header + openApiTokensPanel();
  if (kind === 'task_status') {
    const rows = ACTIVE_TASK_STATUSES.map(status => `<tr><td>${statusBadge(status)}</td></tr>`).join('');
    return header + panel(label, table([label], rows, '暂无任务状态。'));
  }
  const options = state.demandCatalog ? state.demandCatalog[kind] ?? [] : null;
  return header + catalogOptionsPanel(kind, options, state.demandCatalogError, 'demand-catalog-load');
}

const openApiStatusLabels = {
  active: ['done', '启用'],
  revoked: ['terminated', '已吊销'],
  expired: ['warn', '已过期'],
  user_unavailable: ['danger', '账号不可用']
};

function openApiTokensPanel() {
  const addButton = action('＋ 新建密钥', 'open-api-token-new', '', 'button primary');
  if (state.openApiTokens === null) {
    return panel('开放 API 密钥', state.openApiTokensError
      ? `<p class="form-error" role="alert">${text(state.openApiTokensError)}</p>` + action('重新加载', 'open-api-tokens-load', '', 'link')
      : '<p class="empty" role="status">正在加载密钥列表…</p>', addButton);
  }
  const formatTime = value => value ? text(dispatchTimeFormat.format(new Date(value))) : '—';
  const rows = state.openApiTokens.map(token => {
    const [badgeCls, badgeLabel] = openApiStatusLabels[token.status] ?? ['', token.status];
    const bound = token.account ? `${token.user_name || ''}（${token.account}）` : (token.user_name || '—');
    const owners = token.allowed_owner_names?.length ? token.allowed_owner_names.join('、') : '全部可见';
    const expiry = token.expires_at ? formatTime(token.expires_at) : '永不过期';
    const revoke = token.status !== 'revoked'
      ? action('吊销', 'open-api-token-revoke', token.id, 'link danger')
      : '<span class="muted text-small">—</span>';
    return `<tr>
      <td>${text(token.name)}</td>
      <td><code class="open-api-prefix">${text(token.prefix)}…</code></td>
      <td>${text(bound)}</td>
      <td>${text(owners)}</td>
      <td>${expiry}</td>
      <td>${formatTime(token.last_used_at)}</td>
      <td><span class="tag ${badgeCls}">${badgeLabel}</span></td>
      <td>${revoke}</td>
    </tr>`;
  }).join('');
  return panel('开放 API 密钥（仅只读 tasks:read）',
    table(['用途名称', '密钥前缀', '绑定账号', '限定负责人', '有效期', '最近调用', '状态', '操作'], rows, '还没有开放 API 密钥。'),
    addButton);
}

let openApiTokensLoad;
async function loadOpenApiTokens(force = false) {
  if (!primaryAdmin()) return;
  const session = state.user;
  state.openApiTokensError = '';
  if (state.page === 'demandCatalog' && state.demandCatalogKind === 'open_api') render();
  const pending = request('/api/admin/open-api-tokens', { cache: force ? 'no-store' : 'default' });
  openApiTokensLoad = pending;
  try {
    const result = await pending;
    if (openApiTokensLoad === pending && session === state.user) {
      state.openApiTokens = result.tokens ?? [];
      state.openApiUsers = result.users ?? [];
    }
  } catch (error) {
    if (openApiTokensLoad === pending && session === state.user) state.openApiTokensError = error.message;
  }
  if (openApiTokensLoad === pending && session === state.user && state.page === 'demandCatalog' && state.demandCatalogKind === 'open_api') render();
}

function showOpenApiSecretModal(tokenRow, secret) {
  const body = `<div class="stack">
    <p class="muted text-small">密钥仅在本次创建时显示一次，请立即复制并妥善保存。如丢失只能吊销后重新生成。</p>
    <div class="open-api-secret-box" id="open-api-secret-value" tabindex="0">${text(secret)}</div>
    ${details([
      ['用途名称', tokenRow.name],
      ['绑定账号', `${tokenRow.user_name || ''}（${tokenRow.account || ''}）`],
      ['权限范围', '只读（tasks:read）'],
      ['限定负责人', tokenRow.allowed_owner_names?.length ? tokenRow.allowed_owner_names.join('、') : '继承绑定账号的全部可见范围'],
      ['有效期', tokenRow.expires_at ? dispatchTimeFormat.format(new Date(tokenRow.expires_at)) : '永不过期']
    ])}
    <div class="dialog-actions">
      <button type="button" class="button" data-action="close">我已保存</button>
      <button type="button" class="button primary" id="open-api-secret-copy">复制密钥</button>
    </div>
  </div>`;
  modal('密钥已创建', '请使用请求头 Authorization: Bearer <密钥> 调用开放 API。', body, false, '', true);
  dialog.querySelector('#open-api-secret-copy')?.addEventListener('click', async () => {
    const copied = await navigator.clipboard?.writeText(secret).then(() => true, () => false);
    if (!copied) {
      const input = document.createElement('textarea');
      input.className = 'clipboard-copy-source';
      input.value = secret;
      input.readOnly = true;
      dialog.appendChild(input);
      input.select();
      try { document.execCommand('copy'); } catch {}
      input.remove();
    }
    toast('已复制 API 密钥。');
  });
}

async function openApiTokenCreateForm() {
  if (!primaryAdmin()) return;
  if (!state.openApiUsers.length) await loadOpenApiTokens(true);
  if (!state.openApiUsers.length) {
    toast(state.openApiTokensError || '暂无可绑定的成员账号。');
    return;
  }
  const userOptions = state.openApiUsers.map(user =>
    `<option value="${text(user.id)}">${text(user.name)} · ${text(user.account)}${user.team ? ' · ' + text(user.team) : ''} · ${text(user.role)}</option>`).join('');
  const expiryOptions = [
    ['90', '90 天'],
    ['180', '180 天'],
    ['365', '365 天（推荐）'],
    ['', '永不过期']
  ].map(([val, label]) => `<option value="${val}"${val === '365' ? ' selected' : ''}>${label}</option>`).join('');
  const fields = field('用途名称（必填）', 'name', '', 'maxlength="80" placeholder="例如：李椋涛桌面看板" required') +
    `<label>绑定成员账号（必选）<select name="userId" required>${userOptions}</select></label>` +
    `<label>限定可查负责人（选填）<textarea name="allowedOwnerNames" rows="2" maxlength="500" placeholder="留空则继承绑定账号的可见范围；填写多名时用逗号、顿号或换行分隔，例如：陈泽浩, 方瑶, 李椋涛"></textarea></label>` +
    `<label>有效期<select name="expiresDays">${expiryOptions}</select></label>` +
    '<p class="muted text-small" style="margin:0;">权限固定为只读（<code>tasks:read</code>），不可通过开放 API 修改、完成或删除任何业务数据。</p>';
  modalForm('新建开放 API 密钥', '密钥明文仅展示一次，服务端仅保存 SHA-256 哈希。', fields, async values => {
    const result = await post('/api/admin/open-api-tokens/create', {
      name: values.name,
      userId: Number(values.userId),
      allowedOwnerNames: values.allowedOwnerNames || '',
      expiresDays: values.expiresDays === '' ? null : Number(values.expiresDays)
    });
    if (Array.isArray(state.openApiTokens)) {
      state.openApiTokens = [result.token, ...state.openApiTokens];
      if (state.page === 'demandCatalog' && state.demandCatalogKind === 'open_api') render();
    } else {
      void loadOpenApiTokens(true);
    }
    showOpenApiSecretModal(result.token, result.secret);
    return false;
  }, { submit: '生成密钥' });
}

function catalogOptionsPanel(kind, options, error, retry) {
  const label = catalogLabels[kind];
  if (!options) {
    return panel(label, error
      ? `<p class="form-error" role="alert">${text(error)}</p>` + action('重新加载', retry, '', 'link')
      : '<p class="empty" role="status">正在加载选项…</p>');
  }
  const rows = catalogOptionNames(options, kind).map(name => `<tr><td>${text(name)}</td><td>${
    action('删除', 'demand-option-remove', JSON.stringify([kind, name]), 'link danger')}</td></tr>`).join('');
  return panel(label, table([label, '操作'], rows, '暂无选项。'), action('＋ 新增' + label, 'demand-option-add', kind, 'button primary'));
}

async function loadDemandCatalog(force = false) {
  if (!canManageConfig()) return;
  const session = state.user;
  state.demandCatalog = resourceCache.get('demandCatalog')?.value?.options ?? null;
  state.demandCatalogError = '';
  if (state.page === 'demandCatalog') render();
  const pending = workRequest('demandCatalog', '/api/demand-options', force);
  demandCatalogLoad = pending;
  try {
    const result = await pending;
    if (demandCatalogLoad === pending && session === state.user) state.demandCatalog = result.options;
  } catch (error) {
    if (demandCatalogLoad === pending && session === state.user) state.demandCatalogError = error.message;
  }
  if (demandCatalogLoad === pending && session === state.user && state.page === 'demandCatalog') render();
}

async function changeDemandOption(kind, operation, name) {
  const result = await post('/api/admin/demand-options', { kind, action: operation, name });
  state.demandCatalog = result.options;
  if (kind === 'project_manager' && state.projectCatalog) {
    projectCatalogLoad = undefined;
    state.projectCatalog.projectManagers = result.options.project_manager;
  }
  if (state.page === 'demandCatalog' || (state.page === 'projects' && state.projectCenterTab === 'managers')) render();
  toast(catalogLabels[kind] + (operation === 'add' ? '已添加。' : '已删除。'));
}

function workflowPanel() {
  if (state.workflows === null) {
    return panel('任务模板', state.workflowError
      ? `<p class="form-error" role="alert">${text(state.workflowError)}</p>` + action('重新加载', 'workflow-load', '', 'link')
      : '<p class="empty" role="status">正在加载任务模板…</p>');
  }
  const rows = state.workflows.map(row => `<tr>
    <td><button type="button" class="link" data-action="workflow-edit" data-id="${row.id}">${text(row.name)}</button></td>
    <td>${row.node_count} 个任务</td>
    <td>${row.default_pri ? priorityBadge(row.default_pri) : '<span class="muted">不预设</span>'}</td>
    <td>${row.enabled ? '<span class="tag done">启用</span>' : '<span class="tag">已停用</span>'}</td>
    <td>${row.updated_at ? text(dispatchTimeFormat.format(new Date(row.updated_at))) : '—'}</td>
    <td><div class="row-actions">${action('编辑', 'workflow-edit', row.id, 'link')}${action(row.enabled ? '停用' : '启用', 'workflow-toggle', row.id, 'link')}${action('删除', 'workflow-delete', row.id, 'link danger')}</div></td>
  </tr>`).join('');
  return panel('任务模板', table(['模板名称', '任务数', '默认优先级', '状态', '更新时间', '操作'], rows, '还没有任务模板。'),
    action('＋ 新建模板', 'workflow-new', '', 'button primary'));
}

let workflowLoad;
async function loadWorkflows(force = false) {
  if (!canManageConfig()) return;
  const session = state.user;
  state.workflowError = '';
  if (state.page === 'demandCatalog' && state.demandCatalogKind === 'workflow') render();
  const pending = workRequest('workflows', '/api/admin/workflows', force);
  workflowLoad = pending;
  try {
    const result = await pending;
    if (workflowLoad === pending && session === state.user) state.workflows = result.workflows;
  } catch (error) {
    if (workflowLoad === pending && session === state.user) state.workflowError = error.message;
  }
  if (workflowLoad === pending && session === state.user && state.page === 'demandCatalog' && state.demandCatalogKind === 'workflow') render();
}

async function loadWorkflowPeople() {
  if (!canManageConfig()) return;
  const session = state.user;
  try {
    const choices = await request('/api/demand-options');
    if (session !== state.user) return;
    state.workflowPeople = peopleChoices(choices.people ?? []);
    if (state.page === 'workflowEditor') render();
  } catch { /* Keep editor usable even if people list fails to load. */ }
}

const workflowLetters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/* === Legacy canvas workflow editor (commented out, kept for reference) ===
function workflowOrderClient(nodes) {
  const index = new Map(nodes.map((node, position) => [node.key, position]));
  const pending = new Map(nodes.map(node => [node.key, 0]));
  const children = new Map(nodes.map(node => [node.key, []]));
  for (const node of nodes) {
    for (const key of new Set(node.predecessors)) {
      if (!children.has(key)) continue;
      children.get(key).push(node.key);
      pending.set(node.key, (pending.get(node.key) ?? 0) + 1);
    }
  }
  const ready = nodes.filter(node => pending.get(node.key) === 0).map(node => node.key);
  const order = [];
  while (ready.length) {
    const key = ready.shift();
    order.push(key);
    for (const child of children.get(key) ?? []) {
      const left = pending.get(child) - 1;
      pending.set(child, left);
      if (left) continue;
      const position = ready.findIndex(candidate => index.get(candidate) > index.get(child));
      if (position === -1) ready.push(child);
      else ready.splice(position, 0, child);
    }
  }
  return order;
}

function workflowDepths(nodes) {
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const depth = new Map();
  for (const key of workflowOrderClient(nodes)) {
    const node = byKey.get(key);
    depth.set(key, node.predecessors.length
      ? Math.max(...node.predecessors.map(parent => (depth.get(parent) ?? 0) + 1))
      : 0);
  }
  return depth;
}

function workflowHours(nodes) {
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const finish = new Map();
  for (const key of workflowOrderClient(nodes)) {
    const node = byKey.get(key);
    const start = node.predecessors.reduce((latest, parent) => Math.max(latest, finish.get(parent) ?? 0), 0);
    finish.set(key, start + (Number(node.estimated_hours) || 0));
  }
  return Math.round(Math.max(0, ...finish.values()) * 100) / 100;
}

function workflowNodeCard(node, letter, lettersByKey) { ... }
function workflowNodeInspector(node, lettersByKey, draft) { ... }
function workflowTemplateInspector(draft, total) { ... }
=== End legacy canvas workflow editor === */

function workflowEditorPage() {
  const draft = state.workflowDraft;
  if (!draft) {
    return heading(PAGE_TITLES.workflowEditor, '') +
      panel('任务模板配置', '<p class="empty">没有正在编辑的任务模板。</p>' + action('返回任务模板配置', 'workflow-back'));
  }
  const people = state.workflowPeople ?? [];
  const priOptions = option('', draft.default_pri || '', '不预设（派发时选择）') + PRIORITY.map(item => {
    const hours = PRIORITY_RESPONSE_HOURS[item];
    return option(item, draft.default_pri || '', hours == null ? `${item}（2 个工作日内排期）` : `${item}（${hours} 个工作小时内响应）`);
  }).join('');
  const cards = draft.nodes.map((node, index) => {
    const letter = workflowLetters[index] ?? '';
    const selectedAssignee = node.assignee_id != null ? String(node.assignee_id) : '';
    const missingAssignee = selectedAssignee && !people.some(person => String(person.id) === selectedAssignee);
    const assigneeOptions = option('', selectedAssignee, '不指定（派发时选择）') +
      (missingAssignee ? option(selectedAssignee, selectedAssignee, (node.assignee_name || '原默认负责人') + '（已不可选）') : '') +
      people.map(person => option(String(person.id), selectedAssignee, person.label)).join('');
    const removeBtn = draft.nodes.length > 1 ? action('删除', 'workflow-node-delete', node.key, 'link danger') : '';
    return `<div class="tpl-card" data-tpl-node="${text(node.key)}">
      <div class="tpl-card-head">
        <span class="tpl-card-title"><span class="wf-letter">${text(letter)}</span><span>任务 ${index + 1}</span></span>
        <div class="row-actions">${removeBtn}</div>
      </div>
      <div class="tpl-row-3">
        <label>任务标题（必填）<input data-wf-field="title" data-wf-node="${text(node.key)}" maxlength="60" value="${text(node.title)}" placeholder="例如：样机拆机改造"></label>
        <label>默认负责人（选填）<select data-wf-field="assignee_id" data-wf-node="${text(node.key)}">${assigneeOptions}</select></label>
        ${workDurationField('预计工时（选填）', 'estimated_hours', node.estimated_hours, {
          id: 'workflow-hours-' + node.key, max: 9999, placeholder: '留空不预设',
          attributes: `data-wf-field="estimated_hours" data-wf-node="${text(node.key)}"`
        })}
      </div>
      <label>任务描述（必填）<textarea data-wf-field="desc" data-wf-node="${text(node.key)}" rows="2" maxlength="2000" placeholder="写清楚要交付什么">${text(node.desc)}</textarea></label>
    </div>`;
  }).join('');
  return heading(PAGE_TITLES.workflowEditor, '按条配置并行任务模板（可预设默认负责人和预计工时），派发需求时套用后将同时并行派发。',
    action('返回', 'workflow-back') + action('保存模板', 'workflow-save', '', 'button primary')) +
    `<section class="panel wf-panel">
      <div class="tpl-meta">
        <label>模板名称（必填）<input data-wf-field="name" maxlength="60" value="${text(draft.name)}" placeholder="例如：POS 样机改造测试模板"></label>
        <label>默认优先级（选填）<select data-wf-field="default_pri">${priOptions}</select></label>
        <label>说明（选填）<input data-wf-field="description" maxlength="500" value="${text(draft.description)}" placeholder="这套模板适用于什么场景"></label>
      </div>
      <p class="muted text-small" style="margin:0 0 14px;">多人任务共用同一优先级与响应时限，设置优先级时请考虑到后面人员的响应时间。</p>
      <div class="tpl-items">${cards}</div>
      <footer class="wf-footer">
        ${action('＋ 添加任务', 'workflow-node-add-parallel')}
        <span>共 <b data-wf-count>${draft.nodes.length}</b> / 26 个任务</span>
        <span class="muted">派发后编号：WS-日期序号 + A…Z（全部并行进入待规划）</span>
      </footer>
    </section>`;
}

function updateWorkflowField(input) {
  const draft = state.workflowDraft;
  if (!draft) return;
  const field = input.dataset.wfField;
  if (field === 'name') { draft.name = input.value; return; }
  if (field === 'description') { draft.description = input.value; return; }
  if (field === 'default_pri') { draft.default_pri = input.value || null; return; }
  const key = input.dataset.wfNode;
  const node = draft.nodes.find(item => item.key === key);
  if (!node) return;
  if (field === 'title') { node.title = input.value; return; }
  if (field === 'desc') { node.desc = input.value; return; }
  if (field === 'assignee_id') { node.assignee_id = input.value ? Number(input.value) : null; return; }
  if (field === 'estimated_hours') {
    node.estimated_hours = workDurationHours(input);
  }
}

function nextWorkflowKey(nodes) {
  const used = new Set(nodes.map(node => node.key));
  let index = 1;
  while (used.has('n' + index)) index++;
  return 'n' + index;
}

function addWorkflowNode() {
  const draft = state.workflowDraft;
  if (!draft) return;
  if (draft.nodes.length >= 26) { toast('一个模板最多 26 个任务。'); return; }
  const key = nextWorkflowKey(draft.nodes);
  draft.nodes.push({
    key,
    title: '',
    desc: '',
    pri: draft.default_pri || DEFAULT_TASK_PRIORITY,
    estimated_hours: null,
    assignee_id: null,
    predecessors: []
  });
  state.workflowSelected = key;
  render();
  content.querySelector(`[data-wf-field="title"][data-wf-node="${key}"]`)?.focus();
}

function deleteWorkflowNode(key) {
  const draft = state.workflowDraft;
  const node = draft?.nodes.find(item => item.key === key);
  if (!node) return;
  if (draft.nodes.length === 1) { toast('模板至少需要一个任务。'); return; }
  draft.nodes = draft.nodes.filter(item => item.key !== key);
  if (state.workflowSelected === key) state.workflowSelected = draft.nodes[0]?.key ?? null;
  render();
}

async function saveWorkflowDraft() {
  const draft = state.workflowDraft;
  if (!draft) return;
  const name = trimmed(draft.name);
  if (!name) throw new Error('请填写模板名称。');
  const nodes = draft.nodes.map(node => {
    const title = trimmed(node.title);
    if (!title) throw new Error('每个任务都需要填写标题。');
    const desc = trimmed(node.desc);
    if (!desc) throw new Error(`任务「${title}」需要填写描述。`);
    let hours = null;
    if (node.estimated_hours !== null && node.estimated_hours !== undefined && node.estimated_hours !== '') {
      hours = Number(node.estimated_hours);
      if (!Number.isFinite(hours) || hours < 0.01 || hours > 9999 || hours !== Number(hours.toFixed(2))) {
        throw new Error(`任务「${title}」的预计工时无效，最小 0.01 小时，最大 9999 小时，最多两位小数。`);
      }
    }
    const assigneeId = node.assignee_id != null && Number.isSafeInteger(Number(node.assignee_id)) && Number(node.assignee_id) > 0
      ? Number(node.assignee_id)
      : null;
    return {
      key: node.key,
      title,
      desc,
      pri: draft.default_pri || DEFAULT_TASK_PRIORITY,
      estimated_hours: hours,
      assignee_id: assigneeId,
      predecessors: []
    };
  });
  const result = await post('/api/admin/workflows/change', {
    action: draft.id ? 'update' : 'add', id: draft.id, revision: draft.revision,
    name, description: trimmed(draft.description), default_pri: draft.default_pri || null, nodes
  });
  resourceCache.delete('workflows');
  state.workflows = result.workflows;
  state.workflowDraft = null;
  state.workflowSelected = null;
  toast(draft.id ? '任务模板已保存。' : '任务模板已创建。');
  navigate('demandCatalog');
}

const projectHeaders = ['项目名称', '项目类型', '项目阶段', '设备类型', '项目经理', 'NPI', '项目描述'];
function projectGapMarks(project) {
  const unpushed = Number(project?.unpushed_count) || 0;
  const prior = Number(project?.prior_incomplete_count) || 0;
  return (unpushed ? `<span class="tag test project-mark-tag" title="当前及之前阶段有 ${unpushed} 项未部署需求">未部署 ${unpushed}</span>` : '') +
    (prior ? `<span class="tag danger project-mark-tag" title="之前阶段有 ${prior} 项任务尚未完成">前置未完 ${prior}</span>` : '');
}
function filteredProjects() {
  const query = state.filters.projectQuery.trim();
  const gap = state.filters.projectGap;
  let sorted = (state.projectCatalog?.projects ?? []).toSorted((a, b) =>
    sortZh(a.name, b.name) || sortZh(a.project_type || '', b.project_type || '') || sortZh(a.device_type || '', b.device_type || ''));
  if (gap === 'any') sorted = sorted.filter(p => (p.unpushed_count || 0) > 0 || (p.prior_incomplete_count || 0) > 0);
  else if (gap === 'unpushed') sorted = sorted.filter(p => (p.unpushed_count || 0) > 0);
  else if (gap === 'prior') sorted = sorted.filter(p => (p.prior_incomplete_count || 0) > 0);
  if (!query) return sorted;
  return sorted.filter(project => hasText(query, project.name, project.project_type, project.stage,
    project.device_type, project.project_manager, project.npi_manager, project.description));
}
function projectRows(projects = filteredProjects()) {
  return projects.map(project => {
    const marks = projectGapMarks(project);
    return `<tr>
    <td><div class="project-name-cell"><a class="link" data-project-link="projectDetail" href="/?project=${encodeURIComponent(String(project.id))}">${text(project.name)}</a>${marks}</div></td>
    <td>${shown(project.project_type)}</td><td>${shown(project.stage)}</td><td>${shown(project.device_type)}</td><td>${shown(project.project_manager)}</td><td>${shown(project.npi_manager)}</td>${descCell(project.description)}</tr>`;
  }).join('');
}
function projectListEmpty() {
  return (state.filters.projectQuery.trim() || state.filters.projectGap) ? '没有匹配的项目。' : '暂无项目。';
}
function projectsPage() {
  const canConfigure = canManageConfig();
  const tab = state.projectCenterTab === 'managers' && !canConfigure ? 'list' : state.projectCenterTab;
  const showingApplications = tab === 'applications';
  const actionsHtml = (primaryAdmin() && !showingApplications && tab === 'list'
      ? '<a class="button" href="/api/admin/projects/export-template" download="项目台账模板.xlsx">导出台账</a>' +
        action('批量同步', 'project-import')
      : '') +
    (canConfigure ? '<a class="button" data-project-link="projectConfig" href="/?project-config=1">项目配置</a>' : '') +
    (showingApplications ? action('刷新', 'refresh') : '') +
    (canManageProjects() && state.projectCatalog ? action('＋ 新建项目', 'project-new', '', 'button primary') : '');
  const tabs = `<div class="catalog-tabs" role="group" aria-label="项目管理视图">
    <button type="button" class="button" data-action="project-center-tab" data-id="list" aria-pressed="${tab === 'list'}">项目列表</button>
    <button type="button" class="button" data-action="project-center-tab" data-id="applications" aria-pressed="${showingApplications}">我的项目申请</button>
    ${canConfigure ? `<button type="button" class="button" data-action="project-center-tab" data-id="managers" aria-pressed="${tab === 'managers'}">项目经理</button>` : ''}
  </div>`;
  const header = heading(PAGE_TITLES.projects, '', actionsHtml) + tabs;
  if (showingApplications) return header + myProjectApplicationsPanel();
  if (tab === 'managers') return header + catalogOptionsPanel('project_manager',
    state.projectCatalog?.projectManagers ?? null, state.projectCatalogError, 'project-load');
  if (!state.projectCatalog) return header + panel('项目列表', projectLoading(state.projectCatalogError, 'project-load'));
  const projects = filteredProjects();
  const gapFilter = `<select aria-label="按未闭环标记筛选" data-filter="projectGap">${option('', state.filters.projectGap, '全部部署状态')}${option('any', state.filters.projectGap, '有未部署或前置未完')}${option('unpushed', state.filters.projectGap, '仅看有未部署')}${option('prior', state.filters.projectGap, '仅看有前置未完')}</select>`;
  const toolbar = `<div class="toolbar">${search('projectQuery', '搜索项目名称、类型、阶段、设备类型、项目经理、NPI 或描述')}${gapFilter}</div>`;
  return header + panel('项目列表', toolbar + table(projectHeaders, projectRows(projects), projectListEmpty(), 'project-rows'),
    `<span id="project-count" class="muted text-small">${projects.length} 项</span>`);
}

function myProjectApplicationsPanel() {
  if (state.myProjectApplicationsError || !state.myProjectApplications) {
    return panel('我的项目申请', projectLoading(state.myProjectApplicationsError, 'my-project-applications-load', '正在加载项目申请…'));
  }
  const rows = state.myProjectApplications.map(app => `<tr>
    <td>${action(app.name, 'my-project-application-detail', app.id, 'link')}</td>
    <td>${shown(app.project_type)}</td><td>${approvalStatusBadge(app.status)}</td>
    <td class="task-date">${shown(attachmentUploadTime(app.created_at))}</td>
    <td class="task-date">${shown(attachmentUploadTime(app.reviewed_at))}</td>
  </tr>`).join('');
  return panel('我的项目申请', table(['项目名称', '项目类型', '审核状态', '提交时间', '审核时间'], rows, '暂无新建项目申请。'));
}

function projectLoading(error, retry, label = '正在加载项目…') {
  return error
    ? `<p class="form-error" role="alert">${text(error)}</p>` + action('重新加载', retry, '', 'link')
    : `<p class="empty" role="status">${text(label)}</p>`;
}

function projectStageBadge(stage) {
  const variant = { 立项: 'stage-init', EVT: 'stage-evt', DVT: 'stage-dvt', PVT: 'stage-pvt', MP: 'stage-mp' }[stage] || '';
  return `<span class="project-stage-badge ${variant}">${shown(stage)}</span>`;
}

function nextProjectStage(project, stages) {
  const index = stages.indexOf(project.stage);
  return index >= 0 && index < stages.length - 1 ? stages[index + 1] : null;
}

function projectSelectOptions(values, kind, current, placeholder) {
  const list = catalogOptionNames(values ?? [], kind);
  return option('', current, placeholder) +
    (current && !list.includes(current) ? option(current, current, current + '（已从基础配置移除）') : '') +
    list.map(item => option(item, current)).join('');
}

function projectFilesListMarkup(attachments) {
  const list = [...(attachments ?? [])].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
  if (!list.length) return '<p class="muted text-small">暂无项目文件。</p>';
  const canDelete = canManageProjects();
  return `<div class="upload-history-list">${list.map(file => {
    const url = '/api/project-attachments/' + encodeURIComponent(file.id);
    const preview = attachmentPreviewButton(url, file.name);
    return `<div class="upload-history-item">
    <div class="upload-history-meta"><strong>${text(file.name)}</strong><time class="muted text-small">${text(attachmentUploadTime(file.created_at))}</time></div>
    <div class="upload-history-actions">
      ${preview}
      <a class="button" href="${url}" download>下载</a>
      ${canDelete ? `<button type="button" class="button danger" data-project-file-delete="${text(file.id)}">删除</button>` : ''}
    </div>
  </div>`;
  }).join('')}</div>`;
}

function projectNpiOptions(people, currentId, currentName) {
  const choices = peopleChoices(people ?? []);
  const selected = currentId == null ? '' : String(currentId);
  const missing = currentId != null && !choices.some(person => same(person.id, currentId));
  return option('', selected, '请选择 NPI') +
    (missing ? option(selected, selected, (currentName || '原 NPI') + '（已不可选）') : '') +
    choices.map(({ id, label }) => option(String(id), selected, label)).join('');
}

function projectDetailPage() {
  const isAdminUser = canManageProjects();
  const canBulkPush = canAutoApprove();
  const projectId = state.projectDetail?.project.id;
  const detailActions = (projectId && primaryAdmin() ? action('重命名项目', 'project-rename', projectId) : '') +
    (projectId && canDeleteProjects() ? action('删除项目', 'project-remove', projectId, 'button danger') : '') +
    action('返回项目管理', 'project-list');
  const titleName = state.projectDetail?.project.name || (/^\d+$/.test(linkedProjectName() || '') ? PAGE_TITLES.projectDetail : linkedProjectName()) || PAGE_TITLES.projectDetail;
  const typeBadge = state.projectDetail?.project
    ? `<span class="tag start" style="vertical-align:middle;margin-left:10px;font-weight:500;">${text(state.projectDetail.project.project_type || '标准项目')}</span>`
    : '';
  const header = heading(titleName, '', detailActions, typeBadge);
  if (!state.projectDetail) return header + panel('项目详情', projectLoading(state.projectDetailError, 'project-detail-load'));

  const { project } = state.projectDetail;
  let config;
  if (isAdminUser) {
    const stages = catalogOptionNames(state.projectDetail.stages, 'project_stage');
    const nextStage = nextProjectStage(project, stages);
    const deviceOptions = projectSelectOptions(state.projectDetail.deviceTypes, 'device_type', project.device_type ?? '', '请选择设备类型');
    const managerOptions = projectSelectOptions(state.projectDetail.projectManagers, 'project_manager', project.project_manager ?? '', '请选择项目经理');
    const npiOptions = projectNpiOptions(state.projectDetail.people, project.npi_manager_id, project.npi_manager);
    const advanceButton = !nextStage
      ? '<button type="button" class="button" disabled title="已处于最终阶段">推进项目</button>'
      : project.has_pending_advance
        ? '<button type="button" class="button" disabled title="该项目已有待审核的推进申请">推进审核中</button>'
        : '<button type="button" class="button success" data-action="project-advance">推进项目</button>';
    config = `<form id="project-stage-form" class="stack">
      <div class="form-grid">
        <label>设备类型<select name="device_type">${deviceOptions}</select></label>
        <label>项目经理<select name="project_manager">${managerOptions}</select></label>
        <label>NPI<select name="npi_manager_id">${npiOptions}</select></label>
      </div>
      ${area('项目描述', 'description', project.description, false)}
      <p class="form-error" role="alert" hidden></p>
      <div class="actions">
        <button type="submit" class="button primary">保存</button>
        ${advanceButton}
      </div>
    </form>
    <div class="project-files-section" data-project-file-upload>
      <p class="file-upload-title">项目文件（每次最多 12 个，每个最多 100 MB）</p>
      <input type="file" multiple hidden data-project-file-input>
      <button type="button" class="import-drop file-drop" data-project-file-drop>
        <strong>点击选择文件，或拖拽文件到这里</strong>
        <span>支持多选，每次最多 12 个，单个不超过 100 MB</span>
      </button>
      <p class="muted text-small" data-project-upload-progress role="status" hidden></p>
      <p class="form-error" data-project-file-error role="alert" hidden></p>
      <div id="project-files-list">${projectFilesListMarkup(state.projectDetail.attachments)}</div>
    </div>`;
  } else {
    config = `<div class="stack">
      ${details([['设备类型', project.device_type], ['项目经理', project.project_manager], ['NPI', project.npi_manager]])}
      ${details([['项目描述', project.description]], 'stack')}
    </div>
    <div class="project-files-section">
      <p class="file-upload-title">项目文件</p>
      <div id="project-files-list">${projectFilesListMarkup(state.projectDetail.attachments)}</div>
    </div>`;
  }

  const { requirements } = state.projectDetail;
  const unpushedCount = Number(project.unpushed_count) || 0;
  const pushPendingBtn = canBulkPush && unpushedCount > 0
    ? action(`一键推送未部署任务（${unpushedCount}）`, 'project-requirement-push-pending', '', 'button primary')
    : '';
  const reqActions = isAdminUser
    ? '<div class="actions">' + pushPendingBtn + (canBulkPush ? action('一键推送', 'project-requirement-push-stage') : '') + action('＋ 新增需求', 'project-requirement-add') + '</div>'
    : '';
  return header + panel('项目配置', config, `${projectGapMarks(project)}${projectStageBadge(project.stage)}`) +
    panel('阶段需求', projectRequirementTabs(requirements, selectedRequirementStage(requirements, project)), reqActions);
}

function projectConfigPage() {
  const header = heading(PAGE_TITLES.projectConfig, '模板用于初始化之后新建项目的阶段需求。', action('返回项目管理', 'project-list'));
  if (!state.projectTemplate) return header + panel('阶段需求模板', projectLoading(state.projectTemplateError, 'project-template-load'));
  const currentType = PROJECT_TYPES.includes(state.projectTemplateType) ? state.projectTemplateType : '标准项目';
  const typeTabs = PROJECT_TYPES.map(type => `<button type="button" class="button" data-action="project-template-type-tab" data-id="${text(type)}" aria-pressed="${type === currentType}">${text(PROJECT_TYPE_CONFIG_LABELS[type] || type)}</button>`).join('');
  const requirements = state.projectTemplate.templates?.[currentType] ?? state.projectTemplate.requirements;
  return header +
    `<div class="catalog-tabs" role="group" aria-label="项目模板类型">${typeTabs}</div>` +
    panel(PROJECT_TYPE_CONFIG_LABELS[currentType] || currentType, projectRequirementTabs(requirements, selectedRequirementStage(requirements), true),
      action('＋ 新增需求', 'project-requirement-add'));
}

function selectedRequirementStage(requirements, project) {
  if (Object.hasOwn(requirements, state.projectStageTab)) return state.projectStageTab;
  if (project && Object.hasOwn(requirements, project.stage)) return project.stage;
  if (project && Object.hasOwn(requirements, 'EVT')) return 'EVT';
  return Object.keys(requirements)[0];
}

function projectRequirementTabs(requirements, selected, isTemplate = false) {
  const stages = Object.keys(requirements);
  const hasStepName = Object.hasOwn(requirements, 'P1');
  const tabs = stages.map(stage => `<button type="button" class="button" role="tab" id="npi-tab-${stage}" data-project-stage-tab="${stage}"
    aria-controls="npi-panel-${stage}" aria-selected="${stage === selected}" tabindex="${stage === selected ? 0 : -1}">${stage}</button>`).join('');
  const stagePanels = stages.map(stage => `<div class="project-stage-table${isTemplate ? ' project-template-table' : ''}${hasStepName ? ' project-ckd-table' : ''}" role="tabpanel"
    tabindex="0" id="npi-panel-${stage}" aria-labelledby="npi-tab-${stage}"${stage === selected ? '' : ' hidden'}>
    ${projectRequirementsTable(requirements[stage], isTemplate, hasStepName)}</div>`).join('');
  return `<div class="catalog-tabs" role="tablist" aria-label="项目阶段需求">${tabs}</div>` + stagePanels;
}

function projectRequirementsTable(requirements, isTemplate, hasStepName) {
  const headers = ['编号', ...(hasStepName ? ['步骤名'] : []), '需求说明', '交付内容', '计划投入工时',
    ...(isTemplate ? ['操作'] : ['关联需求 / 任务'])];
  const canEdit = isTemplate ? canManageConfig() : canManageProjects();
  const rows = requirements.map(item => {
    const code = text(item.code);
    const edit = `<button type="button" class="link" data-action="project-requirement-edit" data-id="${code}" aria-label="编辑需求 ${code}">${isTemplate ? '编辑' : code}</button>`;
    const demandLine = item.demand_id && item.demand_code
      ? `<div class="project-req-link-demand">${action(item.demand_code, 'project-req-demand', item.demand_id, 'link')}</div>` : '';
    const taskPart = item.task_id && item.task_code
      ? action(item.task_code, 'demand-task', item.task_id, 'link task-code') : '';
    const statusPart = item.task_status ? statusBadge(item.task_status) : item.demand_id ? statusBadge('待派发') : '';
    const taskLine = (taskPart || statusPart)
      ? `<div class="project-req-link-task">${taskPart}${statusPart}</div>` : '';
    const linkedCell = (demandLine || taskLine) ? `<div class="project-req-linked">${demandLine}${taskLine}</div>` : '—';
    const stepNameCell = hasStepName ? `<td>${shown(item.step_name)}</td>` : '';
    return `<tr><td>${isTemplate || !canEdit ? code : edit}</td>${stepNameCell}<td>${shown(item.description)}</td><td>${shown(item.deliverable)}</td>
      <td>${item.planned_hours == null ? '—' : text(item.planned_hours) + ' 小时'}</td><td>${isTemplate ? edit : linkedCell}</td></tr>`;
  }).join('');
  return table(headers, rows, '本阶段暂无需求。');
}

function updateProjectRequirementTables(requirements, isTemplate) {
  const hasStepName = Object.hasOwn(requirements, 'P1');
  for (const [stage, rows] of Object.entries(requirements)) {
    const panelEl = document.getElementById('npi-panel-' + stage);
    if (panelEl) panelEl.innerHTML = projectRequirementsTable(rows, isTemplate, hasStepName);
  }
}

async function openLinkedDemand(id, returnTask = null) {
  const session = state.user;
  const page = state.page;
  const heading = dialog.firstElementChild;
  const key = 'demandDetail:' + id;
  try {
    const result = await readResource(key, () => db('demands', 'select', undefined, id), true);
    if (state.user !== session || state.page !== page || dialog.firstElementChild !== heading || resourceCache.get(key)?.value !== result) return;
    const row = result.data[0];
    if (!row) throw new Error('找不到该需求，或你没有权限查看。');
    demandDetailsCache.set(String(id), row);
    demandDetail(row.id, returnTask);
  } catch (error) {
    if (state.user === session && state.page === page) toast(error.message);
  }
}

async function openLinkedApproval(field, id) {
  const session = state.user;
  const page = state.page;
  const tab = state.approvalTab;
  const result = await request(approvalSource(field) + '?' + new URLSearchParams({ id }));
  if (state.user !== session || state.page !== page || state.approvalTab !== tab) return;
  const row = result.applications[0];
  if (!row) return toast('找不到该审核记录。');
  state[field] = [row, ...state[field].filter(item => !same(item.id, id))];
  if (field === 'projectApplications') projectApplicationDetail(id);
  else taskExtensionDetail(id);
}

function selectProjectStageTab(tab, focus = true) {
  state.projectStageTab = tab.dataset.projectStageTab;
  tab.parentElement.querySelectorAll('[role="tab"]').forEach(item => {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    document.getElementById(item.getAttribute('aria-controls')).hidden = !selected;
  });
  if (focus) tab.focus({ preventScroll: true });
}

function showProjectStageTab(stage) {
  const tab = document.getElementById('npi-tab-' + stage);
  if (tab) selectProjectStageTab(tab, false);
}

async function loadProjects(force = false) {
  const session = state.user;
  state.projectCatalogError = '';
  if (state.page === 'projects') render();
  const pending = workRequest('projects', '/api/projects', force);
  projectCatalogLoad = pending;
  try {
    const result = await pending;
    if (projectCatalogLoad === pending && session === state.user) state.projectCatalog = result;
  } catch (error) {
    if (projectCatalogLoad === pending && session === state.user) state.projectCatalogError = error.message;
  }
  if (projectCatalogLoad === pending && session === state.user && state.page === 'projects') render();
}

async function loadMyProjectApplications(force = false) {
  const session = state.user;
  const viewing = () => state.page === 'projects' && state.projectCenterTab === 'applications';
  state.myProjectApplicationsError = '';
  if (viewing()) render();
  const pending = workRequest('myProjectApplications', '/api/projects/my-applications', force);
  myProjectApplicationsLoad = pending;
  const current = () => session === state.user && myProjectApplicationsLoad === pending;
  try {
    const { applications } = await pending;
    if (current()) state.myProjectApplications = applications;
  } catch (error) {
    if (current()) state.myProjectApplicationsError = error.message;
  }
  if (current() && viewing()) render();
}

async function openMyProjectApplication(id) {
  const session = state.user;
  const heading = dialog.firstElementChild;
  const { applications: [app] } = await request('/api/projects/my-applications?' + new URLSearchParams({ id }));
  if (session !== state.user || state.page !== 'projects' || state.projectCenterTab !== 'applications' ||
      dialog.firstElementChild !== heading) return;
  if (!app) { toast('未找到这条项目申请。'); return; }
  state.myProjectApplications = state.myProjectApplications?.map(item => same(item.id, app.id) ? app : item) ?? [app];
  render();
  showProjectApplication(app, { readOnly: true });
}

async function loadProjectDetail(force = false) {
  const session = state.user;
  const param = linkedProjectName();
  const key = 'projectDetail:' + param;
  state.projectDetail = resourceCache.get(key)?.value ?? null;
  state.projectDetailError = '';
  render();
  const query = /^\d+$/.test(param || '') ? { id: param } : { name: param || '' };
  const pending = workRequest(key, '/api/projects/detail?' + new URLSearchParams(query), force);
  projectDetailLoad = pending;
  const current = () => projectDetailLoad === pending && session === state.user && state.page === 'projectDetail' && param === linkedProjectName();
  try {
    const result = await pending;
    if (current()) state.projectDetail = result;
  } catch (error) {
    if (current()) state.projectDetailError = error.message;
  }
  if (current()) render();
}

async function loadProjectTemplate(force = false) {
  const session = state.user;
  state.projectTemplate = resourceCache.get('projectTemplate')?.value ?? null;
  state.projectTemplateError = '';
  render();
  const pending = workRequest('projectTemplate', '/api/admin/projects/requirement-template', force);
  projectTemplateLoad = pending;
  const current = () => projectTemplateLoad === pending && session === state.user && state.page === 'projectConfig';
  try {
    const result = await pending;
    if (current()) state.projectTemplate = result;
  } catch (error) {
    if (current()) state.projectTemplateError = error.message;
  }
  if (current()) render();
}

async function changeProject(action, target, payload = {}) {
  const body = action === 'create'
    ? { action, name: target, ...payload }
    : { action, projectId: Number(target), ...payload };
  const result = await post('/api/admin/projects/change', body);
  projectCatalogLoad = undefined;
  state.projectCatalog = result;
  if (action === 'create' && result.pendingApproval && state.page === 'projects') {
    state.projectCenterTab = 'applications';
    state.myProjectApplications = [result.application,
      ...(state.myProjectApplications ?? []).filter(app => !same(app.id, result.application.id))];
    state.myProjectApplicationsError = '';
  }
  if (action === 'rename') {
    if (state.page === 'projectDetail' && same(state.projectDetail?.project.id, target)) {
      state.projectDetail.project = result.projects.find(project => same(project.id, target));
      state.projectDetail.stages = result.stages;
      state.projectDetail.deviceTypes = result.deviceTypes;
      state.projectDetail.projectTypes = result.projectTypes;
      state.projectDetail.projectManagers = result.projectManagers;
      state.projectDetail.people = result.people;
      render();
    }
    void refresh();
    toast('项目已重命名。');
    return;
  }
  if (action === 'remove') {
    state.projectDetail = null;
    if (state.page === 'projectDetail') navigate('projects');
    else render();
    toast('项目已删除。');
    return;
  }
  if (state.page === 'projects') render();
  else if (state.page === 'projectDetail' && same(state.projectDetail?.project.id, target)) {
    state.projectDetail.project = result.projects.find(project => same(project.id, target));
    state.projectDetail.stages = result.stages;
    state.projectDetail.deviceTypes = result.deviceTypes;
    state.projectDetail.projectTypes = result.projectTypes;
    state.projectDetail.projectManagers = result.projectManagers;
    state.projectDetail.people = result.people;
    if (result.pendingApproval) {
      render();
      toast('推进项目申请已提交，等待审核。');
      return result;
    }
    if (payload.stage !== undefined) {
      state.projectStageTab = null;
      void loadProjectDetail();
    }
  }
  if (action === 'create' || payload.stage !== undefined) {
    void refresh();
  }
  const message = action === 'create'
    ? (result.pendingApproval ? '新建项目申请已提交，等待审核。' : '项目已新建。')
    : payload.stage !== undefined ? '项目阶段已保存。' : '项目配置已保存。';
  toast(message);
  return result;
}

function projectForm(initial = {}) {
  if (!canManageProjects() || !state.projectCatalog) return;
  const values0 = typeof initial === 'string' ? { name: initial } : (initial ?? {});
  const managers = catalogOptionNames(state.projectCatalog.projectManagers ?? [], 'project_manager');
  const people = state.projectCatalog.people ?? [];
  const projectTypes = state.projectCatalog.projectTypes ?? PROJECT_TYPES;
  const initType = projectTypes.includes(values0.project_type) ? values0.project_type : '标准项目';
  const initByType = state.projectCatalog.initiationRequirementsByType ?? {};
  const draftsByType = values0.draftsByType ?? new Map();
  const selectedFiles = new Map();
  if (values0.selectedFiles instanceof Map) {
    for (const [code, list] of values0.selectedFiles.entries()) selectedFiles.set(code, [...list]);
  }
  const missingHint = !managers.length
    ? '<p class="muted text-small">请在「项目管理 → 项目经理」添加选项，需要基础配置权限。</p>' : '';
  const fields = field('项目名称', 'name', values0.name ?? '', 'required maxlength="100"') +
    choiceField('设备类型', 'device_type', { allowCustom: true, required: true }) +
    `<label>项目类型（必填）<select name="project_type" required>${projectTypes.map(type => option(type, initType)).join('')}</select></label>` +
    `<label>项目经理（必填）<select name="project_manager" required>${option('', values0.project_manager ?? '', '请选择项目经理')}${managers.map(item => option(item, values0.project_manager ?? '')).join('')}</select></label>` +
    choiceField('NPI', 'npi_manager_id', { required: true }) +
    missingHint + '<div id="project-init-files-container"></div>';
  let devicePicker, npiPicker;
  let editingDraft = null;
  const form = modalForm('新建项目', '', fields, async values => {
    if (editingDraft !== null) throw new Error('请先保存或取消正在编辑的需求。');
    const name = trimmed(values.name);
    const deviceType = optional(devicePicker.value());
    const projectType = trimmed(values.project_type) || '标准项目';
    const projectManager = trimmed(values.project_manager);
    const npiManagerId = npiPicker.value();
    if (!name) throw new Error('请填写项目名称。');
    if (!deviceType) throw new Error('请选择或输入设备类型。');
    if (!projectTypes.includes(projectType)) throw new Error('请选择有效的项目类型。');
    if (!projectManager) throw new Error('请选择项目经理。');
    if (!Number.isSafeInteger(npiManagerId)) throw new Error('请选择 NPI。');
    const npiLabel = npiPicker.selection().label || '';
    const drafts = draftsByType.get(projectType) ?? [];
    const templateCodes = new Set((initByType[projectType] ?? []).map(item => item.code));
    const activeKeys = new Set([...templateCodes, ...drafts.map(item => item.id)]);
    const activeFiles = [...selectedFiles].filter(([key, list]) => activeKeys.has(key) && list.length);
    const totalFiles = activeFiles.reduce((sum, [, list]) => sum + list.length, 0);
    const confirmFields = totalFiles ? uploadProgress : '';
    const firstStage = projectType === 'CKD' ? 'P1' : '立项';
    const isApprover = canAutoApprove();
    const confirmTitle = isApprover ? '确认新建项目' : '确认提交新建项目申请';
    const confirmDesc = isApprover
      ? `是否确定新建${projectType}「${name}（${deviceType}）」？系统将自动创建${firstStage}阶段需求并派发给 NPI${totalFiles ? `，同时上传 ${totalFiles} 份交付文件` : ''}。`
      : `是否确定提交新建${projectType}「${name}（${deviceType}）」的申请？审核通过后将自动创建项目并派发${firstStage}阶段任务${totalFiles ? `，同时附带 ${totalFiles} 份交付文件` : ''}。`;
    const confirmSubmitLabel = isApprover ? '确定新建' : '提交申请';
    const confirmForm = modalForm(confirmTitle, confirmDesc, confirmFields, async () => {
      const progress = confirmForm.querySelector('[data-upload-progress]');
      const uploadedByItem = {};
      const uploadedIds = [];
      try {
        let doneCount = 0;
        for (const [key, list] of activeFiles) {
          uploadedByItem[key] = [];
          for (const file of list) {
            doneCount++;
            if (progress) {
              progress.textContent = `正在上传交付文件 ${doneCount} / ${totalFiles}…`;
              progress.hidden = false;
            }
            const { id } = await request('/api/upload?kind=delivery', { method: 'POST', file });
            uploadedIds.push(id);
            uploadedByItem[key].push({ id, name: file.name });
          }
        }
        const result = await changeProject('create', name, {
          device_type: deviceType,
          project_type: projectType,
          project_manager: projectManager,
          npi_manager_id: npiManagerId,
          initiation_files: Object.fromEntries(Object.entries(uploadedByItem).filter(([key]) => templateCodes.has(key))),
          initiation_requirements: drafts.map(({ id, ...row }) => ({ ...row, files: uploadedByItem[id] ?? [] }))
        });
        if (result.pendingApproval && dialog.contains(confirmForm)) {
          showProjectApplication(result.application, { readOnly: true });
          return false;
        }
      } catch (error) {
        if (uploadedIds.length) void post('/api/upload/discard', { ids: uploadedIds }).catch(() => {});
        throw error;
      } finally {
        if (progress) progress.hidden = true;
      }
    }, { submit: confirmSubmitLabel, onCancel: () => projectForm({
      name, device_type: deviceType, project_type: projectType, project_manager: projectManager, npi_manager_id: npiManagerId,
      npi_label: npiLabel, selectedFiles, draftsByType
    }) });
    return false;
  }, { submit: canAutoApprove() ? '确定新建' : '提交申请' });
  devicePicker = bindChoice(form.querySelector('[data-choice=device_type]'), {
    value: values0.device_type ?? null, label: values0.device_type ?? ''
  }, { allowCustom: true });
  devicePicker.setOptions(catalogChoiceEntries(state.projectCatalog.deviceTypes ?? [], 'device_type'));
  npiPicker = bindChoice(form.querySelector('[data-choice=npi_manager_id]'), {
    value: values0.npi_manager_id ?? null, label: values0.npi_label ?? ''
  }, { clearable: false });
  npiPicker.setOptions(peopleChoices(people).map(({ id, label, search }) => ({ value: id, label, search })));

  const message = form.querySelector(':scope > .form-error');
  const container = form.querySelector('#project-init-files-container');
  function renderInitFiles(code) {
    const listEl = form.querySelector(`[data-init-file-list="${CSS.escape(code)}"]`);
    if (!listEl) return;
    const files = selectedFiles.get(code) ?? [];
    const openTip = typeof window.faeDesktop?.openLocalFile === 'function' ? '点击使用本机应用打开' : '点击下载查看';
    listEl.hidden = !files.length;
    listEl.innerHTML = files.map((file, index) => `<li>
      <button type="button" class="link file-selected-open" data-init-file-open="${text(code)}" data-index="${index}" title="${openTip}">${text(file.name)}</button>
      <button type="button" class="link danger" data-init-file-remove="${text(code)}" data-index="${index}">移除</button>
    </li>`).join('');
  }
  function renderInitSection(type) {
    const drafts = draftsByType.get(type) ?? [];
    const items = [...(initByType[type] ?? []).map(item => ({ ...item, id: item.code })), ...drafts];
    const canAdd = type === '标准项目' || type === 'CKD';
    if (!items.length && !canAdd) {
      container.innerHTML = '';
      return;
    }
    const firstStage = type === 'CKD' ? 'P1' : '立项';
    const editing = editingDraft !== null;
    const draft = drafts.find(item => item.id === editingDraft);
    const disabled = editing ? ' disabled' : '';
    form.elements.project_type.disabled = editing;
    container.innerHTML = `<div class="project-init-files">
      <p class="file-upload-title">${firstStage}交付文件（选填，上传后自动归入对应任务的交付文件）</p>
      ${items.map(item => `<div class="project-init-file-item">
        <div class="project-init-file-head">
          <span>${item.code ? `<strong>${text(item.code)}</strong> · ` : ''}${text(item.deliverable || item.step_name || item.description)}</span>
          <div class="actions">
            <button type="button" class="button" data-init-file-pick="${text(item.id)}">选择文件</button>
            ${item.code ? '' : `<button type="button" class="button" data-init-requirement="edit" data-id="${text(item.id)}"${disabled}>编辑</button>
            <button type="button" class="button" data-init-requirement="remove" data-id="${text(item.id)}"${disabled}>移除需求</button>`}
          </div>
        </div>
        <input type="file" multiple hidden data-init-file-input="${text(item.id)}">
        <ul class="file-selected-list" data-init-file-list="${text(item.id)}" hidden></ul>
      </div>`).join('')}
      ${editing ? `<div class="project-init-file-item" data-init-requirement-editor>
        ${projectRequirementFields(draft, type === 'CKD')}
        <p class="form-error" role="alert" hidden></p>
        <div class="actions">
          <button type="button" class="button primary" data-init-requirement="save">保存需求</button>
          <button type="button" class="button" data-init-requirement="cancel">取消编辑</button>
        </div>
      </div>` : canAdd ? '<div class="actions"><button type="button" class="button" data-init-requirement="add">＋ 新增需求</button></div>' : ''}
    </div>`;
    for (const item of items) renderInitFiles(item.id);
  }
  renderInitSection(initType);
  form.elements.project_type.addEventListener('change', () => {
    renderInitSection(form.elements.project_type.value);
  });
  form.addEventListener('click', event => {
    const draftButton = event.target.closest('[data-init-requirement]');
    if (draftButton) {
      const type = form.elements.project_type.value;
      const drafts = draftsByType.get(type) ?? [];
      const { initRequirement: operation, id } = draftButton.dataset;
      if (operation === 'save') {
        if (!form.elements.hours.reportValidity()) return;
        const values = projectRequirementValues(Object.fromEntries(new FormData(form)), form.elements.hours);
        if (!trimmed(values.description) && !trimmed(values.deliverable)) {
          formError(container.querySelector('[data-init-requirement-editor] .form-error'), '请填写需求说明或交付内容。');
          return;
        }
        const index = drafts.findIndex(item => item.id === editingDraft);
        if (index === -1) drafts.push({ id: crypto.randomUUID(), ...values });
        else drafts[index] = { id: editingDraft, ...values };
        draftsByType.set(type, drafts);
      } else if (operation === 'remove') {
        draftsByType.set(type, drafts.filter(item => item.id !== id));
        selectedFiles.delete(id);
      }
      editingDraft = operation === 'add' ? '' : operation === 'edit' ? id : null;
      formError(message, '');
      renderInitSection(type);
      const focus = editingDraft !== null
        ? container.querySelector('[data-init-requirement-editor] :is(input, textarea)')
        : container.querySelector('[data-init-requirement="add"]');
      focus?.focus();
      return;
    }
    const pick = event.target.closest('[data-init-file-pick]');
    if (pick) {
      const code = pick.dataset.initFilePick;
      form.querySelector(`[data-init-file-input="${CSS.escape(code)}"]`)?.click();
      return;
    }
    const open = event.target.closest('[data-init-file-open]');
    if (open) {
      const list = selectedFiles.get(open.dataset.initFileOpen) ?? [];
      void openLocalSelectedFile(list[Number(open.dataset.index)]);
      return;
    }
    const remove = event.target.closest('[data-init-file-remove]');
    if (remove) {
      const code = remove.dataset.initFileRemove;
      const list = selectedFiles.get(code) ?? [];
      list.splice(Number(remove.dataset.index), 1);
      selectedFiles.set(code, list);
      renderInitFiles(code);
    }
  });
  form.addEventListener('change', event => {
    if (!event.target.matches('[data-init-file-input]')) return;
    const code = event.target.dataset.initFileInput;
    const next = [...(selectedFiles.get(code) ?? [])];
    formError(message, '');
    for (const file of [...event.target.files].filter(item => item?.name)) {
      if (next.length >= 12) { formError(message, '每项最多上传 12 个文件。'); break; }
      if (!file.size || file.size > attachmentMaxBytes) { formError(message, '请选择不超过 100 MB 的非空文件。'); continue; }
      if (!file.name.trim() || file.name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(file.name)) {
        formError(message, '文件名称无效，请重新命名后上传。'); continue;
      }
      next.push(file);
    }
    selectedFiles.set(code, next);
    renderInitFiles(code);
    event.target.value = '';
  });
}

function projectRenameForm(projectId) {
  if (!primaryAdmin() || !projectId || !state.projectDetail) return;
  const currentName = state.projectDetail.project.name;
  modalForm('重命名项目', '重命名后，关联的任务、需求和阶段需求清单都会同步更新为新名称。',
    field('新项目名称', 'newName', currentName, 'required maxlength="100"'), async values => {
      const newName = trimmed(values.newName);
      if (!newName) throw new Error('请填写新的项目名称。');
      if (newName === currentName) return;
      await changeProject('rename', projectId, { newName });
    }, { submit: '确认重命名' });
}

function projectAdvanceForm() {
  if (!canManageProjects() || !state.projectDetail) return;
  const { project } = state.projectDetail;
  if (project.has_pending_advance) {
    toast('该项目已有待审核的推进申请，请等待审核完成。');
    return;
  }
  const stages = catalogOptionNames(state.projectDetail.stages, 'project_stage');
  const nextStage = nextProjectStage(project, stages);
  if (!nextStage) return;
  const isApprover = demandApprover();
  const promptText = isApprover
    ? `是否确定将项目「${project.name}」推进到下一阶段「${nextStage}」，并触发对应阶段的项目任务？`
    : `提交后可在「审核事项」处理，通过后系统会自动将项目「${project.name}」推进到下一阶段「${nextStage}」，并派发对应阶段的项目任务。`;
  modalForm('推进项目', promptText, '', async () => {
    const form = $('#project-stage-form');
    const payload = { ...projectConfigChanges(form, project), stage: nextStage };
    await changeProject('update', project.id, payload);
  }, { submit: isApprover ? '确定推进' : '提交审核', submitClass: isApprover ? 'success' : 'primary' });
}

function projectConfigChanges(form, project) {
  if (!form) return {};
  const description = optional(form.elements.description.value);
  const deviceType = optional(form.elements.device_type.value);
  const projectType = optional(form.elements.project_type?.value);
  const projectManager = optional(form.elements.project_manager?.value);
  const npiRaw = form.elements.npi_manager_id?.value;
  const npiManagerId = npiRaw ? Number(npiRaw) : null;
  const changes = {};
  if (description !== optional(project.description)) changes.description = description;
  if (deviceType !== optional(project.device_type)) changes.device_type = deviceType;
  if (form.elements.project_type && projectType !== (project.project_type || '标准项目')) changes.project_type = projectType;
  if (form.elements.project_manager && projectManager !== optional(project.project_manager)) changes.project_manager = projectManager;
  if (form.elements.npi_manager_id && npiManagerId !== (project.npi_manager_id ?? null)) changes.npi_manager_id = npiManagerId;
  return changes;
}

async function uploadProjectFiles(incoming) {
  const detail = state.projectDetail;
  if (!canManageProjects() || state.page !== 'projectDetail' || !detail) return;
  const projectId = detail.project.id;
  const section = content.querySelector('[data-project-file-upload]');
  const drop = section?.querySelector('[data-project-file-drop]');
  const progress = section?.querySelector('[data-project-upload-progress]');
  const errorEl = section?.querySelector('[data-project-file-error]');
  if (!section || !drop || drop.disabled) return;
  const valid = [];
  formError(errorEl, '');
  for (const file of [...incoming].filter(item => item?.name)) {
    if (valid.length >= 12) { formError(errorEl, '每次最多上传 12 个文件。'); break; }
    if (!file.size || file.size > attachmentMaxBytes) { formError(errorEl, '请选择不超过 100 MB 的非空文件。'); continue; }
    if (!file.name.trim() || file.name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(file.name)) {
      formError(errorEl, '文件名称无效，请重新命名后上传。'); continue;
    }
    valid.push(file);
  }
  if (!valid.length) return;
  const session = state.user;
  const uploaded = [];
  drop.disabled = true;
  try {
    for (const [index, file] of valid.entries()) {
      if (state.user !== session || state.projectDetail !== detail) return;
      progress.textContent = `正在上传文件 ${index + 1} / ${valid.length}…`;
      progress.hidden = false;
      const { id } = await request('/api/upload?kind=project', { method: 'POST', file });
      uploaded.push({ id, name: file.name });
    }
    const result = await post('/api/admin/projects/attachments', { projectId, files: uploaded });
    if (state.user === session && state.projectDetail === detail) {
      detail.attachments = result.attachments;
      const listEl = $('#project-files-list');
      if (listEl) listEl.innerHTML = projectFilesListMarkup(result.attachments);
    }
    toast('项目文件已上传。');
  } catch (error) {
    if (uploaded.length && state.user === session) {
      void post('/api/upload/discard', { ids: uploaded.map(item => item.id) }).catch(() => {});
    }
    if (state.user === session && state.projectDetail === detail && errorEl) formError(errorEl, error.message);
    else toast(error.message);
  } finally {
    if (progress) progress.hidden = true;
    if (drop) drop.disabled = false;
  }
}

async function deleteProjectFile(button) {
  const detail = state.projectDetail;
  if (!canManageProjects() || state.page !== 'projectDetail' || !detail || button.disabled) return;
  const fileId = button.dataset.projectFileDelete;
  const file = (detail.attachments ?? []).find(item => item.id === fileId);
  if (!file || !window.confirm(`确定删除项目文件「${file.name}」？`)) return;
  const session = state.user;
  button.disabled = true;
  try {
    const result = await post('/api/admin/projects/attachments/delete', { projectId: detail.project.id, fileId });
    if (state.user === session && state.projectDetail === detail) {
      detail.attachments = result.attachments;
      const listEl = $('#project-files-list');
      if (listEl) listEl.innerHTML = projectFilesListMarkup(result.attachments);
    }
    toast('项目文件已删除。');
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function projectDeleteForm(projectId) {
  if (!canDeleteProjects() || !same(state.projectDetail?.project.id, projectId)) return;
  const name = state.projectDetail.project.name;
  modalForm('删除项目', `确定删除「${name}」及其阶段需求清单和项目文件？已有任务和需求会保留项目名称。`,
    field('请输入「我确定」以确认删除', 'confirm', '', 'required autocomplete="off" placeholder="请输入：我确定"'), async values => {
      if (trimmed(values.confirm) !== '我确定') throw new Error('请输入「我确定」后再确认删除。');
      await changeProject('remove', projectId);
    }, { danger: true, submit: '确认删除' });
}

function confirmProjectTemplateChange(label, subtitle) {
  $('#project-template-confirm-title').textContent = `确认${label}模板需求？`;
  $('#project-template-confirm-summary').innerHTML = dialogDescription(subtitle);
  const confirm = projectTemplateConfirmDialog.querySelector('[value="confirm"]');
  confirm.textContent = '确认' + label;
  confirm.classList.toggle('danger', label === '删除');
  confirm.classList.toggle('primary', label !== '删除');
  projectTemplateConfirmDialog.returnValue = 'cancel';
  return new Promise(resolve => {
    projectTemplateConfirmDialog.addEventListener('close',
      () => resolve(projectTemplateConfirmDialog.returnValue === 'confirm'), { once: true });
    projectTemplateConfirmDialog.showModal();
  });
}

function projectRequirementFields(row, hasStepName) {
  return (hasStepName ? field('步骤名', 'step_name', row?.step_name, 'maxlength="500"') : '') +
    area('需求说明', 'description', row?.description) + area('交付内容', 'deliverable', row?.deliverable) +
    workDurationField('计划投入工时', 'hours', row?.planned_hours, { min: 0, step: 'any' });
}

function projectRequirementValues({ step_name, description, deliverable }, hoursInput) {
  return { step_name, description, deliverable, planned_hours: workDurationHours(hoursInput) };
}

function projectRequirementForm(code) {
  const page = state.page;
  const isTemplate = page === 'projectConfig';
  if (isTemplate ? !canManageConfig() : !canManageProjects()) return;
  const detail = isTemplate ? state.projectTemplate : state.projectDetail;
  if (!detail) return;
  const project = isTemplate ? null : detail.project;
  const templateType = isTemplate ? (PROJECT_TYPES.includes(state.projectTemplateType) ? state.projectTemplateType : '标准项目') : null;
  const requirements = isTemplate ? (detail.templates?.[templateType] ?? detail.requirements) : detail.requirements;
  const stage = selectedRequirementStage(requirements, project);
  const row = requirements[stage].find(item => item.code === code);
  if (code && !row) return;
  const subtitlePrefix = (project?.name ?? (PROJECT_TYPE_CONFIG_LABELS[templateType] || '项目模板')) + ' · ';
  const subtitle = row ? recordCodeText(row.code, '需求', subtitlePrefix) : subtitlePrefix + stage;
  const hasStepName = Object.hasOwn(requirements, 'P1');
  const fields = projectRequirementFields(row, hasStepName);
  async function save(action, values = {}) {
    const endpoint = isTemplate ? '/api/admin/projects/requirement-template/change' : '/api/admin/projects/requirements/change';
    const result = await post(endpoint, {
      ...(isTemplate ? { project_type: templateType } : { projectId: project.id }),
      stage, action, code: row?.code, revision: row?.revision,
      ...values
    });
    if (state.page === page && (isTemplate ? state.projectTemplate : state.projectDetail) === detail) {
      if (isTemplate) {
        if (result.templates) detail.templates = result.templates;
      } else {
        detail.requirements = result.requirements;
      }
      if (!isTemplate || state.projectTemplateType === templateType) updateProjectRequirementTables(result.requirements, isTemplate);
    }
    toast(action === 'remove' ? '需求已删除。' : '需求已保存。');
  }
  const canPush = Boolean(row && !isTemplate);
  const pushLeading = canPush
    ? (row.pending_push_approval
      ? '<button type="button" class="button" disabled title="该需求已有待审核的推送申请">推送审核中</button>'
      : '<button type="button" class="button" data-action-push>推送需求</button>')
    : '';
  const form = modalForm(row ? '编辑阶段需求' : '新增阶段需求', subtitle, fields, async (values, remove) => {
    if (!remove && !trimmed(values.description) && !trimmed(values.deliverable)) throw new Error('请填写需求说明或交付内容。');
    const operation = remove ? 'remove' : row ? 'update' : 'add';
    const requirement = remove ? undefined : projectRequirementValues(values, form.elements.hours);
    if (isTemplate) {
      const session = state.user;
      const approved = await confirmProjectTemplateChange(remove ? '删除' : row ? '保存' : '新增', subtitle);
      if (!approved || state.user !== session || state.page !== page || state.projectTemplate !== detail ||
          !dialog.open || !dialog.contains(form)) return false;
      return save(operation, requirement);
    }
    if (remove) {
      confirmDelete('删除阶段需求', recordCodeText(row.code, '需求', `确定删除「${subtitlePrefix}`, '」？'), () => save('remove'));
      return false;
    }
    return save(operation, requirement);
  }, {
    secondarySubmit: row ? '删除' : undefined,
    hideCancel: !isTemplate,
    leadingActions: pushLeading
  });
  if (isTemplate && row) form.querySelector('[value="secondary"]').formNoValidate = true;
  if (canPush && !row.pending_push_approval) {
    const pushBtn = form.querySelector('[data-action-push]');
    pushBtn.addEventListener('click', () => {
      if (row.pushed || row.demand_id) {
        modal('提示', '', '<p>该需求已经推送过，无需重复推送。</p><div class="dialog-actions">' + action('确定', 'close', '', 'button primary') + '</div>');
        return;
      }
      const isApprover = canAutoApprove();
      const promptText = isApprover
        ? recordCodeText(row.code, '需求', `确定将「${subtitlePrefix}`, '」推送到需求中心并派发给 NPI 吗？')
        : recordCodeText(row.code, '需求', `提交后可在「审核事项」处理，通过后系统会自动将「${subtitlePrefix}`, '」推送到需求中心并派发给 NPI。');
      modalForm(isApprover ? '确认推送需求' : '申请推送需求', promptText, '', async () => {
        const result = await post('/api/admin/projects/requirements/push', { projectId: project.id, stage, code: row.code });
        if (state.page === page && state.projectDetail === detail && result.requirements) {
          detail.requirements = result.requirements;
          updateProjectRequirementTables(result.requirements, false);
        }
        if (result.alreadyPushed) {
          modal('提示', '', '<p>该需求已经推送过，无需重复推送。</p><div class="dialog-actions">' + action('确定', 'close', '', 'button primary') + '</div>');
          return false;
        }
        if (result.pendingApproval) {
          toast('推送需求申请已提交，等待审核。');
          return;
        }
        if (result.demand) updateRow('demands', result.demand);
        if (result.task) updateRow('tasks', normalizeTask(result.task));
        toast(result.task ? '已推送到需求中心并派发给 NPI。' : '已推送到需求中心。');
      }, { submit: isApprover ? '确认推送' : '提交申请', onCancel: () => projectRequirementForm(code) });
    });
  }
}

function projectRequirementPushPending() {
  if (!canManageProjects() || !canAutoApprove() || state.page !== 'projectDetail' || !state.projectDetail) return;
  const detail = state.projectDetail;
  const { project } = detail;
  const unpushed = Number(project.unpushed_count) || 0;
  if (!unpushed) {
    modal('提示', '', '<p>当前及之前阶段没有未部署的需求。</p><div class="dialog-actions">' + action('确定', 'close', '', 'button primary') + '</div>');
    return;
  }
  const npiLabel = project.npi_manager ? `并派发给 ${project.npi_manager}` : '（未配置 NPI，仅生成需求）';
  modalForm(
    '一键推送未部署任务',
    `确定将「${project.name}」从首阶段到当前阶段（${project.stage}）尚未部署的 ${unpushed} 条需求全部推送到需求中心${npiLabel}吗？（仅发送一条汇总通知）`,
    '',
    async () => {
      const result = await post('/api/admin/projects/requirements/push-pending', { projectId: project.id });
      if (state.page === 'projectDetail' && state.projectDetail === detail) {
        if (result.requirements) detail.requirements = result.requirements;
        if (result.project) detail.project = result.project;
        resourceCache.delete('projectCatalog');
        render();
      }
      for (const demand of result.demands ?? []) updateRow('demands', demand);
      for (const task of result.tasks ?? []) updateRow('tasks', normalizeTask(task));
      toast(result.pushedCount ? `已推送 ${result.pushedCount} 项未部署任务。` : '当前没有未部署的需求。');
    },
    { submit: '确认推送' }
  );
}

function projectRequirementPushStage() {
  if (!canManageProjects() || !canAutoApprove() || state.page !== 'projectDetail' || !state.projectDetail) return;
  const detail = state.projectDetail;
  const { project, requirements } = detail;
  const stage = selectedRequirementStage(requirements, project);
  const pending = (requirements[stage] ?? []).filter(item => !item.pushed && !item.demand_id);
  if (!pending.length) {
    modal('提示', '', '<p>当前阶段没有待推送的需求。</p><div class="dialog-actions">' + action('确定', 'close', '', 'button primary') + '</div>');
    return;
  }
  modalForm('一键推送阶段需求', `确定将「${project.name} · ${stage}」尚未推送的 ${pending.length} 条需求推送到需求中心并自动派发给 NPI 吗？`, '', async () => {
    const result = await post('/api/admin/projects/requirements/push-stage', { projectId: project.id, stage });
    if (state.page === 'projectDetail' && state.projectDetail === detail && result.requirements) {
      detail.requirements = result.requirements;
      updateProjectRequirementTables(result.requirements, false);
    }
    for (const demand of result.demands ?? []) updateRow('demands', demand);
    for (const task of result.tasks ?? []) updateRow('tasks', normalizeTask(task));
    toast(result.pushedCount ? `已推送 ${result.pushedCount} 条需求。` : '当前阶段没有待推送的需求。');
  }, { submit: '确认推送' });
}

function boardPage() {
  const board = state.board ?? { total: 0, done: 0, due: 0, onTime: 0, hours: 0, withAttachments: 0, projectHours: [], workload: [], statuses: [], recent: [] };
  const load = board.workload
    .map(([name, value]) => [name, Math.round(value / 40 * 100), value > 40 ? '#b02c42' : '#26a980', Math.round(value / 40 * 100) + '% · ' + value + 'h']);
  const completed = board.recent.map(task => `<div class="detail-item">${action(task.code, 'task-detail', task.id, 'link')}<span class="number">${shown(task.endDate)}</span><p class="muted text-small">${shown(task.result)}</p></div>`).join('');
  const distribution = STATUS.map((status, index) => [status, board.statuses[index] ?? 0, colors[index % colors.length]]);
  return heading('数据看板', admin() ? '根据全部可见任务实时计算。' : '根据你可见的任务实时计算。', action('返回工作台', 'go', 'home')) +
    stats([['任务总数', board.total], ['完成率', board.total ? Math.round(board.done / board.total * 100) + '%' : '0%', board.done + ' 项已完成'],
      ['历史手填工时', board.hours + 'h', board.withAttachments + ' 项含附件'],
      ['按时交付率', board.due ? Math.round(board.onTime / board.due * 100) + '%' : '—', board.due ? Math.round(board.onTime) + ' / ' + board.due + ' 项' : '暂无可统计交付日期']]) +
    `<div class="grid-two">${panel('项目手填工时分布', chart(board.projectHours, '暂无工时记录。', 'h'))}${panel('团队负载', chart(load, '暂无进行中的任务。'), '<span class="muted text-small">进行中计划/预计工时 ÷ 40h</span>')}
    ${panel('任务状态分布', chart(distribution, '', ' 项'))}${panel('近期完成结果', completed ? '<div class="details-list">' + completed + '</div>' : '<p class="empty">暂无已完成的任务。</p>')}</div>`;
}

function catalogOptions(kind) {
  const field = kind === 'teams' ? 'team' : 'role';
  return unique([...state.catalog[kind], ...state.profiles.map(person => person[field])]);
}
const peopleHeaders = ['姓名 / 工号', '团队', '岗位', '状态', '进行中任务', '操作'];
const visiblePeopleHeaders = () => (canManagePeople() || primaryAdmin()) ? peopleHeaders : peopleHeaders.slice(0, -1);
const accountHeaders = ['登录账号', '姓名', '权限', '密码状态', '操作'];
function adminRoleAction(account) {
  if (!primaryAdmin() || !account || account.is_primary_admin) return '';
  return action('权限管理', 'account-admin-role', account.id, 'link');
}
function peopleRows() {
  const { peopleQuery, peopleTeam } = state.filters;
  const accounts = new Map(state.accounts.map(account => [account.id, account]));
  const showActions = canManagePeople() || primaryAdmin();
  return state.profiles.filter(person => !(primaryAdmin() && same(person.owner_id, state.user.id)) &&
    (!peopleTeam || person.team === peopleTeam) &&
    hasText(peopleQuery, person.display_name, person.emp_no, person.team, person.role, person.duty)).map(person => {
    const self = same(person.owner_id, state.user.id);
    const editable = canEditProfile(person);
    const active = editable ? state.workload[person.id] : null;
    const edit = editable ? action('编辑', 'person-edit', person.id, 'link') : '';
    const management = editable && canManagePeople() && !self ? action(person.status === '已离职' ? '恢复在职' : '标记离职', 'person-status', person.id, 'link') +
      action('删档案', 'person-delete', person.id, 'link danger') : '';
    const authorization = adminRoleAction(accounts.get(person.owner_id));
    const actionsCell = showActions ? `<td><div class="row-actions">${edit + authorization + management || '—'}</div></td>` : '';
    return `<tr>
      <td>${action(person.display_name || '未填写姓名', 'person-detail', person.id, 'link')}<small class="muted">${shown(person.emp_no)}</small></td>
      <td>${shown(person.team)}</td><td>${shown(person.role)}</td><td>${statusBadge(person.status)}</td>
      <td>${active ? `${active.count} 项 <small class="muted">${active.hours}h</small>` : '—'}</td>
      ${actionsCell}
    </tr>`;
  }).join('');
}
function accountsRows() {
  return state.accounts.map(account => {
    const person = personFor(account);
    const wecom = !account.is_primary_admin || primaryAdmin()
      ? action(account.wecom_userid ? '编辑企微 ID' : '绑定企微 ID', 'account-wecom', account.id, 'link') : '';
    const manage = !account.is_primary_admin && (!(account.permissions?.length) || primaryAdmin())
      ? action('重置账号', 'account-reset', account.id, 'link') + action('删账号', 'account-delete', account.id, 'link danger') : '';
    const authorization = person ? '' : adminRoleAction(account);
    return `<tr><td>${shown(account.account)}</td><td>${shown(person?.display_name || account.name)}</td><td>${shown(accountRole(account))}</td>
      <td>${account.must_change_pwd ? '<span class="tag test">待首次改密</span>' : '已设置'}</td><td><div class="row-actions">${wecom + authorization + manage || '—'}</div></td></tr>`;
  }).join('');
}
function peoplePage() {
  const person = mineProfile();
  const canPeople = canManagePeople();
  const buttons = action(person ? '编辑我的档案' : '建立我的档案', person ? 'person-edit' : 'person-new', person?.id) +
    (canPeople ? action('Excel 导入', 'account-import') + action('＋ 添加成员', 'account-add', '', 'button primary') : '');
  const toolbar = `<div class="toolbar">${search('peopleQuery', canPeople ? '搜索姓名、工号、团队、岗位或技能' : '搜索姓名、工号、团队或岗位')}${filterSelect('peopleTeam', '按团队过滤', catalogOptions('teams'), '全部团队')}</div>`;
  return heading('人员中心', canPeople ? '维护成员档案、在岗状态和登录账号。' : '查阅团队成员信息，维护个人档案。', buttons) +
    panel(canPeople ? '成员档案' : '团队通讯录', toolbar + table(visiblePeopleHeaders(), peopleRows(), '暂无人员档案。', 'people-rows'),
      canManageConfig() ? '<div class="actions">' + action('团队选项', 'catalog', 'teams', 'link') + action('岗位选项', 'catalog', 'roles', 'link') + '</div>' : '') +
    (canPeople ? panel('登录账号', table(accountHeaders, accountsRows(), '暂无账号。')) : '');
}

function guidelinesTable({ caption, rows, form }, label) {
  const cells = (row, heading) => row.map((cell, index) => {
    const value = typeof cell === 'string' ? cell : cell.text;
    const span = Number(cell.span) || 1;
    const scope = heading ? 'col' : (form ? index % 2 === 0 : index === 0) ? 'row' : '';
    const tag = scope ? 'th' : 'td';
    return `<${tag}${scope ? ` scope="${scope}"` : ''}${span > 1 ? ` colspan="${span}"` : ''}>${text(value)}</${tag}>`;
  }).join('');
  const header = form ? '' : `<thead><tr>${cells(rows[0], true)}</tr></thead>`;
  const contents = (form ? rows : rows.slice(1)).map(row => `<tr>${cells(row, false)}</tr>`).join('');
  return `<div class="table-wrap guidelines-table" role="region" tabindex="0" aria-label="${text(caption || label)}">
    <table${rows[0].length > 5 ? ' class="guidelines-wide-table"' : ''}>${caption ? `<caption>${text(caption)}</caption>` : ''}${header}<tbody>${contents}</tbody></table>
  </div>`;
}

function guidelinesDocument(document, location) {
  const inNotice = location === 'notice';
  const headingTag = inNotice ? 'h3' : 'h2';
  const sectionId = index => `guidelines-${location}-${index + 1}`;
  const nav = `<nav class="guidelines-toc" aria-label="行为规范目录"><p>目录</p><ul>${document.sections.map((section, index) =>
    `<li>${action(section.title, 'guidelines-jump', sectionId(index), 'guidelines-toc-link')}</li>`).join('')}</ul></nav>`;
  const sections = document.sections.map((section, index) => `<section class="guidelines-section" aria-labelledby="${sectionId(index)}">
    <${headingTag} id="${sectionId(index)}" tabindex="-1">${text(section.title)}</${headingTag}>
    ${(section.articles || []).map(article => `<div class="guidelines-article">
      <p><strong>${text(article.number)}</strong>　${text(article.text)}</p>
      ${article.items?.length ? `<ul class="guidelines-clauses">${article.items.map(item => `<li>${text(item)}</li>`).join('')}</ul>` : ''}
      ${article.table ? guidelinesTable(article.table) : ''}</div>`).join('')}
    ${section.table ? guidelinesTable(section.table, section.title) : ''}
    ${section.note ? `<p class="guidelines-note">${text(section.note)}</p>` : ''}</section>`).join('');
  const highlights = inNotice && document.highlights?.length ? `<section class="guidelines-highlights" aria-label="阅读重点"><h3>阅读重点</h3>
    <ul>${document.highlights.map(highlight => `<li><strong>${text(highlight.title)}</strong><p>${text(highlight.text)}</p>
    <small>${text(highlight.source)}</small></li>`).join('')}</ul></section>` : '';
  return `${highlights}<div class="guidelines-layout">${nav}<div class="guidelines-sections">${sections}</div></div>`;
}

function guidelinesStatus() {
  if (state.guidelinesError) {
    return `<p class="form-error" role="alert">${text(state.guidelinesError)}</p>` + action('重新加载', 'guidelines-load', '', 'link');
  }
  return `<p class="muted" role="status">${state.guidelines === null ? '行为规范尚未发布。' : '正在加载行为规范…'}</p>`;
}

function guidelinesPage() {
  const source = state.guidelines;
  return heading(source?.title || '行为规范') + (source ? guidelinesDocument(source, 'page') : `<div class="panel">${guidelinesStatus()}</div>`);
}

function renderGuidelinesNotice() {
  const source = state.guidelines;
  guidelinesBody.innerHTML = source ? guidelinesDocument(source, 'notice') : guidelinesStatus();
  if (source) $('#guidelines-dialog-title').textContent = source.title;
  guidelinesScrollHint.hidden = !source || guidelinesReachedEnd;
  unlockGuidelinesConfirmation();
}

function unlockGuidelinesConfirmation() {
  if (!guidelinesDialog.open || !state.guidelines || guidelinesReachedEnd) return;
  const remaining = guidelinesBody.scrollHeight - guidelinesBody.clientHeight - guidelinesBody.scrollTop;
  if (remaining > 1) return;
  guidelinesReachedEnd = true;
  guidelinesConfirm.disabled = false;
  guidelinesScrollHint.hidden = true;
}

function loadGuidelines() {
  if (state.guidelines !== undefined || guidelinesLoad) return guidelinesLoad;
  const session = state.user;
  state.guidelinesError = '';
  if (state.page === 'guidelines') render();
  if (guidelinesDialog.open) renderGuidelinesNotice();
  const pending = request('/api/guidelines').then(result => {
    if (session !== state.user) return;
    state.guidelines = result.guidelines;
    if (state.guidelines === null && guidelinesDialog.open) {
      state.guidelinesPending = false;
      guidelinesDialog.close();
    }
  }, error => {
    if (session === state.user) state.guidelinesError = error.message;
  }).finally(() => {
    if (guidelinesLoad !== pending) return;
    guidelinesLoad = undefined;
    if (state.page === 'guidelines') render();
    if (guidelinesDialog.open) renderGuidelinesNotice();
  });
  guidelinesLoad = pending;
  return pending;
}

function openGuidelinesNotice() {
  guidelinesReachedEnd = false;
  guidelinesConfirm.disabled = true;
  formError($('#guidelines-confirm-error'), '');
  guidelinesBody.scrollTop = 0;
  renderGuidelinesNotice();
  if (!guidelinesDialog.open) guidelinesDialog.showModal();
  unlockGuidelinesConfirmation();
  void loadGuidelines();
}

function shareAttachmentUrl(shareId, fileId) {
  return '/api/share-attachments/' + encodeURIComponent(shareId) + '/' + encodeURIComponent(fileId);
}
function shareTimeLabel(share) {
  const created = attachmentUploadTime(share.created_at);
  if (share.updated_at && share.updated_at !== share.created_at) {
    return created + ' · 更新于 ' + attachmentUploadTime(share.updated_at);
  }
  return created;
}
function shareFileLinks(share, { manage = false } = {}) {
  const files = share.files ?? [];
  if (!files.length) return '<p class="muted">暂无附件。</p>';
  return `<ul class="share-files">${files.map(file => {
    const url = shareAttachmentUrl(share.id, file.id);
    const preview = attachmentPreviewButton(url, file.name, 'link');
    const remove = manage ? action('删除', 'share-file-delete', JSON.stringify([share.id, file.id]), 'link danger') : '';
    const trailing = (preview || remove) ? `<span class="share-file-actions">${preview}${remove}</span>` : '';
    return `<li class="share-file">
    <a class="link" href="${url}" download>${text(file.name)}</a>
    ${trailing}
  </li>`;
  }).join('')}</ul>`;
}
function shareTagChips(tags, { filter = false } = {}) {
  if (!tags?.length) return '';
  return `<div class="share-tag-list">${tags.map(tag => filter
    ? `<button type="button" class="share-tag${String(state.filters.shareTag) === String(tag.id) ? ' active' : ''}" data-action="share-tag-filter" data-id="${text(tag.id)}">${text(tag.name)}</button>`
    : `<span class="share-tag">${text(tag.name)}</span>`).join('')}</div>`;
}
const shareHeartIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.4S4.8 16 4.8 10.2A3.9 3.9 0 0 1 12 7.6a3.9 3.9 0 0 1 7.2 2.6C19.2 16 12 20.4 12 20.4Z"/></svg>';
const shareBookmarkIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.2 4.8h9.6A1.2 1.2 0 0 1 18 6v13.1l-6-3.3-6 3.3V6a1.2 1.2 0 0 1 1.2-1.2Z"/></svg>';
const shareLinkIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13.2a3.6 3.6 0 0 0 5.1.1l2.2-2.2a3.6 3.6 0 0 0-5.1-5.1l-1.2 1.2"/><path d="M14 10.8a3.6 3.6 0 0 0-5.1-.1L6.7 12.9a3.6 3.6 0 1 0 5.1 5.1l1.2-1.2"/></svg>';
const shareChevronIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6.5 15 12 9 17.5"/></svg>';
function shareReactButton(share, kind) {
  const liked = kind === 'like';
  const on = liked ? share.liked : share.favorited;
  const count = liked ? share.like_count ?? 0 : share.favorite_count ?? 0;
  const label = liked ? (on ? '取消点赞' : '点赞') : (on ? '取消收藏' : '收藏');
  return `<button type="button" class="share-react ${kind}${on ? ' on' : ''}" data-action="${liked ? 'share-like' : 'share-favorite'}" data-id="${text(share.id)}" aria-pressed="${on}" aria-label="${label} ${count}">
    ${liked ? shareHeartIcon : shareBookmarkIcon}<span>${count}</span>
  </button>`;
}
function shareLinkButton(id) {
  return `<button type="button" class="share-icon-btn" data-action="share-link" data-id="${text(id)}" aria-label="分享链接" title="分享链接">${shareLinkIcon}</button>`;
}
function syncShareEngage(share) {
  const id = CSS.escape(String(share.id));
  document.querySelectorAll(`[data-action="share-like"][data-id="${id}"]`).forEach(button => {
    button.classList.toggle('on', share.liked === true);
    button.setAttribute('aria-pressed', String(share.liked === true));
    button.setAttribute('aria-label', `${share.liked ? '取消点赞' : '点赞'} ${share.like_count ?? 0}`);
    button.querySelector('span').textContent = String(share.like_count ?? 0);
  });
  document.querySelectorAll(`[data-action="share-favorite"][data-id="${id}"]`).forEach(button => {
    button.classList.toggle('on', share.favorited === true);
    button.setAttribute('aria-pressed', String(share.favorited === true));
    button.setAttribute('aria-label', `${share.favorited ? '取消收藏' : '收藏'} ${share.favorite_count ?? 0}`);
    button.querySelector('span').textContent = String(share.favorite_count ?? 0);
  });
}
function pulseShareEngage(id, kind) {
  const action = kind === 'like' ? 'share-like' : 'share-favorite';
  document.querySelectorAll(`[data-action="${action}"][data-id="${CSS.escape(String(id))}"]`).forEach(button => {
    button.classList.remove('pop');
    void button.offsetWidth;
    button.classList.add('pop');
  });
}
function shareCardOpen(id) {
  return state.shareExpanded.has(String(id));
}
function shareCardDetail(share) {
  return shareDetailCache.get(String(share.id)) ?? share;
}
function shareCardBody(share) {
  const detail = shareCardDetail(share);
  const files = detail.files ?? share.files ?? [];
  const canEdit = detail.can_edit ?? share.can_edit;
  const manage = canEdit
    ? `<div class="share-card-manage">${action('编辑', 'share-edit', share.id)}${action('删除', 'share-delete', share.id, 'button danger')}</div>`
    : '';
  return `<div class="share-card-meta">
      <span>${text(shareTimeLabel(detail))}</span>
      <span>${files.length ? files.length + ' 个附件' : '无附件'}</span>
    </div>
    <div class="share-card-body share-detail-body">${shown(detail.body ?? share.excerpt)}</div>
    <div class="detail-item"><strong>附件</strong>${files.length ? shareFileLinks({ id: share.id, files }) : '<p class="muted">暂无附件。</p>'}</div>
    ${manage}`;
}
function shareCards(items) {
  const filtered = state.filters.shareQuery || state.filters.shareTag || state.filters.shareAuthor || ['mine', 'favorites'].includes(state.filters.shareScope);
  if (!items.length) return `<p class="empty">${filtered ? '没有匹配的经验分享。' : '还没有经验分享，点击右上角即可发布第一条。'}</p>`;
  return `<div class="share-list" id="share-cards">${items.map(share => {
    const id = text(share.id);
    const open = shareCardOpen(share.id);
    return `<article class="share-card${open ? ' open' : ''}" data-share-id="${id}">
    <div class="share-card-summary">
      <button type="button" class="share-card-toggle" data-action="share-toggle" data-id="${id}" aria-expanded="${open}" aria-controls="share-card-panel-${id}">
        <span class="share-card-chevron">${shareChevronIcon}</span>
        <span class="share-card-title">${text(share.title)}</span>
      </button>
      <div class="share-card-tags">${shareTagChips(share.tags)}</div>
      <span class="share-card-author">${shown(share.author_name)}</span>
      <div class="share-card-actions">
        ${shareReactButton(share, 'like')}
        ${shareReactButton(share, 'favorite')}
        ${shareLinkButton(share.id)}
      </div>
    </div>
    <div class="share-card-panel" id="share-card-panel-${id}"${open ? '' : ' inert'}>
      <div class="share-card-panel-inner">${open ? shareCardBody(share) : ''}</div>
    </div>
  </article>`;
  }).join('')}</div>`;
}
async function loadShareDetail(id) {
  const key = String(id);
  const cached = shareDetailCache.get(key);
  if (cached) return cached;
  const session = state.user;
  const { share } = await request('/api/shares/detail?id=' + encodeURIComponent(id));
  if (state.user !== session) return share;
  shareDetailCache.set(key, share);
  return share;
}
function fillShareCard(id) {
  const item = state.shareList?.items?.find(row => String(row.id) === String(id));
  const card = document.querySelector(`.share-card[data-share-id="${CSS.escape(String(id))}"]`);
  const inner = card?.querySelector('.share-card-panel-inner');
  if (item && inner && shareCardOpen(id)) inner.innerHTML = shareCardBody(item);
}
async function toggleShareCard(id) {
  const key = String(id);
  if (shareCardOpen(key)) state.shareExpanded.delete(key);
  else state.shareExpanded.add(key);
  renderShareList();
  $('#share-list')?.querySelector(`.share-card-toggle[data-id="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  if (!shareCardOpen(key) || shareDetailCache.has(key)) return;
  const detail = await loadShareDetail(key);
  if (!shareCardOpen(key)) return;
  const item = state.shareList?.items?.find(row => String(row.id) === key);
  if (item) Object.assign(item, {
    body: detail.body, files: detail.files, can_edit: detail.can_edit,
    updated_at: detail.updated_at, file_count: detail.file_count
  });
  fillShareCard(key);
}
function sharePagination(list) {
  const total = list?.total ?? 0;
  const page = list?.page ?? 1;
  const lastPage = Math.max(1, Math.ceil(total / listPageSize));
  return {
    countLabel: total + ' 条',
    pageLabel: `第 ${page} / ${lastPage} 页`,
    previousDisabled: page <= 1,
    nextDisabled: page >= lastPage,
    paginationHidden: lastPage <= 1
  };
}
function shareListBody() {
  const list = state.shareList;
  const page = sharePagination(list);
  const pagination = `<nav id="share-pagination" class="pagination" aria-label="经验分享分页"${page.paginationHidden ? ' hidden' : ''}>
    <button type="button" class="button" data-list-step="-1"${page.previousDisabled ? ' disabled' : ''}>上一页</button>
    <span class="muted text-small" data-page-label>${page.pageLabel}</span>
    <button type="button" class="button" data-list-step="1"${page.nextDisabled ? ' disabled' : ''}>下一页</button>
  </nav>`;
  return shareCards(list?.items ?? []) + pagination;
}
function shareTagPanel() {
  const tags = state.shareList?.tags ?? [];
  const items = tags.length ? tags.map(tag => `<div class="share-tag-row">
    <span class="share-tag">${text(tag.name)}<span class="muted text-small">${tag.usage_count}</span></span>
    ${tag.can_delete ? action('删除', 'share-tag-delete', tag.id, 'link danger') : ''}
  </div>`).join('') : '<p class="muted text-small">还没有标签，可在下方新增。</p>';
  return `<div class="share-tag-manage" id="share-tag-items">${items}</div>
    <form id="share-tag-form" class="share-tag-form">
      <input name="name" maxlength="20" placeholder="新增标签" aria-label="新增标签" required>
      <button type="submit" class="button primary">添加</button>
    </form>
    <p class="form-error" role="alert" hidden></p>`;
}
function shareTagManageDialog() {
  modal('管理标签', '所有人都可以新增标签。只有标签创建人或超级管理员可以删除。',
    `<div class="stack">${shareTagPanel()}<div class="dialog-actions">${action('关闭', 'close')}</div></div>`);
}
function renderShareList() {
  const host = $('#share-list');
  if (!host) return;
  host.innerHTML = shareListBody();
  const count = $('#share-count');
  if (count) count.textContent = sharePagination(state.shareList).countLabel;
  void hydrateExpandedShareCards();
}
async function hydrateExpandedShareCards() {
  const session = state.user;
  await Promise.all([...state.shareExpanded].map(async id => {
    if (!state.shareList?.items?.some(item => String(item.id) === String(id))) return;
    try {
      const detail = await loadShareDetail(id);
      if (state.user !== session || !shareCardOpen(id)) return;
      const item = state.shareList?.items?.find(row => String(row.id) === String(id));
      if (item) Object.assign(item, {
        body: detail.body, files: detail.files, can_edit: detail.can_edit,
        updated_at: detail.updated_at, file_count: detail.file_count
      });
      fillShareCard(id);
    } catch (error) {
      if (state.user === session) toast(error.message);
    }
  }));
}
function shareRankMetric(sort) {
  return { likes: 'like_count', favorites: 'favorite_count' }[sort] || 'share_count';
}
function shareRankRows(sort = state.shareRankSort) {
  const metric = shareRankMetric(sort);
  return [...(state.shareList?.authors ?? [])].sort((a, b) =>
    b[metric] - a[metric] || b.share_count - a.share_count || b.like_count - a.like_count || b.favorite_count - a.favorite_count
    || a.name.localeCompare(b.name, 'zh-Hans-CN') || a.id - b.id);
}
function shareRankBody() {
  const sort = ['likes', 'favorites'].includes(state.shareRankSort) ? state.shareRankSort : 'shares';
  const rows = shareRankRows(sort);
  const metric = shareRankMetric(sort);
  const max = Math.max(1, ...rows.map(row => row[metric]));
  const sorts = [['shares', '分享数量'], ['likes', '总点赞'], ['favorites', '总收藏']];
  const tabs = `<div class="share-rank-sorts" role="tablist" aria-label="排行方式">${sorts.map(([key, label]) =>
    `<button type="button" class="share-rank-sort${sort === key ? ' active' : ''}" data-action="share-rank-sort" data-id="${key}" role="tab" aria-selected="${sort === key}">${label}</button>`
  ).join('')}</div>`;
  if (!rows.length) return `${tabs}<p class="empty">还没有可排名的分享。</p>`;
  const podium = rows.slice(0, 3).map((row, index) => `<button type="button" class="share-rank-podium-item place-${index + 1}" data-action="share-rank-author" data-id="${text(row.id)}">
    <span class="share-rank-medal">${index + 1}</span>
    <span class="share-rank-avatar">${text((row.name || '—').slice(0, 1))}</span>
    <strong>${text(row.name)}</strong>
    <span class="share-rank-podium-value">${row[metric]}</span>
    <span class="muted text-small">${sort === 'likes' ? '总点赞' : sort === 'favorites' ? '总收藏' : '分享数量'}</span>
  </button>`).join('');
  const list = rows.map((row, index) => `<button type="button" class="share-rank-row" data-action="share-rank-author" data-id="${text(row.id)}">
    <span class="share-rank-index">${index + 1}</span>
    <span class="share-rank-avatar">${text((row.name || '—').slice(0, 1))}</span>
    <span class="share-rank-main">
      <strong>${text(row.name)}</strong>
      <span class="share-rank-bar" aria-hidden="true"><i style="width:${Math.max(8, row[metric] / max * 100)}%"></i></span>
    </span>
    <span class="share-rank-stats">
      <span class="${sort === 'shares' ? 'on' : ''}">分享 ${row.share_count}</span>
      <span class="${sort === 'likes' ? 'on' : ''}">赞 ${row.like_count}</span>
      <span class="${sort === 'favorites' ? 'on' : ''}">藏 ${row.favorite_count}</span>
    </span>
  </button>`).join('');
  return `${tabs}<div class="share-rank-podium">${podium}</div><div class="share-rank-list">${list}</div>`;
}
function shareRankDialog() {
  if (!['likes', 'favorites'].includes(state.shareRankSort)) state.shareRankSort = 'shares';
  modal('分享排行榜', '按分享人汇总。可切换排序，点击成员可筛选其分享。', shareRankBody());
  dialog.classList.add('share-rank-dialog');
}
function sharesPage() {
  const toolbar = `<div class="toolbar">${search('shareQuery', '搜索标题、内容、分享人、标签或文件名')}
    <select aria-label="分享范围" data-filter="shareScope">${option('all', state.filters.shareScope, '全部经验')}${option('mine', state.filters.shareScope, '我分享的')}${option('favorites', state.filters.shareScope, '我的收藏')}</select>
    <select aria-label="分享排序" data-filter="shareSort">${option('latest', state.filters.shareSort, '最新')}${option('likes', state.filters.shareSort, '最多赞')}${option('favorites', state.filters.shareSort, '最多收藏')}</select>
    <select aria-label="按分享人筛选" data-filter="shareAuthor">${option('', state.filters.shareAuthor, '全部分享人')}${(state.shareList?.authors ?? []).map(author => option(String(author.id), String(state.filters.shareAuthor), author.name)).join('')}</select>
    <select aria-label="按标签筛选" data-filter="shareTag">${option('', state.filters.shareTag, '全部标签')}${(state.shareList?.tags ?? []).map(tag => option(String(tag.id), String(state.filters.shareTag), tag.name)).join('')}</select>
  </div>`;
  return heading(PAGE_TITLES.shares, '谁都可以发布经验，之后可按标题、内容、标签、分享人或文件名检索查看。',
    action('刷新', 'refresh') + action('管理标签', 'share-tags') + action('排行榜', 'share-rank') + action('＋ 发布经验', 'share-new', '', 'button primary')) +
    panel('经验列表', toolbar + `<div id="share-list">${shareListBody()}</div>`,
      `<span id="share-count" class="muted text-small">${sharePagination(state.shareList).countLabel}</span>`);
}
function shareTagPicker(selected = []) {
  const tags = state.shareList?.tags ?? [];
  if (!tags.length) return '<p class="muted text-small">还没有标签，可先点击「管理标签」新增。</p>';
  const chosen = new Set(selected.map(String));
  return `<fieldset class="share-tag-picker"><legend>标签（选填，最多 8 个）</legend>
    ${tags.map(tag => `<label class="share-tag-choice"><input type="checkbox" name="tag_ids" value="${text(tag.id)}"${chosen.has(String(tag.id)) ? ' checked' : ''}>${text(tag.name)}</label>`).join('')}
  </fieldset>`;
}
function selectedShareTagIds(form) {
  return [...form.querySelectorAll('input[name="tag_ids"]:checked')].map(input => Number(input.value));
}
function shareForm(share) {
  const editing = Boolean(share);
  const existing = editing && share.files?.length
    ? `<div class="detail-item"><strong>已有附件</strong>${shareFileLinks(share, { manage: true })}</div>` : '';
  const form = modalForm(editing ? '编辑经验分享' : '发布经验分享',
    editing ? '可修改标题、内容、标签，并继续补充附件。' : '标题和内容必填，标签和附件选填。发布后所有人都可以检索查看。',
    field('标题（必填）', 'title', share?.title ?? '', 'required maxlength="120"') +
    `<label>内容（必填）<textarea name="body" rows="8" maxlength="20000" required>${text(share?.body ?? '')}</textarea></label>` +
    shareTagPicker(share?.tags?.map(tag => tag.id) ?? []) +
    existing + taskFileField('share') + uploadProgress,
    async values => {
      const session = state.user;
      const tagIds = selectedShareTagIds(form);
      if (tagIds.length > 8) throw new Error('每条分享最多选择 8 个标签。');
      const files = await upload('share');
      if (state.user !== session || !dialog.open || !dialog.contains(form)) return false;
      const payload = { title: values.title, body: values.body, files, tag_ids: tagIds };
      const result = editing
        ? await post('/api/shares/update', { id: share.id, ...payload })
        : await post('/api/shares/create', payload);
      toast(editing ? '经验分享已更新。' : '经验分享已发布。');
      shareDetailCache.delete(String(result.share.id));
      if (state.page === 'shares') void loadPageData({ force: true });
      if (dialog.open && dialog.contains(form)) void openShareDetail(result.share.id);
      return false;
    }, { submit: editing ? '保存' : '发布' });
  const filePicker = bindTaskFilePicker(form);
  const upload = bindFileUploads(form, () => filePicker.files());
}
async function openShareDetail(id) {
  const session = state.user;
  const { share } = await request('/api/shares/detail?id=' + encodeURIComponent(id));
  if (state.user !== session) return;
  const manage = share.can_edit
    ? action('编辑', 'share-edit', share.id) + action('删除', 'share-delete', share.id, 'button danger')
    : '';
  setShareLink(share.id);
  modal(share.title, shown(share.author_name) + ' · ' + shareTimeLabel(share),
    `<div class="stack share-detail">
      ${shareTagChips(share.tags)}
      <div class="share-detail-body">${shown(share.body)}</div>
      <div class="detail-item"><strong>附件</strong>${shareFileLinks(share, { manage: share.can_edit })}</div>
      ${manage ? `<div class="dialog-actions">${manage}</div>` : ''}
    </div>`, false, shareLinkButton(share.id));
  dialog.dataset.shareView = 'detail';
}
async function openLinkedShare() {
  const id = linkedShareId();
  if (!id || !state.user) return;
  if (state.page !== 'shares') {
    state.page = 'shares';
    await openPage();
  }
  try {
    await openShareDetail(id);
  } catch (error) {
    clearShareLink();
    toast(error.message);
  }
}
async function copyShareLink(id) {
  const url = sharePageUrl(id);
  const copied = await navigator.clipboard?.writeText(url).then(() => true, () => false);
  if (!copied) {
    const host = dialog.open ? dialog : document.body;
    const focused = document.activeElement;
    const input = document.createElement('textarea');
    input.className = 'clipboard-copy-source';
    input.value = url;
    input.readOnly = true;
    input.tabIndex = -1;
    host.appendChild(input);
    try {
      input.focus({ preventScroll: true });
      input.select();
      if (!document.execCommand?.('copy')) throw new Error('复制失败，请稍后重试。');
    } finally {
      input.remove();
      focused?.focus({ preventScroll: true });
    }
  }
  toast('链接已复制。');
}
async function toggleShareEngage(id, kind) {
  const result = await post(kind === 'like' ? '/api/shares/like' : '/api/shares/favorite', { id });
  const share = result.share;
  const item = state.shareList?.items?.find(row => String(row.id) === String(share.id));
  if (item) Object.assign(item, {
    liked: share.liked, favorited: share.favorited,
    like_count: share.like_count, favorite_count: share.favorite_count
  });
  syncShareEngage(share);
  pulseShareEngage(share.id, kind);
  const resort = ['likes', 'favorites'].includes(state.filters.shareSort);
  const leftFavorites = state.filters.shareScope === 'favorites' && kind === 'favorite' && !share.favorited;
  if (state.page === 'shares' && (resort || leftFavorites)) {
    await loadPageData({ force: true });
    if (dialog.open && dialog.dataset.shareView === 'detail') await openShareDetail(share.id);
  }
}
function confirmDeleteShare(id) {
  confirmDelete('删除经验分享', '确定删除这条经验分享？附件也会一并删除。', async () => {
    await post('/api/shares/delete', { id });
    toast('经验分享已删除。');
    shareDetailCache.delete(String(id));
    state.shareExpanded.delete(String(id));
    if (dialog.open) dialog.close();
    if (state.page === 'shares') void loadPageData({ force: true });
  });
}

function formatFileSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return (size / 1024).toFixed(size < 10 * 1024 ? 1 : 0) + ' KB';
  return (size / (1024 * 1024)).toFixed(size < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
}
function personalDriveUrl(fileId) {
  return '/api/personal-attachments/' + encodeURIComponent(fileId);
}
function personalFolderQuery() {
  const params = new URLSearchParams();
  if (state.personalFolderId != null) params.set('folder_id', String(state.personalFolderId));
  return params;
}
async function reloadPersonalDrive() {
  const result = await request('/api/personal-files?' + personalFolderQuery());
  state.personalDrive = result;
  state.personalFolderId = result.folder_id ?? null;
  if (state.page === 'personalFiles') render();
  return result;
}
function applyPersonalDrive(result) {
  state.personalDrive = result;
  if (result.folder_id !== undefined) state.personalFolderId = result.folder_id;
  if (state.page === 'personalFiles') render();
}
function personalMoveOptions(movingFolderId = null) {
  const tree = state.personalDrive?.folders_tree ?? [];
  const blocked = new Set();
  if (movingFolderId != null) {
    blocked.add(Number(movingFolderId));
    let grew = true;
    while (grew) {
      grew = false;
      for (const folder of tree) {
        if (folder.parent_id != null && blocked.has(folder.parent_id) && !blocked.has(folder.id)) {
          blocked.add(folder.id);
          grew = true;
        }
      }
    }
  }
  return [{ id: '', path: '根目录' }, ...tree.filter(folder => !blocked.has(folder.id)).map(folder => ({ id: String(folder.id), path: folder.path }))];
}
function extrasPage() {
  return heading(PAGE_TITLES.extras, '选择一个功能进入。之后新增的功能也会放在这里。') +
    `<div class="extra-cards">
      <button type="button" class="extra-card" data-page="personalFiles">
        <strong>个人文件存储</strong>
        <span>只属于自己的文件和文件夹，可上传、整理和下载。</span>
      </button>
    </div>`;
}
function personalFilesPage() {
  const drive = state.personalDrive;
  const crumbs = drive?.breadcrumbs ?? [];
  const folders = drive?.folders ?? [];
  const files = drive?.files ?? [];
  const breadcrumb = `<nav class="personal-breadcrumb" aria-label="当前目录">
    <button type="button" class="link" data-action="personal-folder-open" data-id="">根目录</button>
    ${crumbs.map(item => `<span aria-hidden="true">/</span><button type="button" class="link" data-action="personal-folder-open" data-id="${text(item.id)}">${text(item.name)}</button>`).join('')}
  </nav>`;
  const currentFolderActions = state.personalFolderId == null ? '' :
    action('重命名当前文件夹', 'personal-folder-rename', state.personalFolderId) +
    action('移动当前文件夹', 'personal-folder-move', state.personalFolderId);
  const toolbar = `<div class="personal-toolbar">
    ${breadcrumb}
    <div class="actions">
      ${action('新建文件夹', 'personal-folder-new', '', 'button')}
      ${currentFolderActions}
    </div>
  </div>`;
  const upload = `<div class="personal-upload" data-personal-file-upload>
    <input type="file" multiple hidden data-personal-file-input>
    <button type="button" class="import-drop file-drop personal-drop" data-personal-file-drop>
      <span class="personal-drop-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 16V5"/><path d="m8 9 4-4 4 4"/><path d="M5 19h14"/>
        </svg>
      </span>
      <strong>把文件拖到这里，或点击选择</strong>
      <span>支持多选，每次最多 12 个，单个不超过 ${attachmentMaxLabel}</span>
    </button>
    <div data-personal-transfer-host>${personalTransferPanel()}</div>
    <p class="form-error" data-personal-file-error role="alert" hidden></p>
  </div>`;
  const folderRows = folders.map(folder => `<div class="personal-item">
    <button type="button" class="personal-item-main" data-action="personal-folder-open" data-id="${text(folder.id)}">
      <span class="personal-kind folder" aria-hidden="true">DIR</span>
      <span class="personal-item-copy">
        <strong>${text(folder.name)}</strong>
        <small class="muted">${text(folder.item_count)} 项</small>
      </span>
    </button>
    <div class="upload-history-actions">
      ${action('重命名', 'personal-folder-rename', folder.id)}
      ${action('移动', 'personal-folder-move', folder.id)}
      ${action('删除', 'personal-folder-delete', folder.id, 'button danger')}
    </div>
  </div>`).join('');
  const fileRows = files.map(file => {
    const url = personalDriveUrl(file.id);
    const preview = attachmentPreviewButton(url, file.name);
    return `<div class="personal-item">
      <div class="personal-item-main">
        <span class="personal-kind" aria-hidden="true">${text(personalFileExt(file.name))}</span>
        <span class="personal-item-copy">
          <strong>${text(file.name)}</strong>
          <small class="muted">${text(formatFileSize(file.size))} · ${text(attachmentUploadTime(file.created_at))}</small>
        </span>
      </div>
      <div class="upload-history-actions">
        ${preview}
        <a class="button" href="${url}" download>下载</a>
        ${action('重命名', 'personal-file-rename', file.id)}
        ${action('移动', 'personal-file-move', file.id)}
        ${action('删除', 'personal-file-delete', file.id, 'button danger')}
      </div>
    </div>`;
  }).join('');
  const list = !drive
    ? '<p class="empty">正在读取个人文件…</p>'
    : (!folders.length && !files.length
      ? '<p class="empty">这个文件夹是空的，可以上传文件或新建文件夹。</p>'
      : `<div class="personal-list">${folderRows}${fileRows}</div>`);
  return heading(PAGE_TITLES.personalFiles, '只属于自己的文件和文件夹。', action('返回其他功能', 'extras-home') + action('刷新', 'refresh')) +
    panel('我的文件', toolbar + upload + list);
}
const personalTransferLabels = {
  queued: '等待上传', uploading: '上传中', uploaded: '等待保存', done: '已保存', cancelled: '已取消', error: '上传失败'
};
let personalTransferBusy = false;
let personalTransferAbort = null;
let personalTransferClearTimer = 0;

function personalTransferActive(item) {
  return item && ['queued', 'uploading', 'uploaded'].includes(item.status);
}
function personalTransferPercent(item) {
  if (item.status === 'done' || item.status === 'uploaded') return 100;
  if (!item.size) return 0;
  return Math.max(0, Math.min(100, Math.round((item.loaded / item.size) * 100)));
}
function personalTransferPanel() {
  const items = state.personalTransfers ?? [];
  if (!items.length) return '';
  const active = items.filter(personalTransferActive);
  const total = items.filter(item => item.status !== 'cancelled').reduce((sum, item) => sum + (item.size || 0), 0);
  const loaded = items.filter(item => item.status !== 'cancelled').reduce((sum, item) => {
    if (item.status === 'done' || item.status === 'uploaded') return sum + (item.size || 0);
    return sum + Math.min(item.loaded || 0, item.size || 0);
  }, 0);
  const overall = total ? Math.round((loaded / total) * 100) : 0;
  const failed = items.some(item => item.status === 'error');
  const summary = active.length
    ? `正在处理 ${active.length} 个文件 · ${overall}%`
    : failed ? '有文件上传失败' : '本次传输已结束';
  return `<section class="transfer-panel${failed && !active.length ? ' has-error' : ''}" data-personal-transfers>
    <header class="transfer-head">
      <div>
        <strong>传输列表</strong>
        <p class="muted text-small" data-transfer-summary>${text(summary)}</p>
      </div>
      ${active.length ? action('全部取消', 'personal-transfer-cancel-all', '', 'button') : ''}
    </header>
    <div class="transfer-overall" aria-hidden="true"><span data-transfer-overall style="width:${overall}%"></span></div>
    <div class="transfer-list">${items.map(personalTransferRow).join('')}</div>
  </section>`;
}
function personalTransferRow(item) {
  const percent = personalTransferPercent(item);
  const canCancel = personalTransferActive(item);
  return `<article class="transfer-row ${text(item.status)}" data-transfer="${text(item.key)}">
    <div class="transfer-file">
      <span class="transfer-ext">${text(personalFileExt(item.name))}</span>
      <div class="transfer-copy">
        <strong>${text(item.name)}</strong>
        <small data-transfer-meta>${text(personalTransferMeta(item))}</small>
      </div>
      <span class="transfer-status" data-transfer-status>${text(personalTransferLabels[item.status] || item.status)}</span>
      <span class="transfer-percent" data-transfer-percent>${percent}%</span>
      ${canCancel ? `<button type="button" class="transfer-cancel" data-action="personal-transfer-cancel" data-id="${text(item.key)}" aria-label="取消 ${text(item.name)}">取消</button>` : ''}
    </div>
    <div class="transfer-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" data-transfer-bar>
      <span data-transfer-fill style="width:${percent}%"></span>
    </div>
  </article>`;
}
function personalFileExt(name) {
  const dot = String(name ?? '').lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).trim() : '';
  return (ext || 'FILE').slice(0, 4).toUpperCase();
}
function personalTransferMeta(item) {
  const size = formatFileSize(item.size);
  if (item.status === 'uploading') return `${formatFileSize(item.loaded)} / ${size} · ${personalTransferLabels.uploading}`;
  if (item.status === 'error') return item.error || personalTransferLabels.error;
  return `${size} · ${personalTransferLabels[item.status] || item.status}`;
}
function paintPersonalTransferBadge() {
  const badge = $('#personal-transfer-indicator');
  if (!badge) return;
  const active = (state.personalTransfers ?? []).filter(personalTransferActive);
  if (!active.length || state.page === 'personalFiles' || !state.user) {
    badge.hidden = true;
    return;
  }
  badge.hidden = false;
  badge.textContent = `上传中 ${active.length}`;
}
function paintPersonalTransfers() {
  paintPersonalTransferBadge();
  const host = content.querySelector('[data-personal-transfer-host]');
  if (!host || state.page !== 'personalFiles') return;
  const panel = host.querySelector('[data-personal-transfers]');
  if (!panel || panel.querySelectorAll('[data-transfer]').length !== state.personalTransfers.length) {
    host.innerHTML = personalTransferPanel();
    return;
  }
  const items = state.personalTransfers;
  const active = items.filter(personalTransferActive);
  const total = items.filter(item => item.status !== 'cancelled').reduce((sum, item) => sum + (item.size || 0), 0);
  const loaded = items.filter(item => item.status !== 'cancelled').reduce((sum, item) => {
    if (item.status === 'done' || item.status === 'uploaded') return sum + (item.size || 0);
    return sum + Math.min(item.loaded || 0, item.size || 0);
  }, 0);
  const overall = total ? Math.round((loaded / total) * 100) : 0;
  const failed = items.some(item => item.status === 'error');
  panel.classList.toggle('has-error', failed && !active.length);
  const summary = host.querySelector('[data-transfer-summary]');
  if (summary) summary.textContent = active.length ? `正在处理 ${active.length} 个文件 · ${overall}%` : failed ? '有文件上传失败' : '本次传输已结束';
  const overallBar = host.querySelector('[data-transfer-overall]');
  if (overallBar) overallBar.style.width = overall + '%';
  for (const item of items) {
    const row = host.querySelector(`[data-transfer="${CSS.escape(item.key)}"]`);
    if (!row) { host.innerHTML = personalTransferPanel(); return; }
    const percent = personalTransferPercent(item);
    row.className = 'transfer-row ' + item.status;
    const meta = row.querySelector('[data-transfer-meta]');
    const statusEl = row.querySelector('[data-transfer-status]');
    const percentEl = row.querySelector('[data-transfer-percent]');
    const bar = row.querySelector('[data-transfer-bar]');
    const fill = row.querySelector('[data-transfer-fill]');
    if (meta) meta.textContent = personalTransferMeta(item);
    if (statusEl) statusEl.textContent = personalTransferLabels[item.status] || item.status;
    if (percentEl) percentEl.textContent = percent + '%';
    if (bar) bar.setAttribute('aria-valuenow', String(percent));
    if (fill) fill.style.width = percent + '%';
    const cancel = row.querySelector('[data-action="personal-transfer-cancel"]');
    if (!personalTransferActive(item) && cancel) cancel.remove();
  }
  const cancelAll = host.querySelector('[data-action="personal-transfer-cancel-all"]');
  if (!active.length && cancelAll) cancelAll.remove();
}
async function discardPersonalIds(ids) {
  const unique = [...new Set(ids.filter(id => typeof id === 'string' && id))];
  for (let index = 0; index < unique.length; index += 12) {
    await post('/api/upload/discard', { ids: unique.slice(index, index + 12) });
  }
}
function uploadPersonalFile(item, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload?kind=personal&id=' + encodeURIComponent(item.id));
    xhr.responseType = 'json';
    xhr.upload.addEventListener('progress', event => {
      if (!event.lengthComputable || item.status === 'cancelled') return;
      item.loaded = event.loaded;
      item.size = event.total || item.size;
      paintPersonalTransfers();
    });
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    xhr.addEventListener('load', () => {
      signal.removeEventListener('abort', abort);
      const data = xhr.response && typeof xhr.response === 'object' ? xhr.response : null;
      if (xhr.status === 401 && state.user) {
        showAuth();
        toast('登录已失效，请重新登录。');
      }
      if (xhr.status < 200 || xhr.status >= 300 || data?.error || data?.ok === false) {
        reject(new Error(data?.message || data?.error || '上传失败，请稍后再试。'));
        return;
      }
      resolve(data);
    });
    xhr.addEventListener('error', () => reject(new Error('无法连接工作台服务，请稍后再试。')));
    xhr.addEventListener('abort', () => {
      const error = new Error('上传已取消。');
      error.name = 'AbortError';
      reject(error);
    });
    if (signal.aborted) {
      abort();
      return;
    }
    xhr.send(item.file);
  });
}
function cancelPersonalTransfer(key) {
  const item = state.personalTransfers.find(row => row.key === key);
  if (!personalTransferActive(item)) return;
  item.status = 'cancelled';
  item.abort?.();
  paintPersonalTransfers();
  if (item.id) void discardPersonalIds([item.id]).catch(() => {});
}
function cancelPersonalTransfers({ silent = false } = {}) {
  const ids = [];
  for (const item of state.personalTransfers ?? []) {
    if (!personalTransferActive(item)) continue;
    item.status = 'cancelled';
    item.abort?.();
    if (item.id) ids.push(item.id);
  }
  personalTransferAbort?.abort();
  if (ids.length) void discardPersonalIds(ids).catch(() => {});
  if (!silent) paintPersonalTransfers();
}
function schedulePersonalTransferClear() {
  clearTimeout(personalTransferClearTimer);
  if (state.personalTransfers.some(personalTransferActive) || state.personalTransfers.some(item => item.status === 'error')) return;
  personalTransferClearTimer = setTimeout(() => {
    if (state.personalTransfers.some(personalTransferActive)) return;
    state.personalTransfers = [];
    paintPersonalTransfers();
  }, 2400);
  paintPersonalTransferBadge();
}
async function runPersonalTransfers() {
  if (personalTransferBusy) return;
  personalTransferBusy = true;
  const session = state.user;
  try {
    while (true) {
      if (state.user !== session) {
        cancelPersonalTransfers({ silent: true });
        break;
      }
      const item = state.personalTransfers.find(row => row.status === 'queued');
      if (!item) break;
      const controller = new AbortController();
      personalTransferAbort = controller;
      item.abort = () => controller.abort();
      item.status = 'uploading';
      item.loaded = 0;
      paintPersonalTransfers();
      try {
        await uploadPersonalFile(item, controller.signal);
        if (item.status === 'cancelled' || state.user !== session) {
          item.status = 'cancelled';
          await discardPersonalIds([item.id]).catch(() => {});
          continue;
        }
        item.status = 'uploaded';
        item.loaded = item.size;
      } catch (error) {
        if (item.status === 'cancelled' || error.name === 'AbortError') {
          item.status = 'cancelled';
          await discardPersonalIds([item.id]).catch(() => {});
        } else {
          item.status = 'error';
          item.error = error.message;
          await discardPersonalIds([item.id]).catch(() => {});
        }
      } finally {
        item.abort = null;
        if (personalTransferAbort === controller) personalTransferAbort = null;
        paintPersonalTransfers();
      }
    }
    if (state.user === session) {
      const groups = new Map();
      for (const item of state.personalTransfers.filter(row => row.status === 'uploaded')) {
        const key = item.folderId == null ? '' : String(item.folderId);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      for (const [key, items] of groups) {
        try {
          const result = await post('/api/personal-files/add', {
            folder_id: key === '' ? null : Number(key),
            files: items.map(item => ({ id: item.id, name: item.name }))
          });
          for (const item of items) item.status = 'done';
          if (state.page === 'personalFiles' && (state.personalFolderId ?? null) === (key === '' ? null : Number(key))) {
            applyPersonalDrive(result);
          }
        } catch (error) {
          for (const item of items) {
            item.status = 'error';
            item.error = error.message;
          }
          await discardPersonalIds(items.map(item => item.id)).catch(() => {});
          const errorEl = content.querySelector('[data-personal-file-error]');
          if (errorEl) formError(errorEl, error.message);
        }
      }
      const saved = state.personalTransfers.filter(item => item.status === 'done').length;
      if (saved) toast(saved === 1 ? '文件已保存到个人文件存储。' : `已保存 ${saved} 个文件。`);
      paintPersonalTransfers();
      schedulePersonalTransferClear();
    }
  } finally {
    personalTransferBusy = false;
    if (state.user === session && state.personalTransfers.some(item => item.status === 'queued')) {
      void runPersonalTransfers();
    }
  }
}
async function uploadPersonalFiles(incoming) {
  if (state.page !== 'personalFiles') return;
  const errorEl = content.querySelector('[data-personal-file-error]');
  const valid = [];
  formError(errorEl, '');
  const activeCount = state.personalTransfers.filter(personalTransferActive).length;
  for (const file of [...incoming].filter(item => item?.name)) {
    if (activeCount + valid.length >= 12) { formError(errorEl, '每次最多上传 12 个文件。'); break; }
    if (!file.size || file.size > attachmentMaxBytes) { formError(errorEl, '请选择不超过 100 MB 的非空文件。'); continue; }
    if (!file.name.trim() || file.name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(file.name)) {
      formError(errorEl, '文件名称无效，请重新命名后上传。'); continue;
    }
    valid.push(file);
  }
  if (!valid.length) return;
  clearTimeout(personalTransferClearTimer);
  if (!state.personalTransfers.some(personalTransferActive)) state.personalTransfers = [];
  for (const file of valid) {
    state.personalTransfers.push({
      key: crypto.randomUUID(),
      id: crypto.randomUUID(),
      file,
      name: file.name,
      size: file.size,
      loaded: 0,
      folderId: state.personalFolderId,
      status: 'queued',
      error: ''
    });
  }
  paintPersonalTransfers();
  void runPersonalTransfers();
}

const pages = { home: workspacePage, tasks: tasksPage, taskLink: taskLinkPage, demands: demandsPage, demandApprovals: demandApprovalsPage, messages: messagesPage, projects: projectsPage, projectDetail: projectDetailPage, projectConfig: projectConfigPage, demandCatalog: demandCatalogPage, workflowEditor: workflowEditorPage,
  people: peoplePage, board: boardPage, guidelines: guidelinesPage, shares: sharesPage, extras: extrasPage, personalFiles: personalFilesPage };
function render() {
  if (!state.user) return;
  const navPage = state.page === 'taskLink' ? 'tasks' : state.page === 'board' ? 'home' : projectPages.includes(state.page) ? 'projects' : state.page === 'workflowEditor' ? 'demandCatalog' : state.page === 'personalFiles' ? 'extras' : state.page;
  document.querySelectorAll('[data-page]').forEach(button => {
    const active = button.dataset.page === navPage;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  document.title = PAGE_TITLES[state.page] + ' · 工程小管家';
  const warnings = state.loadWarnings.length && !projectPages.includes(state.page)
    ? `<div class="panel actions" role="status"><span class="text-red">${text(state.loadWarnings.join('、'))}加载失败。</span>${action('重新加载', 'refresh', '', 'link')}</div>` : '';
  content.innerHTML = warnings + pages[state.page]();
  paintPersonalTransferBadge();
}
function navigate(page) {
  if (!Object.hasOwn(pages, page) ||
    ((page === 'demandCatalog' || page === 'projectConfig' || page === 'workflowEditor') && !canManageConfig())) return;
  if (state.page === 'workflowEditor' && page !== 'workflowEditor') {
    state.workflowDraft = null;
    state.workflowSelected = null;
  }
  if (page === 'demandApprovals' && !demandApprover()) return;
  const queryKey = pageQueryKeys[state.page];
  if (queryKey && page !== state.page) {
    const url = new URL(location.href);
    if (url.searchParams.has(queryKey)) {
      url.searchParams.delete(queryKey);
      history.replaceState(null, '', url);
    }
  }
  if (state.page === 'shares' && page !== 'shares') clearShareLink();
  state.projectStageTab = null;
  state.page = page;
  clearTimeout(taskSearchTimer);
  clearTimeout(shareSearchTimer);
  state.loadWarnings = [];
  if (!projectPages.includes(page) && page !== 'demandCatalog') render();
  void openPage();
}

function details(entries, className = 'form-grid') {
  return `<dl class="${className}">${entries.map(([label, value, markup, badge]) => `<div>
    <dt${badge ? ' class="detail-label-with-badge"' : ''}>${text(label)}${badge ?? ''}</dt>
    <dd>${markup ? value : shown(value)}</dd>
  </div>`).join('')}</dl>`;
}
function field(label, name, value = '', attributes = '') {
  return `<label>${label}<input name="${name}" value="${text(value)}" ${attributes}></label>`;
}
const convertedWorkHours = new WeakMap();

function workDurationField(label, name, hours, { id = name, min = 0.01, max, step = '0.01', placeholder = '', attributes = '', actionHtml } = {}) {
  const control = `<div class="work-duration-control" data-work-duration>
    <input id="${text(id)}" name="${text(name)}" type="number" inputmode="decimal" value="${text(hours ?? '')}"
      min="${min}"${max == null ? '' : ` max="${max}"`} step="${step}" placeholder="${text(placeholder)}" ${attributes}>
    <select data-work-duration-unit aria-label="${text(label)}单位" title="1 天 = ${WORKDAY_HOURS} 小时">
      <option value="hours">小时</option><option value="days">天</option>
    </select>
  </div>`;
  return `<div class="work-duration-field"><label for="${text(id)}">${text(label)}</label>
    ${actionHtml ? `<div class="work-duration-action">${control}${actionHtml}</div>` : control}</div>`;
}

function workDurationHours(input, unit = input.closest('[data-work-duration]').querySelector('[data-work-duration-unit]').value) {
  if (input.validity.badInput) return NaN;
  if (!input.value) return null;
  const converted = convertedWorkHours.get(input);
  if (converted?.value === input.value) return converted.hours;
  const amount = input.valueAsNumber;
  return unit === 'days' ? Number((amount * WORKDAY_HOURS).toFixed(2)) : amount;
}

function applyWorkDurationUnit(input, unit) {
  input.dataset.hourMin ??= input.min;
  input.dataset.hourMax ??= input.max;
  input.dataset.hourStep ??= input.step;
  input.min = unit === 'days' ? '0' : input.dataset.hourMin;
  input.max = unit === 'days' ? '' : input.dataset.hourMax;
  input.step = unit === 'days' ? 'any' : input.dataset.hourStep;
}

document.addEventListener('input', event => convertedWorkHours.delete(event.target), true);
document.addEventListener('change', event => {
  const select = event.target;
  if (!select.matches('[data-work-duration-unit]')) return;
  const input = select.closest('[data-work-duration]').querySelector('input');
  const hours = workDurationHours(input, select.dataset.previousUnit ?? 'hours');
  applyWorkDurationUnit(input, select.value);
  select.dataset.previousUnit = select.value;
  if (Number.isFinite(hours)) {
    input.value = select.value === 'days' ? String(Number((hours / WORKDAY_HOURS).toPrecision(8))) : String(hours);
    convertedWorkHours.set(input, { value: input.value, hours });
  }
  input.setCustomValidity('');
  input.dispatchEvent(new Event('change', { bubbles: true }));
});

function area(label, name, value, required = false) {
  return `<label>${label}<textarea name="${name}" rows="3" maxlength="10000"${required ? ' required' : ''}>${text(value)}</textarea></label>`;
}
function selectField(label, name, values, current, attributes = '') {
  const options = [...new Set([...values, current])].filter(value => value != null);
  return `<label>${label}<select name="${name}" ${attributes}>${options.map(value => option(value, current)).join('')}</select></label>`;
}
function suggestions(label, name, value, values) {
  return field(label, name, value, 'maxlength="100" list="list-' + name + '"') +
    `<datalist id="list-${name}">${values.map(value => '<option value="' + text(value) + '"></option>').join('')}</datalist>`;
}
function formError(element, message) {
  element.textContent = message;
  element.hidden = !message;
}
function modal(title, description, body, locked = false, headingAside = '', focusTitle = false, titleAction = '') {
  const close = locked ? '' : '<button type="button" class="dialog-close" data-action="close" aria-label="关闭">×</button>';
  const heading = `<h2 id="dialog-title"${focusTitle ? ' tabindex="-1" autofocus' : ''}>${text(title)}</h2>`;
  const titleRow = titleAction ? `<div class="dialog-title-row">${heading}${titleAction}</div>` : heading;
  dialog.dataset.locked = String(locked);
  dialog.classList.remove('share-rank-dialog');
  dialog.innerHTML = `<div class="dialog-heading"><div class="dialog-heading-text">${titleRow}${description ? '<p class="muted text-small">' + dialogDescription(description) + '</p>' : ''}</div>
    ${headingAside ? `<div class="dialog-heading-actions">${headingAside}${close}</div>` : close}</div>${body}`;
  if (!dialog.open) dialog.showModal();
  else if (focusTitle) dialog.querySelector('#dialog-title').focus({ preventScroll: true });
}
function modalForm(title, description, fields, onSave, options = {}) {
  const leading = options.leadingActions ? `<div class="dialog-actions-start">${options.leadingActions}</div>` : '';
  const buttons = options.locked ? action('退出登录', 'logout')
    : options.hideCancel ? ''
    : options.onCancel
      ? `<button type="button" class="button" data-dialog-cancel>${text(options.cancel || '取消')}</button>`
      : action(options.cancel || '取消', 'close');
  const submitClass = options.submitClass || (options.danger ? 'danger' : 'primary');
  const submitButton = options.hideSubmit
    ? ''
    : `<button type="submit" class="button ${submitClass}"${options.submitDisabled ? ' disabled aria-describedby="task-freeze-note-dialog"' : ''}>${text(options.submit || '保存')}</button>`;
  const secondary = options.secondarySubmit
    ? `<button type="submit" class="button" value="secondary">${text(options.secondarySubmit)}</button>` : '';
  const trailing = options.trailingActions || '';
  const actionsHtml = leading || buttons || submitButton || secondary || trailing
    ? `<div class="dialog-actions">${leading}${buttons}${trailing}${submitButton}${secondary}</div>` : '';
  modal(title, description, `<form id="dialog-form"><div class="stack">${fields}</div><p class="form-error" role="alert" hidden></p>
    ${actionsHtml}</form>`, options.locked, options.headingAside, options.focusTitle, options.titleAction);
  const form = dialog.querySelector('form');
  if (options.onCancel && !options.hideCancel) {
    form.querySelector('[data-dialog-cancel]').addEventListener('click', () => {
      try { options.onCancel(); }
      catch (error) { dialog.close(); toast(error.message); }
    });
  }
  const message = form.querySelector('.form-error');
  const submitButtons = [...form.querySelectorAll('[type=submit]')];
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (options.hideSubmit || !onSave) return;
    if (submitButtons.some(button => button.disabled)) return;
    submitButtons.forEach(button => { button.disabled = true; });
    formError(message, '');
    const values = Object.fromEntries(new FormData(form));
    try {
      const result = await onSave(values, event.submitter?.value === 'secondary', event.submitter?.value);
      if (result !== false && dialog.contains(form)) dialog.close();
    } catch (error) {
      formError(message, error.message);
    } finally {
      submitButtons.forEach(button => { button.disabled = false; });
    }
  });
  return form;
}
function confirmDelete(title, message, perform, options = {}) {
  modalForm(title, message, '', perform, { danger: true, submit: '确认删除', ...options });
}
function confirmDeleteTask(row, onCancel) {
  if (!canDeleteTasks() || row.exception_active) return;
  confirmDelete('删除任务', recordCodeText(row.code, '任务', '确定删除「', '」？'), async () => {
    await removeRow('tasks', row, '任务已删除。');
    if (state.user) {
      if (row.demand_id != null) {
        resourceCache.delete('demandDetail:' + row.demand_id);
        demandDetailsCache.delete(String(row.demand_id));
        state.demands = state.demands.map(demand => same(demand.id, row.demand_id)
          ? { ...demand, linked_tasks: (demand.linked_tasks ?? []).filter(task => !same(task.id, row.id)) }
          : demand);
      }
      void refresh();
    }
  }, onCancel ? { onCancel } : {});
}
function getRow(key, id) {
  const detail = key === 'tasks' ? taskDetailsCache.get(String(id)) : key === 'demands' ? demandDetailsCache.get(String(id)) : null;
  const row = state[key].find(record => same(record.id, id))
    ?? (key === 'tasks' ? [...(state.workspace?.todo ?? []), ...(state.workspace?.handled.items ?? []), ...(state.overview?.attention ?? [])].find(record => same(record.id, id)) : null);
  if (key === 'demands') {
    if (detail) return detail;
    if (row) return row;
    throw new Error('找不到这条记录，请刷新后重试。');
  }
  if (detail && (!row || key !== 'tasks' || (detail.version ?? 0) >= (row.version ?? 0))) return detail;
  if (!row) throw new Error('找不到这条记录，请刷新后重试。');
  return row;
}
function rememberTask(row) {
  const key = String(row.id);
  taskDetailsCache.delete(key);
  taskDetailsCache.set(key, row);
  if (taskDetailsCache.size > 80) taskDetailsCache.delete(taskDetailsCache.keys().next().value);
}
function updateRow(key, row) {
  if (key === 'tasks') {
    rememberTask(row);
    if (row.demand_id != null) {
      resourceCache.delete('demandDetail:' + row.demand_id);
      demandDetailsCache.delete(String(row.demand_id));
    }
    const update = items => items.map(item => same(item.id, row.id)
      ? { ...item, ...row,
          has_requirement_files: row.attachments.some(file => file.kind === 'requirement'),
          has_delivery_files: row.attachments.some(file => file.kind === 'delivery') }
      : item);
    state.tasks = update(state.tasks);
    if (state.workspace) {
      state.workspace = { ...state.workspace, todo: update(state.workspace.todo),
        handled: { ...state.workspace.handled, items: update(state.workspace.handled.items) } };
    }
  } else {
    if (key === 'demands') demandDetailsCache.set(String(row.id), row);
    const existing = state[key].findIndex(item => same(item.id, row.id));
    state[key] = existing === -1 ? [row, ...state[key]] : state[key].map((item, index) => index === existing ? row : item);
  }
  updateSidebarBadges();
  render();
}
async function removeRow(tableName, row, success) {
  const result = await db(tableName, 'delete', undefined, row.id);
  if (!result?.data?.length) throw new Error('服务器没有删除这条记录，请刷新后重试。');
  state[tableName] = state[tableName].filter(item => !same(item.id, row.id));
  render();
  toast(success);
}

function taskDispatchTime(task) {
  const dispatchedAt = Date.parse(task.dispatched_at ?? '');
  return Number.isFinite(dispatchedAt) ? dispatchTimeFormat.format(dispatchedAt) : null;
}
function taskDemandSection(task, source, inDialog) {
  if (!source && !task.demand_code && !Object.hasOwn(task, 'dispatched_at')) return '';
  const demandId = source?.id ?? task.demand_id;
  const demandCode = source?.code ?? task.demand_code;
  const returnAttrs = inDialog && task.id != null
    ? ` data-return-task="${text(task.id)}" data-return-task-code="${text(task.code || '')}"`
    : '';
  const code = demandId != null && demandCode
    ? `<button type="button" class="link" data-action="project-req-demand" data-id="${text(demandId)}"${returnAttrs}>${text(demandCode)}</button>`
    : text(demandCode);
  const meta = details([
    ['派发人', task.dispatched_by_name],
    ['需求提出方', source?.proposer ?? task.demand_proposer],
    ['项目', source?.proj ?? task.proj],
    ['派发时间', taskDispatchTime(task)]
  ], 'task-demand-grid');
  const hasRequirementFiles = task.attachments.some(file => file.kind === 'requirement');
  const filesBlock = hasRequirementFiles
    ? `<div class="task-demand-files"><dt>需求文件</dt><dd>${taskFiles(task, 'requirement', { allowAppend: false })}</dd></div>`
    : '';
  return `<section class="task-demand-section" aria-label="需求信息">
    <div class="task-demand-heading"><h3>需求信息</h3>${inDialog ? copyableCode(demandCode, '需求', code) : code}</div>
    ${meta}
    ${filesBlock}
  </section>`;
}
function taskResponseDeadlineField(task) {
  const priority = priorityBadge(task.pri);
  const deadline = effectiveScheduleDeadline(task) ?? effectiveResponseDeadline(task);
  const due = Date.parse(deadline);
  if (!Number.isFinite(due)) return ['响应截止', null, false, priority];
  const at = Date.now();
  const { label, overdue } = taskDeadlineCountdown(due, at);
  const value = `${text(formatPlanningTime(deadline, at))}
    <small class="muted${overdue ? ' text-red' : ''}" data-task-response-due="${due}">（${text(label)}）</small>`;
  return [task.schedule_due_at ? '排期截止' : '响应截止', value, true, priority];
}
function workflowPredecessorsMarkup(task) {
  const preds = task.workflow_predecessor_tasks ?? [];
  if (!preds.length) return null;
  return `<div class="stack" style="gap:4px;">${preds.map(pred => {
    const codePart = pred.id != null
      ? `<button type="button" class="link" data-action="demand-task" data-id="${text(pred.id)}" data-return-from-task="${text(task.id)}">${text(pred.code)}</button>`
      : `<strong>${text(pred.code || '前置任务')}</strong>`;
    const ownerPart = pred.owner_name ? ` <span class="muted text-small">· ${text(pred.owner_name)}</span>` : '';
    return `<div>${codePart} ${statusBadge(pred.status)}${ownerPart}</div>`;
  }).join('')}</div>`;
}
function taskDetails(task, { editable = {}, hideOwner = false, inDialog = false } = {}) {
  const source = state.demands.find(row => same(row.id, task.demand_id));
  const isCompleted = task.status === '已完成';
  const isPlanning = task.status === '待规划';
  const isBlocked = blocked(task);
  const showDeliveryCountdown = inDialog && ACTIVE_TASK_STATUSES.includes(task.status);
  const predsMarkup = workflowPredecessorsMarkup(task);
  const startTag = task.auto_planned ? '自动规划' : task.early_started ? '提前开始' : '';
  const startDisplay = task.startTime && startTag
    ? `${text(task.startTime)} <span class="tag" style="margin-left:6px;vertical-align:middle;">${startTag}</span>`
    : task.startTime;
  const schedule = isBlocked
    ? [
        ['优先级', priorityBadge(task.pri), true],
        ['预计工时', withHours(task.estimated_hours)],
        ...(predsMarkup ? [['前置任务', predsMarkup, true]] : [])
      ]
    : isPlanning
      ? [
          taskResponseDeadlineField(task),
          ...(predsMarkup ? [['前置任务', predsMarkup, true]] : [])
        ]
      : [
          ['计划投入工时', withHours(task.planned_hours)],
          ...(task.planned_start_at ? [
            ['确认排期时间', formatPlanningTime(task.planning_confirmed_at)],
            ['计划开始时间', formatPlanningTime(task.planned_start_at)],
            ...(task.start_delayed_at ? [['启动延迟', '未按计划开始，原交期不变']] : [])
          ] : []),
          ['实际开始时间', startDisplay, Boolean(task.startTime && startTag)],
          [task.exception_active ? '预计交期' : '计划完成时间',
            `<div data-task-deadline="${text(task.id)}"${showDeliveryCountdown ? ' data-task-delivery-countdown' : ''}>${taskDeadlineMarkup(task, Date.now(), showDeliveryCountdown)}</div>`, true],
          ...(predsMarkup ? [['前置任务', predsMarkup, true]] : [])
        ];
  if (inDialog && (task.schedule_due_at || task.planned_start_at || task.previous_planning_ms) && task.status !== '已终止') {
    const { planning, delivery } = overdueParts(task);
    schedule.push(['排期逾期', formatWorkingDuration(planning)], ['交付逾期', formatWorkingDuration(delivery)]);
  }
  if (inDialog && ACTIVE_TASK_STATUSES.includes(task.status)) {
    const timings = taskTimings(task);
    for (const [key, label] of taskTimingFields) {
      schedule.push([label, taskTimingValue(task, key, timings[key]), true]);
    }
  }
  if (isCompleted && inDialog) {
    const { response_ms, execution_ms, delivery_ms, exception_ms } = taskTimings(task);
    schedule.push(
      ['完成时间', task.endTime],
      ['任务响应用时', formatTaskTimingValue('response_ms', response_ms)],
      ['执行用时', formatTaskTimingValue('execution_ms', execution_ms)],
      ['交付总用时', formatTaskTimingValue('delivery_ms', delivery_ms)],
      ['累计异常时间', formatTaskTimingValue('exception_ms', exception_ms)],
      ['累计逾期时间', formatTaskTimingValue('overdue_ms', task.overdue_ms)]
    );
  }
  const info = details([
    ['任务类型', TASK_KINDS[task.task_kind]],
    ['设备类型', editable.deviceType ? inlineChoiceControl('设备类型', 'device_type') : task.device_type, Boolean(editable.deviceType)],
    ['项目', editable.proj ? inlineChoiceControl('项目', 'proj') : task.proj, Boolean(editable.proj)],
    ['项目类型', task.project_type],
    ['项目阶段', `<span data-task-project-stage>${shown(task.project_stage)}</span>`, true],
    ...schedule,
    ...(!hideOwner ? [['负责人', task.owner_name]] : []),
    ...(task.helpers?.length ? [['合作人', task.helpers.map(item => item.name).join('、')]] : []),
    ...(!inDialog ? [
      ['状态', taskStatusBadges(task), true],
      isPlanning ? ['计划投入工时', plannedHoursBadge(task), true] : ['优先级', priorityBadge(task.pri), true]
    ] : []),
    ...(isCompleted && task.hours != null ? [['历史投入工时', withHours(task.hours)]] : []),
    ...(isCompleted && !inDialog ? [['完成时间', task.endTime]] : []),
    ...(task.attachments.some(file => file.kind === 'legacy') ? [['历史附件', taskFiles(task, 'legacy'), true]] : [])
  ]);
  const demandSection = taskDemandSection(task, source, inDialog);
  const remarkItems = [
    ...(editable.desc ? [] : [`<div class="detail-item"><strong>任务描述</strong><p class="muted">${shown(task.desc)}</p></div>`]),
    ...(isCompleted ? [`<div class="detail-item"><strong>完成结果</strong><p class="muted">${shown(task.result)}</p></div>`] : []),
    ...(task.status === '已终止' ? [`<div class="detail-item"><strong>终止信息</strong><p class="text-red">${shown(task.terminate_reason)}</p><p class="muted text-small">${shown(task.terminated_by_name)} · ${shown(task.terminated_at ? attachmentUploadTime(task.terminated_at) : null)}</p></div>`] : [])
  ].join('');
  const remarks = remarkItems ? `<div class="details-list">${remarkItems}</div>` : '';
  const exception = task.exception_active;
  const isPlanningFreeze = task.status === '待规划';
  const freezeContext = inDialog ? 'dialog' : 'page';
  const freezePanel = exception ? `<section class="task-freeze-panel" aria-labelledby="task-freeze-heading-${freezeContext}">
    <div class="task-freeze-header">
      <strong id="task-freeze-heading-${freezeContext}">${isPlanningFreeze ? (task.schedule_due_at ? '排期计时已冻结' : '响应计时已冻结') : '交期已冻结'}</strong>
      ${action('查看异常记录', 'task-exception-history', task.id, 'link')}
    </div>
    <p id="task-freeze-note-${freezeContext}">${isPlanningFreeze ? '解除或驳回异常后才可开始任务，冻结期间不计规划超时。' : '解除或驳回异常后才可完成任务或延长交期。'}</p>
    <dl>
      <div><dt>冻结开始</dt><dd>${shown(attachmentUploadTime(exception.started_at))}</dd></div>
      <div><dt>本次冻结工时</dt><dd>${taskFreezeClock(exception.started_at)}</dd></div>
    </dl>
  </section>` : '';
  return info + freezePanel + demandSection + remarks;
}
function taskDialogLeadingActions(task) {
  const remove = canDeleteTasks()
    ? `<button type="button" class="button danger" data-task-dialog-action="delete"${task.exception_active ? ' disabled title="请先结束当前异常"' : ''}>删除</button>` : '';
  const terminate = task.canTerminate
    ? '<button type="button" class="button danger" data-task-dialog-action="terminate">终止任务</button>' : '';
  const transfer = canTransferTask(task) ? '<button type="button" class="button" data-task-dialog-action="transfer">转交负责人</button>' : '';
  const extend = task.canExtend
    ? (task.hasPendingExtension
      ? '<button type="button" class="button" disabled title="该任务已有待审核的延期申请">延期审核中</button>'
      : '<button type="button" class="button" data-task-dialog-action="extend">延长交期</button>')
    : '';
  const adjust = task.canReschedule ? action('调整排期', 'reschedule', task.id) : '';
  const priority = task.canChangePriority ? action('调整优先级', 'change-priority', task.id) : '';
  return remove + terminate + transfer + extend + adjust + priority;
}
function taskExceptionButtons(task) {
  return [
    ['reject', '驳回异常', 'button task-exception-reject', task.canRejectException],
    ['report', '上报异常', 'button danger', task.canReportException],
    ['resolve', '解除异常', 'button', task.canResolveException]
  ].filter(([, , , allowed]) => allowed).map(([kind, label, buttonClass]) =>
    `<button type="button" class="${buttonClass}" data-task-exception="${kind}">${label}</button>`).join('');
}
function bindTaskExceptionButtons(taskId, beforeOpen = async () => {}) {
  for (const button of dialog.querySelectorAll('[data-task-exception]')) {
    button.addEventListener('click', async () => {
      const session = state.user;
      await beforeOpen();
      if (session && state.user === session && dialog.open && dialog.contains(button) && !taskExceptionDialog.open) {
        openTaskException(taskId, button.dataset.taskException);
      }
    });
  }
}
function updateTaskUploadHistoryCount(task) {
  const count = task.attachments.filter(file => file.kind === 'delivery').length;
  for (const button of document.querySelectorAll(`[data-action="task-upload-history"][data-id="${task.id}"]`)) {
    button.textContent = '上传记录' + (count ? '（' + count + '）' : '');
  }
}
function taskDetail(id) {
  const task = getRow('tasks', id);
  const titleAction = codeCopyButton(task.code, '任务');
  const isPlanning = task.status === '待规划';
  const headingAside = isPlanning ? '' : `<div class="dialog-task-meta">${taskStatusBadges(task)}</div>`;
  const hideOwner = (state.page === 'home' || state.page === 'tasks') && assignedToMe(task);
  const isAssignee = assignedToMe(task);
  const isHelper = Boolean(task.is_helper) || isHelperOnTask(task);
  const canOperate = !isClosedTask(task) && (canUpdateTaskProgress(task) || (ACTIVE_TASK_STATUSES.includes(task.status) && isHelper));
  const leadingActions = taskDialogLeadingActions(task);
  const helperButton = task.canManageHelpers
    ? `<button type="button" class="button" data-task-dialog-action="helpers">添加合作人${task.helpers?.length ? `（${task.helpers.length}）` : ''}</button>`
    : '';
  const trailingActions = taskExceptionButtons(task) + helperButton;
  if (!canOperate) {
    const footer = leadingActions || trailingActions
      ? `<div class="dialog-actions"><div class="dialog-actions-start">${leadingActions}</div>${trailingActions}</div>` : '';
    modal(task.code, '', taskDetails(task, { hideOwner, inDialog: true }) + taskUploadHistorySection(task) + footer,
      false, headingAside, true, titleAction);
    dialog.querySelector('[data-task-dialog-action="delete"]')?.addEventListener('click', () => {
      confirmDeleteTask(task, () => taskDetail(task.id));
    });
    dialog.querySelector('[data-task-dialog-action="terminate"]')?.addEventListener('click', () => {
      taskTerminateForm(task.id, { returnToDetail: true });
    });
    bindTaskExceptionButtons(task.id);
    return;
  }
  const canEditDetails = canEditTask(task);
  const canEditEstimate = (isPlanning || blocked(task)) && task.canEditEstimatedHours;
  const canEditProject = canEditDetails && task.demand_id == null;
  const canUploadDelivery = ACTIVE_TASK_STATUSES.includes(task.status) && (isAssignee || isHelper);
  const canCompleteInline = ACTIVE_TASK_STATUSES.includes(task.status) && isAssignee;
  const optionKinds = [];
  const needsChoices = canEditProject;
  const estimateField = canEditEstimate
    ? `<div class="field">${workDurationField('预计工时（选填）', 'estimated_hours', task.estimated_hours, {
      placeholder: '留空由负责人开始规划时填写',
      actionHtml: '<button type="button" class="button primary" data-action-save-estimate>修改工时</button>'
    })}<p class="muted text-small" style="margin:4px 0 0;">负责人开始规划前可随时修改或留空，点击“修改工时”生效；填写后负责人规划时将锁定不可修改，留空则由负责人自由填写。</p></div>`
    : '';
  const fields = taskDetails(task, {
    editable: { proj: canEditProject, desc: canEditDetails },
    hideOwner, inDialog: true
  }) +
    estimateField +
    (canEditDetails ? area('任务描述', 'desc', task.desc, false) : '') +
    (canUploadDelivery ? taskFileField('delivery') + uploadProgress : '') +
    (canCompleteInline ? area('完成结果（必填）', 'result', task.result ?? '', false) : '') +
    taskUploadHistorySection(task) +
    (needsChoices ? choiceStatus : '');
  const isWaitingStart = blocked(task);
  const submitOptions = !isAssignee
    ? { hideSubmit: true }
    : isPlanning || task.status === '已规划'
      ? { submit: isPlanning && task.pri === '低' ? '接收并规划' : '开始任务', submitClass: 'primary', submitDisabled: Boolean(task.exception_active) }
      : isWaitingStart
        ? { submit: '提前开始任务', submitClass: 'primary' }
        : { submit: '完成任务', submitClass: 'success', submitDisabled: Boolean(task.exception_active) };
  const formOptions = { hideCancel: true, leadingActions, trailingActions, headingAside, titleAction, focusTitle: true, ...submitOptions };
  let project, loadChoices, planDraftHours;
  let saveQueue = Promise.resolve();
  function collectPendingPatch(values) {
    const latest = getRow('tasks', task.id);
    const patch = {};
    if (canEditProject) {
      const proj = project.value();
      if (proj !== optional(latest.proj)) patch.proj = proj;
    }
    for (const kind of optionKinds) {
      const value = taskOptions.value(kind);
      if (value !== optional(latest[kind])) patch[kind] = value;
    }
    if (canEditDetails) {
      const desc = optional(values.desc);
      if (desc !== optional(latest.desc)) patch.desc = desc;
    }
    return patch;
  }
  const form = modalForm(task.code, '', fields, async values => {
    const formUser = state.user;
    await saveQueue;
    if (!formUser || state.user !== formUser || !dialog.open || !dialog.contains(form)) return false;
    const patch = collectPendingPatch(values);

    try {
      if (isPlanning || isWaitingStart || task.status === '已规划') {
        const plan = await post('/api/tasks/plan-preview', { taskId: task.id });
        if (!formUser || state.user !== formUser || !dialog.open || !dialog.contains(form)) return false;
        const start = await confirmTaskStart(plan, getRow('tasks', task.id), planDraftHours);
        if (!start) return false;
        planDraftHours = start.plannedHours;
        if (!formUser || state.user !== formUser || !dialog.open || !dialog.contains(form)) return false;
        const result = await post('/api/tasks/start', {
          taskId: task.id, startToken: plan.startToken, ...start, changes: patch
        });
        await applySavedTask(result.task);
        toast(start.plannedStart ? '已确认排期。' : isWaitingStart ? '任务已提前开始。' : '任务已开始。');
        return;
      }
      const latest = getRow('tasks', task.id);
      if (latest.exception_active) throw new Error('请先结束当前异常，再完成任务。');
      const resultText = trimmed(values.result);
      if (!resultText) {
        form.elements.result?.focus();
        throw new Error('请填写完成结果。');
      }
      if (!formUser || state.user !== formUser || !dialog.open || !dialog.contains(form)) return false;
      const result = await post('/api/tasks/complete', {
        taskId: task.id, expectedVersion: latest.version, files: [],
        changes: { ...patch, result: resultText }
      });
      await applySavedTask(result.task);
      if (result.task.workflow_batch_id && state.user) {
        void loadBadges(true);
        void loadPageData({ force: true, partial: state.page === 'tasks' });
      }
      toast('任务已完成。');
    } catch (error) {
      if (error.status === 409 && loadChoices) await loadChoices().catch(() => {});
      if (error.status === 409 && state.user) await refresh();
      throw error;
    }
  }, formOptions);
  const formMessage = form.querySelector('.form-error');
  function autoSave(patch, { rollback, message: toastText = '已保存。' } = {}) {
    const run = async () => {
      const session = state.user;
      if (dialog.contains(form)) formError(formMessage, '');
      try {
        const saved = await saveRow('tasks', patch, task.id);
        if (state.user !== session) return;
        await applySavedTask(saved);
        const updated = normalizeTask(saved);
        const stageEl = dialog.querySelector('[data-task-project-stage]');
        if (stageEl) stageEl.textContent = updated.project_stage || '—';
        toast(toastText);
      } catch (error) {
        rollback?.();
        if (dialog.contains(form)) formError(formMessage, error.message);
        else toast(error.message);
        if (error.status === 409 && loadChoices) await loadChoices().catch(() => {});
        if (error.status === 409 && state.user) await refresh();
      }
    };
    saveQueue = saveQueue.then(run, run);
    return saveQueue;
  }
  if (canUploadDelivery) {
    const upload = bindFileUploads(form, () => []);
    const drop = form.querySelector('.file-drop');
    bindTaskFilePicker(form, {
      onFiles: async chosen => {
        const session = state.user;
        drop.disabled = true;
        formError(formMessage, '');
        try {
          const uploaded = await upload('delivery', chosen);
          if (!uploaded.length || state.user !== session || !dialog.open || !dialog.contains(form)) return;
          const attached = await post('/api/tasks/attachments', { taskId: task.id, kind: 'delivery', files: uploaded });
          await applySavedTask(attached.task);
          updateTaskUploadHistoryCount(normalizeTask(attached.task));
          toast('已上传交付文件。');
        } catch (error) {
          formError(formMessage, error.message);
          if (error.status === 409 && state.user) await refresh();
        } finally {
          drop.disabled = false;
        }
      }
    });
  }
  if (canEditEstimate) {
    const estField = form.elements.estimated_hours;
    const saveEstBtn = form.querySelector('[data-action-save-estimate]');
    saveEstBtn?.addEventListener('click', () => {
      let latest;
      try { latest = getRow('tasks', task.id); } catch { return; }
      formError(formMessage, '');
      const nextVal = workDurationHours(estField);
      if (nextVal !== null) {
        if (!Number.isFinite(nextVal) || nextVal < 0.01 || nextVal !== Number(nextVal.toFixed(2))) {
          formError(formMessage, '请填写有效的预计工时，最小 0.01 小时，最多两位小数。');
          return;
        }
      }
      const prevVal = latest.estimated_hours ?? null;
      if (nextVal === prevVal) {
        toast('预计工时未变化。');
        return;
      }
      const confirmTitle = nextVal === null ? '确认清空预计工时' : '确认修改预计工时';
      const confirmDesc = nextVal === null
        ? recordCodeText(latest.code, '任务', '确定清空任务「', '」的预计工时？清空后将通知负责人，由负责人在开始规划时自行填写。')
        : recordCodeText(latest.code, '任务', '确认后将更新任务「', '」的预计工时并通知负责人，负责人在开始规划时将锁定此工时。');
      let confirmBody = '';
      if (nextVal === null) {
        confirmBody = details([
          ['原预计工时', prevVal != null ? prevVal + 'h' : '—'],
          ['修改后', '留空（由负责人自由填写）']
        ], 'task-form-facts task-schedule-summary');
      } else {
        const at = Date.now();
        const hasResponseWindow = Date.parse(latest.response_due_at) > at;
        const claimAt = hasResponseWindow ? latest.response_due_at : new Date(at).toISOString();
        const due = plannedCompletion(claimAt, nextVal);
        confirmBody = details([
          ['原预计工时', prevVal != null ? prevVal + 'h' : '未设置'],
          ['新预计工时', nextVal + 'h'],
          [hasResponseWindow ? '在响应截止时开始的预计完成时间' : '现在开始的预计完成时间',
            due ? formatPlanningTime(due) : '超出可计算范围']
        ], 'task-form-facts task-schedule-summary');
      }
      modalForm(confirmTitle, confirmDesc, confirmBody, async () => {
        const saved = await saveRow('tasks', { estimated_hours: nextVal }, latest.id);
        await applySavedTask(saved);
        toast(nextVal === null ? '预计工时已清空。' : '预计工时已修改。');
        if (state.user) {
          taskDetail(latest.id);
          return false;
        }
      }, {
        submit: nextVal === null ? '确认清空' : '确认修改',
        onCancel: () => taskDetail(latest.id)
      });
    });
  }
  if (canEditDetails) {
    const descField = form.elements.desc;
    descField?.addEventListener('blur', () => {
      let latest;
      try { latest = getRow('tasks', task.id); } catch { return; }
      const nextDesc = optional(descField.value);
      if (nextDesc === optional(latest.desc)) return;
      void autoSave({ desc: nextDesc }, { message: '任务描述已保存。' });
    });
  }
  const taskOptions = bindTaskOptions(form, task, optionKinds, {
    onChange: (kind, value) => {
      const latest = getRow('tasks', task.id);
      if (value === optional(latest[kind])) return;
      void autoSave({ [kind]: value }, {
        rollback: () => { try { taskOptions.setValue(kind, optional(getRow('tasks', task.id)[kind])); } catch { /* ignore */ } }
      });
    }
  });
  if (canEditProject) {
    project = bindChoice(form.querySelector('[data-choice=proj]'), { value: optional(task.proj), label: task.proj }, {
      allowCustom: true,
      onChange: value => {
        const latest = getRow('tasks', task.id);
        if (value === optional(latest.proj)) return;
        void autoSave({ proj: value }, {
          rollback: () => { try { project.setValue(optional(getRow('tasks', task.id).proj)); } catch { /* ignore */ } }
        });
      }
    });
  }
  if (needsChoices) {
    loadChoices = prepareFormChoices(form, ({ options }) => {
      project?.setOptions(catalogChoiceEntries(options.proj));
      taskOptions.setOptions(options);
    });
  }
  form.querySelector('[data-task-dialog-action="delete"]')?.addEventListener('click', () => {
    confirmDeleteTask(getRow('tasks', task.id), () => taskDetail(task.id));
  });
  form.querySelector('[data-task-dialog-action="terminate"]')?.addEventListener('click', async () => {
    await saveQueue;
    if (state.user) taskTerminateForm(task.id, { returnToDetail: true });
  });
  form.querySelector('[data-task-dialog-action="transfer"]')?.addEventListener('click', async () => {
    await saveQueue;
    if (state.user) taskTransferForm(task.id, { returnToDetail: true });
  });
  form.querySelector('[data-task-dialog-action="extend"]')?.addEventListener('click', async () => {
    await saveQueue;
    if (state.user) taskExtendForm(task.id, { returnToDetail: true });
  });
  form.querySelector('[data-task-dialog-action="helpers"]')?.addEventListener('click', async () => {
    await saveQueue;
    if (state.user) taskHelpersForm(task.id);
  });
  bindTaskExceptionButtons(task.id, () => saveQueue);
}

function taskTerminateForm(id, { returnToDetail = false } = {}) {
  const task = getRow('tasks', id);
  if (!task.canTerminate) return;
  modalForm(
    `终止任务 · ${task.code}`,
    '终止后该任务将归档为「已终止」，移出待办与进行中负载且不计入逾期统计，同时通知负责人。',
    area('终止原因（必填）', 'reason', '', true),
    async values => {
      const reason = trimmed(values.reason);
      if (!reason) throw new Error('请填写终止原因。');
      const latest = getRow('tasks', id);
      const result = await post('/api/tasks/terminate', {
        taskId: latest.id,
        reason,
        expectedVersion: latest.version
      });
      await applySavedTask(result.task);
      if (result.demand) updateRow('demands', result.demand);
      toast('任务已终止并归档。');
    },
    { danger: true, submit: '确认终止', onCancel: returnToDetail ? () => taskDetail(id) : undefined }
  );
}

function demandTerminateTasksForm(demandId, returnTask = null) {
  const demand = getRow('demands', demandId);
  const openCount = (demand.linked_tasks ?? []).filter(row => !isClosedTask(row)).length;
  if (!demand.can_terminate_tasks || !openCount) return;
  modalForm(
    `终止全部未完成任务 · ${demand.code}`,
    `将终止该需求下所有未完成任务（共 ${openCount} 项），归档为「已终止」并通知各自负责人。`,
    area('终止原因（必填）', 'reason', '', true),
    async values => {
      const reason = trimmed(values.reason);
      if (!reason) throw new Error('请填写终止原因。');
      const result = await post('/api/demands/terminate', { demandId: demand.id, reason });
      for (const task of result.tasks ?? []) {
        await applySavedTask(task);
      }
      if (result.demand) updateRow('demands', result.demand);
      toast(`已终止 ${result.count} 项未完成任务。`);
      demandDetail(demand.id, returnTask);
      return false;
    },
    { danger: true, submit: '确认全部终止', onCancel: () => demandDetail(demand.id, returnTask) }
  );
}

function demandTerminateForm(demandId, returnTask = null) {
  const demand = getRow('demands', demandId);
  const openTasks = (demand.linked_tasks ?? []).filter(row => !isClosedTask(row));
  if (!demand.can_terminate || openTasks.some(row => !['待规划', '已规划'].includes(row.status))) return;
  const pendingCount = openTasks.length;
  const detail = pendingCount
    ? `终止后需求归档为「已终止」，不能再派发；同时会终止该需求下 ${pendingCount} 个尚未开始的任务，并通知各自负责人。`
    : '终止后需求归档为「已终止」，不能再派发，也不会出现在待办中。该需求下没有未完成的任务。';
  modalForm(
    `终止需求 · ${demand.code}`,
    detail,
    area('终止原因（必填）', 'reason', '', true),
    async values => {
      const reason = trimmed(values.reason);
      if (!reason) throw new Error('请填写终止原因。');
      const result = await post('/api/demands/close', { demandId: demand.id, reason });
      for (const task of result.tasks ?? []) {
        await applySavedTask(task);
      }
      if (result.demand) updateRow('demands', result.demand);
      toast(result.count ? `需求已终止，同时终止 ${result.count} 个未开工任务。` : '需求已终止。');
      demandDetail(demand.id, returnTask);
      return false;
    },
    { danger: true, submit: '确认终止', onCancel: () => demandDetail(demand.id, returnTask) }
  );
}

function taskExtendForm(id, { returnToDetail = false } = {}) {
  const task = getRow('tasks', id);
  if (!task.canExtend) return;
  if (task.hasPendingExtension) {
    toast('该任务已有待审核的延期申请，请等待审核完成。');
    return;
  }
  const isApprover = canAutoApprove();
  const currentHours = Number(task.planned_hours) || 0;
  const currentDueText = task.planned_due_at ? formatPlanningTime(task.planned_due_at) : '—';
  const fields = details([
    ['当前负责人', task.owner_name || '—'],
    ['当前计划投入工时', currentHours + 'h'],
    ['当前计划完成时间', currentDueText]
  ]) +
    '<div class="field"><label>延长小时数（必填，最多两位小数）</label><input type="number" name="extendHours" min="0.01" step="0.5" placeholder="例如：4" required></div>' +
    '<dl class="form-grid task-form-facts task-schedule-summary">' +
      '<div><dt>调整后计划投入工时</dt><dd data-extend-hours-preview aria-live="polite">—</dd></div>' +
      '<div><dt>调整后计划完成时间</dt><dd data-extend-due-preview aria-live="polite">请输入延长小时数</dd></div>' +
    '</dl>' +
    area('延期原因（必填）', 'reason', '', true);
  const form = modalForm(
    `延长交期 · ${task.code}`,
    isApprover ? '延长后将立即更新该任务的计划投入工时和计划完成时间。' : '提交后可在「审核事项」处理，通过后生效。',
    fields,
    async values => {
      const hours = Number(values.extendHours);
      if (!Number.isFinite(hours) || hours < 0.01 || hours !== Number(hours.toFixed(2))) {
        throw new Error('请填写有效的延长小时数，最小 0.01 小时，最多两位小数。');
      }
      const extReason = optional(values.reason);
      if (!extReason) throw new Error('请填写延期原因。');
      const current = getRow('tasks', task.id);
      const result = await post('/api/tasks/extend', {
        taskId: task.id,
        extendHours: hours,
        reason: extReason,
        expectedVersion: current.version
      });
      if (result.task) await applySavedTask(result.task);
      if (result.applied) {
        toast('已延长任务交期。');
      } else {
        toast('延期申请已提交，等待审核。');
      }
      if (returnToDetail && state.user) {
        taskDetail(task.id);
        return false;
      }
    },
    {
      submit: isApprover ? '确定延期' : '提交申请',
      titleAction: codeCopyButton(task.code, '任务'),
      onCancel: returnToDetail ? () => taskDetail(task.id) : undefined
    }
  );
  const hoursInput = form.querySelector('input[name="extendHours"]');
  const hoursPreview = form.querySelector('[data-extend-hours-preview]');
  const duePreview = form.querySelector('[data-extend-due-preview]');
  const updatePreview = () => {
    const val = Number(hoursInput.value);
    if (!hoursInput.value || !Number.isFinite(val) || val < 0.01 || val !== Number(val.toFixed(2))) {
      hoursPreview.textContent = '—';
      duePreview.textContent = hoursInput.value ? '请输入有效小时数' : '请输入延长小时数';
      return;
    }
    const nextDue = addWorkingDuration(Date.parse(task.planned_due_at), Math.round(val * 60) * 60_000);
    const nextHours = Number((currentHours + val).toFixed(2));
    hoursPreview.textContent = nextHours + 'h';
    duePreview.textContent = nextDue ? formatPlanningTime(nextDue) : '超出可计算时间范围';
  };
  hoursInput?.addEventListener('input', updatePreview);
  hoursInput?.focus();
}
async function fetchTaskDetails(id, force = false) {
  const session = state.user;
  const key = 'taskDetail:' + id;
  const result = await readResource(key, () => db('tasks', 'select', undefined, id), force);
  if (state.user !== session || resourceCache.get(key)?.value !== result) throw new Error('任务数据已更新，请重试。');
  const row = result.data[0];
  if (!row) {
    taskDetailsCache.delete(String(id));
    return null;
  }
  const task = normalizeTask(row);
  rememberTask(task);
  return task;
}

function taskDetailLoader(callback) {
  return async id => {
    const session = state.user;
    const page = state.page;
    const heading = dialog.firstElementChild;
    const task = await fetchTaskDetails(id, true);
    if (state.user !== session || state.page !== page || dialog.firstElementChild !== heading) return;
    if (!task) throw new Error('找不到该任务，或你没有权限查看。');
    return callback(task);
  };
}

async function openLinkedTask(id) {
  const session = state.user;
  const page = state.page;
  const version = ++linkedTaskOpenVersion;
  modal('任务详情', '', '<p class="empty" role="status">正在加载任务…</p>', false, '', true);
  const heading = dialog.firstElementChild;
  const stillOpen = () => state.user === session && state.page === page &&
    linkedTaskOpenVersion === version && dialog.open && dialog.firstElementChild === heading;
  try {
    const task = await fetchTaskDetails(id, true);
    if (!stillOpen()) return;
    if (!task) throw new Error('找不到该任务，或你没有权限查看。');
    taskDetail(id);
  } catch (error) {
    if (!stillOpen()) return;
    dialog.close();
    toast(error.message);
  }
}
function taskLinkPage() {
  const task = taskDetailsCache.get(String(linkedTaskId()));
  const back = action('返回任务进程', 'task-list');
  if (!task) {
    const message = state.loadWarnings.includes('任务') ? '任务加载失败，请重新加载。' : '找不到该任务，或你没有权限查看。';
    return heading('任务详情', '', back) + '<p class="panel">' + message + '</p>';
  }
  const manage = task.status !== '已完成' && canUpdateTaskProgress(task)
    ? action(['待规划', '已规划'].includes(task.status) && assignedToMe(task) ? (task.status === '待规划' && task.pri === '低' ? '接收并规划' : '开始任务') : blocked(task) && assignedToMe(task) ? '提前开始任务' : '更新任务', 'task-detail', task.id, 'button primary')
    : '';
  return heading(task.code, '', back + manage) + panel('任务详情', taskDetails(task) + taskUploadHistorySection(task));
}

function attachmentUploadTime(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(ms) ? formatPlanningTime(new Date(ms).toISOString()) : '—';
}

function taskUploadHistorySection(task) {
  const pending = task.status === '待规划';
  const count = task.attachments.filter(file => file.kind === 'delivery').length;
  const uploads = !pending || count > 0
    ? action(count ? `上传记录（${count}）` : '上传记录', 'task-upload-history', task.id, 'button') : '';
  const changes = pending && !task.history_count ? '' : action('修改记录', 'task-history', task.id, 'button');
  const exceptions = task.exception_count > 0 && !task.exception_active
    ? action('异常记录', 'task-exception-history', task.id, 'button') : '';
  const appendDelivery = task.status === '已完成' && task.canAppendDelivery
    ? action('补传交付文件', 'task-attachment-append', JSON.stringify([task.id, 'delivery']), 'button primary')
    : '';
  const actions = uploads + changes + exceptions + appendDelivery;
  return actions ? `<div class="task-upload-history-bar">${actions}</div>` : '';
}

async function openTaskHistory(id) {
  const task = getRow('tasks', id);
  const body = $('#task-history-body');
  $('#task-history-code').innerHTML = copyableCode(task.code, '任务');
  body.innerHTML = '<p class="empty">正在加载修改记录…</p>';
  taskHistoryDialog.showModal();
  const session = state.user;
  try {
    const { history } = await post('/api/tasks/history', { taskId: task.id });
    if (state.user !== session || !taskHistoryDialog.open) return;
    body.innerHTML = history.length
      ? history.map(entry => `<div class="task-history-item">
          <div class="task-history-header">
            <strong>${shown(entry.actor_name)}</strong>
            <time class="muted text-small">${text(attachmentUploadTime(entry.at))}</time>
          </div>
          <p>${text(entry.summary)}</p>
        </div>`).join('')
      : '<p class="empty">暂无修改记录。</p>';
  } catch (error) {
    if (state.user === session && taskHistoryDialog.open) {
      body.innerHTML = `<p class="form-error" role="alert">${text(error.message)}</p>`;
    }
  }
}

function taskFreezeClock(startedAt, total = 0) {
  const elapsed = workingDuration(Date.parse(startedAt), Date.now());
  return `<span data-task-freeze-start="${text(startedAt)}" data-task-freeze-base="${text(total)}">${formatWorkingDuration(total + elapsed)}</span>`;
}

let exceptionHistoryRequest = 0;
async function openTaskExceptionHistory(id) {
  const task = getRow('tasks', id);
  const requestId = ++exceptionHistoryRequest;
  const session = state.user;
  const body = $('#task-exception-history-body');
  const stillOpen = () => requestId === exceptionHistoryRequest && state.user === session && taskExceptionHistoryDialog.open;
  $('#task-exception-history-code').innerHTML = copyableCode(task.code, '任务');
  body.innerHTML = '<p class="empty" role="status">正在加载异常记录…</p>';
  if (!taskExceptionHistoryDialog.open) taskExceptionHistoryDialog.showModal();
  try {
    const ledger = await post('/api/tasks/exceptions', { taskId: task.id });
    if (!stillOpen()) return;
    if (!ledger.history.length) {
      body.innerHTML = '<p class="empty">暂无异常记录。</p>';
      return;
    }
    const active = ledger.history.find(entry => !entry.ended_at);
    const totals = details([
      ['累计冻结工时', active ? taskFreezeClock(active.started_at, ledger.frozen_ms) : formatWorkingDuration(ledger.frozen_ms), Boolean(active)],
      ['累计生效顺延', formatWorkingDuration(ledger.applied_ms)],
      ['原始交期', formatPlanningTime(ledger.original_planned_due_at)],
      [active ? '已确认交期' : '最新交期', formatPlanningTime(ledger.planned_due_at)]
    ], 'exception-history-summary');
    const timeline = ledger.history.map(entry => {
      const outcome = { rejected: '已驳回', resolved: '已解除', replanned: '已结束（重新规划）' }[entry.outcome] ?? '异常中';
      const tone = entry.ended_at && entry.outcome !== 'rejected' ? 'done' : 'danger';
      const period = details([
        ['上报时间', attachmentUploadTime(entry.started_at)],
        ['冻结工时', entry.ended_at ? formatWorkingDuration(entry.frozen_ms) : taskFreezeClock(entry.started_at), !entry.ended_at],
        ...(entry.ended_at ? [
          ['处理时间', attachmentUploadTime(entry.ended_at)],
          ['处理人', entry.closed_by_name],
          ['本次生效顺延', formatWorkingDuration(entry.applied_ms)],
          [entry.phase === 'planning' ? '处理后响应截止' : '处理后交期', entry.final_due_at ? formatPlanningTime(entry.final_due_at) : '—']
        ] : [])
      ], 'exception-entry-facts');
      return `<li class="task-exception-entry">
        <div class="task-history-header"><strong>${shown(entry.reported_by_name)}上报</strong><span class="tag ${tone}">${outcome}</span></div>
        ${period}
        <div class="exception-entry-note"><strong>异常原因</strong><p>${text(entry.reason)}</p></div>
        ${entry.note ? `<div class="exception-entry-note"><strong>处理说明</strong><p>${text(entry.note)}</p></div>` : ''}
      </li>`;
    }).join('');
    body.innerHTML = totals + `<ol class="task-exception-timeline">${timeline}</ol>`;
  } catch (error) {
    if (stillOpen()) body.innerHTML = `<p class="form-error" role="alert">${text(error.message)}</p>`;
  }
}

const taskExceptionActions = {
  report: {
    label: '上报异常', permission: 'canReportException', submit: '确认上报',
    note: '异常原因（必填）', description: '确认后立即冻结交期，并通知任务派发人和审核人。'
  },
  resolve: {
    label: '解除异常', permission: 'canResolveException', submit: '确认解除',
    note: '处理说明（选填）', description: '确认后恢复计时，交期按本次冻结的工作时长顺延。'
  },
  reject: {
    label: '驳回异常', permission: 'canRejectException', submit: '确认驳回',
    note: '驳回原因（选填）', description: '确认后恢复计时并撤销本次顺延，冻结记录会保留。'
  }
};

function openTaskException(id, kind) {
  const task = getRow('tasks', id);
  const config = taskExceptionActions[kind];
  if (!task[config.permission]) return;
  const session = state.user;
  const form = taskExceptionDialog.querySelector('form');
  const note = form.elements.note;
  const submit = form.querySelector('button[type=submit]');
  const dismiss = taskExceptionDialog.querySelectorAll('[data-task-exception-close]');
  const errorMessage = form.querySelector('.form-error');
  $('#task-exception-title').textContent = config.label;
  $('#task-exception-code').innerHTML = copyableCode(task.code, '任务');
  const isPlanningPhase = task.status === '待规划';
  const planningDescriptions = {
    report: '确认后立即冻结响应计时（冻结期间不计规划超时），并通知任务派发人和审核人。',
    resolve: '确认后恢复响应计时，响应截止时间按本次冻结的工作时长顺延。',
    reject: '确认后恢复响应计时并撤销本次顺延，冻结记录会保留。'
  };
  $('#task-exception-description').textContent = isPlanningPhase ? planningDescriptions[kind].replaceAll('响应', task.schedule_due_at ? '排期' : '响应') : config.description;
  $('#task-exception-note-label').textContent = config.note;
  submit.className = `button ${kind === 'resolve' ? 'primary' : 'danger'}`;
  submit.textContent = config.submit;
  note.value = '';
  note.required = kind === 'report';
  submit.disabled = false;
  dismiss.forEach(button => { button.disabled = false; });
  formError(errorMessage, '');

  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const value = optional(note.value);
    if (note.required && !value) {
      formError(errorMessage, '请填写异常原因。');
      note.focus();
      return;
    }
    form.dataset.pending = 'true';
    submit.disabled = true;
    dismiss.forEach(button => { button.disabled = true; });
    formError(errorMessage, '');
    let stale = false;
    try {
      const { task: changed } = await post('/api/tasks/exceptions/change', {
        taskId: task.id, action: kind, expectedVersion: task.version, exceptionId: task.exception_active?.id, note: value
      });
      if (state.user !== session) return;
      await applySavedTask(changed);
      taskExceptionDialog.close();
      taskDetail(task.id);
      dialog.querySelector('[data-task-exception]:not(:disabled)')?.focus();
      toast(`${config.label}成功。`);
    } catch (error) {
      if (state.user !== session || !taskExceptionDialog.open) return;
      formError(errorMessage, error.message);
      stale = [403, 404, 409].includes(error.status);
      if (stale) {
        const fresh = await db('tasks', 'select', undefined, task.id).catch(() => null);
        if (state.user === session && dialog.open) {
          if (fresh?.data?.length) {
            updateRow('tasks', normalizeTask(fresh.data[0]));
            taskDetail(task.id);
          } else if (fresh) dialog.close();
        }
      }
    } finally {
      delete form.dataset.pending;
      submit.disabled = stale;
      dismiss.forEach(button => { button.disabled = false; });
    }
  };
  taskExceptionDialog.showModal();
}

let uploadHistoryTaskId = null;

function renderTaskUploadHistory(id) {
  const task = getRow('tasks', id);
  uploadHistoryTaskId = task.id;
  const deliveries = task.attachments
    .filter(file => file.kind === 'delivery')
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
  $('#task-upload-history-code').innerHTML = copyableCode(task.code, '任务');
  $('#task-upload-history-body').innerHTML = deliveries.length
    ? deliveries.map(file => {
      const name = file.id
        ? `<strong>${text(file.name)}</strong>`
        : `<strong>${text(file.name)}</strong> <small class="muted">桌面本地附件</small>`;
      const url = file.id ? attachmentUrl(task.id, file.id) : '';
      const preview = file.id ? attachmentPreviewButton(url, file.name) : '';
      const download = file.id
        ? `<a class="button" href="${url}" download>下载</a>`
        : '';
      const remove = file.id && (file.canDelete ?? task.canDeleteDelivery)
        ? `<button type="button" class="button danger" data-upload-delete="${text(file.id)}">删除</button>`
        : '';
      const actionsHtml = (preview || download || remove) ? `<div class="upload-history-actions">${preview}${download}${remove}</div>` : '';
      const metaText = [file.uploader_name, attachmentUploadTime(file.created_at)].filter(Boolean).join(' · ');
      return `<div class="upload-history-item">
        <div class="upload-history-meta">${name}<time class="muted text-small">${text(metaText)}</time></div>
        ${actionsHtml}
      </div>`;
    }).join('')
    : '<p class="empty">暂无交付文件上传记录。</p>';
}

const openTaskUploadHistory = taskDetailLoader(task => {
  renderTaskUploadHistory(task.id);
  taskUploadHistoryDialog.showModal();
});

const openTaskRequirementFiles = taskDetailLoader(task => {
  const requirements = task.attachments
    .filter(file => file.kind === 'requirement')
    .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
  const body = requirements.length
    ? `<div class="upload-history-list">${requirements.map(file => {
      const name = file.id
        ? `<strong>${text(file.name)}</strong>`
        : `<strong>${text(file.name)}</strong> <small class="muted">桌面本地附件</small>`;
      const url = file.id ? attachmentUrl(task.id, file.id) : '';
      const preview = file.id ? attachmentPreviewButton(url, file.name) : '';
      const download = file.id
        ? `<div class="upload-history-actions">${preview}<a class="button" href="${url}" download>下载</a></div>`
        : '';
      return `<div class="upload-history-item">
        <div class="upload-history-meta">${name}<time class="muted text-small">${text(attachmentUploadTime(file.created_at))}</time></div>
        ${download}
      </div>`;
    }).join('')}</div>`
    : '<p class="empty">暂无需求文件。</p>';
  modal('需求文件', recordCodeText(task.code, '任务'), body, false, '', true);
});

async function openLocalSelectedFile(file) {
  if (!file) return;
  if (typeof window.faeDesktop?.openLocalFile === 'function') {
    try {
      const result = await window.faeDesktop.openLocalFile(file);
      if (result?.ok) return;
      toast(result?.error || '无法使用本机应用打开该文件。');
      return;
    } catch {
      toast('无法使用本机应用打开该文件。');
      return;
    }
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name || 'file';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const uploadProgress = '<p class="muted text-small" data-upload-progress role="status" hidden></p>';
function taskFileField(kind, required = false) {
  const title = attachmentLabels[kind] + '（' + (required ? '必填，' : '选填，') + '每次最多 12 个，每个最多 100 MB）';
  return `<div class="file-upload-field" data-file-upload>
    <p class="file-upload-title">${text(title)}</p>
    <input name="files" type="file" multiple hidden>
    <button type="button" class="import-drop file-drop">
      <strong>点击选择文件，或拖拽文件到这里</strong>
      <span>支持多选，每次最多 12 个，单个不超过 100 MB</span>
    </button>
    <ul class="file-selected-list" data-selected-files hidden></ul>
  </div>`;
}

function bindTaskFilePicker(form, { onFiles } = {}) {
  const field = form.querySelector('[data-file-upload]');
  if (!field) return { files: () => [] };
  const input = field.querySelector('input[type="file"]');
  const drop = field.querySelector('.file-drop');
  const list = field.querySelector('[data-selected-files]');
  const message = form.querySelector('.form-error');
  let selected = [];

  function renderSelected() {
    const openTip = typeof window.faeDesktop?.openLocalFile === 'function' ? '点击使用本机应用打开' : '点击下载查看';
    list.hidden = !selected.length;
    list.innerHTML = selected.map((file, index) => `<li>
      <button type="button" class="link file-selected-open" data-file-open="${index}" title="${openTip}">${text(file.name)}</button>
      <button type="button" class="link danger" data-file-remove="${index}">移除</button>
    </li>`).join('');
  }

  function addFiles(incoming) {
    const additions = [...incoming].filter(file => file?.name);
    if (!additions.length) return;
    if (onFiles) {
      const valid = [];
      for (const file of additions) {
        if (valid.length >= 12) {
          formError(message, '每次最多上传 12 个文件。');
          break;
        }
        if (!file.size || file.size > attachmentMaxBytes) {
          formError(message, '请选择不超过 100 MB 的非空文件。');
          continue;
        }
        if (!file.name.trim() || file.name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(file.name)) {
          formError(message, '文件名称无效，请重新命名后上传。');
          continue;
        }
        valid.push(file);
      }
      if (valid.length) void onFiles(valid);
      return;
    }
    const next = [...selected];
    for (const file of additions) {
      if (next.length >= 12) {
        formError(message, '每次最多上传 12 个文件。');
        break;
      }
      if (!file.size || file.size > attachmentMaxBytes) {
        formError(message, '请选择不超过 100 MB 的非空文件。');
        continue;
      }
      if (!file.name.trim() || file.name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(file.name)) {
        formError(message, '文件名称无效，请重新命名后上传。');
        continue;
      }
      next.push(file);
    }
    selected = next;
    renderSelected();
  }

  drop.addEventListener('click', () => { if (!drop.disabled) input.click(); });
  input.addEventListener('change', () => {
    formError(message, '');
    addFiles(input.files);
    input.value = '';
  });
  drop.addEventListener('dragover', event => {
    event.preventDefault();
    if (!drop.disabled) drop.classList.add('dragging');
  });
  drop.addEventListener('dragleave', event => {
    if (!drop.contains(event.relatedTarget)) drop.classList.remove('dragging');
  });
  drop.addEventListener('drop', event => {
    event.preventDefault();
    drop.classList.remove('dragging');
    if (drop.disabled) return;
    formError(message, '');
    addFiles(event.dataTransfer?.files || []);
  });
  list.addEventListener('click', event => {
    const open = event.target.closest('[data-file-open]');
    if (open) {
      void openLocalSelectedFile(selected[Number(open.dataset.fileOpen)]);
      return;
    }
    const remove = event.target.closest('[data-file-remove]');
    if (!remove) return;
    selected.splice(Number(remove.dataset.fileRemove), 1);
    renderSelected();
  });

  return { files: () => selected };
}

function bindFileUploads(form, getFiles) {
  const account = state.user;
  const uploaded = new Map();
  const status = form.querySelector('[data-upload-progress]');
  let closed = false;
  async function discard(files) {
    if (!files.length || state.user !== account) return;
    await post('/api/upload/discard', { ids: files.map(file => uploaded.get(file).id) });
    for (const file of files) uploaded.delete(file);
  }
  dialog.addEventListener('close', () => {
    if (dialog.contains(form) && dialog.open) return;
    closed = true;
    void discard([...uploaded.keys()]).catch(() => {});
  }, { once: true });

  return async (kind, overrideFiles) => {
    const files = [...(overrideFiles ?? getFiles() ?? [])].filter(file => file.name);
    if (files.length > 12) throw new Error('每次最多上传 12 个文件。');
    for (const file of files) {
      if (!file.size || file.size > attachmentMaxBytes) throw new Error('请选择不超过 100 MB 的非空文件。');
      if (!file.name.trim() || file.name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(file.name)) {
        throw new Error('文件名称无效，请重新命名后上传。');
      }
    }
    await discard([...uploaded.keys()].filter(file => !files.includes(file)));
    try {
      for (const [index, file] of files.entries()) {
        if (closed || account !== state.user) return [];
        if (uploaded.has(file)) continue;
        status.textContent = '正在上传文件 ' + (index + 1) + ' / ' + files.length + '…';
        status.hidden = false;
        const { id } = await request('/api/upload?kind=' + kind, { method: 'POST', file });
        uploaded.set(file, { id, name: file.name });
        if (closed) { await discard([file]); return []; }
      }
      return files.map(file => uploaded.get(file));
    } finally {
      status.hidden = true;
    }
  };
}

function appendTaskFiles([taskId, kind]) {
  const task = getRow('tasks', taskId);
  const form = modalForm('补传' + attachmentLabels[kind], recordCodeText(task.code, '任务'), taskFileField(kind, true) + uploadProgress, async () => {
    const session = state.user;
    if (!filePicker.files().length) throw new Error('请至少选择一个文件。');
    const files = await upload(kind);
    if (state.user !== session || !dialog.open || !dialog.contains(form)) return false;
    const result = await post('/api/tasks/attachments', { taskId, kind, files });
    updateRow('tasks', normalizeTask(result.task));
    toast('已添加' + attachmentLabels[kind] + '。');
    if (dialog.open && dialog.contains(form)) taskDetail(taskId);
    return false;
  }, { submit: '确认上传' });
  const filePicker = bindTaskFilePicker(form);
  const upload = bindFileUploads(form, () => filePicker.files());
}

async function applySavedTask(row) {
  const saved = normalizeTask(row);
  updateRow('tasks', saved);
}

const taskStatusChanges = new Set();
async function toggleTaskStatus(id) {
  const task = getRow('tasks', id);
  if (!canToggleTaskStatus(task) || taskStatusChanges.has(task.id)) return;
  const session = state.user;
  taskStatusChanges.add(task.id);
  try {
    const saved = await saveRow('tasks', { status: nextTaskStatus(task) }, task.id);
    if (state.user !== session) return;
    await applySavedTask(saved);
    toast(`状态已切换为${saved.status}。`);
  } catch (error) {
    if (state.user === session && [403, 404, 409].includes(error.status)) void refresh();
    throw error;
  } finally {
    taskStatusChanges.delete(task.id);
  }
}

function taskHelpersForm(id) {
  const task = getRow('tasks', id);
  const selected = new Set((task.helper_ids ?? []).map(Number).filter(uid => Number.isSafeInteger(uid) && uid > 0));
  const excluded = new Set((task.helper_excluded_ids ?? [task.assignee_id]).map(Number));
  let candidates = [];
  const fields = `<div class="stack">
    <div class="field">
      <label>已选合作人</label>
      <div class="helper-chips" data-helper-chips><span class="muted text-small">暂未添加合作人</span></div>
    </div>
    <div class="field">
      <label for="helper-search">选择合作人（可多选，已排除当前需求其他负责人）</label>
      <input id="helper-search" type="search" data-helper-search placeholder="输入姓名、工号或团队搜索">
    </div>
    <div class="helper-picker-list" data-helper-list><p class="empty">正在加载成员列表…</p></div>
  </div>`;
  const form = modalForm('管理合作人', recordCodeText(task.code, '任务'), fields, async () => {
    const result = await post('/api/tasks/helpers', { taskId: task.id, helper_ids: [...selected] });
    await applySavedTask(result.task);
    toast('合作人已更新。');
    if (state.user) {
      taskDetail(task.id);
      return false;
    }
  }, { submit: '保存', onCancel: () => taskDetail(task.id) });

  const chipsEl = form.querySelector('[data-helper-chips]');
  const listEl = form.querySelector('[data-helper-list]');
  const searchInput = form.querySelector('[data-helper-search]');
  const existingNames = new Map((task.helpers ?? []).map(item => [Number(item.id), item.name]));

  function renderChips() {
    if (!selected.size) {
      chipsEl.innerHTML = '<span class="muted text-small">暂未添加合作人</span>';
      return;
    }
    chipsEl.innerHTML = [...selected].map(uid => {
      const person = candidates.find(item => item.id === uid);
      const label = person ? person.name : (existingNames.get(uid) || String(uid));
      return `<span class="helper-chip">${text(label)}<button type="button" data-helper-remove="${uid}" aria-label="移除 ${text(label)}">×</button></span>`;
    }).join('');
  }

  function renderList() {
    const query = trimmed(searchInput?.value || '').toLocaleLowerCase();
    const matched = candidates.filter(person => !query || person.search.toLocaleLowerCase().includes(query));
    if (!matched.length) {
      listEl.innerHTML = '<p class="empty">没有可选择的成员。</p>';
      return;
    }
    listEl.innerHTML = matched.map(person => `<label class="helper-picker-row">
      <input type="checkbox" data-helper-check="${person.id}"${selected.has(person.id) ? ' checked' : ''}>
      <span>${text(person.label)}</span>
    </label>`).join('');
  }

  chipsEl.addEventListener('click', event => {
    const btn = event.target.closest('[data-helper-remove]');
    if (!btn) return;
    selected.delete(Number(btn.dataset.helperRemove));
    renderChips();
    renderList();
  });
  listEl.addEventListener('change', event => {
    const box = event.target.closest('[data-helper-check]');
    if (!box) return;
    const uid = Number(box.dataset.helperCheck);
    if (box.checked) selected.add(uid);
    else selected.delete(uid);
    renderChips();
  });
  searchInput?.addEventListener('input', renderList);

  const session = state.user;
  void request('/api/demand-options').then(choices => {
    if (state.user !== session || !dialog.open || !dialog.contains(form)) return;
    candidates = peopleChoices(choices.people ?? []).filter(person => !excluded.has(person.id));
    renderChips();
    renderList();
  }).catch(error => {
    if (dialog.open && dialog.contains(form)) {
      listEl.innerHTML = `<p class="form-error" role="alert">${text(error.message)}</p>`;
    }
  });
}

function taskTransferForm(id, { returnToDetail = false } = {}) {
  const task = getRow('tasks', id);
  if (!canTransferTask(task)) return;
  let recipient, loadChoices;
  const fields = details([['当前负责人', task.owner_name]], 'task-form-facts') +
    choiceField('接手人（必填）', 'assignee_id', { inlineList: true }) + choiceStatus;
  const form = modalForm('转交负责人', recordCodeText(task.code, '任务'), fields, async () => {
    const session = state.user;
    const { value: assigneeId, label } = recipient.selection();
    if (!Number.isSafeInteger(assigneeId)) throw new Error('请选择接手人。');
    recipient.close();
    if (!(await confirmTaskTransfer(task, label)) || state.user !== session) return false;
    try {
      const result = await post('/api/tasks/transfer', { taskId: task.id, assignee_id: assigneeId, expectedVersion: task.version });
      await applySavedTask(result.task);
    } catch (error) {
      if (error.status === 403 || error.status === 409) await refresh();
      if (error.status === 409) await loadChoices().catch(() => {});
      throw error;
    }
    toast('负责人已转交。');
    if (returnToDetail && state.user) {
      taskDetail(task.id);
      return false;
    }
  }, { submit: '确认转交', onCancel: returnToDetail ? () => taskDetail(task.id) : null });
  recipient = bindChoice(form.querySelector('[data-choice=assignee_id]'), { value: null, label: '' }, { clearable: false, closeOnBlur: false });
  loadChoices = prepareFormChoices(form, ({ people }) => recipient.setOptions(peopleChoices(people)
    .filter(person => !same(person.id, task.assignee_id)).map(({ id, label, search }) => ({ value: id, label, search }))));
}

function confirmTaskTransfer(task, recipient) {
  $('#task-transfer-summary').innerHTML = copyableCode(task.code, '任务');
  $('#task-transfer-recipient').textContent = recipient;
  taskTransferDialog.returnValue = 'cancel';
  return new Promise(resolve => {
    taskTransferDialog.addEventListener('close', () => resolve(taskTransferDialog.returnValue === 'transfer'), { once: true });
    taskTransferDialog.showModal();
  });
}

let startDialogContext = null;
const planDueHint = '填写计划投入工时后计算';

function selectedStart() {
  const input = $('#schedule-date');
  return input.disabled ? null : input.value ? input.value + ':00+08:00' : '';
}

function adjustScheduleForm(task, changePriority) {
  const fields = changePriority
    ? selectField('优先级', 'priority', PRIORITY, task.pri)
    : '<label>计划开始时间（北京时间）<input type="datetime-local" name="new_start" required></label><p data-due-preview class="muted"></p>';
  const form = modalForm(changePriority ? '调整优先级' : '调整排期', task.code,
    fields + area('调整原因（必填）', 'reason', '', true), async values => {
      const patch = changePriority ? { priority: values.priority } : { plannedStart: values.new_start + ':00+08:00' };
      const result = await post('/api/tasks/reschedule', {
        taskId: task.id, expectedVersion: task.version, reason: values.reason, ...patch
      });
      await applySavedTask(result.task);
      toast('已更新任务安排。');
    });
  if (!changePriority) {
    const input = form.elements.new_start;
    const preview = () => {
      const due = input.value && plannedCompletion(input.value + ':00+08:00', task.planned_hours);
      form.querySelector('[data-due-preview]').textContent = '原交期 ' + formatPlanningTime(task.planned_due_at)
        + ' · 工时不变 ' + withHours(task.planned_hours) + (due ? ' · 新交期 ' + formatPlanningTime(due) : '');
    };
    input.addEventListener('input', preview);
    preview();
  }
}

$('#schedule-mode').addEventListener('change', event => {
  const later = event.target.value === 'later';
  const input = $('#schedule-date');
  input.disabled = $('#schedule-date-field').hidden = !later;
  input.required = later;
  input.setCustomValidity('');
  taskStartDialog.querySelector('[value=start]').textContent = later ? '确认排期' : '确定开始';
  $('#task-start-note').textContent = later
    ? '确认后通知派发人。到时请手动开始，晚开工不会顺延交期。'
    : '确认后立即开始任务，系统按计划投入工时计算交期。';
  updateStartDialogDuePreview();
});
$('#schedule-date').addEventListener('input', event => {
  event.target.setCustomValidity('');
  updateStartDialogDuePreview();
});

function estimatedTaskStart() {
  const { previewAt, openedAt } = startDialogContext;
  return new Date(previewAt + performance.now() - openedAt).toISOString();
}

function updateStartDialogDuePreview() {
  const input = taskStartDialog.querySelector('[name=plan_hours]');
  const dueDisplay = $('#task-start-due');
  if (!startDialogContext) return;
  const estimatedStart = selectedStart() ?? estimatedTaskStart();
  const hours = workDurationHours(input);
  $('#task-start-time').textContent = formatPlanningTime(estimatedStart);
  if (startDialogContext.earlyStart) {
    dueDisplay.textContent = Number.isFinite(hours) && hours > 0 ? `前置完成后 +${hours}h` : '前置完成后按工时起算';
    return;
  }
  const due = startDialogContext.fixedDue ?? plannedCompletion(estimatedStart, hours);
  dueDisplay.textContent = formatPlanningTime(due) || planDueHint;
}

function confirmTaskStart(plan, task, draftHours) {
  const input = taskStartDialog.querySelector('[name=plan_hours]');
  const unit = taskStartDialog.querySelector('[data-work-duration-unit]');
  const hoursField = $('#task-start-hours-field');
  const lockedBox = $('#task-start-locked-hours');
  const lockedValue = $('#task-start-locked-value');
  const lockNote = $('#task-start-lock-note');
  const current = plan.task ?? task;
  const earlyStart = blocked(current);
  const priority = normalizeTaskPriority(current?.pri ?? task.pri) || '中';
  const scheduled = current.status === '已规划';
  const lockedHours = scheduled ? current.planned_hours : current.estimated_hours ?? null;
  const allowSchedule = priority === '低' && current.status === '待规划';
  $('#schedule-mode-field').hidden = !allowSchedule;
  $('#schedule-mode').value = 'now';
  $('#schedule-date').value = '';
  $('#schedule-date').disabled = true;
  $('#schedule-date-field').hidden = true;
  taskStartDialog.querySelector('[value=start]').textContent = '确定开始';
  const dispatcherName = current?.dispatched_by_name || task.dispatched_by_name || '派发人';
  startDialogContext = { previewAt: Date.parse(plan.startedAt), openedAt: performance.now(), earlyStart, fixedDue: scheduled ? current.planned_due_at : null };
  $('#task-start-title').textContent = earlyStart ? '提前开始任务' : '开始任务';
  $('#task-start-note').textContent = earlyStart
    ? '前置任务尚未完成。提前开始后响应用时为 0，任务工时从现在起算；计划完成时间与逾期将在前置任务全部完成后按计划投入工时起算。'
    : '确认后，系统按计划投入工时计算完成时间。请在计划完成时间前完成任务，超时将计入逾期。';
  if (allowSchedule) $('#task-start-title').textContent = '接收并规划';
  if (scheduled) $('#task-start-note').textContent = '计划开始时间为 ' + formatPlanningTime(current.planned_start_at) + '。确认后记录实际开工时间，计划完成时间不变。';
  $('#task-start-priority').innerHTML = priorityBadge(priority);
  unit.value = unit.dataset.previousUnit = 'hours';
  applyWorkDurationUnit(input, 'hours');
  convertedWorkHours.delete(input);
  unit.dispatchEvent(new Event('change'));
  if (lockedHours != null) {
    input.value = String(lockedHours);
    input.readOnly = true;
    if (hoursField) hoursField.hidden = true;
    if (lockedBox) lockedBox.hidden = false;
    if (lockedValue) lockedValue.textContent = withHours(lockedHours);
    if (lockNote) {
      lockNote.textContent = scheduled ? '工时与交期沿用已确认的排期。' : `该计划投入工时已由「${dispatcherName}」设定并锁定，如需调整请联系派发人修改。`;
      lockNote.hidden = false;
    }
  } else {
    input.value = draftHours ?? task.planned_hours ?? '';
    input.readOnly = false;
    if (hoursField) hoursField.hidden = false;
    if (lockedBox) lockedBox.hidden = true;
    if (lockNote) {
      lockNote.textContent = '';
      lockNote.hidden = true;
    }
  }
  input.setCustomValidity('');
  updateStartDialogDuePreview();
  taskStartDialog.returnValue = 'cancel';
  return new Promise(resolve => {
    taskStartDialog.addEventListener('close', () => {
      const hours = workDurationHours(input);
      startDialogContext = null;
      resolve(taskStartDialog.returnValue === 'start' ? { plannedHours: hours, plannedStart: selectedStart() } : null);
    }, { once: true });
    taskStartDialog.showModal();
  });
}

function bindPlanHours(input, preview) {
  const unit = input.closest('[data-work-duration]').querySelector('[data-work-duration-unit]');
  unit.title = `1 天 = ${WORKDAY_HOURS} 小时`;
  const buttons = input.parentElement.querySelectorAll('[data-plan-step]');
  function adjust(delta) {
    const current = input.valueAsNumber;
    if (!Number.isFinite(current) && delta < 0) return;
    const days = unit.value === 'days';
    const min = days ? 0.01 / WORKDAY_HOURS : 0.01;
    const next = (Number.isFinite(current) ? current : 0) + delta;
    input.value = String(Number(Math.max(min, next).toFixed(days ? 6 : 2)));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.addEventListener('input', preview);
  input.addEventListener('change', preview);
  input.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    adjust(event.key === 'ArrowUp' ? 1 : -1);
  });
  unit.addEventListener('change', () => {
    for (const button of buttons) {
      const verb = Number(button.dataset.planStep) > 0 ? '增加' : '减少';
      button.setAttribute('aria-label', verb + ' 1 ' + (unit.value === 'days' ? '天' : '小时'));
    }
  });
  for (const button of buttons) {
    button.addEventListener('click', () => adjust(Number(button.dataset.planStep)));
  }
}

function dispatchDemandForm(demand) {
  const isProjectDemand = isProjectDemandRow(demand);
  const lockedTaskKind = isMemberProjectDemandRow(demand) ? 'P' : null;
  const defaultDescription = demand.dispatch_description ?? demand.descr ?? '';
  const defaultKind = isProjectDemand ? 'P' : '';
  const lockedDeviceType = isProjectDemand && demand.project_device_type ? demand.project_device_type : null;
  const defaultEstimatedHours = isProjectDemand && demand.planned_hours > 0
    ? String(Number(Number(demand.planned_hours).toFixed(2))) : '';
  const priority = DEFAULT_TASK_PRIORITY;
  const dispatchKey = crypto.randomUUID();
  const kindField = lockedTaskKind ? field('任务类型', 'task_kind', TASK_KINDS[lockedTaskKind], 'readonly')
    : `<label>任务类型（必填）<select name="task_kind" required>
    <option value=""${defaultKind ? '' : ' selected'} disabled>请选择任务类型</option>
    ${Object.entries(TASK_KINDS).map(([value, label]) => option(value, defaultKind, label)).join('')}</select></label>`;
  const priorityField = `<label>优先级（必填）<select name="pri" required>${PRIORITY.map(item => {
    const hours = PRIORITY_RESPONSE_HOURS[item];
    return option(item, priority, hours == null ? `${item}（2 个工作日内排期）` : `${item}（${hours} 个工作小时内响应）`);
  }).join('')}</select></label>`;
  const defaultDeviceType = demand.project_device_type ?? null;
  const deviceTypeField = lockedDeviceType
    ? `<label>设备类型<input type="text" value="${text(lockedDeviceType)}" readonly disabled></label>`
    : taskOptionField('device_type', true);
  const templateField = `<label>套用任务模板（选填）<select name="template_id"><option value="">不使用模板（手动派发）</option></select></label>`;
  const fields = `<div class="form-grid">${templateField}${kindField}${priorityField}${deviceTypeField}</div>
    <p class="muted text-small" style="margin:-4px 0 0;">多人任务共用此优先级与响应时限，设置优先级时请考虑到后面人员的响应时间。预计工时选填，留空由负责人开始任务时自行填写，填写后将锁定。</p>
    <div class="dispatch-tasks" data-dispatch-items></div>
    <div><button type="button" class="button" data-dispatch-add>＋ 添加负责人</button></div>` +
    choiceStatus;
  let loadChoices;
  let ownerOptions = [];
  let loadedTemplates = [];
  let defaultOwnerApplied = false;
  let rowUid = 0;
  const rowsState = [];

  const form = modalForm('派发任务', recordCodeText(demand.code, '需求'), fields, async values => {
    const formUser = state.user;
    const selectedDeviceType = lockedDeviceType ?? taskOptions.value('device_type');
    const selectedKind = lockedTaskKind ?? values.task_kind;
    if (!Object.hasOwn(TASK_KINDS, selectedKind)) throw new Error('请选择有效的任务类型。');
    if (!selectedDeviceType) throw new Error('请填写设备类型。');
    if (!rowsState.length) throw new Error('请至少添加一位负责人。');
    const items = rowsState.map((entry, index) => {
      const label = rowsState.length > 1 ? `任务 ${workflowLetters[index] ?? index + 1}` : '任务';
      const assigneeId = entry.owner.value();
      if (!Number.isSafeInteger(assigneeId) || assigneeId < 1) {
        throw new Error(`请为${label}选择负责人。`);
      }
      const estimatedHours = workDurationHours(entry.hoursInput);
      if (estimatedHours !== null) {
        if (!Number.isFinite(estimatedHours) || estimatedHours < 0.01 || estimatedHours > 9999 ||
            estimatedHours !== Number(estimatedHours.toFixed(2))) {
          throw new Error(`${label}的预计工时无效，最小 0.01 小时，最大 9999 小时，最多两位小数。`);
        }
      }
      const desc = optional(entry.descInput.value);
      if (!desc) throw new Error(`请填写${label}的任务描述。`);
      return { title: entry.title || null, assignee_id: assigneeId, estimated_hours: estimatedHours, desc };
    });
    const templateId = values.template_id ? Number(values.template_id) : null;
    if (state.user !== formUser || !dialog.open || !dialog.contains(form)) return false;
    try {
      if (items.length === 1 && !templateId) {
        const [first] = items;
        const patch = {
          device_type: selectedDeviceType,
          pri: values.pri,
          task_kind: selectedKind,
          assignee_id: first.assignee_id
        };
        if (first.desc !== optional(defaultDescription)) patch.desc = first.desc;
        const result = await post('/api/demands/dispatch', {
          demandId: demand.id, dispatchKey, files: [], task: patch, estimatedHours: first.estimated_hours
        });
        updateRow('tasks', normalizeTask(result.task));
        updateRow('demands', result.demand);
      } else {
        const result = await post('/api/demands/dispatch', {
          demandId: demand.id,
          dispatchKey,
          files: [],
          batch: {
            task_kind: selectedKind,
            pri: values.pri,
            device_type: selectedDeviceType,
            template_id: templateId,
            items
          }
        });
        for (const task of result.tasks ?? []) updateRow('tasks', normalizeTask(task));
        if (result.demand) updateRow('demands', result.demand);
      }
    } catch (error) {
      if (error.status === 409 && loadChoices) await loadChoices().catch(() => {});
      if (error.status === 409 && state.user) await refresh();
      throw error;
    }
    toast('任务已派发。');
  }, { submit: '派发任务' });

  const taskOptions = lockedDeviceType ? null : bindTaskOptions(form, { device_type: defaultDeviceType }, ['device_type']);
  const itemsHost = form.querySelector('[data-dispatch-items]');
  const templateSelect = form.elements.template_id;
  const kindSelect = form.elements.task_kind;
  const addBtn = form.querySelector('[data-dispatch-add]');

  function refreshRowHeaders() {
    const multi = rowsState.length > 1;
    const atLimit = rowsState.length >= 26;
    rowsState.forEach((entry, index) => {
      const letter = workflowLetters[index] ?? String(index + 1);
      const base = multi || entry.title ? `任务 ${letter}` : '任务分配';
      entry.titleEl.textContent = entry.title ? `${base}：${entry.title}` : base;
      entry.removeBtn.hidden = !multi;
      entry.copyBtn.disabled = atLimit;
    });
    if (addBtn) addBtn.disabled = atLimit;
  }

  function addDispatchRow({ title = '', assigneeId = null, estimatedHours = '', desc = '' } = {}, insertAfter = null) {
    if (rowsState.length >= 26) { toast('一次最多派发 26 条任务。'); return; }
    const key = 'dispatch_owner_' + (++rowUid);
    const card = document.createElement('div');
    card.className = 'dispatch-task-card';
    card.dataset.dispatchItem = key;
    card.innerHTML = `<div class="dispatch-task-head">
      <span data-dispatch-title>任务分配</span>
      <div class="row-actions">
        <button type="button" class="link text-small" data-dispatch-copy>复制</button>
        <button type="button" class="link danger text-small" data-dispatch-remove hidden>移除</button>
      </div>
    </div>
    <div class="form-grid">
      ${choiceField('负责人', key, { required: true })}
      ${workDurationField('预计工时（选填）', key + '_hours', estimatedHours, {
        max: 9999, placeholder: '留空由负责人开始任务时填写', attributes: 'data-dispatch-hours'
      })}
    </div>
    <label>任务描述（必填）<textarea data-dispatch-desc rows="2" maxlength="10000" placeholder="写清楚这位负责人要交付什么">${text(desc ?? '')}</textarea></label>`;
    if (insertAfter) insertAfter.card.after(card);
    else itemsHost.appendChild(card);
    const matched = assigneeId != null ? ownerOptions.find(opt => same(opt.value, assigneeId)) : null;
    const owner = bindChoice(card.querySelector(`[data-choice="${key}"]`), {
      value: matched ? matched.value : null,
      label: matched ? matched.label : ''
    }, { clearable: false });
    owner.setOptions(ownerOptions);
    const entry = {
      card,
      title: title || '',
      owner,
      pendingAssigneeId: matched ? null : assigneeId,
      hoursInput: card.querySelector('[data-dispatch-hours]'),
      descInput: card.querySelector('[data-dispatch-desc]'),
      titleEl: card.querySelector('[data-dispatch-title]'),
      copyBtn: card.querySelector('[data-dispatch-copy]'),
      removeBtn: card.querySelector('[data-dispatch-remove]')
    };
    entry.copyBtn.addEventListener('click', () => {
      const copied = addDispatchRow({
        title: entry.title,
        assigneeId: null,
        estimatedHours: workDurationHours(entry.hoursInput),
        desc: entry.descInput.value
      }, entry);
      copied?.card.querySelector('input[role="combobox"]')?.focus();
    });
    entry.removeBtn.addEventListener('click', () => {
      if (rowsState.length <= 1) return;
      const idx = rowsState.indexOf(entry);
      if (idx !== -1) rowsState.splice(idx, 1);
      card.remove();
      refreshRowHeaders();
    });
    if (insertAfter) {
      const idx = rowsState.indexOf(insertAfter);
      rowsState.splice(idx === -1 ? rowsState.length : idx + 1, 0, entry);
    } else {
      rowsState.push(entry);
    }
    refreshRowHeaders();
    return entry;
  }

  function replaceRows(list) {
    rowsState.length = 0;
    itemsHost.replaceChildren();
    for (const item of list) addDispatchRow(item);
  }

  addDispatchRow({ assigneeId: demand.suggested_assignee_id ?? null, estimatedHours: defaultEstimatedHours, desc: defaultDescription });
  addBtn?.addEventListener('click', () => {
    const entry = addDispatchRow();
    entry?.card.querySelector('input[role="combobox"]')?.focus();
  });

  let manualPriority = priority;
  form.elements.pri.addEventListener('change', () => { manualPriority = form.elements.pri.value; });
  templateSelect?.addEventListener('change', () => {
    const selectedId = templateSelect.value;
    form.elements.pri.value = manualPriority;
    if (!selectedId) return;
    const tpl = loadedTemplates.find(row => String(row.id) === selectedId);
    if (!tpl) return;
    if (!lockedTaskKind) {
      kindSelect.value = 'W';
      kindSelect.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (tpl.default_pri && form.elements.pri) form.elements.pri.value = tpl.default_pri;
    replaceRows(tpl.nodes.map(node => ({
      title: node.title ?? '',
      assigneeId: node.assignee_id ?? null,
      estimatedHours: node.estimated_hours ?? '',
      desc: node.desc ?? ''
    })));
  });

  loadChoices = prepareFormChoices(form, ({ people, options }) => {
    taskOptions?.setOptions(options);
    ownerOptions = peopleChoices(people).map(({ id, label, search }) => ({ value: id, label, search }));
    for (const entry of rowsState) {
      entry.owner.setOptions(ownerOptions);
      if (entry.pendingAssigneeId != null) {
        const match = ownerOptions.find(opt => same(opt.value, entry.pendingAssigneeId));
        if (match) entry.owner.setValue(match.value);
        entry.pendingAssigneeId = null;
      }
    }
    if (isProjectDemand && !defaultOwnerApplied && rowsState.length === 1 && rowsState[0].owner.value() === null && demand.project_npi_manager_id != null) {
      defaultOwnerApplied = true;
      const match = ownerOptions.find(opt => same(opt.value, demand.project_npi_manager_id));
      if (match) rowsState[0].owner.setValue(match.value);
    }
  });

  void request('/api/workflows').then(list => {
    if (!dialog.open || !dialog.contains(form)) return;
    loadedTemplates = (list.workflows ?? []).filter(row => row.enabled !== false);
    if (!templateSelect) return;
    templateSelect.innerHTML = option('', '', '不使用模板（手动派发）') +
      loadedTemplates.map(row => option(String(row.id), '', `${row.name}（${row.node_count} 个任务）`)).join('');
  }).catch(() => {});
}

function taskForm(demand) {
  if (demand) return dispatchDemandForm(demand);
  const priority = DEFAULT_TASK_PRIORITY;
  const ownerField = choiceField('负责人', 'assignee_id', { required: false });
  const identityFields = `<div class="form-grid">${choiceField('项目', 'proj', { allowCustom: true })}${ownerField}</div>`;
  const kindField = `<label>任务类型（必填）<select name="task_kind" required>
    <option value="" selected disabled>请选择任务类型</option>
    ${Object.entries(TASK_KINDS).map(([value, label]) => option(value, '', label)).join('')}</select></label>`;
  const priorityField = selectField('优先级', 'pri', PRIORITY, priority);
  const deviceTypeField = taskOptionField('device_type', false);
  const fields = identityFields +
    `<div class="form-grid">${kindField}${priorityField}${deviceTypeField}</div>` +
    area('任务描述（必填）', 'desc', '', true) +
    choiceStatus;
  let project, owner, loadChoices;
  const form = modalForm('新建任务', '', fields, async values => {
    const selectedDeviceType = taskOptions.value('device_type');
    const patch = selectedDeviceType ? { device_type: selectedDeviceType } : {};
    const proj = project.value();
    if (proj !== null) patch.proj = proj;
    const desc = optional(values.desc);
    if (!desc) throw new Error('请填写任务描述。');
    patch.desc = desc;
    patch.pri = values.pri;
    if (!Object.hasOwn(TASK_KINDS, values.task_kind)) throw new Error('请选择有效的任务类型。');
    patch.task_kind = values.task_kind;
    const assignee = owner.value();
    if (!Number.isSafeInteger(assignee)) throw new Error('请选择负责人。');
    patch.assignee_id = assignee;
    try {
      await applySavedTask(await saveRow('tasks', patch));
    } catch (error) {
      if (error.status === 409 && loadChoices) await loadChoices().catch(() => {});
      throw error;
    }
    toast('任务已创建。');
  }, { submit: '保存' });
  const taskOptions = bindTaskOptions(form, { device_type: null }, ['device_type']);
  project = bindChoice(form.querySelector('[data-choice=proj]'), { value: null, label: '' }, { allowCustom: true });
  owner = bindChoice(form.querySelector('[data-choice=assignee_id]'), { value: state.user.id, label: myName() }, { clearable: false });
  loadChoices = prepareFormChoices(form, ({ people, options }) => {
    project?.setOptions(catalogChoiceEntries(options.proj));
    taskOptions?.setOptions(options);
    const choices = peopleChoices(people);
    owner.setOptions(choices.map(({ id, label, search }) => ({ value: id, label, search })));
  });
}

/* === Legacy separate workflow dispatch modal (commented out, replaced by unified dispatchDemandForm) ===
async function workflowDispatchForm(demand) { ... }
=== End legacy workflow dispatch modal === */

function inlineChoiceControl(label, key, { allowCustom = true } = {}) {
  const list = `<ul id="choices-${key}" class="choice-list" role="listbox" aria-label="${label}" hidden></ul>`;
  return `<div class="choice-field choice-field-inline" data-choice="${key}">
    <div class="choice-control">
      <input id="choice-${key}" role="combobox" aria-label="${label}" aria-autocomplete="list" aria-expanded="false" aria-controls="choices-${key}"
        autocomplete="off" ${allowCustom ? `maxlength="100" placeholder="请选择或输入${label}"` : 'placeholder="请选择或输入关键词"'} disabled>
      <span aria-hidden="true" class="choice-arrow"></span>
      ${list}
    </div>
  </div>`;
}

function choiceField(label, key, { allowCustom = false, inlineList = false, required = false } = {}) {
  const list = `<ul id="choices-${key}" class="choice-list${inlineList ? ' choice-list-inline' : ''}" role="listbox" aria-label="${label}" hidden></ul>`;
  return `<div class="choice-field" data-choice="${key}">
    <label for="choice-${key}">${label}${required ? '（必填）' : ''}</label>
    <div class="choice-control">
      <input id="choice-${key}" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="choices-${key}"
        autocomplete="off" ${required ? 'required ' : ''}${allowCustom ? `maxlength="100" placeholder="请选择或直接输入${label}"` : 'placeholder="请选择或输入关键词"'} disabled>
      <span aria-hidden="true" class="choice-arrow"></span>
      ${inlineList ? '' : list}
    </div>${inlineList ? list : ''}
  </div>`;
}

function bindChoice(field, initial, { clearable = true, allowCustom = false, closeOnBlur = true, onChange } = {}) {
  const input = field.querySelector('input');
  const list = field.querySelector('ul');
  let options = [];
  let selected = initial;
  let query = null;
  let results = [];
  let active = -1;

  function restore() {
    if (selected.value === null) {
      input.value = '';
      return;
    }
    const current = options.find(option => option.value === selected.value);
    const suffix = allowCustom ? '' : selected.value === initial.value ? '（原有值）' : '（不可选）';
    input.value = current?.label ?? (selected.label ? selected.label + suffix : '');
  }
  function highlight(index) {
    list.children[active]?.classList.remove('active');
    active = index;
    const entry = list.children[active];
    if (entry) {
      entry.classList.add('active');
      input.setAttribute('aria-activedescendant', entry.id);
      entry.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }
  function show() {
    const typed = optional(query);
    results = options.filter(option => hasText(typed ?? '', option.label, option.search));
    if (allowCustom && typed && !results.some(option => option.value === typed)) results.push({ value: typed, label: typed, custom: true });
    if (clearable && !typed && selected.value !== null) results.push({ value: null, label: '清空选择' });
    list.innerHTML = results.map(({ value, label, custom }, index) =>
      `<li role="option" id="${list.id}-${index}" data-index="${index}" aria-selected="${value === selected.value}">${text(custom ? '使用「' + label + '」' : label)}</li>`).join('') ||
      `<li role="option" aria-disabled="true" class="muted">${typed ? '没有匹配的选项' : '暂无可选项'}</li>`;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    list.scrollTop = 0;
    highlight(-1);
  }
  function close() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    query = null;
    restore();
  }
  function choose(index) {
    const prev = selected.value;
    selected = results[index];
    close();
    input.select();
    if (selected.value !== prev) onChange?.(selected.value);
  }

  input.addEventListener('focus', () => { show(); input.select(); });
  input.addEventListener('click', () => {
    if (list.hidden) show();
    if (!query) input.select();
  });
  input.addEventListener('input', () => {
    query = input.value;
    show();
    if (query.trim() && results.length) {
      const exact = allowCustom ? results.findIndex(option => option.value === optional(query)) : -1;
      highlight(Math.max(0, exact));
    }
  });
  input.addEventListener('blur', () => {
    if (!closeOnBlur) return;
    const prev = selected.value;
    if (allowCustom && query !== null) {
      const value = optional(query);
      selected = { value, label: value };
    }
    close();
    if (selected.value !== prev) onChange?.(selected.value);
  });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (list.hidden) show();
      if (results.length) {
        const next = event.key === 'ArrowDown' ? active + 1 : (active === -1 ? results.length - 1 : active - 1);
        highlight(Math.max(0, Math.min(results.length - 1, next)));
      }
    } else if (!list.hidden && event.key === 'Enter') {
      event.preventDefault();
      if (active >= 0) choose(active);
    } else if (!list.hidden && event.key === 'Escape') {
      event.preventDefault();
      close();
      input.select();
    }
  });
  list.addEventListener('mousedown', event => {
    if (closeOnBlur || event.target.closest('[data-index]')) event.preventDefault();
  });
  list.addEventListener('click', event => {
    const entry = event.target.closest('[data-index]');
    if (entry) choose(Number(entry.dataset.index));
  });

  return {
    value: () => allowCustom && query !== null ? optional(query) : selected.value,
    selection: () => selected,
    close,
    setValue(value) {
      selected = { value: value ?? null, label: value ?? null };
      query = null;
      restore();
    },
    setOptions(next) {
      options = next;
      input.disabled = false;
      if (list.hidden) restore();
      else show();
    }
  };
}

function catalogOptionNames(values, kind) {
  const names = [...new Set(values.filter(Boolean))];
  if (kind === 'project_stage') return names;
  names.sort(sortZh);
  if (kind !== 'device_type') return names;
  const first = ['PDA', 'POS'];
  return [...first.filter(name => names.includes(name)), ...names.filter(name => !first.includes(name))];
}

function catalogChoiceEntries(values, kind) {
  return catalogOptionNames(values, kind).map(value => ({ value, label: value }));
}

function taskOptionField(kind, required) {
  return choiceField(catalogLabels[kind], kind, { allowCustom: true, required });
}

function bindTaskOptions(form, task, kinds, { onChange } = {}) {
  const fields = kinds.map(kind => {
    const initial = task[kind] ?? null;
    const picker = bindChoice(form.querySelector(`[data-choice=${kind}]`), { value: initial, label: initial }, {
      allowCustom: true,
      onChange: value => onChange?.(kind, value)
    });
    return { kind, initial, picker };
  });
  return {
    changes() {
      const patch = {};
      for (const { kind, initial, picker } of fields) {
        const value = picker.value();
        if (value !== initial) patch[kind] = value;
      }
      return patch;
    },
    value(kind) {
      return fields.find(field => field.kind === kind)?.picker.value() ?? null;
    },
    setValue(kind, value) {
      fields.find(field => field.kind === kind)?.picker.setValue(value);
    },
    setOptions(options) {
      for (const { kind, picker } of fields) picker.setOptions(catalogChoiceEntries(options[kind], kind));
    }
  };
}

function peopleChoices(people) {
  return people.map(({ id, name, emp_no }) => ({ id, label: `${name} · ${emp_no}`, search: pinyinSearchText(name) }))
    .sort((a, b) => sortZh(a.label, b.label));
}

const choiceStatus = '<div data-choice-retry hidden><button type="button" class="link">重新加载可选项</button></div>';

function prepareFormChoices(form, applyChoices, url = '/api/demand-options') {
  const submitButtons = form.querySelectorAll('[type=submit]');
  const retry = form.querySelector('[data-choice-retry]');
  const message = form.querySelector('.form-error');
  async function loadChoices() {
    const result = await request(url);
    if (form.isConnected && dialog.open) applyChoices(result);
  }
  async function prepareChoices() {
    submitButtons.forEach(button => { button.disabled = true; });
    retry.hidden = true;
    formError(message, '');
    try {
      await loadChoices();
      submitButtons.forEach(button => { button.disabled = false; });
    } catch (error) {
      formError(message, error.message);
      retry.hidden = false;
    }
  }
  retry.querySelector('button').addEventListener('click', prepareChoices);
  void prepareChoices();
  return loadChoices;
}

function confirmDeleteDemand(row, onCancel) {
  if (!row.can_delete) return;
  confirmDelete('删除需求', recordCodeText(row.code, '需求', '确定删除「', '」？'), async () => {
    await removeRow('demands', row, '需求已删除。');
    if (state.user) void refresh();
  }, onCancel ? { onCancel } : {});
}

function projectApplicationDetail(id) {
  const app = state.projectApplications.find(item => same(item.id, id));
  if (!app) { toast('未找到这条项目申请。'); return; }
  showProjectApplication(app);
}

function showProjectApplication(app, { readOnly = false } = {}) {
  const isPending = app.status === 'pending';
  const isAdvance = app.kind === 'advance';
  const isPush = app.kind === 'push_requirement';
  const info = details([
    ['申请类型', isAdvance ? '推进阶段' : isPush ? '推送需求' : '新建项目'],
    ['项目名称', app.name],
    ...(isAdvance ? [['推进阶段', `${app.from_stage || '—'} → ${app.to_stage || '—'}`]] : []),
    ...(isPush ? [['所属阶段', app.stage || '—'], ['需求编号', copyableCode(app.requirement_code, '需求'), true]] : []),
    ['项目类型', app.project_type],
    ['设备类型', app.device_type],
    ['项目经理', app.project_manager],
    ['NPI', app.npi_manager],
    ['申请人', app.applicant_name],
    ['提交时间', attachmentUploadTime(app.created_at)],
    ...(!readOnly ? [['审核状态', approvalStatusBadge(app.status), true]] : []),
    ...(app.reviewed_by_name ? [['审核人', app.reviewed_by_name]] : []),
    ...(app.reviewed_at ? [['审核时间', attachmentUploadTime(app.reviewed_at)]] : [])
  ]);
  const summaryBlock = isPush && app.requirement_summary
    ? `<div class="details-list"><div class="detail-item"><strong>阶段需求内容</strong><p class="muted">${shown(app.requirement_summary)}</p></div></div>` : '';
  const rejectBlock = app.status === 'rejected' && app.reject_reason
    ? `<div class="details-list"><div class="detail-item"><strong>驳回原因</strong><p class="text-red">${shown(app.reject_reason)}</p></div></div>` : '';
  const customReqs = app.initiation_requirements ?? [];
  const customBlock = customReqs.length
    ? `<div class="details-list"><div class="detail-item"><strong>自定义立项需求（${customReqs.length} 项）</strong>${customReqs.map(req =>
        `<p class="muted text-small">${text((req.step_name ? req.step_name + ' · ' : '') + (req.description || req.deliverable || ''))}${req.planned_hours != null ? `（${req.planned_hours} 小时）` : ''}</p>`).join('')}</div></div>`
    : '';
  const fileNames = [
    ...Object.values(app.initiation_files ?? {}).flat(),
    ...customReqs.flatMap(req => req.files ?? [])
  ].map(file => file.name);
  const filesBlock = fileNames.length
    ? `<div class="details-list"><div class="detail-item"><strong>附带立项交付文件（${fileNames.length} 份）</strong><p class="muted text-small">${text(fileNames.join('、'))}</p></div></div>`
    : '';
  const progress = readOnly ? `<div class="details-list"><div class="detail-item"><strong>审核进度</strong>
    <p>已提交 <span aria-hidden="true">→</span> ${isPending ? approvalStatusBadge('pending')
      : `待审核 <span aria-hidden="true">→</span> ${approvalStatusBadge(app.status)}`}</p>
    ${isPending ? '<p class="muted text-small">等待有审核权限的人员处理。</p>' : ''}</div></div>` : '';
  const approvedProject = readOnly && app.status === 'approved' && app.created_project_id != null
    ? `<div class="dialog-actions">${action('查看项目', 'my-project-application-project', app.created_project_id, 'button primary')}</div>` : '';
  const footer = !readOnly && isPending && demandApprover()
    ? `<div class="dialog-actions"><button type="button" class="button danger" data-proj-app-action="reject">驳回</button><button type="button" class="button success" data-proj-app-action="approve">通过</button></div>`
    : approvedProject;
  modal(isAdvance ? '推进项目申请' : isPush ? '推送需求申请' : '项目创建申请', app.name,
    `<div class="stack">${progress}${info}${summaryBlock}${rejectBlock}${customBlock}${filesBlock}</div>${footer}`, false, '', true);
  dialog.querySelector('[data-proj-app-action="approve"]')?.addEventListener('click', () => approveProjectApplication(app.id, () => projectApplicationDetail(app.id)));
  dialog.querySelector('[data-proj-app-action="reject"]')?.addEventListener('click', () => rejectProjectApplication(app.id, () => projectApplicationDetail(app.id)));
}

function approveProjectApplication(id, onCancel) {
  const app = state.projectApplications.find(item => same(item.id, id));
  if (!demandApprover() || !app || app.status !== 'pending') return;
  const isAdvance = app.kind === 'advance';
  const isPush = app.kind === 'push_requirement';
  const promptText = isAdvance
    ? `确定审核通过「${app.applicant_name}」将项目「${app.name}」从「${app.from_stage}」推进至「${app.to_stage}」的申请？通过后将自动推进项目并派发新阶段任务。`
    : isPush
      ? recordCodeText(app.requirement_code, '需求',
        `确定审核通过「${app.applicant_name}」推送「${app.name} · ${app.stage}」阶段需求「`,
        '」的申请？通过后将自动生成需求并派发给 NPI。')
      : `确定审核通过「${app.applicant_name}」申请新建的${app.project_type}「${app.name}（${app.device_type}）」？通过后将自动创建项目并派发立项任务。`;
  modalForm(isAdvance ? '审核通过推进申请' : isPush ? '审核通过推送申请' : '审核通过项目申请', promptText, '', async () => {
    const result = await post('/api/admin/project-applications/review', { applicationId: app.id, decision: 'approve' });
    state.projectApplications = state.projectApplications.map(item => same(item.id, app.id) ? result.application : item);
    if (result.catalog) state.projectCatalog = result.catalog;
    updateSidebarBadges();
    render();
    void refresh();
    toast(isAdvance ? '推进申请已审核通过并派发新阶段任务。' : isPush ? '推送申请已审核通过并派发给 NPI。' : '项目申请已审核通过并创建项目。');
  }, { submit: '确认通过', submitClass: 'success', onCancel });
}

function rejectProjectApplication(id, onCancel) {
  const app = state.projectApplications.find(item => same(item.id, id));
  if (!demandApprover() || !app || app.status !== 'pending') return;
  const isAdvance = app.kind === 'advance';
  const isPush = app.kind === 'push_requirement';
  const promptText = isAdvance
    ? `确定驳回「${app.applicant_name}」将项目「${app.name}」推进至「${app.to_stage}」的申请？`
    : isPush
      ? recordCodeText(app.requirement_code, '需求',
        `确定驳回「${app.applicant_name}」推送「${app.name} · ${app.stage}」阶段需求「`, '」的申请？')
      : `确定驳回「${app.applicant_name}」申请新建的「${app.name}」？`;
  modalForm(isAdvance ? '驳回推进申请' : isPush ? '驳回推送申请' : '驳回项目申请', promptText,
    area('驳回原因（选填）', 'reason', '', false), async values => {
      const result = await post('/api/admin/project-applications/review', { applicationId: app.id, decision: 'reject', reason: optional(values.reason) });
      state.projectApplications = state.projectApplications.map(item => same(item.id, app.id) ? result.application : item);
      updateSidebarBadges();
      render();
      toast(isAdvance ? '推进申请已驳回。' : isPush ? '推送申请已驳回。' : '项目申请已驳回。');
    }, { danger: true, submit: '确认驳回', onCancel });
}

function taskExtensionDetail(id) {
  const app = state.taskExtensions.find(item => same(item.id, id));
  if (!app) { toast('未找到这条延期申请。'); return; }
  const isPending = app.status === 'pending';
  const frozen = isPending && extensionTaskFrozen(app);
  const statusDisplay = frozen
    ? `<span class="task-status-badges">${approvalStatusBadge(app.status)}<span class="tag danger task-exception-badge">任务异常冻结中</span></span>`
    : approvalStatusBadge(app.status);
  const info = details([
    ['任务编号', copyableCode(app.task_code, '任务'), true],
    ['项目', app.proj || '—'],
    ['当前负责人', app.owner_name || '—'],
    ['延长工时', `+${app.extend_hours}h`],
    ['计划投入工时变更', `${app.prev_planned_hours ?? 0}h → ${app.new_planned_hours ?? 0}h`],
    ['计划完成时间变更', `${app.prev_planned_due_at ? formatPlanningTime(app.prev_planned_due_at) : '—'} → ${app.new_planned_due_at ? formatPlanningTime(app.new_planned_due_at) : '—'}`],
    ['申请人', app.applicant_name || '—'],
    ['提交时间', attachmentUploadTime(app.created_at)],
    ['审核状态', statusDisplay, true],
    ...(app.reviewed_by_name ? [['审核人', app.reviewed_by_name]] : []),
    ...(app.reviewed_at ? [['审核时间', attachmentUploadTime(app.reviewed_at)]] : [])
  ]);
  const reasonBlock = `<div class="details-list"><div class="detail-item"><strong>延期原因</strong><p class="muted">${shown(app.reason)}</p></div></div>`;
  const rejectBlock = app.status === 'rejected' && app.reject_reason
    ? `<div class="details-list"><div class="detail-item"><strong>驳回原因</strong><p class="text-red">${shown(app.reject_reason)}</p></div></div>` : '';
  const freezeNote = frozen ? '<p class="text-red text-small" id="task-ext-freeze-note">请先结束任务异常，再通过延期申请。</p>' : '';
  const footer = isPending
    ? `<div class="dialog-actions"><button type="button" class="button danger" data-task-ext-action="reject">驳回</button><button type="button" class="button success" data-task-ext-action="approve"${frozen ? ' disabled aria-describedby="task-ext-freeze-note"' : ''}>通过</button></div>`
    : '';
  modal('任务延期申请', recordCodeText(app.task_code, '任务'), `<div class="stack">${info}${reasonBlock}${rejectBlock}${freezeNote}</div>${footer}`, false, '', true);
  dialog.querySelector('[data-task-ext-action="approve"]')?.addEventListener('click', () => approveTaskExtension(app.id, () => taskExtensionDetail(app.id)));
  dialog.querySelector('[data-task-ext-action="reject"]')?.addEventListener('click', () => rejectTaskExtension(app.id, () => taskExtensionDetail(app.id)));
}

function approveTaskExtension(id, onCancel) {
  const app = state.taskExtensions.find(item => same(item.id, id));
  if (!demandApprover() || !app || app.status !== 'pending') return;
  if (extensionTaskFrozen(app)) {
    toast('请先结束任务异常，再通过延期申请。');
    return;
  }
  const description = recordCodeText(app.task_code, '任务', `确定审核通过「${app.applicant_name}」对任务「`,
    `」的延期申请（+${app.extend_hours}h）？通过后将立即更新该任务的计划投入工时与计划完成时间。`);
  modalForm('审核通过延期申请', description, '', async () => {
    const result = await post('/api/admin/task-extensions/review', { applicationId: app.id, decision: 'approve' });
    state.taskExtensions = state.taskExtensions.map(item => same(item.id, app.id) ? result.application : item);
    if (result.task) updateRow('tasks', normalizeTask(result.task));
    updateSidebarBadges();
    render();
    toast('延期申请已审核通过。');
  }, { submit: '确认通过', submitClass: 'success', onCancel });
}

function rejectTaskExtension(id, onCancel) {
  const app = state.taskExtensions.find(item => same(item.id, id));
  if (!demandApprover() || !app || app.status !== 'pending') return;
  const description = recordCodeText(app.task_code, '任务',
    `确定驳回「${app.applicant_name}」对任务「`, `」的延期申请（+${app.extend_hours}h）？`);
  modalForm('驳回延期申请', description,
    area('驳回原因（选填）', 'reason', '', false), async values => {
      const result = await post('/api/admin/task-extensions/review', { applicationId: app.id, decision: 'reject', reason: optional(values.reason) });
      state.taskExtensions = state.taskExtensions.map(item => same(item.id, app.id) ? result.application : item);
      if (result.task) updateRow('tasks', normalizeTask(result.task));
      updateSidebarBadges();
      render();
      toast('延期申请已驳回。');
    }, { danger: true, submit: '确认驳回', onCancel });
}

async function markMessageRead(id) {
  const msg = state.messages.find(item => same(item.id, id));
  if (!msg || msg.read_at) return;
  const result = await post('/api/messages/read', { id: msg.id });
  msg.read_at = new Date().toISOString();
  state.unreadMessages = Number(result.unreadCount) || 0;
  updateSidebarBadges();
  if (state.page === 'messages') render();
}

async function markAllMessagesRead() {
  if (!state.unreadMessages) return;
  const result = await post('/api/messages/read', { all: true });
  const nowIso = new Date().toISOString();
  for (const msg of state.messages) if (!msg.read_at) msg.read_at = nowIso;
  state.unreadMessages = Number(result.unreadCount) || 0;
  updateSidebarBadges();
  if (state.page === 'messages') render();
  toast('已全部标为已读。');
}

async function openMessageTarget(id) {
  const msg = state.messages.find(item => same(item.id, id));
  if (!msg) return;
  void markMessageRead(msg.id);
  if (msg.target_type === 'task' && msg.target_id != null) {
    await openLinkedTask(msg.target_id);
  } else if (msg.target_type === 'demand' && msg.target_id != null) {
    await openLinkedDemand(msg.target_id);
  } else if (msg.target_type === 'project' && msg.target_id != null) {
    history.pushState({ fromProjectList: true }, '', '/?project=' + encodeURIComponent(String(msg.target_id)));
    navigate('projectDetail');
  } else if (msg.target_type === 'project_application' && demandApprover()) {
    state.approvalTab = 'projects';
    navigate('demandApprovals');
    if (msg.target_id != null) {
      await openLinkedApproval('projectApplications', msg.target_id);
    }
  } else if (msg.target_type === 'task_extension' && demandApprover()) {
    state.approvalTab = 'extensions';
    navigate('demandApprovals');
    if (msg.target_id != null) {
      await openLinkedApproval('taskExtensions', msg.target_id);
    }
  }
}

function approveDemand(id, onCancel) {
  const demand = getRow('demands', id);
  if (!demandApprover() || demand.approval_status !== 'pending') return;
  const description = recordCodeText(demand.code, '需求', '确定审核通过需求「',
    `」？通过后将由「${demand.dispatcher_name || demand.owner_name || '申请人'}」进行派发。`);
  modalForm('审核通过', description, '', async () => {
    const result = await post('/api/admin/demands/review', { demandId: demand.id, decision: 'approve' });
    updateRow('demands', result.demand);
    toast('需求已审核通过。');
  }, { submit: '确认通过', submitClass: 'success', onCancel });
}

function approveFilteredDemands() {
  if (!demandApprover()) return;
  const demandIds = pendingDemandApprovals().map(row => row.id);
  if (!demandIds.length) return;
  const session = state.user;
  modalForm('一键审核',
    `确认通过当前筛选结果中的 ${demandIds.length} 条待审核需求（含其他页）？通过后由对应派发人派发。`,
    '', async () => {
      const { approvedCount, skippedCount } = await post('/api/admin/demands/approve-batch', { demandIds });
      if (state.user !== session) return false;
      for (const id of demandIds) demandDetailsCache.delete(String(id));
      toast(`已通过 ${approvedCount} 条需求${skippedCount ? `，已跳过 ${skippedCount} 条状态已变化或已移除的需求` : ''}。`);
    }, { submit: '确认全部通过', submitClass: 'success' });
}

function rejectDemand(id, onCancel) {
  const demand = getRow('demands', id);
  if (!demandApprover() || demand.approval_status !== 'pending') return;
  const requiresReason = isMemberDemandRow(demand);
  modalForm('驳回需求申请', recordCodeText(demand.code, '需求', '确定驳回需求「', '」？'),
    area(requiresReason ? '驳回原因（必填）' : '驳回原因（选填）', 'reason', '', requiresReason), async values => {
      const result = await post('/api/admin/demands/review', { demandId: demand.id, decision: 'reject', reason: optional(values.reason) });
      updateRow('demands', result.demand);
      toast('需求申请已驳回。');
    }, { danger: true, submit: '确认驳回', onCancel });
}

function demandDetail(id, returnTask = null) {
  const demand = getRow('demands', id);
  const tasks = demand.linked_tasks || [];
  const task = tasks[0];
  const canManageFiles = Boolean(demand.can_manage_files) && demand.approval_status !== 'terminated';
  const canDelete = Boolean(demand.can_delete) && !tasks.length;
  const canDispatch = Boolean(demand.can_dispatch) && !tasks.length;
  const canResubmit = Boolean(demand.can_resubmit) && !tasks.length;
  const canReview = demandApprover() && demand.approval_status === 'pending';
  const activeTasks = tasks.filter(row => ACTIVE_TASK_STATUSES.includes(row.status) || row.status === '等待前置');
  const canTerminate = Boolean(demand.can_terminate) && !activeTasks.length;
  const paperclipIcon = '<svg class="icon-inline" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 7.2 7.8 12.9a3.2 3.2 0 0 1-4.5-4.5l6.1-6.1a2.1 2.1 0 0 1 3 3l-6.1 6.1a1.1 1.1 0 0 1-1.5-1.5l5.5-5.5"/></svg>';
  const items = tasks.map(row => {
    const isSource = returnTask && row.id != null && same(row.id, returnTask.id);
    const currentBadge = isSource ? '<span class="tag start demand-task-current">当前</span>' : '';
    const attachCount = Number(row.attachment_count) || 0;
    const attachBadge = attachCount > 0
      ? `<span class="demand-task-attach" title="已上传 ${attachCount} 个交付文件">${paperclipIcon}<span>${attachCount}</span></span>`
      : '';
    return `<div class="detail-item demand-task-item">
    <div>${row.id ? copyableCode(row.code, '任务', action(row.code, 'demand-task', row.id, 'link')) : '<strong>任务</strong>'}${currentBadge}
    <p class="muted text-small">${shown(row.owner_name)}</p></div><div class="demand-task-meta">${attachBadge}${statusBadge(row.status)}</div></div>`;
  }).join('');
  const initialReceivers = [...new Set(tasks.map(row => row.initial_receiver_name).filter(Boolean))];
  const initialReceiverLabel = initialReceivers.length > 1
    ? `${initialReceivers[0]} 等 ${initialReceivers.length} 人`
    : (initialReceivers[0] ?? null);
  const info = details([
    ['项目', demand.proj],
    ['项目阶段', `<span data-demand-project-stage>${shown(demand.project_stage)}</span>`, true],
    ['需求提出方', demand.proposer],
    ['审核状态', isApprovalExemptProjectDemandRow(demand) && demand.approval_status !== 'terminated' ? '<span class="tag done">免审核</span>' : approvalStatusBadge(demand.approval_status), true],
    ['创建人', demandCreator(demand), true],
    ['创建时间', demand.created_at ? attachmentUploadTime(demand.created_at) : null],
    ['派发人', demandDispatcher(demand), true],
    ...(isMemberDemandRow(demand) ? [['建议负责人', demand.suggested_assignee_name]] : []),
    ['派发时间', task?.dispatched_at ? attachmentUploadTime(task.dispatched_at) : null],
    ...(demand.approved_by_name ? [['审核人', demand.approved_by_name]] : []),
    ...(demand.approved_at ? [['审核时间', attachmentUploadTime(demand.approved_at)]] : []),
    ['初始接收人', initialReceiverLabel],
    ['当前负责人', demandOwner(tasks), true]
  ]);
  const rejectBlock = demand.approval_status === 'rejected' && demand.reject_reason
    ? `<div class="detail-item"><strong>驳回原因</strong><p class="text-red">${shown(demand.reject_reason)}</p></div>` : '';
  const terminateBlock = demand.approval_status === 'terminated' && demand.terminate_reason
    ? `<div class="detail-item"><strong>终止信息</strong><p class="text-red">${shown(demand.terminate_reason)}</p>
      <p class="muted text-small">${shown(demand.terminated_by_name)} · ${shown(demand.terminated_at ? attachmentUploadTime(demand.terminated_at) : null)}</p></div>` : '';
  const descriptionBlock = `<div class="details-list"><div class="detail-item"><strong>需求说明</strong><p class="muted">${shown(demand.descr)}</p></div>${rejectBlock}${terminateBlock}</div>`;
  const deliveryBlock = isMemberDemandRow(demand) || isDirectProjectDemandRow(demand)
    ? `<div class="details-list"><div class="detail-item"><strong>交付内容</strong><p class="muted">${shown(demand.delivery_description)}</p></div></div>` : '';
  const emptyLinkedText = demand.approval_status === 'terminated' ? '需求已终止'
    : demand.approval_status === 'pending' ? '待审核' : demand.approval_status === 'rejected' ? '已驳回' : '待派发';
  const linkedBlock = `<div class="details-list"><div class="detail-item"><strong>关联任务</strong>${items || `<p class="muted">${emptyLinkedText}</p>`}</div></div>`;
  const demandFilesList = '<div class="upload-history-list" data-demand-files></div>';
  const filesSection = canManageFiles
    ? taskFileField('requirement') + uploadProgress + demandFilesList
    : (demand.attachments?.length ? `<div class="details-list"><div class="detail-item"><strong>需求文件</strong>${demandFilesList}</div></div>` : '');
  const canTerminateTasks = Boolean(demand.can_terminate_tasks);
  const terminateDemandButton = Boolean(demand.can_terminate) && !canTerminate
    ? '<button type="button" class="button danger" disabled title="该需求还有进行中的任务，请先终止任务">终止需求</button>'
    : canTerminate ? '<button type="button" class="button danger" data-demand-dialog-action="terminate-demand">终止需求</button>' : '';
  const leadingButtons = [
    canDelete ? '<button type="button" class="button danger" data-demand-dialog-action="delete">删除</button>' : '',
    terminateDemandButton,
    canTerminateTasks ? '<button type="button" class="button danger" data-demand-dialog-action="terminate-tasks">终止全部未完成任务</button>' : ''
  ].filter(Boolean).join('');
  const leading = leadingButtons ? `<div class="dialog-actions-start">${leadingButtons}</div>` : '';
  const reviewBtns = canReview
    ? '<button type="button" class="button danger" data-demand-dialog-action="reject">驳回</button><button type="button" class="button success" data-demand-dialog-action="approve">通过</button>'
    : '';
  const dispatchBtn = canDispatch ? '<button type="button" class="button primary" data-demand-dialog-action="dispatch">派发任务</button>' : '';
  const resubmitBtn = canResubmit ? '<button type="button" class="button primary" data-demand-dialog-action="resubmit">修改重提</button>' : '';
  const footer = (leading || reviewBtns || dispatchBtn || resubmitBtn) ? `<div class="dialog-actions">${leading}${reviewBtns}${dispatchBtn}${resubmitBtn}</div>` : '';
  const returnButton = returnTask?.id
    ? `<button type="button" class="button demand-return-btn" data-demand-return-task="${text(returnTask.id)}"${returnTask.code ? ` title="返回 ${text(returnTask.code)}"` : ''}>← 返回任务</button>`
    : '';
  const body = `<form id="dialog-form"><div class="stack">${info}${descriptionBlock}${deliveryBlock}${linkedBlock}${filesSection}</div><p class="form-error" role="alert" hidden></p>${footer}</form>`;
  modal(demand.code, demand.title, body, false, returnButton, true, codeCopyButton(demand.code, '需求'));
  dialog.querySelector('[data-demand-return-task]')?.addEventListener('click', () => {
    void openLinkedTask(returnTask.id);
  });
  const form = dialog.querySelector('form');
  form.addEventListener('submit', event => event.preventDefault());
  const formMessage = form.querySelector('.form-error');
  const filesContainer = form.querySelector('[data-demand-files]');
  function renderDemandFiles(row) {
    if (!filesContainer) return;
    const files = [...(row.attachments || [])].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
    filesContainer.hidden = !files.length;
    filesContainer.innerHTML = files.map(file => {
      const url = demandAttachmentUrl(row.id, file.id);
      const preview = attachmentPreviewButton(url, file.name);
      const download = `<a class="button" href="${url}" download>下载</a>`;
      const remove = canManageFiles ? `<button type="button" class="button danger" data-demand-file-delete="${text(file.id)}">删除</button>` : '';
      return `<div class="upload-history-item">
        <div class="upload-history-meta"><strong>${text(file.name)}</strong><time class="muted text-small">${text(attachmentUploadTime(file.created_at))}</time></div>
        <div class="upload-history-actions">${preview}${download}${remove}</div>
      </div>`;
    }).join('');
  }
  renderDemandFiles(demand);
  if (canManageFiles) {
    const upload = bindFileUploads(form, () => []);
    const drop = form.querySelector('.file-drop');
    bindTaskFilePicker(form, {
      onFiles: async chosen => {
        const session = state.user;
        drop.disabled = true;
        formError(formMessage, '');
        try {
          const uploaded = await upload('requirement', chosen);
          if (!uploaded.length || state.user !== session || !dialog.open || !dialog.contains(form)) return;
          const result = await post('/api/demands/attachments', { demandId: demand.id, files: uploaded });
          updateRow('demands', result.demand);
          if (result.demand.linked_tasks?.length) void refresh();
          renderDemandFiles(result.demand);
          toast('已上传需求文件。');
        } catch (error) {
          formError(formMessage, error.message);
        } finally {
          drop.disabled = false;
        }
      }
    });
    filesContainer?.addEventListener('click', async event => {
      const button = event.target.closest('[data-demand-file-delete]');
      if (!button || button.disabled) return;
      const current = getRow('demands', demand.id);
      const fileId = button.dataset.demandFileDelete;
      const file = (current.attachments || []).find(item => item.id === fileId);
      if (!file || !window.confirm(`确定删除需求文件「${file.name}」？`)) return;
      const session = state.user;
      button.disabled = true;
      formError(formMessage, '');
      try {
        const result = await post('/api/demands/attachments/delete', { demandId: demand.id, fileId });
        if (state.user !== session) return;
        updateRow('demands', result.demand);
        if (result.demand.linked_tasks?.length) void refresh();
        renderDemandFiles(result.demand);
        toast('需求文件已删除。');
      } catch (error) {
        formError(formMessage, error.message);
      } finally {
        button.disabled = false;
      }
    });
  }
  form.querySelector('[data-demand-dialog-action="terminate-tasks"]')?.addEventListener('click', () => {
    demandTerminateTasksForm(demand.id, returnTask);
  });
  form.querySelector('[data-demand-dialog-action="terminate-demand"]')?.addEventListener('click', () => {
    demandTerminateForm(demand.id, returnTask);
  });
  form.querySelector('[data-demand-dialog-action="delete"]')?.addEventListener('click', () => {
    const current = getRow('demands', demand.id);
    if (current.linked_tasks?.length) {
      formError(formMessage, '该需求已关联任务，无法删除。');
      return;
    }
    confirmDeleteDemand(current, () => demandDetail(demand.id, returnTask));
  });
  form.querySelector('[data-demand-dialog-action="approve"]')?.addEventListener('click', () => {
    approveDemand(demand.id, () => demandDetail(demand.id, returnTask));
  });
  form.querySelector('[data-demand-dialog-action="reject"]')?.addEventListener('click', () => {
    rejectDemand(demand.id, () => demandDetail(demand.id, returnTask));
  });
  form.querySelector('[data-demand-dialog-action="dispatch"]')?.addEventListener('click', () => {
    const current = getRow('demands', demand.id);
    if (current.can_dispatch && !current.linked_tasks?.length) taskForm(current);
  });
  form.querySelector('[data-demand-dialog-action="resubmit"]')?.addEventListener('click', () => {
    const current = getRow('demands', demand.id);
    if (current.can_resubmit && !current.linked_tasks?.length) {
      if (isMemberDemandRow(current)) memberDemandForm(current);
      else demandForm(current);
    }
  });
}

function memberDemandForm(existing = null) {
  const account = state.user;
  const myLabel = myName() || account.name;
  let projectChoices = [];
  const form = modalForm(existing ? '修改并重提需求' : '提交项目需求',
    existing ? '审核通过后，系统会通知你指定的派发人。' : '目前仅支持提交项目需求。提交后由项目 NPI 直接派发。',
    `<div class="form-grid">
      ${choiceField('项目', 'project_id', { required: true })}
      ${existing ? choiceField('派发人', 'dispatcher_id', { required: true })
    : `<div>${field('派发人（项目 NPI）', 'project_npi', '', 'readonly placeholder="请先选择项目" aria-describedby="member-demand-npi-error"')}
      <p id="member-demand-npi-error" class="form-error" hidden></p></div>`}
      ${choiceField('需求提出方', 'proposer', { allowCustom: true, required: true })}
      ${choiceField('建议负责人', 'suggested_assignee_id')}
    </div>` +
    area('需求说明（必填）', 'descr', existing?.descr ?? '', true) +
    area('交付内容（必填）', 'delivery_description', existing?.delivery_description ?? '', true) +
    taskFileField('requirement', false) + uploadProgress + choiceStatus, async values => {
      const selectedProject = project.value();
      const selectedDispatcher = dispatcher?.value();
      if (!selectedProject) throw new Error('请选择项目。');
      if (existing && !selectedDispatcher) throw new Error('请选择派发人。');
      if (!existing && !projectChoices.find(item => item.id === selectedProject)?.npi_name) {
        throw new Error('该项目暂无有效的 NPI，请联系项目管理员配置。');
      }
      if (!optional(values.descr) || !optional(values.delivery_description)) throw new Error('请填写需求说明和交付内容。');
      const files = await upload('requirement');
      if (state.user !== account || !dialog.open || !dialog.contains(form)) return false;
      try {
        const { demand } = await post(existing ? '/api/demands/resubmit' : '/api/demands/submit', {
          demandId: existing?.id, project_id: selectedProject, dispatcher_id: selectedDispatcher,
          proposer: proposer.value(), suggested_assignee_id: assignee.value(),
          descr: values.descr, delivery_description: values.delivery_description, files
        });
        if (state.page === 'demands' && state.filters.demandScope === 'dispatch') state.filters.demandScope = 'mine';
        updateRow('demands', demand);
        toast(existing ? '需求已提交，等待审核。' : '项目需求已提交，等待项目 NPI 派发。');
      } catch (error) {
        if (error.status === 409) await loadChoices().catch(() => {});
        throw error;
      }
    }, { submit: existing ? '重新提交审核' : '提交需求', onCancel: existing ? () => demandDetail(existing.id) : null });
  const picker = bindTaskFilePicker(form);
  const upload = bindFileUploads(form, () => picker.files());
  const choice = (key, value, label, options) =>
    bindChoice(form.querySelector(`[data-choice="${key}"]`), { value, label }, options);
  function showProjectNpi(projectId) {
    if (existing) return;
    const selected = projectChoices.find(item => item.id === projectId);
    form.elements.project_npi.value = selected?.npi_name ?? '';
    formError(form.querySelector('#member-demand-npi-error'),
      selected && !selected.npi_name ? '该项目暂无有效的 NPI，请联系项目管理员配置。' : '');
  }
  const project = choice('project_id', existing?.project_id ?? null, existing?.proj ?? '', { clearable: false, onChange: showProjectNpi });
  const dispatcher = existing
    ? choice('dispatcher_id', existing.dispatcher_id ?? null, existing.dispatcher_name ?? '', { clearable: false })
    : null;
  const proposerName = existing?.proposer || myLabel;
  const proposer = choice('proposer', proposerName, proposerName, { allowCustom: true, clearable: false });
  const defaultAssignee = existing ? existing.suggested_assignee_id : primaryAdmin() ? null : account.id;
  const assignee = choice('suggested_assignee_id', defaultAssignee ?? null, existing ? existing.suggested_assignee_name ?? '' : myLabel);
  const personOptions = list => peopleChoices(list).map(({ id, label, search }) => ({ value: id, label, search }));
  const loadChoices = prepareFormChoices(form, ({ projects, dispatchers, people, proposers }) => {
    projectChoices = projects;
    project.setOptions(projects.map(item => ({
      value: item.id, label: item.project_type ? `${item.name} · ${item.project_type}` : item.name, search: pinyinSearchText(item.name)
    })));
    dispatcher?.setOptions(personOptions(dispatchers));
    proposer.setOptions(catalogChoiceEntries(proposers));
    assignee.setOptions(personOptions(people));
    if (!projects.some(item => item.id === project.value())) project.setValue(null);
    if (dispatcher && !dispatchers.some(item => item.id === dispatcher.value())) dispatcher.setValue(null);
    if (!people.some(item => item.id === assignee.value())) assignee.setValue(null);
    if (!projects.length) throw new Error('暂无可选项目，请联系有项目管理权限的同事。');
    if (existing && !dispatchers.length) throw new Error('暂无可选派发人，请联系管理员。');
    showProjectNpi(project.value());
  }, '/api/demands/submission-options');
}

function projectDemandForm() {
  if (!canCreateProjectDemands()) return;
  const account = state.user;
  const dispatchKey = crypto.randomUUID();
  let projectChoices = [];
  let assigneeChoices = [];
  const form = modalForm('新建项目需求', '提交后免审核，直接派发给所选负责人。',
    `<div class="form-grid">
      ${choiceField('项目', 'project_id', { required: true })}
      ${field('项目阶段', 'project_stage', '', 'readonly')}
      ${choiceField('需求提出方', 'proposer', { allowCustom: true, required: true })}
      ${choiceField('负责人', 'assignee_id', { required: true })}
    </div>` +
    area('需求说明（必填）', 'descr', '', true) +
    area('交付内容（必填）', 'delivery_description', '', true) +
    taskFileField('requirement', false) + uploadProgress + choiceStatus, async values => {
      const projectId = project.value();
      const assigneeId = assignee.value();
      const proposerName = proposer.value();
      if (!projectId) throw new Error('请选择项目。');
      if (!assigneeId) throw new Error('请选择在职的任务负责人。');
      if (!proposerName) throw new Error('请填写需求提出方。');
      if (!optional(values.descr) || !optional(values.delivery_description)) throw new Error('请填写需求说明和交付内容。');
      const files = await upload('requirement');
      if (state.user !== account || !dialog.open || !dialog.contains(form)) return false;
      try {
        const { demand } = await post('/api/demands/create-project', {
          dispatchKey, project_id: projectId, assignee_id: assigneeId, proposer: proposerName,
          descr: values.descr, delivery_description: values.delivery_description, files
        });
        if (state.user !== account) return false;
        if (state.page === 'demands' && state.filters.demandScope === 'dispatch') state.filters.demandScope = 'mine';
        updateRow('demands', demand);
        toast('项目需求已创建并派发。');
      } catch (error) {
        if (error.status === 409) await loadChoices().catch(() => {});
        throw error;
      }
    }, { submit: '创建并派发' });
  const picker = bindTaskFilePicker(form);
  const upload = bindFileUploads(form, () => picker.files());
  const choice = (key, value, options) =>
    bindChoice(form.querySelector(`[data-choice="${key}"]`), { value, label: value }, { clearable: false, ...options });
  function syncProject(preferNpi) {
    const selected = projectChoices.find(item => item.id === project.value());
    form.elements.project_stage.value = selected?.stage ?? '';
    if (preferNpi || !assigneeChoices.some(item => item.value === assignee.value())) {
      assignee.setValue(assigneeChoices.some(item => item.value === selected?.npi_id) ? selected.npi_id : null);
    }
  }
  const project = choice('project_id', null, { onChange: () => syncProject(true) });
  const assignee = choice('assignee_id', null);
  const proposer = choice('proposer', '项目部', { allowCustom: true });
  const loadChoices = prepareFormChoices(form, ({ projects, projectAssignees, proposers }) => {
    projectChoices = projects;
    assigneeChoices = peopleChoices(projectAssignees).map(({ id, label, search }) => ({ value: id, label, search }));
    project.setOptions(projects.map(item => ({
      value: item.id, label: item.project_type ? `${item.name} · ${item.project_type}` : item.name, search: pinyinSearchText(item.name)
    })));
    assignee.setOptions(assigneeChoices);
    proposer.setOptions(catalogChoiceEntries(proposers));
    if (!projects.some(item => item.id === project.value())) project.setValue(null);
    syncProject(false);
    if (!projects.length) throw new Error('暂无可选项目，请联系项目管理员。');
  }, '/api/demands/submission-options');
}

function demandForm(existing = null) {
  if (!canManageDemands() && !(existing && demandApprover())) return;
  const isResubmit = Boolean(existing);
  const isApprover = canAutoApprove() || demandApprover();
  const initial = {
    proj: { value: existing?.proj || null, label: existing?.proj || '' },
    proposer: { value: existing?.proposer || null, label: existing?.proposer || '' }
  };
  let picker, upload, dispatcherPicker;
  const dispatcherField = isApprover ? choiceField('委托派发人', 'dispatcher_id', { required: true }) : '';
  const title = isResubmit ? '修改并重提需求' : '新建需求';
  const description = isResubmit
    ? recordCodeText(existing.code, '需求', '修改「', '」内容后将重新提交审核，原有需求文件会保留。')
    : '需求编码将在提交后自动生成。提交后项目、提出方和说明不可修改。';
  const form = modalForm(title, description,
    `<div class="form-grid">${choiceField('项目', 'proj', { allowCustom: true, required: true })}${choiceField('需求提出方', 'proposer', { allowCustom: true, required: true })}</div>` +
    dispatcherField +
    area('需求说明（必填）', 'descr', existing?.descr || '', true) +
    taskFileField('requirement', false) + uploadProgress +
    choiceStatus, async values => {
    const formUser = state.user;
    const descr = optional(values.descr);
    const proj = pickers.proj.value();
    const proposer = pickers.proposer.value();
    if (!proj) throw new Error('请填写项目。');
    if (!proposer) throw new Error('请选择需求提出方。');
    if (!descr) throw new Error('请填写需求说明。');
    const payload = { proj, proposer, descr };
    if (isApprover) {
      const dispatcherId = dispatcherPicker.value();
      if (!Number.isSafeInteger(dispatcherId)) throw new Error('请选择委托派发人。');
      payload.dispatcher_id = dispatcherId;
    }
    try {
      const uploaded = await upload('requirement');
      if (state.user !== formUser || !dialog.open || !dialog.contains(form)) return false;
      let saved = isResubmit
        ? (await post('/api/demands/resubmit', { demandId: existing.id, ...payload })).demand
        : await saveRow('demands', payload);
      if (uploaded.length) {
        const attached = await post('/api/demands/attachments', { demandId: saved.id, files: uploaded });
        saved = attached.demand;
      }
      updateRow('demands', saved);
    } catch (error) {
      if (error.status === 409) await loadChoices().catch(() => {});
      throw error;
    }
    toast(isResubmit
      ? (isApprover ? '需求已修改并恢复通过。' : '需求已修改并重新提交审核。')
      : (isApprover ? '需求已新建。' : '需求申请已提交，等待审核。'));
  }, {
    submit: isResubmit ? (isApprover ? '保存并恢复通过' : '修改并重提') : (isApprover ? '新建需求' : '提交申请'),
    onCancel: isResubmit ? () => demandDetail(existing.id) : null
  });
  picker = bindTaskFilePicker(form);
  upload = bindFileUploads(form, () => picker.files());
  const pickers = Object.fromEntries(Object.entries(initial).map(([key, entry]) =>
    [key, bindChoice(form.querySelector(`[data-choice="${key}"]`), entry, { allowCustom: true, clearable: false })]));
  if (isApprover) {
    const defaultDispatcherId = existing?.dispatcher_id ?? state.user.id;
    const defaultDispatcherName = existing?.dispatcher_name || myName() || state.user.name;
    dispatcherPicker = bindChoice(form.querySelector('[data-choice="dispatcher_id"]'), {
      value: defaultDispatcherId, label: defaultDispatcherName
    }, { clearable: false });
  }
  const loadChoices = prepareFormChoices(form, ({ options, admins }) => {
    for (const [key, choice] of Object.entries(pickers)) {
      choice.setOptions(catalogChoiceEntries(options[key]));
    }
    if (dispatcherPicker) {
      dispatcherPicker.setOptions(peopleChoices(admins ?? []).map(({ id, label, search }) => ({ value: id, label, search })));
    }
  });
}

function personDetail(id) {
  const row = getRow('profiles', id);
  const editable = canEditProfile(row);
  const info = [['团队', row.team], ['岗位', row.role], ['状态', row.status]];
  if (editable) info.push(['联系方式', row.contact], ['工作职责与技能', row.duty], ['备注', row.remark]);
  modal(row.display_name || '成员档案', row.emp_no || '', details(info) + '<div class="dialog-actions">' +
    (editable ? action('编辑', 'person-edit', id, 'button primary') : action('关闭', 'close')) + '</div>');
}
function profileFields(row, newAccount = false) {
  return `<div class="form-grid">
    ${field('姓名', 'display_name', row.display_name, 'required maxlength="100"')}
    ${field(newAccount ? '工号（登录账号）' : '档案工号', 'emp_no', row.emp_no, (newAccount ? 'required ' : '') + 'maxlength="100"')}
    ${suggestions('团队', 'team', row.team, catalogOptions('teams'))}${suggestions('岗位', 'role', row.role, catalogOptions('roles'))}
    ${selectField('状态', 'status', MEMBER_STATUS, row.status || '在职')}${field('联系方式', 'contact', row.contact, 'maxlength="200"')}</div>` +
    area('工作职责与技能', 'duty', row.duty) + area('备注', 'remark', row.remark);
}
function personForm(row = { display_name: state.user.name, emp_no: state.user.account }) {
  if (row.id && !canEditProfile(row)) return;
  modalForm(row.id ? '编辑成员档案' : '建立个人档案', '', profileFields(row), async values => {
    const patch = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, optional(value)]));
    if (!patch.display_name) throw new Error('请填写姓名。');
    if (!row.id) patch.owner_name = patch.display_name;
    updateRow('profiles', await saveRow('profiles', patch, row.id));
    showWorkspace();
    toast('档案已保存。');
  });
}
function accountAdd() {
  modalForm('添加成员', '工号作为登录账号。创建后会显示一次临时密码。', profileFields({}, true), async values => {
    const { display_name, ...rest } = values;
    const result = await post('/api/admin/add-member', { ...rest, name: display_name });
    await refresh();
    if (!state.user) return;
    showTemporaryPassword(result, '成员账号已创建');
    toast('成员账号和档案已创建。');
  }, { submit: '创建成员' });
}
function projectImportModal() {
  if (!primaryAdmin()) return;
  let file = null;
  let preview = null;
  let previewVersion = 0;

  modalForm(
    '批量同步项目台账',
    '先导出当前台账作为模板，修改已有项目（保留项目ID）或在末尾新增行（项目ID留空）后上传。同步为静默模式，仅更新台账信息，不自动派发任务、不发企微通知。',
    `<div class="import-template">
      <a class="button" href="/api/admin/projects/export-template" download="项目台账模板.xlsx">导出当前台账模板</a>
      <span class="muted text-small">单次最多同步 500 个项目，支持 .xlsx。</span>
    </div>
    <input name="workbook" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
    <button type="button" class="import-drop" aria-describedby="project-import-file-state">
      <strong>点击选择 .xlsx 文件，或拖到这里</strong>
      <span>上传后先校验并预览全部变更，确认无误再落库</span>
    </button>
    <p id="project-import-file-state" class="import-file-state muted text-small" role="status">尚未选择文件</p>
    <div id="project-import-preview" class="project-import-preview" hidden></div>`,
    async () => {
      if (!file || !preview || preview.errors.length || (preview.summary.create + preview.summary.update) === 0) return false;
      const closeButtons = [...dialog.querySelectorAll('[data-action="close"]')];
      const submitText = submit.textContent;
      dialog.dataset.locked = 'true';
      drop.disabled = true;
      submit.textContent = '正在同步…';
      closeButtons.forEach(button => { button.disabled = true; });
      try {
        const result = await request('/api/admin/projects/import-apply', { method: 'POST', file });
        if (state.user) {
          state.projectCatalog = result;
          resourceCache.delete('projectCatalog');
          resourceCache.delete('demandCatalog');
          render();
          toast(`同步完成：新增 ${result.created} 项，更新 ${result.updated} 项${result.unchanged ? `，无变化 ${result.unchanged} 项` : ''}。`);
        }
      } finally {
        if (dialog.contains(form)) {
          dialog.dataset.locked = 'false';
          drop.disabled = false;
          submit.textContent = submitText;
          closeButtons.forEach(button => { button.disabled = false; });
        }
      }
    },
    { submit: '确认静默同步' }
  );

  const form = dialog.querySelector('form');
  form.classList.add('member-import-form');
  const input = form.elements.workbook;
  const submit = form.querySelector('[type=submit]');
  const drop = form.querySelector('.import-drop');
  const message = form.querySelector('.form-error');
  const statusEl = form.querySelector('#project-import-file-state');
  const previewEl = form.querySelector('#project-import-preview');
  submit.disabled = true;

  function renderPreview(data) {
    previewEl.hidden = false;
    const { summary, creates, updates, errors } = data;
    const stats = `<div class="project-import-stats">
      <span class="tag done">新增 ${summary.create}</span>
      <span class="tag start">更新 ${summary.update}</span>
      <span class="tag">无变化 ${summary.unchanged}</span>
      ${summary.errors ? `<span class="tag danger">错误 ${summary.errors}</span>` : ''}
    </div>`;
    const errorBlock = errors.length
      ? `<div class="project-import-section"><strong class="text-red">发现 ${errors.length} 处错误（修正前无法同步）</strong><ul class="project-import-list">${errors.slice(0, 30).map(item => `<li class="text-red">${text(item.message)}</li>`).join('')}${errors.length > 30 ? `<li class="muted">另有 ${errors.length - 30} 处错误…</li>` : ''}</ul></div>`
      : '';
    const createBlock = creates.length
      ? `<div class="project-import-section"><strong>将新增 ${creates.length} 个项目</strong><ul class="project-import-list">${creates.slice(0, 40).map(item => `<li><strong>${text(item.name)}</strong>（${text(item.project_type)} · ${text(item.stage)} · ${text(item.device_type)}${item.npi_manager ? ` · NPI: ${text(item.npi_manager)}` : ''}）</li>`).join('')}${creates.length > 40 ? `<li class="muted">另有 ${creates.length - 40} 项…</li>` : ''}</ul></div>`
      : '';
    const updateBlock = updates.length
      ? `<div class="project-import-section"><strong>将更新 ${updates.length} 个项目</strong><ul class="project-import-list">${updates.slice(0, 40).map(item => `<li><strong>${text(item.name)}</strong>：${item.changes.map(c => `${text(c.label)}「${text(c.from)} → ${text(c.to)}」`).join('，')}</li>`).join('')}${updates.length > 40 ? `<li class="muted">另有 ${updates.length - 40} 项…</li>` : ''}</ul></div>`
      : '';
    const emptyHint = !errors.length && !creates.length && !updates.length
      ? '<p class="muted text-small">表格内容与系统当前台账完全一致，无需同步。</p>'
      : '';
    previewEl.innerHTML = stats + errorBlock + createBlock + updateBlock + emptyHint;
  }

  async function choose(files) {
    if (!files.length || drop.disabled) return;
    const [chosen] = files;
    let error = '';
    if (files.length !== 1) error = '一次请选择一个 Excel 文件。';
    else if (!chosen.name.toLowerCase().endsWith('.xlsx')) error = '请选择 .xlsx 格式的 Excel 文件。';
    else if (!chosen.size) error = '所选文件为空，请重新选择。';
    else if (chosen.size > 4 * 1024 * 1024) error = '文件不能超过 4 MB。';
    formError(message, error);
    preview = null;
    submit.disabled = true;
    if (error) {
      file = null;
      statusEl.textContent = '尚未选择文件';
      previewEl.hidden = true;
      return;
    }
    file = chosen;
    statusEl.textContent = `已选择：${chosen.name}（正在校验并生成变更预览…）`;
    previewEl.hidden = true;
    const currentVersion = ++previewVersion;
    const session = state.user;
    try {
      const result = await request('/api/admin/projects/import-preview', { method: 'POST', file: chosen });
      if (currentVersion !== previewVersion || state.user !== session || !dialog.contains(form)) return;
      preview = result;
      statusEl.textContent = `已校验：${chosen.name}（共 ${result.summary.total} 行）`;
      renderPreview(result);
      submit.disabled = result.errors.length > 0 || (result.summary.create + result.summary.update) === 0;
    } catch (err) {
      if (currentVersion !== previewVersion || !dialog.contains(form)) return;
      statusEl.textContent = `校验失败：${chosen.name}`;
      formError(message, err.message);
    }
  }

  drop.addEventListener('click', () => { if (!drop.disabled) input.click(); });
  input.addEventListener('change', () => {
    void choose([...input.files]);
    input.value = '';
  });
  drop.addEventListener('dragover', event => {
    event.preventDefault();
    if (!drop.disabled) drop.classList.add('dragging');
  });
  drop.addEventListener('dragleave', event => {
    if (!drop.contains(event.relatedTarget)) drop.classList.remove('dragging');
  });
  drop.addEventListener('drop', event => {
    event.preventDefault();
    drop.classList.remove('dragging');
    void choose([...(event.dataTransfer?.files || [])]);
  });
}

function accountImport() {
  let file;
  modalForm('Excel 导入人员', '每行创建一个成员档案和登录账号。姓名、工号必填。工号用作登录账号，状态留空为在职。',
    `<div class="import-template">
      <a class="button" href="/api/admin/member-import-template" download="人员导入模板.xlsx">下载 Excel 模板</a>
      <span class="muted text-small">填写模板后上传，单次最多 200 人。</span>
    </div>
    <input name="workbook" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
    <button type="button" class="import-drop" aria-describedby="import-file-state">
      <strong>点击选文件，或拖到这里</strong>
      <span>支持 .xlsx，最大 2 MB</span>
    </button>
    <p id="import-file-state" class="import-file-state muted text-small" role="status">尚未选择文件</p>`,
    async () => {
      const closeButtons = [...dialog.querySelectorAll('[data-action="close"]')];
      const submitText = submit.textContent;
      dialog.dataset.locked = 'true';
      drop.disabled = true;
      submit.textContent = '正在导入…';
      closeButtons.forEach(button => { button.disabled = true; });
      try {
        const result = await request('/api/admin/import-members', { method: 'POST', file });
        if (state.user) {
          showImportedMembers(result.members);
          await refresh();
        }
      } finally {
        if (dialog.contains(form)) {
          dialog.dataset.locked = 'false';
          drop.disabled = false;
          submit.textContent = submitText;
          closeButtons.forEach(button => { button.disabled = false; });
        }
      }
    }, { submit: '导入人员' });

  const form = dialog.querySelector('form');
  form.classList.add('member-import-form');
  const input = form.elements.workbook;
  const submit = form.querySelector('[type=submit]');
  const drop = form.querySelector('.import-drop');
  const message = form.querySelector('.form-error');
  const status = form.querySelector('#import-file-state');
  submit.disabled = true;

  function choose(files) {
    if (!files.length || drop.disabled) return;
    const [chosen] = files;
    let error = '';
    if (files.length !== 1) error = '一次请选择一个 Excel 文件。';
    else if (!/\.xlsx$/i.test(chosen.name)) error = '请选择 .xlsx 文件。';
    else if (!chosen.size || chosen.size > 2 * 1024 * 1024) error = '请选择不超过 2 MB 的非空文件。';
    file = error ? undefined : chosen;
    status.textContent = file ? '已选择 ' + file.name : '尚未选择文件';
    formError(message, error);
    submit.disabled = !file;
  }

  drop.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    choose(input.files);
    input.value = '';
  });
  drop.addEventListener('dragover', event => {
    event.preventDefault();
    if (!drop.disabled) drop.classList.add('dragging');
  });
  drop.addEventListener('dragleave', event => {
    if (!drop.contains(event.relatedTarget)) drop.classList.remove('dragging');
  });
  drop.addEventListener('drop', event => {
    event.preventDefault();
    drop.classList.remove('dragging');
    choose(event.dataTransfer.files);
  });
  form.addEventListener('dragover', event => event.preventDefault());
  form.addEventListener('drop', event => event.preventDefault());
}
function showImportedMembers(members) {
  const rows = members.map(({ user, temporaryPassword }) =>
    `<tr><td>${text(user.name)}</td><td>${text(user.account)}</td><td><code>${text(temporaryPassword)}</code></td></tr>`).join('');
  modal('已导入 ' + members.length + ' 名成员', '临时密码仅在此处显示。请分别交给成员，首次登录时需修改。',
    `<div class="import-results">${table(['姓名', '登录账号', '临时密码'], rows, '')}</div>
      <div class="dialog-actions"><button type="button" id="download-import-passwords" class="button">下载临时密码（TXT）</button>
      ${action('完成', 'close', '', 'button primary')}</div>`);
  dialog.querySelector('#download-import-passwords').addEventListener('click', () => {
    const records = members.map(({ user, temporaryPassword }) =>
      [user.name.replace(/[\t\r\n]+/g, ' '), user.account, temporaryPassword].join('\t'));
    saveDownload(new Blob(['姓名\t登录账号\t临时密码\r\n' + records.join('\r\n')], { type: 'text/plain;charset=utf-8' }), '新成员临时密码.txt');
  });
}
function accountReset(id) {
  const account = getRow('accounts', id);
  modalForm('重置账号', '密码留空时会生成新的临时密码，成员首次登录后须修改。', '<div class="form-grid">' +
    field('登录账号', 'account', account.account, 'required maxlength="100"') + field('姓名', 'name', account.name, 'required maxlength="100"') + '</div>' +
    field('新密码', 'password', '', 'type="password" minlength="6" autocomplete="new-password"'), async values => {
    const result = await post('/api/admin/reset-account', { ...values, userId: account.id, resetPassword: !values.password });
    await refresh();
    if (state.user && result.temporaryPassword) showTemporaryPassword(result, '已生成新的临时密码');
    toast('账号已重置。');
  });
}
function changeAccountAdminRole(id) {
  if (!primaryAdmin()) return;
  const account = getRow('accounts', id);
  if (account.is_primary_admin) return;
  const name = (personFor(account)?.display_name || account.name) + ' · ' + account.account;
  const current = new Set(account.permissions ?? []);
  const listHtml = `<div class="permission-checklist">${PERMISSION_ITEMS.map(item => `
    <label class="permission-item">
      <input type="checkbox" name="permissions" value="${item.key}"${current.has(item.key) ? ' checked' : ''}>
      <span class="permission-item-body">
        <strong>${text(item.label)}</strong>
        <small class="muted">${text(item.desc)}</small>
      </span>
    </label>`).join('')}</div>`;
  modalForm('权限管理', `为「${name}」勾选可使用的功能权限，保存后立即生效。`, listHtml, async () => {
    const permissions = [...dialog.querySelectorAll('input[name="permissions"]:checked')].map(input => input.value);
    const result = await post('/api/admin/member-permissions', { userId: account.id, permissions });
    updateRow('accounts', { ...account, ...result.user });
    toast('权限已保存。');
  }, { submit: '保存权限' });
}
function accountWecom(id) {
  const account = getRow('accounts', id);
  modalForm('绑定企业微信', '为「' + account.account + '」填写企业微信通讯录中的成员 UserID。留空保存可解除绑定。',
    field('企业微信 UserID', 'wecomUserId', account.wecom_userid, 'maxlength="64" autocomplete="off"'), async values => {
      const result = await post('/api/admin/member-wecom', { userId: account.id, wecomUserId: values.wecomUserId });
      updateRow('accounts', { ...account, wecom_userid: result.wecomUserId });
      toast('企微通知绑定已更新。');
    });
}
function showTemporaryPassword(result, title) {
  modal(title, '请将临时密码交给该成员。关闭后可通过重置账号生成新密码。',
    field('登录账号', 'account', result.user.account, 'readonly') +
    field('临时密码', 'temporaryPassword', result.temporaryPassword, 'readonly') +
    '<div class="dialog-actions">' + action('完成', 'close', '', 'button primary') + '</div>');
}
function catalog(kind) {
  const label = dictionaries[kind];
  const fieldName = kind === 'teams' ? 'team' : 'role';
  const entries = catalogOptions(kind);
  const rows = entries.map(value => {
    const inUse = state.profiles.filter(person => person[fieldName] === value).length;
    return `<tr><td>${text(value)}</td><td>${inUse}</td><td>${inUse ? '使用中' : action('移除', 'catalog-remove', JSON.stringify([kind, value]), 'link danger')}</td></tr>`;
  }).join('');
  modalForm(label + '选项', '已写入成员档案的选项随档案共享。新增备选项保存在当前浏览器。', table([label, '成员人数', '操作'], rows, '暂无选项。') +
    field('添加' + label, 'value', '', 'required maxlength="100"'), values => {
    const value = trimmed(values.value);
    if (!value) throw new Error('请填写名称。');
    if (entries.includes(value)) throw new Error('这个选项已存在。');
    state.catalog[kind] = [...state.catalog[kind], value];
    storeCatalog();
    render();
    catalog(kind);
  }, { submit: '添加' });
}
function passwordForm(first = false) {
  const current = first ? '' : field('当前密码', 'oldPassword', '', 'type="password" autocomplete="current-password" required');
  const fields = current + field('新密码', 'newPassword', '', 'type="password" autocomplete="new-password" required minlength="6"') +
    field('确认新密码', 'confirm', '', 'type="password" autocomplete="new-password" required minlength="6"');
  modalForm(first ? '设置首次登录密码' : '修改密码', first ? '请先设置至少 6 位的新密码。' : '', fields, async values => {
    if (values.newPassword !== values.confirm) throw new Error('两次输入的新密码不同。');
    await post(first ? '/api/first-password' : '/api/password', { oldPassword: values.oldPassword, newPassword: values.newPassword });
    if (first) {
      state.user.must_change_pwd = false;
      dialog.close();
      await enterWorkspace();
    }
    toast('密码已更新。');
  }, { locked: first });
}
function forcePassword() { passwordForm(true); }

function saveDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 15000);
}
async function exportTasks() {
  const teamScope = state.page === 'tasks' && admin() && state.filters.taskScope === 'all';
  const params = new URLSearchParams(state.page === 'tasks' ? taskQueryParams() : { scope: 'mine' });
  const { from, to, items } = await request('/api/tasks/export?' + params);
  if (!items.length) throw new Error('本周没有可导出的任务。');
  const rows = items.map(normalizeTask);
  const exportRows = rows.map(task => ({
    ...task,
    dueTime: taskDueText(task),
    pri: taskPriority(task.pri),
    sourceDemandCode: task.demand_code,
    plannedStart: formatPlanningTime(task.planned_start_at),
    scheduleDeadline: formatPlanningTime(effectiveScheduleDeadline(task)),
    confirmedAt: formatPlanningTime(task.planning_confirmed_at),
    planningLate: formatWorkingDuration(overdueParts(task).planning),
    deliveryLate: formatWorkingDuration(overdueParts(task).delivery),
    dispatchTime: taskDispatchTime(task)
  }));
  toast('正在整理 ' + rows.length + ' 项任务和附件…');
  const skipped = await exportWeek(exportRows, (teamScope ? '团队' : '本周') + '工作任务_' + from + '_' + to, (task, file) => {
    if (!file.id) throw new Error('附件只保存在桌面客户端。');
    return request(attachmentUrl(task.id, file.id), { download: true });
  });
  toast('已导出 ' + rows.length + ' 项任务' + (skipped ? '，' + skipped + ' 份附件未能下载，详情见压缩包。' : '。'));
}

async function copyRecordCode(button) {
  const code = button.dataset.copyCode;
  const host = button.closest('dialog');
  const copied = await navigator.clipboard?.writeText(code).then(() => true, () => false);
  if (!copied) {
    if (!host?.open) return;
    const focused = document.activeElement;
    const input = document.createElement('textarea');
    input.className = 'clipboard-copy-source';
    input.value = code;
    input.readOnly = true;
    input.tabIndex = -1;
    host.appendChild(input);
    try {
      input.focus({ preventScroll: true });
      input.select();
      if (!document.execCommand?.('copy')) throw new Error('复制失败，请选中编号后手动复制。');
    } finally {
      input.remove();
      focused?.focus({ preventScroll: true });
    }
  }
  toast('编号已复制。');
}

const actions = {
  go: navigate, close: () => dialog.close(), refresh,
  'share-new': () => shareForm(),
  'share-tags': () => shareTagManageDialog(),
  'share-rank': () => shareRankDialog(),
  'share-rank-sort': id => {
    state.shareRankSort = ['likes', 'favorites'].includes(id) ? id : 'shares';
    shareRankDialog();
  },
  'share-rank-author': id => {
    state.filters.shareAuthor = String(id);
    state.listPages.shares = 1;
    dialog.close();
    return loadPageData({ force: true });
  },
  'share-detail': id => openShareDetail(id),
  'share-toggle': id => toggleShareCard(id),
  'share-link': id => copyShareLink(id),
  'share-edit': async id => {
    const { share } = await request('/api/shares/detail?id=' + encodeURIComponent(id));
    shareForm(share);
  },
  'share-delete': id => confirmDeleteShare(id),
  'share-file-delete': async id => {
    const [shareId, fileId] = JSON.parse(id);
    const result = await post('/api/shares/attachments/delete', { shareId, fileId });
    toast('附件已删除。');
    shareDetailCache.delete(String(shareId));
    if (state.page === 'shares') void loadPageData({ force: true });
    if (dialog.open) void openShareDetail(result.share.id);
  },
  'share-tag-filter': id => {
    state.filters.shareTag = String(state.filters.shareTag) === String(id) ? '' : String(id);
    state.listPages.shares = 1;
    return loadPageData({ force: true });
  },
  'share-tag-delete': id => {
    const tag = (state.shareList?.tags ?? []).find(item => String(item.id) === String(id));
    if (!tag) return;
    const message = tag.usage_count
      ? `有 ${tag.usage_count} 条分享正在使用「${tag.name}」，删除后会从这些分享中移除。`
      : `确定删除标签「${tag.name}」？`;
    confirmDelete('删除标签', message, async () => {
      await post('/api/shares/tags/delete', { id: tag.id, force: true });
      if (String(state.filters.shareTag) === String(tag.id)) state.filters.shareTag = '';
      toast('标签已删除。');
      if (state.page === 'shares') await loadPageData({ force: true });
      if (state.page === 'shares') shareTagManageDialog();
      return false;
    });
  },
  'share-like': id => toggleShareEngage(id, 'like'),
  'share-favorite': id => toggleShareEngage(id, 'favorite'),
  'overview-go': id => {
    const [target, value] = String(id).split(':');
    if (target === 'tasks') {
      state.filters.taskQuery = '';
      state.filters.taskKind = '';
      state.filters.taskPriority = '';
      state.filters.taskStage = '';
      state.filters.taskTeam = '';
      state.filters.taskScope = 'all';
      state.listPages.tasks = 1;
      if (value === 'open') {
        state.filters.taskQuick = '';
        state.filters.taskStatus = '未完成';
      } else {
        state.filters.taskStatus = '';
        state.filters.taskQuick = ['planning', 'overdue', 'exception', 'high_priority'].includes(value) ? value : '';
      }
      navigate('tasks');
      return;
    }
    if (target === 'demands') {
      state.filters.demandQuery = '';
      state.filters.demandType = '';
      state.filters.demandScope = '';
      state.filters.demandProgress = value || '';
      state.listPages.demands = 1;
      navigate('demands');
      return;
    }
    if (target === 'approvals' && demandApprover()) {
      state.approvalTab = value === 'extensions' ? 'extensions' : value === 'projects' ? 'projects' : 'demands';
      navigate('demandApprovals');
      return;
    }
    if (target === 'projects') navigate('projects');
  },
  'overview-demand': id => openLinkedDemand(id),
  'guidelines-load': loadGuidelines,
  'guidelines-jump': id => {
    const section = document.getElementById(id);
    if (!section) return;
    section.focus({ preventScroll: true });
    section.scrollIntoView({ block: 'start' });
  },
  logout: async () => { await post('/api/logout'); showAuth(); },
  'task-new': () => taskForm(), 'task-detail': openLinkedTask, 'task-upload-history': openTaskUploadHistory, 'task-req-files': openTaskRequirementFiles, 'task-history': openTaskHistory, 'task-list': () => navigate('tasks'),
  'task-exception-history': openTaskExceptionHistory,
  'task-display-options': taskDisplayOptions,
  'task-auto-plan': taskAutoPlanDialog,
  'task-status-toggle': toggleTaskStatus,
  'task-quick-filter': id => {
    const next = state.filters.taskQuick === id ? '' : id;
    state.filters.taskQuick = next;
    if (next) {
      state.filters.taskQuery = '';
      state.filters.taskStatus = '';
      state.filters.taskKind = '';
      state.filters.taskPriority = '';
      state.filters.taskStage = '';
      state.filters.taskTeam = '';
      if (next === 'dispatched' && admin()) state.filters.taskScope = 'all';
    }
    clearTimeout(taskSearchTimer);
    state.listPages.tasks = 1;
    render();
    return loadPageData({ partial: true });
  },
  'reschedule': taskDetailLoader(task => adjustScheduleForm(task, false)),
  'change-priority': taskDetailLoader(task => adjustScheduleForm(task, true)),
  'task-transfer': taskDetailLoader(task => taskTransferForm(task.id)),
  'demand-new': () => demandForm(), 'member-demand-new': () => memberDemandForm(), 'project-demand-new': projectDemandForm, 'demand-detail': demandDetail,
  /* Legacy separate workflow dispatch action (commented out)
  'dispatch-workflow': id => {
    const demand = getRow('demands', id);
    if (demand) void workflowDispatchForm(demand);
  },
  */
  'dispatch-normal': id => {
    const demand = getRow('demands', id);
    if (demand) taskForm(demand);
  },
  'demand-approve': id => approveDemand(id),
  'demand-approve-batch': approveFilteredDemands,
  'demand-reject': id => rejectDemand(id),
  'approval-tab': tab => {
    state.approvalTab = tab === 'projects' ? 'projects' : tab === 'extensions' ? 'extensions' : 'demands';
    render();
    void openPage();
  },
  'project-app-detail': id => projectApplicationDetail(id),
  'project-app-approve': id => approveProjectApplication(id),
  'project-app-reject': id => rejectProjectApplication(id),
  'task-ext-detail': id => taskExtensionDetail(id),
  'task-ext-approve': id => approveTaskExtension(id),
  'task-ext-reject': id => rejectTaskExtension(id),
  'message-open': id => openMessageTarget(id),
  'message-read': id => markMessageRead(id),
  'messages-read-all': () => markAllMessagesRead(),
  'demand-task': openLinkedTask,
  'project-req-demand': (id, button) => {
    const returnTask = button?.dataset.returnTask
      ? { id: button.dataset.returnTask, code: button.dataset.returnTaskCode || '' }
      : null;
    return openLinkedDemand(id, returnTask);
  },
  'project-load': loadProjects,
  'my-project-applications-load': () => loadMyProjectApplications(true),
  'project-center-tab': tab => {
    if (tab === state.projectCenterTab || !['list', 'applications', 'managers'].includes(tab) ||
        (tab === 'managers' && !canManageConfig())) return;
    state.projectCenterTab = tab;
    void openPage(tab === 'applications');
    content.querySelector('[data-action="project-center-tab"][aria-pressed="true"]')?.focus({ preventScroll: true });
  },
  'my-project-application-detail': openMyProjectApplication,
  'my-project-application-project': id => {
    dialog.close();
    history.pushState({ fromProjectList: true }, '', '/?project=' + encodeURIComponent(String(id)));
    navigate('projectDetail');
  },
  'project-detail-load': loadProjectDetail,
  'project-template-load': loadProjectTemplate,
  'project-template-type-tab': type => {
    if (!PROJECT_TYPES.includes(type)) return;
    state.projectTemplateType = type;
    state.projectStageTab = null;
    render();
  },
  'project-new': () => projectForm(),
  'project-import': () => projectImportModal(),
  'project-rename': projectRenameForm,
  'project-advance': projectAdvanceForm,
  'project-list': () => history.state?.fromProjectList ? history.back() : navigate('projects'),
  'project-requirement-add': () => projectRequirementForm(),
  'project-requirement-edit': projectRequirementForm,
  'project-requirement-push-stage': projectRequirementPushStage,
  'project-requirement-push-pending': projectRequirementPushPending,
  'project-remove': projectDeleteForm,
  'demand-catalog-load': loadDemandCatalog,
  'demand-catalog-tab': kind => {
    if (!visibleCatalogTabs().some(([key]) => key === kind)) return;
    state.demandCatalogKind = kind;
    render();
    if (kind === 'workflow') void loadWorkflows();
    if (kind === 'open_api') void loadOpenApiTokens();
    content.querySelector('.catalog-tabs [aria-pressed="true"]')?.focus();
  },
  'open-api-tokens-load': () => loadOpenApiTokens(true),
  'open-api-token-new': () => openApiTokenCreateForm(),
  'open-api-token-revoke': id => {
    const row = (state.openApiTokens ?? []).find(item => same(item.id, id));
    if (!row) return;
    confirmDelete('吊销开放 API 密钥', `确定吊销「${row.name}」（${row.prefix}…）？吊销后使用该密钥的外部看板或 Agent 将立即收到 401 错误。`, async () => {
      const result = await post('/api/admin/open-api-tokens/revoke', { tokenId: row.id });
      state.openApiTokens = (state.openApiTokens ?? []).map(item => same(item.id, row.id) ? result.token : item);
      render();
      toast('API 密钥已吊销。');
    });
  },
  'workflow-load': () => loadWorkflows(true),
  'workflow-new': () => {
    if (!canManageConfig()) return;
    state.workflowDraft = {
      id: null, revision: null, name: '', description: '', default_pri: null,
      nodes: [{ key: 'n1', title: '', desc: '', pri: DEFAULT_TASK_PRIORITY, estimated_hours: null, assignee_id: null, predecessors: [] }]
    };
    state.workflowSelected = 'n1';
    navigate('workflowEditor');
    void loadWorkflowPeople();
  },
  'workflow-edit': id => {
    const row = (state.workflows ?? []).find(item => same(item.id, id));
    if (!row) return;
    state.workflowDraft = {
      id: row.id, revision: row.revision, name: row.name, description: row.description ?? '', default_pri: row.default_pri ?? null,
      nodes: row.nodes.map(node => ({ key: node.key, title: node.title, desc: node.desc, pri: node.pri,
        estimated_hours: node.estimated_hours ?? null, assignee_id: node.assignee_id ?? null, assignee_name: node.assignee_name ?? null,
        predecessors: [] }))
    };
    state.workflowSelected = row.nodes[0]?.key ?? null;
    navigate('workflowEditor');
    void loadWorkflowPeople();
  },
  'workflow-toggle': async id => {
    const row = (state.workflows ?? []).find(item => same(item.id, id));
    if (!row) return;
    const result = await post('/api/admin/workflows/change', { action: 'toggle', id: row.id, revision: row.revision });
    resourceCache.delete('workflows');
    state.workflows = result.workflows;
    render();
    toast(row.enabled ? '任务模板已停用。' : '任务模板已启用。');
  },
  'workflow-delete': id => {
    const row = (state.workflows ?? []).find(item => same(item.id, id));
    if (!row) return;
    confirmDelete('删除任务模板', '确定删除「' + row.name + '」？已经派发出去的任务不受影响。', async () => {
      const result = await post('/api/admin/workflows/change', { action: 'remove', id: row.id });
      resourceCache.delete('workflows');
      state.workflows = result.workflows;
      render();
      toast('任务模板已删除。');
    });
  },
  'workflow-back': () => navigate('demandCatalog'),
  'workflow-save': () => saveWorkflowDraft(),
  'workflow-node-select': key => {
    state.workflowSelected = key;
    render();
  },
  'workflow-node-add-serial': () => addWorkflowNode('serial'),
  'workflow-node-add-parallel': () => addWorkflowNode('parallel'),
  'workflow-node-delete': key => deleteWorkflowNode(key),
  'demand-option-add': kind => {
    const label = catalogLabels[kind];
    modalForm('新增' + label, '', field(label, 'name', '', 'required maxlength="100"'), async values => {
      const name = trimmed(values.name);
      if (!name) throw new Error('请填写名称。');
      await changeDemandOption(kind, 'add', name);
    }, { submit: '添加' });
  },
  'demand-option-remove': id => {
    const [kind, name] = JSON.parse(id);
    const records = kind === 'proposer' ? '需求' : ['project_stage', 'project_manager'].includes(kind) ? '项目' : '任务';
    confirmDelete('删除' + catalogLabels[kind], '确定删除「' + name + '」？已有' + records + '会保留原值。',
      () => changeDemandOption(kind, 'remove', name));
  },
  'person-detail': personDetail, 'person-new': () => personForm(), 'person-edit': id => personForm(getRow('profiles', id)),
  'person-delete': id => {
    const row = getRow('profiles', id);
    confirmDelete('删除成员档案', '确定删除「' + row.display_name + '」的档案？该成员仍可使用原账号登录。', () => removeRow('profiles', row, '成员档案已删除。'));
  },
  'person-status': async id => {
    const row = getRow('profiles', id);
    const status = row.status === '已离职' ? '在职' : '已离职';
    updateRow('profiles', await saveRow('profiles', { status }, id));
    toast('成员档案状态已更新。');
  },
  'account-add': accountAdd, 'account-import': accountImport, 'account-reset': accountReset, 'account-wecom': accountWecom,
  'account-admin-role': changeAccountAdminRole,
  'account-delete': id => {
    const row = getRow('accounts', id);
    confirmDelete('删除成员账号', '确定删除「' + row.account + '」的账号和档案？已登记的任务会保留。', async () => {
      await post('/api/admin/delete-account', { userId: row.id });
      state.accounts = state.accounts.filter(item => !same(item.id, row.id));
      state.profiles = state.profiles.filter(item => !same(item.owner_id, row.id));
      render();
      void refresh();
      toast('账号已删除。');
    });
  },
  catalog, 'catalog-remove': id => {
    const [kind, value] = JSON.parse(id);
    state.catalog[kind] = state.catalog[kind].filter(option => option !== value);
    storeCatalog();
    if (kind === 'teams' && state.filters.peopleTeam === value) state.filters.peopleTeam = '';
    render();
    catalog(kind);
  },
  password: () => passwordForm(), 'switch-user': () => switchUserForm(), 'switch-user-restore': restoreSwitchUser, 'app-update': applyAppUpdate, 'task-attachment-append': id => appendTaskFiles(JSON.parse(id)), 'export-week': exportTasks,
  'extras-home': () => navigate('extras'),
  'personal-transfer-cancel': id => cancelPersonalTransfer(id),
  'personal-transfer-cancel-all': () => cancelPersonalTransfers(),
  'personal-folder-open': async id => {
    state.personalFolderId = id ? Number(id) : null;
    state.personalDrive = null;
    render();
    try { await reloadPersonalDrive(); }
    catch (error) { toast(error.message); }
  },
  'personal-folder-new': () => {
    modalForm('新建文件夹', '文件夹会创建在当前目录中。', field('文件夹名称', 'name', '', 'required maxlength="100"'), async values => {
      const result = await post('/api/personal-folders', { name: values.name, parent_id: state.personalFolderId });
      applyPersonalDrive(result);
      toast('文件夹已创建。');
    }, { submit: '创建' });
  },
  'personal-folder-rename': id => {
    const folder = [...(state.personalDrive?.folders ?? []), ...(state.personalDrive?.breadcrumbs ?? [])].find(item => same(item.id, id));
    modalForm('重命名文件夹', '', field('文件夹名称', 'name', folder?.name ?? '', 'required maxlength="100"'), async values => {
      const result = await post('/api/personal-folders/rename', { id: Number(id), name: values.name });
      if (state.personalFolderId != null && same(state.personalFolderId, id)) {
        await reloadPersonalDrive();
      } else applyPersonalDrive(result);
      toast('文件夹已重命名。');
    }, { submit: '保存' });
  },
  'personal-folder-move': id => {
    const options = personalMoveOptions(id).map(item => `<option value="${text(item.id)}">${text(item.path)}</option>`).join('');
    modalForm('移动文件夹', '请选择目标目录。', `<label>目标目录<select name="parent_id">${options}</select></label>`, async values => {
      const result = await post('/api/personal-folders/move', { id: Number(id), parent_id: values.parent_id });
      if (state.personalFolderId != null && same(state.personalFolderId, id)) await reloadPersonalDrive();
      else applyPersonalDrive(result);
      toast('文件夹已移动。');
    }, { submit: '移动' });
  },
  'personal-folder-delete': id => {
    const folder = (state.personalDrive?.folders ?? []).find(item => same(item.id, id))
      ?? (state.personalDrive?.breadcrumbs ?? []).find(item => same(item.id, id));
    confirmDelete('删除文件夹', '确定删除「' + (folder?.name || '这个文件夹') + '」？其中的子文件夹和文件也会一并删除。', async () => {
      const result = await post('/api/personal-folders/delete', { id: Number(id) });
      if (state.personalFolderId != null && same(state.personalFolderId, id)) {
        state.personalFolderId = result.folder_id ?? null;
      }
      applyPersonalDrive(result);
      toast('文件夹已删除。');
    });
  },
  'personal-file-rename': id => {
    const file = (state.personalDrive?.files ?? []).find(item => item.id === id);
    modalForm('重命名文件', '', field('文件名称', 'name', file?.name ?? '', 'required maxlength="255"'), async values => {
      applyPersonalDrive(await post('/api/personal-files/rename', { id, name: values.name }));
      toast('文件已重命名。');
    }, { submit: '保存' });
  },
  'personal-file-move': id => {
    const options = personalMoveOptions().map(item => `<option value="${text(item.id)}">${text(item.path)}</option>`).join('');
    modalForm('移动文件', '请选择目标目录。', `<label>目标目录<select name="folder_id">${options}</select></label>`, async values => {
      applyPersonalDrive(await post('/api/personal-files/move', { id, folder_id: values.folder_id }));
      toast('文件已移动。');
    }, { submit: '移动' });
  },
  'personal-file-delete': id => {
    const file = (state.personalDrive?.files ?? []).find(item => item.id === id);
    confirmDelete('删除文件', '确定删除「' + (file?.name || '这份文件') + '」？', async () => {
      applyPersonalDrive(await post('/api/personal-files/delete', { id }));
      toast('文件已删除。');
    });
  },
  'attachment-preview': async (_id, button) => {
    if (typeof window.faeDesktop?.previewAttachment !== 'function') {
      toast('当前客户端版本暂不支持直接预览，请更新桌面端或点击下载。');
      return;
    }
    const url = button?.dataset.previewUrl;
    const name = button?.dataset.previewName || '';
    if (!url) return;
    const originalLabel = button.textContent;
    button.textContent = '打开中…';
    try {
      const result = await window.faeDesktop.previewAttachment({ url, name });
      if (!result?.ok) toast(result?.error || '无法使用本机应用打开该文件，请点击下载。');
    } catch {
      toast('无法使用本机应用打开该文件，请点击下载。');
    } finally {
      button.textContent = originalLabel;
    }
  }
};

let switchingUser = false;
async function applyUserSessionSwitch(result, targetUserId) {
  state.user = result.user;
  setAiHelpEnabled(result.aiHelpEnabled === true);
  state.tasks = [];
  state.demands = [];
  state.profiles = [];
  state.accounts = [];
  state.messages = [];
  state.unreadMessages = 0;
  state.projectApplications = [];
  state.taskExtensions = [];
  state.demandCatalog = null;
  state.demandCatalogError = '';
  state.openApiTokens = null;
  state.openApiUsers = [];
  state.openApiTokensError = '';
  if (state.demandCatalogKind === 'open_api' && !primaryAdmin()) state.demandCatalogKind = 'proposer';
  state.workflows = null;
  state.workflowError = '';
  state.workflowDraft = null;
  state.workflowSelected = null;
  state.workflowPeople = [];
  state.projectCatalog = null;
  state.projectCatalogError = '';
  state.projectDetail = null;
  state.projectDetailError = '';
  state.projectTemplate = null;
  state.projectTemplateError = '';
  resetPageData();
  state.filters = { ...defaultFilters, taskScope: admin() ? 'all' : 'mine' };
  state.listPages = { ...firstListPages };
  state.catalog = loadCatalog();
  state.hiddenTaskFields = loadHiddenTaskFields();
  if (!Object.hasOwn(pages, state.page) ||
      ((state.page === 'demandCatalog' || state.page === 'projectConfig') && !canManageConfig()) ||
      (state.page === 'demandApprovals' && !demandApprover())) {
    state.page = 'home';
  }
  for (const openDialog of document.querySelectorAll('dialog[open]')) openDialog.close();
  showWorkspace();
  content.innerHTML = '<p class="empty">正在切换工作视角…</p>';
  await openPage();
  toast(targetUserId == null
    ? '已切回超级管理员账号。'
    : `已切换为「${state.user.name || state.user.account}」视角（对方无感知）。`);
}
async function restoreSwitchUser() {
  if (!canSwitchUser() || !isImpersonating() || switchingUser) return;
  const session = state.user;
  switchingUser = true;
  try {
    const result = await post('/api/switch-user', { userId: null });
    if (state.user !== session) return;
    await applyUserSessionSwitch(result, null);
  } finally {
    switchingUser = false;
  }
}
function switchUserForm() {
  if (!canSwitchUser()) return;
  const currentLabel = `${myName() || state.user.name || state.user.account}（${state.user.account} · ${accountRole(state.user)}）`;
  const leading = isImpersonating()
    ? '<button type="button" class="button" data-action="switch-user-restore">切回超级管理员</button>'
    : '';
  let picker;
  const fields = details([['当前视角', currentLabel]], 'task-form-facts') +
    '<p class="muted text-small" style="margin:0;">仅超级管理员可用，切换后对方不会掉线或收到提示；切换期间保留业务操作权限并禁止修改对方密码。</p>' +
    choiceField('选择目标用户（不含已离职人员）', 'user_id', { inlineList: true }) + choiceStatus;
  const form = modalForm('切换用户视角', '', fields, async () => {
    if (switchingUser) return false;
    const { value: userId } = picker.selection();
    if (!Number.isSafeInteger(userId)) throw new Error('请选择目标用户。');
    picker.close();
    const session = state.user;
    switchingUser = true;
    try {
      const result = await post('/api/switch-user', { userId });
      if (state.user !== session) return false;
      await applyUserSessionSwitch(result, userId);
    } finally {
      switchingUser = false;
    }
    return false;
  }, { submit: '确认切换', leadingActions: leading });
  picker = bindChoice(form.querySelector('[data-choice=user_id]'), { value: null, label: '' }, { clearable: false, closeOnBlur: false });
  const submitButton = form.querySelector('[type=submit]');
  const retry = form.querySelector('[data-choice-retry]');
  const errorEl = form.querySelector('.form-error');
  async function loadSwitchOptions() {
    submitButton.disabled = true;
    retry.hidden = true;
    formError(errorEl, '');
    try {
      const { users = [] } = await request('/api/switch-users', { signal: AbortSignal.timeout(10000) });
      if (!dialog.open || !dialog.contains(form)) return;
      const options = users
        .filter(item => !same(item.id, state.user?.id))
        .map(item => ({
          value: item.id,
          label: `${item.name} · ${item.emp_no}${item.team ? ' · ' + item.team : ''} · ${item.role}`,
          search: [item.account, item.emp_no, item.team, item.duty, item.role, pinyinSearchText(item.name)].filter(Boolean).join(' ')
        }))
        .sort((a, b) => sortZh(a.label, b.label));
      picker.setOptions(options);
      submitButton.disabled = false;
      form.querySelector('[data-choice=user_id] input')?.focus();
    } catch (error) {
      if (!dialog.open || !dialog.contains(form)) return;
      formError(errorEl, error.message);
      retry.hidden = false;
    }
  }
  retry.querySelector('button').addEventListener('click', loadSwitchOptions);
  void loadSwitchOptions();
}

document.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.auth) return setAuthMode(button.dataset.auth);
  if (button.dataset.page) return navigate(button.dataset.page);
  if (state.user && state.page === 'tasks' && Object.hasOwn(taskSortDefaults, button.dataset.taskSort)) return toggleTaskSort(button);
  const activeKey = activePagedListKey();
  if (button.dataset.listStep && state.user && state.page === 'shares') {
    const hadFocus = document.activeElement === button;
    state.listPages.shares += Number(button.dataset.listStep);
    clearTimeout(shareSearchTimer);
    button.disabled = true;
    await loadPageData({ partial: true });
    button.disabled = false;
    if (hadFocus && state.page === 'shares') {
      const pager = $('#share-pagination');
      (pager?.querySelector('[data-list-step="' + button.dataset.listStep + '"]:not(:disabled)')
        ?? pager?.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
    }
    return;
  }
  if (button.dataset.listStep && state.user && activeKey) {
    const hadFocus = document.activeElement === button;
    state.listPages[activeKey] += Number(button.dataset.listStep);
    if (activeKey === 'tasks' || activeKey === 'home') {
      clearTimeout(taskSearchTimer);
      button.disabled = true;
      await loadPageData({ partial: activeKey === 'tasks' });
      button.disabled = false;
      if (hadFocus && activePagedListKey() === activeKey) {
        const pager = $('#' + pagedLists[activeKey].id + '-pagination');
        (pager?.querySelector('[data-list-step="' + button.dataset.listStep + '"]:not(:disabled)')
          ?? pager?.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
      }
    } else {
      const pager = updatePagedList(activeKey);
      if (hadFocus && button.disabled) pager.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
    }
    return;
  }
  const handle = button.hasAttribute('data-copy-code') ? () => copyRecordCode(button) : actions[button.dataset.action];
  if (!handle || !state.user) return;
  button.disabled = true;
  try { await handle(button.dataset.id, button); }
  catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});
function updateFilter(event) {
  const key = event.target.dataset.filter;
  if (!Object.hasOwn(state.filters, key)) return;
  state.filters[key] = event.target.value;
  if (['taskStatus', 'taskKind', 'taskPriority', 'taskStage', 'taskTeam'].includes(key) && state.filters.taskQuick) {
    state.filters.taskQuick = '';
    refreshTaskQuickFilterBar();
  } else if (key === 'taskScope') {
    if (state.filters.taskQuick === 'dispatched' && state.filters.taskScope !== 'all') state.filters.taskQuick = '';
    refreshTaskQuickFilterBar();
  }
  const activeKey = activePagedListKey();
  if (activeKey) {
    state.listPages[activeKey] = 1;
    if (activeKey === 'tasks') {
      clearTimeout(taskSearchTimer);
      refreshVersion++;
      if (key === 'taskQuery') taskSearchTimer = setTimeout(() => void loadPageData({ partial: true }), 250);
      else void loadPageData({ partial: true });
    } else updatePagedList(activeKey);
  } else if (state.page === 'shares') {
    state.listPages.shares = 1;
    clearTimeout(shareSearchTimer);
    refreshVersion++;
    if (key === 'shareQuery') shareSearchTimer = setTimeout(() => void loadPageData({ partial: true }), 250);
    else void loadPageData({ partial: true });
  } else if (state.page === 'projects' && $('#project-rows')) {
    const projects = filteredProjects();
    $('#project-rows').innerHTML = projectRows(projects) || emptyRow(projectHeaders.length, projectListEmpty());
    const count = $('#project-count');
    if (count) count.textContent = projects.length + ' 项';
  } else {
    $('#people-rows').innerHTML = peopleRows() || emptyRow(visiblePeopleHeaders().length, '没有匹配的人员档案。');
  }
}
content.addEventListener('input', event => {
  if (!event.isComposing && !event.target.matches('select')) updateFilter(event);
});
content.addEventListener('compositionend', event => {
  if (event.target.matches('[data-filter=taskQuery], [data-filter=shareQuery]')) updateFilter(event);
  const field = event.target.closest('[data-wf-field]');
  if (field) updateWorkflowField(field);
});
content.addEventListener('input', event => {
  const field = event.target.closest('[data-wf-field]');
  if (field && !event.isComposing) updateWorkflowField(field);
});
content.addEventListener('change', event => {
  const field = event.target.closest('[data-wf-field]');
  if (field) updateWorkflowField(field);
});
content.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  if (event.target.matches('[data-filter=taskQuery]')) {
    clearTimeout(taskSearchTimer);
    void loadPageData({ partial: true });
    return;
  }
  if (event.target.matches('[data-filter=shareQuery]')) {
    clearTimeout(shareSearchTimer);
    void loadPageData({ partial: true });
  }
});
content.addEventListener('click', event => {
  const shareSummary = event.target.closest('.share-card-summary');
  if (shareSummary && !event.target.closest('button, a')) {
    const id = shareSummary.closest('.share-card')?.dataset.shareId;
    if (id) void toggleShareCard(id).catch(error => toast(error.message));
    return;
  }
  const tab = event.target.closest('[data-project-stage-tab]');
  if (tab) selectProjectStageTab(tab);
  const drop = event.target.closest('[data-project-file-drop]');
  if (drop && !drop.disabled) {
    const input = drop.closest('[data-project-file-upload]')?.querySelector('[data-project-file-input]');
    input?.click();
    return;
  }
  const personalDrop = event.target.closest('[data-personal-file-drop]');
  if (personalDrop && !personalDrop.disabled) {
    personalDrop.closest('[data-personal-file-upload]')?.querySelector('[data-personal-file-input]')?.click();
    return;
  }
  const removeFile = event.target.closest('[data-project-file-delete]');
  if (removeFile) {
    void deleteProjectFile(removeFile);
    return;
  }
  const link = event.target.closest('[data-project-link]');
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  history.pushState({ fromProjectList: true }, '', link.href);
  navigate(link.dataset.projectLink);
});
content.addEventListener('change', event => {
  if (event.target.matches('select[data-filter]')) {
    updateFilter(event);
    return;
  }
  if (event.target.matches('[data-project-file-input]')) {
    const files = event.target.files;
    void uploadProjectFiles(files);
    event.target.value = '';
    return;
  }
  if (!event.target.matches('[data-personal-file-input]')) return;
  void uploadPersonalFiles(event.target.files);
  event.target.value = '';
});
content.addEventListener('dragover', event => {
  const drop = event.target.closest('[data-project-file-drop], [data-personal-file-drop]');
  if (!drop) return;
  event.preventDefault();
  if (!drop.disabled) drop.classList.add('dragging');
});
content.addEventListener('dragleave', event => {
  const drop = event.target.closest('[data-project-file-drop], [data-personal-file-drop]');
  if (drop && !drop.contains(event.relatedTarget)) drop.classList.remove('dragging');
});
content.addEventListener('drop', event => {
  const projectDrop = event.target.closest('[data-project-file-drop]');
  if (projectDrop) {
    event.preventDefault();
    projectDrop.classList.remove('dragging');
    if (!projectDrop.disabled) void uploadProjectFiles(event.dataTransfer?.files || []);
    return;
  }
  const personalDrop = event.target.closest('[data-personal-file-drop]');
  if (!personalDrop) return;
  event.preventDefault();
  personalDrop.classList.remove('dragging');
  if (!personalDrop.disabled) void uploadPersonalFiles(event.dataTransfer?.files || []);
});
window.addEventListener('popstate', () => {
  if (!state.user) return;
  const page = linkedProjectPage();
  if (page === 'projectDetail' || (page === 'projectConfig' && canManageConfig())) navigate(page);
  else if (state.page === 'projectDetail' || state.page === 'projectConfig') navigate('projects');
  else if (linkedShareId()) void openLinkedShare();
  else if (dialog.open && dialog.dataset.shareView === 'detail') dialog.close();
});
content.addEventListener('keydown', event => {
  const tab = event.target.closest('[data-project-stage-tab]');
  if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const tabs = [...tab.parentElement.querySelectorAll('[role="tab"]')];
  const index = tabs.indexOf(tab);
  const destination = { ArrowLeft: (index - 1 + tabs.length) % tabs.length, ArrowRight: (index + 1) % tabs.length,
    Home: 0, End: tabs.length - 1 }[event.key];
  selectProjectStageTab(tabs[destination]);
});
dialog.addEventListener('submit', async event => {
  const form = event.target;
  if (form.id !== 'share-tag-form') return;
  event.preventDefault();
  const input = form.elements.name;
  const submit = form.querySelector('button[type="submit"]');
  const error = form.parentElement.querySelector('.form-error');
  if (submit.disabled) return;
  submit.disabled = true;
  formError(error, '');
  try {
    await post('/api/shares/tags', { name: input.value });
    toast('标签已添加。');
    if (state.page === 'shares') await loadPageData({ force: true });
    if (state.page === 'shares') shareTagManageDialog();
  } catch (err) {
    formError(error, err.message);
  } finally {
    submit.disabled = false;
  }
});
content.addEventListener('submit', async event => {
  const form = event.target;
  if (form.id !== 'project-stage-form') return;
  event.preventDefault();
  const submit = form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  const project = state.projectDetail?.project;
  if (!project) return;
  const changes = projectConfigChanges(form, project);
  if (!Object.keys(changes).length) return;
  const errorMessage = form.querySelector('.form-error');
  submit.disabled = true;
  formError(errorMessage, '');
  try { await changeProject('update', project.id, changes); }
  catch (error) { formError(errorMessage, error.message); }
  finally { submit.disabled = false; }
});
setInterval(() => {
  updateTaskClocks();
  if (!state.user || document.hidden) return;
  void loadBadges();
  if (state.page === 'tasks' || state.page === 'home') void loadPageData({ partial: state.page === 'tasks' });
}, 60_000);
document.addEventListener('visibilitychange', updateTaskClocks);
for (const eventName of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'input', 'change']) {
  window.addEventListener(eventName, () => { lastActivityAt = Date.now(); }, { passive: true, capture: true });
}
void checkAppVersion();
setInterval(checkAppVersion, UPDATE_POLL_MS);
setInterval(maybeAutoUpdate, 10_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void checkAppVersion();
});
window.addEventListener('focus', () => { void checkAppVersion(); });
bindPlanHours(taskStartDialog.querySelector('[name=plan_hours]'), updateStartDialogDuePreview);
taskStartDialog.querySelector('[data-start-cancel]').addEventListener('click', () => taskStartDialog.close('cancel'));
taskStartDialog.addEventListener('submit', event => {
  const input = event.target.elements.plan_hours;
  if (selectedStart() != null && !(Date.parse(selectedStart()) > Date.parse(estimatedTaskStart()))) {
    event.preventDefault();
    $('#schedule-date').setCustomValidity('请选择未来的开始时间。');
    $('#schedule-date').reportValidity();
    return;
  }
  if (startDialogContext && plannedCompletion(estimatedTaskStart(), workDurationHours(input))) return;
  event.preventDefault();
  input.setCustomValidity('请填写有效的计划投入工时，至少为 1 分钟。');
  input.reportValidity();
});
taskStartDialog.querySelector('[name=plan_hours]').addEventListener('input', event => event.target.setCustomValidity(''));
for (const button of taskUploadHistoryDialog.querySelectorAll('[data-upload-history-close]')) {
  button.addEventListener('click', () => taskUploadHistoryDialog.close());
}
$('#task-upload-history-body').addEventListener('click', async event => {
  const button = event.target.closest('[data-upload-delete]');
  if (!button || button.disabled || uploadHistoryTaskId == null) return;
  const task = getRow('tasks', uploadHistoryTaskId);
  const fileId = button.dataset.uploadDelete;
  const file = task.attachments.find(item => item.id === fileId && item.kind === 'delivery');
  if (!file) return;
  if (task.status === '已完成' && !task.attachments.some(item => item.kind === 'delivery' && item.id && item.id !== fileId)) {
    window.alert('这是已完成任务的最后一份交付文件。请先由任务负责人补传正确文件，再删除这份文件。');
    return;
  }
  if (!window.confirm(`确定删除交付文件「${file.name}」？`)) return;
  const session = state.user;
  button.disabled = true;
  try {
    const result = await post('/api/tasks/attachments/delete', { taskId: task.id, fileId });
    if (state.user !== session) return;
    await applySavedTask(result.task);
    const updated = normalizeTask(result.task);
    updateTaskUploadHistoryCount(updated);
    if (taskUploadHistoryDialog.open) renderTaskUploadHistory(task.id);
    toast('交付文件已删除。');
  } catch (error) {
    toast(error.message);
    if (error.status === 403 || error.status === 404 || error.status === 409) {
      if (state.user) await refresh();
      if (taskUploadHistoryDialog.open && state.user) {
        try { renderTaskUploadHistory(task.id); } catch { taskUploadHistoryDialog.close(); }
      }
    }
  } finally {
    button.disabled = false;
  }
});
for (const button of taskHistoryDialog.querySelectorAll('[data-task-history-close]')) {
  button.addEventListener('click', () => taskHistoryDialog.close());
}
for (const exceptionDialog of [taskExceptionDialog, taskExceptionHistoryDialog]) {
  for (const button of exceptionDialog.querySelectorAll('[data-task-exception-close]')) {
    button.addEventListener('click', () => exceptionDialog.close());
  }
}
taskExceptionDialog.addEventListener('cancel', event => {
  if (taskExceptionDialog.querySelector('form').dataset.pending) event.preventDefault();
});
projectTemplateConfirmDialog.addEventListener('cancel', event => {
  event.preventDefault();
  projectTemplateConfirmDialog.close('cancel');
});
dialog.addEventListener('cancel', event => {
  if (dialog.dataset.locked === 'true') event.preventDefault();
});
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  const view = dialog.dataset.shareView;
  dialog.replaceChildren();
  dialog.classList.remove('share-rank-dialog');
  delete dialog.dataset.shareView;
  if (view === 'detail') clearShareLink();
});
guidelinesDialog.addEventListener('cancel', event => event.preventDefault());
guidelinesDialog.addEventListener('close', () => {
  if (!guidelinesDialog.open) guidelinesBody.replaceChildren();
});
guidelinesBody.addEventListener('scroll', unlockGuidelinesConfirmation, { passive: true });
window.addEventListener('resize', unlockGuidelinesConfirmation);
guidelinesConfirm.addEventListener('click', async () => {
  if (guidelinesConfirm.disabled || !guidelinesReachedEnd) return;
  const message = $('#guidelines-confirm-error');
  const session = state.user;
  guidelinesConfirm.disabled = true;
  formError(message, '');
  try {
    await post('/api/guidelines/acknowledge');
    if (session !== state.user) return;
    state.guidelinesPending = false;
    guidelinesDialog.close();
    if (linkedShareId() !== null) void openLinkedShare();
  } catch (error) {
    if (session === state.user) {
      formError(message, error.message);
      guidelinesConfirm.disabled = false;
    }
  }
});
$('#auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = $('#auth-submit');
  const values = Object.fromEntries(new FormData(form));
  const mode = state.mode;
  submit.disabled = true;
  formError($('#auth-error'), '');
  try {
    const result = await post(mode === 'register' ? '/api/register' : '/api/login', { ...values, account: trimmed(values.account) });
    if (!result?.user) throw new Error('服务器没有返回账号信息。');
    form.reset();
    await enter(result);
  } catch (error) {
    showAuth(error.message);
    if (mode !== 'login') {
      setAuthMode(mode);
      formError($('#auth-error'), error.message);
      if (error.status === 403) void loadAuthOptions();
    }
    form.elements.account.value = values.account;
    if (values.name) form.elements.name.value = values.name;
  } finally {
    submit.disabled = false;
  }
});

const customSelectChevron = '<svg class="custom-select-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 6.25L8 10.25L12 6.25" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const customSelectCheck = '<svg class="custom-select-check" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.2L6.5 11.2L12.5 5.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
let activeCustomSelect = null;

function closeActiveCustomSelect() {
  if (!activeCustomSelect) return;
  const { menu, trigger, cleanup } = activeCustomSelect;
  activeCustomSelect = null;
  menu.remove();
  trigger.setAttribute('aria-expanded', 'false');
  cleanup?.();
}

function enhanceSelect(select) {
  if (!select || select.dataset.customSelect === '1' || select.multiple || select.size > 1) return;
  select.dataset.customSelect = '1';
  const wrap = document.createElement('div');
  wrap.className = 'custom-select';
  select.parentNode?.insertBefore(wrap, select);
  wrap.appendChild(select);
  select.classList.add('custom-select-native');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'custom-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  if (select.getAttribute('aria-label')) trigger.setAttribute('aria-label', select.getAttribute('aria-label'));
  trigger.innerHTML = `<span class="custom-select-value"></span>${customSelectChevron}`;
  wrap.appendChild(trigger);
  const valueEl = trigger.querySelector('.custom-select-value');

  function sync() {
    const chosen = select.selectedOptions?.[0] ?? select.options[select.selectedIndex] ?? null;
    valueEl.textContent = chosen ? chosen.textContent : '';
    valueEl.classList.toggle('is-placeholder', Boolean(chosen && chosen.disabled && chosen.value === ''));
    trigger.disabled = select.disabled;
  }
  sync();
  select.addEventListener('change', sync);
  const attrObserver = new MutationObserver(sync);
  attrObserver.observe(select, { attributes: true, attributeFilter: ['disabled'], childList: true, subtree: true });

  function open() {
    if (select.disabled) return;
    if (activeCustomSelect?.select === select) {
      closeActiveCustomSelect();
      return;
    }
    closeActiveCustomSelect();
    const menu = document.createElement('ul');
    menu.className = 'custom-select-menu';
    menu.setAttribute('role', 'listbox');
    const items = [...select.options];
    let activeIndex = Math.max(0, items.findIndex(opt => opt.selected && !opt.disabled));
    menu.innerHTML = items.map((opt, idx) =>
      `<li class="custom-select-option${idx === activeIndex ? ' is-active' : ''}" role="option" data-idx="${idx}" aria-selected="${opt.selected}"${opt.disabled ? ' aria-disabled="true"' : ''}><span>${text(opt.textContent)}</span>${customSelectCheck}</li>`
    ).join('');
    const host = select.closest('dialog[open]') || document.body;
    host.appendChild(menu);

    const rect = trigger.getBoundingClientRect();
    const menuWidth = Math.max(rect.width, 132);
    menu.style.minWidth = `${Math.round(menuWidth)}px`;
    const menuRect = menu.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < Math.min(menuRect.height, 260) && spaceAbove > spaceBelow;
    const top = openUp
      ? Math.max(8, rect.top - Math.min(menuRect.height, 260) - 6)
      : Math.min(window.innerHeight - 40, rect.bottom + 6);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(menuRect.width, menuWidth) - 8));
    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
    trigger.setAttribute('aria-expanded', 'true');
    menu.children[activeIndex]?.scrollIntoView({ block: 'nearest' });

    function choose(index) {
      const opt = items[index];
      if (!opt || opt.disabled) return;
      const changed = select.value !== opt.value;
      select.value = opt.value;
      sync();
      closeActiveCustomSelect();
      trigger.focus({ preventScroll: true });
      if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function move(delta) {
      if (!items.length) return;
      let next = activeIndex;
      for (let i = 0; i < items.length; i++) {
        next = (next + delta + items.length) % items.length;
        if (!items[next].disabled) break;
      }
      menu.children[activeIndex]?.classList.remove('is-active');
      activeIndex = next;
      const node = menu.children[activeIndex];
      if (node) {
        node.classList.add('is-active');
        node.scrollIntoView({ block: 'nearest' });
      }
    }

    menu.addEventListener('mousedown', event => event.preventDefault());
    menu.addEventListener('click', event => {
      const li = event.target.closest('[data-idx]');
      if (li) choose(Number(li.dataset.idx));
    });

    const onDocDown = event => {
      if (!menu.contains(event.target) && !trigger.contains(event.target)) closeActiveCustomSelect();
    };
    const onKey = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeActiveCustomSelect();
        trigger.focus({ preventScroll: true });
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        move(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        move(-1);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        choose(activeIndex);
      }
    };
    const onScroll = event => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      closeActiveCustomSelect();
    };
    document.addEventListener('mousedown', onDocDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', closeActiveCustomSelect);
    window.addEventListener('scroll', onScroll, true);

    activeCustomSelect = {
      select, menu, trigger,
      cleanup: () => {
        document.removeEventListener('mousedown', onDocDown, true);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', closeActiveCustomSelect);
        window.removeEventListener('scroll', onScroll, true);
      }
    };
  }

  trigger.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    open();
  });
  trigger.addEventListener('keydown', event => {
    if (activeCustomSelect?.select === select) return;
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      open();
    }
  });
}

function enhanceSelectsIn(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  if (root.tagName === 'SELECT') enhanceSelect(root);
  root.querySelectorAll('select:not([data-custom-select="1"])').forEach(enhanceSelect);
}

new MutationObserver(mutations => {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (node.nodeType === 1) enhanceSelectsIn(node);
    }
  }
}).observe(document.body, { childList: true, subtree: true });
enhanceSelectsIn(document.body);

try {
  const result = await request('/api/me', { silentSession: true });
  if (result?.user) await enter(result);
  else showAuth();
} catch (error) {
  showAuth(error.message);
}
