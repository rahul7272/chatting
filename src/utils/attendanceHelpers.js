const mongoose = require('mongoose');

const DAY_NAME_TO_INDEX = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

/**
 * Returns today's date string in YYYY-MM-DD in Asia/Kolkata timezone (or given Date).
 */
function getIstDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

/**
 * Normalizes any Date or YYYY-MM-DD string into canonical YYYY-MM-DD key.
 */
function parseDateKey(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return trimmed.slice(0, 10);
  }
  const parsed = new Date(input);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().split('T')[0];
}

/**
 * Converts a YYYY-MM-DD string into UTC day bounds and normalized midnight Date.
 */
function buildUtcDayRange(dateKey) {
  const key = parseDateKey(dateKey);
  if (!key) return null;
  return {
    dateKey: key,
    normalizedDate: new Date(`${key}T00:00:00.000Z`),
    startOfDay: new Date(`${key}T00:00:00.000Z`),
    endOfDay: new Date(`${key}T23:59:59.999Z`),
  };
}

/**
 * Builds candidate values matching both String and ObjectId representations.
 */
function buildIdCandidates(rawId) {
  if (!rawId) return [];
  const str = (rawId._id || rawId.id || rawId).toString();
  const list = [str];
  if (mongoose.Types.ObjectId.isValid(str)) {
    list.push(new mongoose.Types.ObjectId(str));
  }
  return list;
}

/**
 * Resolves a Set of scheduled weekday indexes (0=Sun..6=Sat) for a Group.
 */
function getGroupScheduledDayNumbers(group) {
  const set = new Set();
  const sched = group?.schedule || {};
  if (Array.isArray(sched.daysOfWeek) && sched.daysOfWeek.length > 0) {
    sched.daysOfWeek.forEach((n) => {
      const num = Number(n);
      if (Number.isInteger(num) && num >= 0 && num <= 6) set.add(num);
    });
  }
  if (set.size === 0 && Array.isArray(sched.dayNames) && sched.dayNames.length > 0) {
    sched.dayNames.forEach((name) => {
      const idx = DAY_NAME_TO_INDEX[String(name || '').trim().toLowerCase()];
      if (idx !== undefined) set.add(idx);
    });
  }
  if (set.size === 0 && group?.scheduleDays) {
    const arr = Array.isArray(group.scheduleDays)
      ? group.scheduleDays
      : String(group.scheduleDays).split(',');
    arr.forEach((name) => {
      const idx = DAY_NAME_TO_INDEX[String(name || '').trim().toLowerCase()];
      if (idx !== undefined) set.add(idx);
    });
  }
  return set;
}

/**
 * Checks whether a group has a scheduled class on a specific YYYY-MM-DD key.
 * If no days are configured on a group, returns false so unscheduled days are excluded cleanly.
 */
function isGroupScheduledOnDate(group, dateKey) {
  const days = getGroupScheduledDayNumbers(group);
  if (days.size === 0) return false;
  const dt = new Date(`${dateKey}T00:00:00.000Z`);
  if (Number.isNaN(dt.getTime())) return false;
  return days.has(dt.getUTCDay());
}

/**
 * Lists all YYYY-MM-DD keys inclusively between startKey and endKey.
 */
function listDateKeysInRange(startKey, endKey) {
  const start = new Date(`${startKey}T00:00:00.000Z`);
  const end = new Date(`${endKey}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return [];
  }
  const keys = [];
  for (let cur = new Date(start); cur <= end; cur.setUTCDate(cur.getUTCDate() + 1)) {
    keys.push(cur.toISOString().split('T')[0]);
    if (keys.length > 400) break; // guard against excessive multi-year memory growth
  }
  return keys;
}

/**
 * Counts how many scheduled class dates occurred for a group within [startKey, endKey].
 * Never treats future dates beyond maxCapKey (e.g. today) as missed scheduled sessions.
 */
function countScheduledDatesForGroup(group, startKey, endKey, maxCapKey = getIstDateKey()) {
  const cappedEnd = endKey > maxCapKey ? maxCapKey : endKey;
  const keys = listDateKeysInRange(startKey, cappedEnd);
  if (keys.length === 0) return 0;
  const days = getGroupScheduledDayNumbers(group);
  if (days.size === 0) return 0;
  let count = 0;
  for (const k of keys) {
    const dt = new Date(`${k}T00:00:00.000Z`);
    if (days.has(dt.getUTCDay())) count += 1;
  }
  return count;
}

/**
 * Resolves inclusive [startKey, endKey] for period: daily | weekly | monthly | custom.
 */
function resolveReportPeriodRange({ period = 'monthly', date, month, year, startDate, endDate } = {}) {
  const todayKey = getIstDateKey();
  const mode = String(period || 'monthly').toLowerCase();

  if (mode === 'daily') {
    const targetKey = parseDateKey(date) || todayKey;
    return {
      period: 'daily',
      startKey: targetKey,
      endKey: targetKey,
      startAt: new Date(`${targetKey}T00:00:00.000Z`),
      endAt: new Date(`${targetKey}T23:59:59.999Z`),
      label: targetKey,
    };
  }

  if (mode === 'custom' && startDate && endDate) {
    const sKey = parseDateKey(startDate);
    const eKey = parseDateKey(endDate);
    if (sKey && eKey && sKey <= eKey) {
      return {
        period: 'custom',
        startKey: sKey,
        endKey: eKey,
        startAt: new Date(`${sKey}T00:00:00.000Z`),
        endAt: new Date(`${eKey}T23:59:59.999Z`),
        label: `${sKey} to ${eKey}`,
      };
    }
  }

  if (mode === 'weekly') {
    const anchorKey = parseDateKey(date) || todayKey;
    const anchor = new Date(`${anchorKey}T00:00:00.000Z`);
    const dayOfWeek = anchor.getUTCDay();
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(anchor.getTime() + diffToMonday * 86400000);
    const sunday = new Date(monday.getTime() + 6 * 86400000);
    const sKey = monday.toISOString().split('T')[0];
    const eKey = sunday.toISOString().split('T')[0];
    return {
      period: 'weekly',
      startKey: sKey,
      endKey: eKey,
      startAt: new Date(`${sKey}T00:00:00.000Z`),
      endAt: new Date(`${eKey}T23:59:59.999Z`),
      label: `${sKey} to ${eKey}`,
    };
  }

  // Monthly
  let yNum = Number(todayKey.slice(0, 4));
  let mNum = Number(todayKey.slice(5, 7));

  if (month && /^\d{4}-\d{2}$/.test(String(month).trim())) {
    const [yy, mm] = String(month).trim().split('-').map(Number);
    if (yy >= 2000 && mm >= 1 && mm <= 12) {
      yNum = yy;
      mNum = mm;
    }
  } else if (year && month && Number(month) >= 1 && Number(month) <= 12) {
    yNum = Number(year);
    mNum = Number(month);
  } else if (date && parseDateKey(date)) {
    const dk = parseDateKey(date);
    yNum = Number(dk.slice(0, 4));
    mNum = Number(dk.slice(5, 7));
  }

  const first = new Date(Date.UTC(yNum, mNum - 1, 1));
  const last = new Date(Date.UTC(yNum, mNum, 0));
  const sKey = first.toISOString().split('T')[0];
  const eKey = last.toISOString().split('T')[0];

  return {
    period: 'monthly',
    year: yNum,
    month: mNum,
    daysInMonth: last.getUTCDate(),
    startKey: sKey,
    endKey: eKey,
    startAt: new Date(`${sKey}T00:00:00.000Z`),
    endAt: new Date(`${eKey}T23:59:59.999Z`),
    label: `${yNum}-${String(mNum).padStart(2, '0')}`,
  };
}

/**
 * Calculates attendance percentage strictly over marked sessions using settings rules.
 * Unmarked dates and unscheduled dates never inflate absent totals or reduce percentage.
 */
function calculateAttendancePercentage(counts = {}, settings = {}) {
  const present = Number(counts.presentCount || 0);
  const absent = Number(counts.absentCount || 0);
  const late = Number(counts.lateCount || 0);
  const halfDay = Number(counts.halfDayCount || 0);
  const leave = Number(counts.leaveCount || counts.excusedCount || 0);

  const lateCountsAsPresent = settings.lateCountsAsPresent !== false;
  const halfDayWeight =
    settings.halfDayWeight !== undefined && settings.halfDayWeight !== null
      ? Number(settings.halfDayWeight)
      : 0.5;

  const totalMarked = present + absent + late + halfDay + leave;
  if (totalMarked <= 0) return null;

  const weightedAttended =
    present + (lateCountsAsPresent ? late : 0) + halfDay * halfDayWeight;
  return Math.min(100, Math.max(0, Math.round((weightedAttended / totalMarked) * 100)));
}

/**
 * Checks whether caller holds admin/manager privileges.
 */
function isAdminOrManagerCaller(req) {
  const role = (req?.user?.role || '').toUpperCase();
  return (
    role === 'ADMIN' ||
    role === 'MANAGER' ||
    Boolean(req?.user?.isDevAdmin) ||
    Boolean(req?.user?.isApiAdmin)
  );
}

module.exports = {
  getIstDateKey,
  parseDateKey,
  buildUtcDayRange,
  buildIdCandidates,
  getGroupScheduledDayNumbers,
  isGroupScheduledOnDate,
  listDateKeysInRange,
  countScheduledDatesForGroup,
  resolveReportPeriodRange,
  calculateAttendancePercentage,
  isAdminOrManagerCaller,
};
