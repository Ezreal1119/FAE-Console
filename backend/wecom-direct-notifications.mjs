import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { RequestError } from './store.mjs';
import { addWorkingDuration, effectiveTaskDeadline, formatPlanningTime, formatWorkingDuration, normalizeTaskPriority } from '../public/task-planning.mjs';

const lifetimeMs = 24 * 60 * 60_000;
const leaseMs = 60_000;
const retryDelays = [15_000, 60_000, 300_000];
const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(value).digest();
const TASK_KIND_LABELS = { L: '临时任务', W: '日常任务', P: '项目任务' };
const APPROVAL_STATUS_LABELS = { pending: '待审核', approved: '已通过', rejected: '已驳回' };
const APP_ORIGIN = 'https://fae-work-console.patrick-shenzhen.cn/';

export function readWecomDirectConfig(env) {
  const mode = env.WECOM_DM_MODE?.trim() || 'off';
  if (mode === 'off') return null;
  if (!['shared_bot', 'self_bot'].includes(mode)) throw new Error('WECOM_DM_MODE 须为 off、shared_bot 或 self_bot。');
  const token = env.WECOM_DM_API_TOKEN?.trim();
  if (!/^[\x21-\x7e]{32,256}$/.test(token ?? '')) throw new Error('请配置有效的 WECOM_DM_API_TOKEN（至少 32 字符）。');
  const port = Number(env.WECOM_DM_PORT || 4174);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WECOM_DM_PORT 无效。');
  const testUserId = env.WECOM_DM_TEST_USER_ID?.trim();
  if (testUserId && !userIdPattern.test(testUserId)) throw new Error('WECOM_DM_TEST_USER_ID 无效。');
  return { mode, token, port, testUserId };
}

function boundRecipient(db, userId) {
  const recipient = db.users.find(user => user.id === userId)?.wecom_userid;
  if (!userIdPattern.test(recipient ?? '') || db.profiles.some(person => person.owner_id === userId && person.status === '已离职')) return null;
  return recipient;
}

function escapeMd(value, maxLen = 160) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  const clipped = chars.length > maxLen ? chars.slice(0, maxLen).join('') + '…' : clean;
  return clipped.replace(/[\\<>`*_~[\]]/g, '\\$&');
}

function userDisplayName(db, userId) {
  if (!Number.isSafeInteger(userId) || userId < 1) return null;
  const profile = (db.profiles ?? []).find(person => person.owner_id === userId);
  if (profile?.display_name) return profile.display_name;
  const account = (db.users ?? []).find(user => user.id === userId);
  return account?.name || null;
}

function priorityTag(priority) {
  const pri = normalizeTaskPriority(priority) || '中';
  const dot = { 立即: '🔴 ', 很高: '🔴 ', 高: '🟠 ', 中: '🔵 ', 低: '🟢 ' }[pri] || '';
  return `${dot}${escapeMd(pri, 10)}`;
}

function noticeIcon(message) {
  if (message.category === 'task_extension') return '⏳';
  if (message.category === 'project_approval') return '🏗️';
  if (message.category === 'demand_approval') return '📝';
  if (message.event === 'completed') return '✅';
  if (message.event === 'deleted') return '🗑️';
  if (message.event === 'extended') return '⏳';
  if (message.event === 'exception_report') return '⚠️';
  if (message.event === 'exception_resolve') return '🟢';
  if (message.event === 'exception_reject') return '❌';
  if (message.event === 'transferred_in' || message.event === 'transferred_out' || message.event === 'transferred_notice') return '🔁';
  return '📋';
}

function resolveProjectStage(db, record) {
  if (!record) return null;
  if (record.project_stage) return record.project_stage;
  const list = db.projects ?? [];
  let project = Number.isSafeInteger(record.project_id) ? list.find(item => item.id === record.project_id) : null;
  if (!project && typeof record.proj === 'string' && record.proj) {
    const matches = list.filter(item => item.name === record.proj);
    if (matches.length === 1) project = matches[0];
  }
  return project ? (project.stage || '立项') : null;
}

function buildTaskLines(db, task, at, message) {
  const demand = task.demand_id != null ? (db.demands ?? []).find(item => item.id === task.demand_id) : null;
  const lastException = db.taskExceptions?.[task.id]?.rows.at(-1);
  const activeException = lastException && !lastException.ended_at ? lastException : null;
  const projectStage = resolveProjectStage(db, task) || resolveProjectStage(db, demand);
  const lines = [];
  const projText = task.proj ? `${escapeMd(task.proj, 60)}${task.project_type ? `（${escapeMd(task.project_type, 20)}）` : ''}` : '—';
  lines.push(`> **所属项目**：${projText}${projectStage ? `　｜　**项目阶段**：${escapeMd(projectStage, 30)}` : ''}`);
  const kindLabel = TASK_KIND_LABELS[task.task_kind] || '任务';
  lines.push(`> **任务类型**：${kindLabel}　｜　**优先级**：${priorityTag(task.pri)}`);
  const metaParts = [];
  if (task.device_type) metaParts.push(`**设备类型**：${escapeMd(task.device_type, 40)}`);
  metaParts.push(`**当前状态**：${escapeMd(task.status || '待规划', 20)}`);
  if (activeException) metaParts.push('**异常中**');
  lines.push(`> ${metaParts.join('　｜　')}`);
  const ownerName = userDisplayName(db, task.assignee_id) || task.owner_name || '未分配';
  const dispatcherName = userDisplayName(db, task.creator_id ?? task.owner_id);
  const peopleParts = [`**负责人**：${escapeMd(ownerName, 30)}`];
  if (dispatcherName) peopleParts.push(`**派发人**：${escapeMd(dispatcherName, 30)}`);
  lines.push(`> ${peopleParts.join('　｜　')}`);
  if (task.status === '等待前置') {
    if (task.estimated_hours != null) {
      lines.push(`> **预计工时**：${task.estimated_hours}h（前置完成后激活）`);
    } else {
      lines.push('> **阶段进度**：等待前置任务完成后激活');
    }
  } else if (task.status === '待规划') {
    if (task.schedule_due_at) {
      lines.push(`> **排期截止**：${escapeMd(formatPlanningTime(task.schedule_due_at, at), 40)}`);
    } else if (task.response_due_at) {
      lines.push(`> **响应截止**：${escapeMd(formatPlanningTime(task.response_due_at, at), 40)}`);
    }
    if (task.estimated_hours != null) {
      lines.push(`> **预计工时**：${task.estimated_hours}h（规划时锁定）`);
    }
  } else {
    const timeParts = [];
    if (task.planned_start_at) timeParts.push(`**计划开始**：${escapeMd(formatPlanningTime(task.planned_start_at, at), 40)}`);
    if (task.planned_hours != null) {
      const tag = task.auto_planned ? '（自动规划）' : task.early_started ? '（提前开始）' : '';
      timeParts.push(`**计划工时**：${task.planned_hours}h${tag}`);
    }
    const due = effectiveTaskDeadline({ ...task, exception_active: activeException }, at);
    if (due) timeParts.push(`**${activeException ? '预计交期' : '计划完成'}**：${escapeMd(formatPlanningTime(due, at), 40)}`);
    else if (task.early_started && task.status !== '已完成' && task.planned_hours != null) {
      timeParts.push(`**计划完成**：前置完成后 +${task.planned_hours}h`);
    }
    if (timeParts.length) lines.push(`> ${timeParts.join('　｜　')}`);
    if (activeException) {
      const reasonText = activeException.reason ? `（原因：${escapeMd(activeException.reason, 80)}）` : '';
      lines.push(`> **异常冻结**：${escapeMd(formatPlanningTime(activeException.started_at, at), 40)} 起${reasonText}`);
    } else if (lastException && (message?.event === 'exception_resolve' || message?.event === 'exception_reject')) {
      const outcomeLabel = lastException.outcome === 'rejected' ? '异常驳回' : '异常解除';
      const shiftLabel = lastException.applied_ms > 0
        ? `交期顺延 ${formatWorkingDuration(lastException.applied_ms)}`
        : '交期未顺延';
      lines.push(`> **${outcomeLabel}**：冻结 ${formatWorkingDuration(lastException.frozen_ms)}（${shiftLabel}）`);
    }
    if (task.status === '已完成') {
      const completionParts = [];
      if (task.completion_timings?.delivery_ms != null) {
        completionParts.push(`**交付总用时**：${formatWorkingDuration(task.completion_timings.delivery_ms)}`);
      } else if (task.hours != null) {
        completionParts.push(`**历史投入工时**：${task.hours}h`);
      }
      if (task.completion_timings?.exception_ms > 0) {
        completionParts.push(`**累计异常时间**：${formatWorkingDuration(task.completion_timings.exception_ms)}`);
      }
      if (task.overdue_ms > 0) {
        completionParts.push(`**累计逾期时间**：${formatWorkingDuration(task.overdue_ms)}`);
      }
      if (task.result) completionParts.push(`**完成结果**：${escapeMd(task.result, 80)}`);
      if (completionParts.length) lines.push(`> ${completionParts.join('　｜　')}`);
    }
  }
  if (demand) {
    const srcParts = [];
    if (demand.proposer) srcParts.push(escapeMd(demand.proposer, 30));
    if (demand.code) srcParts.push(escapeMd(demand.code, 40));
    if (srcParts.length) lines.push(`> **需求来源**：${srcParts.join(' · ')}`);
  }
  if (task.desc) {
    lines.push(`> **任务描述**：${escapeMd(task.desc, 120)}`);
  }
  return lines;
}

function buildDemandLines(db, demand, at) {
  const lines = [];
  const projectStage = resolveProjectStage(db, demand);
  lines.push(`> **所属项目**：${escapeMd(demand.proj || '—', 60)}${projectStage ? `　｜　**项目阶段**：${escapeMd(projectStage, 30)}` : ''}`);
  const proposer = escapeMd(demand.proposer || '—', 30);
  const creator = escapeMd(userDisplayName(db, demand.creator_id ?? demand.owner_id) || demand.owner_name || '—', 30);
  lines.push(`> **需求提出方**：${proposer}　｜　**申请人**：${creator}`);
  const dispatcher = userDisplayName(db, demand.dispatcher_id);
  const statusLabel = APPROVAL_STATUS_LABELS[demand.approval_status || 'approved'] || '待审核';
  const row3 = [];
  if (dispatcher) row3.push(`**委托派发人**：${escapeMd(dispatcher, 30)}`);
  row3.push(`**审核状态**：${statusLabel}`);
  lines.push(`> ${row3.join('　｜　')}`);
  const timeParts = [];
  if (demand.created_at) timeParts.push(`**创建时间**：${escapeMd(formatPlanningTime(demand.created_at, at), 40)}`);
  if (demand.approved_at) timeParts.push(`**审核时间**：${escapeMd(formatPlanningTime(demand.approved_at, at), 40)}`);
  if (timeParts.length) lines.push(`> ${timeParts.join('　｜　')}`);
  if (demand.descr) lines.push(`> **需求说明**：${escapeMd(demand.descr, 120)}`);
  if (demand.reject_reason) lines.push(`> **驳回原因**：${escapeMd(demand.reject_reason, 120)}`);
  return lines;
}

function buildProjectAppLines(db, app) {
  const lines = [];
  const kindLabel = app.kind === 'advance'
    ? `推进阶段（${escapeMd(app.from_stage || '—', 20)} → ${escapeMd(app.to_stage || '—', 20)}）`
    : app.kind === 'push_requirement'
      ? `推送阶段需求（${escapeMd(app.stage || '—', 20)} · ${escapeMd(app.requirement_code || '—', 30)}）`
      : '新建项目';
  lines.push(`> **申请类型**：${kindLabel}`);
  lines.push(`> **项目名称**：${escapeMd(app.name || '—', 60)}（${escapeMd(app.project_type || '标准项目', 20)}）`);
  const row3 = [];
  if (app.device_type) row3.push(`**设备类型**：${escapeMd(app.device_type, 30)}`);
  if (app.project_manager) row3.push(`**项目经理**：${escapeMd(app.project_manager, 30)}`);
  if (row3.length) lines.push(`> ${row3.join('　｜　')}`);
  const npiName = userDisplayName(db, app.npi_manager_id);
  const row4 = [];
  if (npiName) row4.push(`**NPI**：${escapeMd(npiName, 30)}`);
  if (app.applicant_name) row4.push(`**申请人**：${escapeMd(app.applicant_name, 30)}`);
  if (row4.length) lines.push(`> ${row4.join('　｜　')}`);
  if (app.requirement_summary) lines.push(`> **需求内容**：${escapeMd(app.requirement_summary, 120)}`);
  if (app.reject_reason) lines.push(`> **驳回原因**：${escapeMd(app.reject_reason, 120)}`);
  return lines;
}

function buildExtensionLines(db, app, at) {
  const task = (db.tasks ?? []).find(item => item.id === app.task_id);
  const lastException = task ? db.taskExceptions?.[task.id]?.rows.at(-1) : null;
  const isFrozen = Boolean(lastException && !lastException.ended_at);
  const pendingDue = app.status === 'pending' ? task?.planned_due_at : null;
  const newDue = pendingDue
    ? addWorkingDuration(Date.parse(pendingDue), Math.round(app.extend_hours * 60) * 60_000)
    : app.new_planned_due_at;
  const lines = [];
  const headParts = [`**任务编号**：${escapeMd(app.task_code || '—', 40)}`];
  if (app.proj) headParts.push(`**项目**：${escapeMd(app.proj, 40)}`);
  if (isFrozen && app.status === 'pending') headParts.push('**任务异常冻结中**');
  lines.push(`> ${headParts.join('　｜　')}`);
  lines.push(`> **延长工时**：+${app.extend_hours}h（${app.prev_planned_hours ?? 0}h → ${app.new_planned_hours ?? 0}h）`);
  if (newDue) {
    lines.push(`> **调整后交期**：${escapeMd(formatPlanningTime(newDue, at), 40)}`);
  }
  const people = [];
  if (app.owner_name) people.push(`**负责人**：${escapeMd(app.owner_name, 30)}`);
  if (app.applicant_name) people.push(`**申请人**：${escapeMd(app.applicant_name, 30)}`);
  if (people.length) lines.push(`> ${people.join('　｜　')}`);
  if (app.reason) lines.push(`> **延期原因**：${escapeMd(app.reason, 120)}`);
  if (app.reject_reason) lines.push(`> **驳回原因**：${escapeMd(app.reject_reason, 120)}`);
  return lines;
}

function renderNotice(db, message, at) {
  const url = new URL(APP_ORIGIN);
  let linkLabel = '打开工程小管家';
  let detailLines = [];

  if (message.target_type === 'task' && Number.isSafeInteger(message.target_id)) {
    url.searchParams.set('task', message.target_id);
    linkLabel = '查看任务详情';
    const task = (db.tasks ?? []).find(item => item.id === message.target_id);
    if (task) detailLines = buildTaskLines(db, task, at, message);
  } else if (message.target_type === 'demand' && Number.isSafeInteger(message.target_id)) {
    if (message.event === 'submitted') {
      url.searchParams.set('page', 'demandApprovals');
      url.searchParams.set('tab', 'demands');
      url.searchParams.set('demand', message.target_id);
      linkLabel = '前往「审核事项」';
    } else {
      url.searchParams.set('demand', message.target_id);
      linkLabel = '查看需求详情';
    }
    const demand = (db.demands ?? []).find(item => item.id === message.target_id);
    if (demand) detailLines = buildDemandLines(db, demand, at);
  } else if (message.target_type === 'project_application' && Number.isSafeInteger(message.target_id)) {
    url.searchParams.set('page', 'demandApprovals');
    url.searchParams.set('tab', 'projects');
    url.searchParams.set('projectApp', message.target_id);
    linkLabel = '前往「审核事项」';
    const app = (db.projectApplications ?? []).find(item => item.id === message.target_id);
    if (app) detailLines = buildProjectAppLines(db, app);
  } else if (message.target_type === 'task_extension' && Number.isSafeInteger(message.target_id)) {
    url.searchParams.set('page', 'demandApprovals');
    url.searchParams.set('tab', 'extensions');
    url.searchParams.set('extensionApp', message.target_id);
    linkLabel = '前往「审核事项」';
    const app = (db.taskExtensions ?? []).find(item => item.id === message.target_id);
    if (app) detailLines = buildExtensionLines(db, app, at);
  } else if (message.target_type === 'project' && Number.isSafeInteger(message.target_id)) {
    url.searchParams.set('project', message.target_id);
    linkLabel = '查看项目详情';
    const project = (db.projects ?? []).find(item => item.id === message.target_id);
    if (project) {
      detailLines = [
        `> **项目名称**：${escapeMd(project.name, 60)}（${escapeMd(project.project_type || '标准项目', 20)}）`,
        `> **当前阶段**：${escapeMd(project.stage || '立项', 20)}${project.device_type ? `　｜　**设备类型**：${escapeMd(project.device_type, 30)}` : ''}`
      ];
    }
  }

  const icon = noticeIcon(message);
  const title = escapeMd(message.title || '新通知', 100);
  const body = escapeMd(message.body || '', 300);
  const sections = [`${icon} **${title}**`];
  if (detailLines.length) sections.push(detailLines.join('\n'));
  if (body) sections.push(body);
  sections.push(`[👉 ${linkLabel}](${url.href})`);
  return sections.join('\n\n');
}

export function openWecomDirectNotifications(store, config, clock = Date.now) {
  const authHeader = digest('Bearer ' + config.token);
  const allowed = recipient => !config.testUserId || recipient === config.testUserId;
  const ready = (job, now) => job.status === 'pending' && job.availableAt <= now && (!job.leaseUntil || job.leaseUntil <= now);

  return {
    authorize(header) {
      return typeof header === 'string' && timingSafeEqual(digest(header), authHeader);
    },

    enqueue(db, message) {
      const recipient = boundRecipient(db, message.recipient_id);
      if (!recipient || !allowed(recipient)) return;
      const timestamp = clock();
      (db.wecomDirectDeliveries ??= []).push({
        id: randomUUID(), messageId: message.id, accountId: message.recipient_id, recipient,
        text: renderNotice(db, message, timestamp), status: 'pending', attempts: 0, availableAt: timestamp, expiresAt: timestamp + lifetimeMs
      });
    },

    claim() {
      const now = clock();
      if (!store.read().wecomDirectDeliveries?.some(job => job.expiresAt <= now || ready(job, now))) return { notice: null };
      return store.update(db => {
        db.wecomDirectDeliveries = db.wecomDirectDeliveries.filter(job => job.expiresAt > now);
        for (const job of db.wecomDirectDeliveries) {
          if (!ready(job, now)) continue;
          if (!allowed(job.recipient) || boundRecipient(db, job.accountId) !== job.recipient) {
            job.status = 'skipped';
            continue;
          }
          job.claim = randomUUID();
          job.leaseUntil = now + leaseMs;
          return { notice: { id: job.id, claim: job.claim, recipient: job.recipient, text: job.text } };
        }
        return { notice: null };
      });
    },

    acknowledge({ id, claim, outcome }) {
      if (typeof id !== 'string' || !uuidPattern.test(id) || typeof claim !== 'string' || !uuidPattern.test(claim) ||
          !['sent', 'retry'].includes(outcome)) throw new RequestError(400, '通知回执参数无效。');
      const job = store.read().wecomDirectDeliveries?.find(item => item.id === id);
      const now = clock();
      if (job?.claim === claim && job.status === 'sent' && outcome === 'sent') return {};
      if (!job || job.claim !== claim || job.status !== 'pending' || job.leaseUntil <= now || job.expiresAt <= now) {
        throw new RequestError(409, '通知领取已失效。');
      }
      return store.update(db => {
        const current = db.wecomDirectDeliveries.find(item => item.id === id);
        if (outcome === 'sent') {
          current.status = 'sent';
        } else {
          const delay = retryDelays[current.attempts++];
          if (delay === undefined) current.status = 'failed';
          else current.availableAt = now + delay;
          delete current.claim;
          delete current.leaseUntil;
        }
        return {};
      });
    }
  };
}
