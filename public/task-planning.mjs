const priorityHours = { 低: 8, 中: 6, 高: 4, 很高: 2, 立即: 0 };
export const PRIORITY_BUFFER_HOURS = priorityHours;
export const TASK_PRIORITIES = Object.keys(priorityHours);
export const ACTIVE_TASK_STATUSES = ['开发中', '测试验证'];
export const normalizeTaskPriority = priority => priority === '极高' ? '很高' : priority;

const minuteMs = 60_000;
const dayMinutes = 24 * 60;
const shanghaiOffset = 8 * 60;
const workPeriods = [[9 * 60, 12 * 60], [13 * 60 + 30, 18 * 60]];
const gregorianCycleDays = 146_097;
const workdayMinutes = workPeriods.reduce((total, [opens, closes]) => total + closes - opens, 0);
const cycleWorkMinutes = (gregorianCycleDays / 7 * 5 + 400 * 12) * workdayMinutes;
const dayMs = dayMinutes * minuteMs;
const offsetMs = shanghaiOffset * minuteMs;
const cycleMs = gregorianCycleDays * dayMs;
const cycleWorkMs = cycleWorkMinutes * minuteMs;

const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const weekPrefixes = ['本', '下', '下下'];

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

export function plannedCompletion(startedAt, hours, priority) {
  priority = normalizeTaskPriority(priority);
  const workMinutes = Math.round(hours * 60);
  if (typeof hours !== 'number' || !Number.isSafeInteger(workMinutes) || workMinutes < 1 ||
      !Object.hasOwn(priorityHours, priority)) return null;

  const start = Math.floor(Date.parse(startedAt) / minuteMs) * minuteMs;
  return addWorkingDuration(start, (workMinutes + priorityHours[priority] * 60) * minuteMs);
}

function isWorkingDay(day) {
  const date = new Date(day);
  const weekday = date.getUTCDay();
  return (weekday > 0 && weekday < 6) ||
    (weekday === 6 && date.getUTCMonth() !== new Date(day + 7 * dayMs).getUTCMonth());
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
  if (!task.exception_active) return task.planned_due_at;
  const frozen = workingDuration(Date.parse(task.exception_active.started_at), at);
  return addWorkingDuration(Date.parse(task.planned_due_at), frozen) ?? task.planned_due_at;
}

export function taskOverdueDuration(task, at = Date.now(), fallbackDeadline = null) {
  if (task.status === '已完成') return 0;
  if (task.exception_active) return task.exception_active.overdue_ms;
  const anchor = Date.parse(task.overdue_clock_anchor_at ?? task.planned_due_at);
  const deadline = Number.isFinite(anchor) ? anchor : fallbackDeadline;
  return deadline === null ? 0 : Math.max(0, at - deadline);
}
