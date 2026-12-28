export const DEFAULT_TASK_PRIORITY = '低';
export const PRIORITY_RESPONSE_HOURS = { 低: null, 中: 8, 高: 4, 很高: 2, 立即: 1 };
export const TASK_PRIORITIES = Object.keys(PRIORITY_RESPONSE_HOURS);
export const TASK_KINDS = { L: '临时任务', W: '工作任务', P: '项目任务' };
export const ACTIVE_TASK_STATUSES = ['开发中', '测试验证'];
export const normalizeTaskPriority = priority => priority === '极高' ? '很高' : priority;

const minuteMs = 60_000;
const dayMinutes = 24 * 60;
const shanghaiOffset = 8 * 60;
const workPeriods = [[9 * 60, 12 * 60], [13 * 60 + 30, 18 * 60]];
const workingWeekdays = [1, 2, 3, 4, 5];
const monthlyWorkingWeekday = 6;
const gregorianCycleDays = 146_097;
const workdayMinutes = workPeriods.reduce((total, [opens, closes]) => total + closes - opens, 0);
export const WORKDAY_HOURS = workdayMinutes / 60;
export const SCHEDULE_HOURS = 2 * WORKDAY_HOURS;
const cycleWorkMinutes = (gregorianCycleDays / 7 * workingWeekdays.length + 400 * 12) * workdayMinutes;
const dayMs = dayMinutes * minuteMs;
const offsetMs = shanghaiOffset * minuteMs;
const cycleMs = gregorianCycleDays * dayMs;
const cycleWorkMs = cycleWorkMinutes * minuteMs;

const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const weekPrefixes = ['本', '下', '下下'];

export function describeWorkSchedule() {
  const formatTime = minutes => [Math.floor(minutes / 60), minutes % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  return [
    '工作日：' + workingWeekdays.map(day => weekdays[day]).join('、') + '及每月最后一个' + weekdays[monthlyWorkingWeekday],
    '工作时段（北京时间）：' + workPeriods.map(period => period.map(formatTime).join('–')).join('、'),
    '工时单位：1 个工作日 = ' + WORKDAY_HOURS + ' 小时'
  ].join('\n');
}

function shanghaiMondayDay(date) {
  const dayIndex = Math.floor(date.getTime() / (dayMinutes * minuteMs));
  return dayIndex - ((date.getUTCDay() + 6) % 7);
}

export function formatPlanningTime(timestamp, nowMs = Date.now()) {
  const date = new Date(Date.parse(timestamp) + shanghaiOffset * minuteMs);
  if (!Number.isFinite(date.getTime())) return '';
  const iso = date.toISOString();
  const today = new Date(nowMs + shanghaiOffset * minuteMs);
  const weekDiff = (shanghaiMondayDay(date) - shanghaiMondayDay(today)) / 7;
  if (weekDiff >= 0 && weekDiff <= 2) {
    return `${iso.slice(0, 10)}（${weekPrefixes[weekDiff]}${weekdays[date.getUTCDay()]}）${iso.slice(11, 16)}`;
  }
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

export function taskWeekRange(at = Date.now()) {
  const monday = shanghaiMondayDay(new Date(at + offsetMs));
  return [monday, monday + 6].map(day => new Date(day * dayMs).toISOString().slice(0, 10));
}

function legacyTaskDate(date, reference = '') {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return date;
  if (!/^\d{2}-\d{2}$/.test(date || '')) return '';
  const at = reference ? Date.parse(reference) : Date.now();
  if (!Number.isFinite(at)) return '';
  const year = new Date(at + offsetMs).getUTCFullYear();
  const candidates = [year - 1, year, year + 1].map(value => value + '-' + date);
  return candidates
    .filter(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value)
    .sort((a, b) => Math.abs(Date.parse(a + 'T00:00:00+08:00') - at) - Math.abs(Date.parse(b + 'T00:00:00+08:00') - at))[0] ?? '';
}

function taskLegacyDate(iso, legacy, reference) {
  if (legacy !== undefined && legacy !== iso?.slice(5)) return legacyTaskDate(legacy, iso || reference);
  return legacyTaskDate(iso || legacy, reference);
}

export function taskDateFields(task, at = Date.now()) {
  const startTime = formatPlanningTime(task.started_at, at) || taskLegacyDate(task.start_time, task.start, task.created_at);
  const dueTime = formatPlanningTime(task.planned_due_at, at) || legacyTaskDate(task.due, task.created_at);
  const endTime = /^\d{4}-\d{2}-\d{2}$/.test(task.completed_at) ? task.completed_at
    : formatPlanningTime(task.completed_at, at) || taskLegacyDate(task.end_time, task.end, task.created_at);
  return { startTime, dueTime, endTime, startDate: startTime.slice(0, 10), dueDate: dueTime.slice(0, 10), endDate: endTime.slice(0, 10) };
}

export function taskDeadlineMs(task, at = Date.now()) {
  if (task.status === '待规划' && task.schedule_due_at) return Date.parse(effectiveScheduleDeadline(task, at));
  const deadline = Date.parse(effectiveTaskDeadline(task, at));
  if (Number.isFinite(deadline)) return deadline;
  const fallback = Date.parse(task.dueDate + 'T23:59:59+08:00');
  return Number.isFinite(fallback) ? fallback : null;
}

export function plannedCompletion(startedAt, hours) {
  const workMinutes = Math.round(hours * 60);
  if (typeof hours !== 'number' || !Number.isSafeInteger(workMinutes) || workMinutes < 1) return null;

  return addWorkingDuration(Date.parse(startedAt), workMinutes * minuteMs);
}

export function taskResponseDeadline(assignedAt, priority) {
  const hours = PRIORITY_RESPONSE_HOURS[normalizeTaskPriority(priority)];
  return hours == null ? null : addWorkingDuration(Date.parse(assignedAt), hours * 60 * minuteMs);
}

function isWorkingDay(day) {
  const date = new Date(day);
  const weekday = date.getUTCDay();
  return workingWeekdays.includes(weekday) ||
    (weekday === monthlyWorkingWeekday && date.getUTCMonth() !== new Date(day + 7 * dayMs).getUTCMonth());
}

export function workingDuration(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  const end = endMs + offsetMs;
  const cycles = Math.floor((endMs - startMs) / cycleMs);
  const start = startMs + offsetMs + cycles * cycleMs;
  let duration = cycles * cycleWorkMs;
  for (let day = Math.floor(start / dayMs) * dayMs; day < end; day += dayMs) {
    if (!isWorkingDay(day)) continue;
    for (const [opens, closes] of workPeriods) {
      const from = Math.max(start, day + opens * minuteMs);
      const to = Math.min(end, day + closes * minuteMs);
      if (to > from) duration += to - from;
    }
  }
  return duration;
}

export function formatWorkingDuration(ms) {
  if (ms == null) return '—';
  const minutes = Math.floor(ms / minuteMs);
  if (minutes === 0) return ms > 0 ? '不足 1 分钟' : '0 分钟';
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours} 小时`, minutes % 60 && `${minutes % 60} 分钟`].filter(Boolean).join(' ');
}

export function taskTimings(task, at = Date.now()) {
  if (task.status === '等待前置') {
    return { response_ms: null, execution_ms: null, delivery_ms: null, exception_ms: null };
  }
  const completed = task.status === '已完成';
  const terminated = task.status === '已终止';
  const closed = completed || terminated;
  const pending = task.status === '待规划';
  const end = completed ? Date.parse(task.completed_at) : terminated ? Date.parse(task.terminated_at) : at;
  const assigned = Date.parse(task.first_assigned_at);
  const preciseCompletion = !completed || !/^\d{4}-\d{2}-\d{2}$/.test(task.completed_at);
  const deliveryMs = preciseCompletion && Number.isFinite(assigned) && Number.isFinite(end) && assigned <= end
    ? end - assigned
    : null;
  if (task.completion_timings) return { ...task.completion_timings, delivery_ms: deliveryMs };
  const executionStart = Date.parse(task.started_at);
  const recordedPlan = Date.parse(task.planning_confirmed_at ?? task.started_at);
  // Older tasks store the planning preview rounded to the minute.
  const planned = !task.planning_confirmed_at && recordedPlan < assigned && assigned - recordedPlan < minuteMs
    ? assigned : recordedPlan;
  const activeFreeze = closed ? 0 : workingDuration(Date.parse(task.exception_active?.started_at), end);
  const planningApplied = task.planning_exception_applied_ms ?? 0;
  const freezeStart = Math.max(Date.parse(task.exception_active?.started_at), Date.parse(task.schedule_origin_at) || 0);
  const responseDeduction = (task.schedule_frozen_ms ?? planningApplied) +
    (pending && !closed && Number.isFinite(freezeStart) ? workingDuration(freezeStart, end) : 0);
  const executionApplied = Math.max(0, (task.exception_applied_ms ?? 0) - planningApplied);
  const executionDeduction = Math.max(0, executionApplied + (!pending && !closed ? activeFreeze : 0) - (task.exception_applied_before_replan_ms ?? 0));
  const duration = (from, to, excluded = 0) =>
    Number.isFinite(from) && Number.isFinite(to) && from <= to
      ? Math.max(0, workingDuration(from, to) - excluded)
      : null;

  return {
    response_ms: duration(Date.parse(task.schedule_origin_at) || assigned, pending || (terminated && !Number.isFinite(planned)) ? end : planned, responseDeduction),
    execution_ms: pending || task.status === '已规划' || (terminated && !Number.isFinite(executionStart))
      ? null : duration(Number.isFinite(executionStart) ? executionStart : planned, end, executionDeduction),
    delivery_ms: deliveryMs,
    exception_ms: (task.exception_frozen_ms ?? 0) + activeFreeze
  };
}

export function addWorkingDuration(startMs, durationMs) {
  const start = new Date(startMs);
  if (!Number.isFinite(start.getTime()) || start.getUTCFullYear() > 9999 ||
      !Number.isSafeInteger(durationMs) || durationMs < 0) return null;
  if (durationMs === 0) return start.toISOString();
  // The calendar repeats every 400 years. Skip complete cycles so even very large inputs are bounded.
  const cycles = Math.floor((durationMs - 1) / cycleWorkMs);
  const cursor = startMs + offsetMs + cycles * cycleMs;
  let remaining = durationMs - cycles * cycleWorkMs;

  for (let day = Math.floor(cursor / dayMs) * dayMs; remaining > 0; day += dayMs) {
    const date = new Date(day);
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) return null;
    if (!isWorkingDay(day)) continue;
    for (const [opens, closes] of workPeriods) {
      const from = Math.max(cursor, day + opens * minuteMs);
      const available = day + closes * minuteMs - from;
      if (available <= 0) continue;
      if (remaining <= available) return new Date(from + remaining - offsetMs).toISOString();
      remaining -= available;
    }
  }
  return null;
}

export function effectiveTaskDeadline(task, at = Date.now()) {
  if (!task.exception_active || !task.planned_due_at) return task.planned_due_at;
  const frozen = workingDuration(Date.parse(task.exception_active.started_at), at);
  return addWorkingDuration(Date.parse(task.planned_due_at), frozen) ?? task.planned_due_at;
}

export function effectiveScheduleDeadline(task, at = Date.now()) {
  if (!task.schedule_due_at || !task.exception_active || task.status !== '待规划') return task.schedule_due_at;
  const start = Math.max(Date.parse(task.schedule_origin_at), Date.parse(task.exception_active.started_at));
  return addWorkingDuration(Date.parse(task.schedule_due_at), workingDuration(start, at)) ?? task.schedule_due_at;
}

export function effectiveResponseDeadline(task, at = Date.now()) {
  if (!task.response_due_at || task.status !== '待规划' || !task.exception_active) return task.response_due_at ?? null;
  const frozen = workingDuration(Date.parse(task.exception_active.started_at), at);
  return addWorkingDuration(Date.parse(task.response_due_at), frozen) ?? task.response_due_at;
}

function overdueDuringWork(deadline, at) {
  const due = Date.parse(deadline);
  return Number.isFinite(due) && Number.isFinite(at) ? workingDuration(due, at) : null;
}

function legacyDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function deliveryDeadline(task) {
  return Number.isFinite(Date.parse(task.planned_due_at))
    ? task.planned_due_at : legacyDate(task.due) && `${task.due}T23:59:59.999+08:00`;
}

function deliveryEnd(task, at) {
  const end = task.status === '已完成' ? Date.parse(task.completed_at) : at;
  const pausedAt = Date.parse(task.exception_active?.started_at);
  return Number.isFinite(pausedAt) ? Math.min(end, pausedAt) : end;
}

export function taskDeliveryOverdue(task, at = Date.now()) {
  return overdueDuringWork(deliveryDeadline(task), deliveryEnd(task, at));
}

function legacyDeliveryWasLate(task, at) {
  const date = legacyDate(task.due);
  if (!date || Number.isFinite(Date.parse(task.planned_due_at))) return false;
  if (task.status === '已完成' && !Number.isFinite(Date.parse(task.completed_at))) {
    const completedDate = legacyDate(task.end_time) ?? legacyDate(task.end);
    return completedDate !== null && completedDate > date;
  }
  return deliveryEnd(task, at) > Date.parse(deliveryDeadline(task));
}

export function planningOverdueMs(task, at = Date.now()) {
  const end = task.status === '待规划'
    ? Math.min(Date.parse(task.exception_active?.started_at) || at, at)
    : Date.parse(task.planning_confirmed_at ?? task.started_at);
  const due = task.schedule_due_at ?? (task.pri === '低' && !task.planned_start_at ? null : task.response_due_at);
  if (task.early_started || (!due && task.pri === '低')) return 0;
  return overdueDuringWork(Date.parse(task.planning_cutoff_at) > Date.parse(due) ? task.planning_cutoff_at : due, end);
}

export function calculateTaskOverdue(task, at = Date.now()) {
  // A task waiting for its predecessors has no clock running yet.
  if (task.status === '等待前置') return { is_overdue: null, overdue_ms: null };
  // Terminated tasks are archived and never count as overdue.
  if (task.status === '已终止') return { is_overdue: false, overdue_ms: 0 };
  // An early-started task does not incur overdue until all predecessors finish and anchor its deadline.
  if (task.early_started && !task.planned_due_at) return { is_overdue: false, overdue_ms: 0 };
  const pending = task.status === '待规划';
  const current = planningOverdueMs(task, at);
  const planning = current == null ? null : (task.previous_planning_ms || 0) + current;
  const elapsed = pending ? 0 : taskDeliveryOverdue(task, at);
  const delivery = elapsed == null ? null : (task.previous_delivery_ms || 0) + elapsed;
  const overdueMs = planning == null || delivery == null ? null : planning + delivery;
  return {
    is_overdue: planning > 0 || delivery > 0 || (!pending && legacyDeliveryWasLate(task, at)) ? true
      : overdueMs == null ? null : false,
    overdue_ms: overdueMs
  };
}
