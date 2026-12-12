const DAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_NAME_TO_INDEX = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

/**
 * Parse a time string such as "05:00 PM" or "17:30" into hour/minute + totalMinutes.
 */
function parseTimeParts(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const match = timeStr.trim().match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!match) return null;

  let hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  const period = (match[3] || '').toUpperCase();

  if (Number.isNaN(hour) || Number.isNaN(minute) || minute < 0 || minute > 59) {
    return null;
  }

  if (period === 'PM' && hour < 12) hour += 12;
  if (period === 'AM' && hour === 12) hour = 0;

  if (hour < 0 || hour > 23) return null;
  return {
    hour,
    minute,
    totalMinutes: hour * 60 + minute,
  };
}

function parseTimeToMinutes(timeStr) {
  const parsed = parseTimeParts(timeStr);
  return parsed ? parsed.totalMinutes : null;
}

function resolveValidTimeZone(timeZone) {
  const candidate = (timeZone && String(timeZone).trim()) || 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch (_) {
    return 'Asia/Kolkata';
  }
}

/**
 * Extract wall-clock parts of `date` in an arbitrary IANA timezone (default Asia/Kolkata).
 */
function getZonedDateParts(date = new Date(), timeZone = 'Asia/Kolkata') {
  const tz = resolveValidTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const partsMap = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      partsMap[part.type] = part.value;
    }
  }

  const year = parseInt(partsMap.year, 10);
  const month = parseInt(partsMap.month, 10);
  const day = parseInt(partsMap.day, 10);
  const hour = parseInt(partsMap.hour, 10) % 24;
  const minute = parseInt(partsMap.minute, 10);
  const second = parseInt(partsMap.second, 10);
  const weekdayShort = String(partsMap.weekday || 'Sun').slice(0, 3);
  const dayIndex = DAY_NAME_TO_INDEX[weekdayShort.toLowerCase()] ?? 0;

  const pad2 = (n) => String(n).padStart(2, '0');
  return {
    timeZone: tz,
    year,
    month,
    day,
    hour,
    minute,
    second,
    dayIndex,
    dayNameShort: DAY_NAMES_SHORT[dayIndex],
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
    totalMinutes: hour * 60 + minute,
  };
}

/**
 * Convert a wall-clock date/time in `timeZone` into an exact UTC Date instance.
 */
function zonedWallClockToUtcDate({ year, month, day, hour, minute }, timeZone = 'Asia/Kolkata') {
  const tz = resolveValidTimeZone(timeZone);
  const utcGuessMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);

  const firstParts = getZonedDateParts(new Date(utcGuessMs), tz);
  const firstZonedAsUtc = Date.UTC(
    firstParts.year,
    firstParts.month - 1,
    firstParts.day,
    firstParts.hour,
    firstParts.minute,
    0,
    0
  );
  const offsetMs = firstZonedAsUtc - utcGuessMs;
  const candidate = new Date(utcGuessMs - offsetMs);

  // Second pass ensures exact conversion across DST boundaries
  const secondParts = getZonedDateParts(candidate, tz);
  const secondZonedAsUtc = Date.UTC(
    secondParts.year,
    secondParts.month - 1,
    secondParts.day,
    secondParts.hour,
    secondParts.minute,
    0,
    0
  );
  const deltaMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - secondZonedAsUtc;
  return new Date(candidate.getTime() + deltaMs);
}

/**
 * Resolve weekday indices (0=Sun..6=Sat) from schedule.daysOfWeek / dayNames / days.
 */
function getBatchDayIndices(schedule = {}) {
  const indices = new Set();

  if (Array.isArray(schedule.daysOfWeek)) {
    for (const raw of schedule.daysOfWeek) {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0 && n <= 6) {
        indices.add(n);
      }
    }
  }

  const dayStrings = Array.isArray(schedule.dayNames) && schedule.dayNames.length > 0
    ? schedule.dayNames
    : (Array.isArray(schedule.days) ? schedule.days : []);

  for (const rawName of dayStrings) {
    const normalized = String(rawName || '').trim().toLowerCase();
    if (typeof DAY_NAME_TO_INDEX[normalized] === 'number') {
      indices.add(DAY_NAME_TO_INDEX[normalized]);
      continue;
    }
    for (const [key, idx] of Object.entries(DAY_NAME_TO_INDEX)) {
      if (key.length >= 3 && normalized.includes(key)) {
        indices.add(idx);
        break;
      }
    }
  }

  return Array.from(indices).sort((a, b) => a - b);
}

/**
 * Add `offsetDays` calendar days to a YYYY-MM-DD triple safely in UTC calendar arithmetic.
 */
function addCalendarDays({ year, month, day }, offsetDays) {
  const d = new Date(Date.UTC(year, month - 1, day + offsetDays, 12, 0, 0));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    dayIndex: d.getUTCDay(),
    dateKey: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
  };
}

/**
 * Find the next scheduled class occurrence (including today if endTime/grace has not finished)
 * and compute exact T-15m and Class-Start (T-0m) trigger timestamps.
 */
function computeNextClassOccurrence(group, now = new Date(), fallbackTimeZone = 'Asia/Kolkata') {
  const schedule = group?.schedule || {};
  const tz = resolveValidTimeZone(schedule.timezone || fallbackTimeZone);
  const startParts = parseTimeParts(schedule.startTime || '');
  const dayIndices = getBatchDayIndices(schedule);

  if (!startParts || dayIndices.length === 0) {
    return null;
  }

  const endParts = parseTimeParts(schedule.endTime || '');
  const nowZoned = getZonedDateParts(now, tz);

  // Inspect today (offset 0) through next 7 days
  for (let offset = 0; offset <= 7; offset++) {
    const cal = addCalendarDays(nowZoned, offset);
    if (!dayIndices.includes(cal.dayIndex)) continue;

    const classStartUtc = zonedWallClockToUtcDate(
      {
        year: cal.year,
        month: cal.month,
        day: cal.day,
        hour: startParts.hour,
        minute: startParts.minute,
      },
      tz
    );

    // Keep today's occurrence visible through end of class + 5m grace
    const durationMinutes =
      endParts && endParts.totalMinutes > startParts.totalMinutes
        ? endParts.totalMinutes - startParts.totalMinutes
        : 60;
    const graceEndUtc = new Date(classStartUtc.getTime() + (durationMinutes + 5) * 60 * 1000);

    if (now.getTime() <= graceEndUtc.getTime()) {
      const t15FireAt = new Date(classStartUtc.getTime() - 15 * 60 * 1000);
      const t5FireAt = new Date(classStartUtc.getTime() - 5 * 60 * 1000);
      return {
        timezone: tz,
        occurrenceDateKey: cal.dateKey,
        dayIndex: cal.dayIndex,
        dayName: DAY_NAMES_SHORT[cal.dayIndex],
        startTime: schedule.startTime,
        endTime: schedule.endTime || '',
        classStartAt: classStartUtc,
        t15FireAt,
        t5FireAt,
        t0FireAt: classStartUtc,
        isToday: offset === 0,
      };
    }
  }

  return null;
}

/**
 * Parse YYYY-MM-DD into numeric parts safely.
 */
function parseDateKey(dateKey) {
  if (!dateKey || typeof dateKey !== 'string') return null;
  const match = dateKey.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    year,
    month,
    day,
    dayIndex: d.getUTCDay(),
    dateKey: `${match[1]}-${match[2]}-${match[3]}`,
  };
}

/**
 * Resolve schedule string fallbacks ("05:00 PM - 06:00 PM" -> start/end) and compute UTC start/end Date for dateKey.
 */
function resolveSessionWindowForDate(group, dateKey, fallbackTimeZone = 'Asia/Kolkata') {
  const cal = parseDateKey(dateKey);
  if (!cal) return null;

  const schedule = group?.schedule || {};
  const tz = resolveValidTimeZone(schedule.timezone || fallbackTimeZone);

  let rawStart = schedule.startTime || '';
  let rawEnd = schedule.endTime || '';
  if ((!rawStart || !rawEnd) && typeof group?.scheduleTime === 'string' && group.scheduleTime.trim()) {
    const parts = group.scheduleTime.split('-');
    if (!rawStart && parts[0]) rawStart = parts[0].trim();
    if (!rawEnd && parts[1]) rawEnd = parts[1].trim();
  }

  const startParts = parseTimeParts(rawStart) || { hour: 17, minute: 0, totalMinutes: 17 * 60 };
  const endParts = parseTimeParts(rawEnd);
  const dayIndices = getBatchDayIndices(schedule);
  const isScheduledDay = dayIndices.length === 0 || dayIndices.includes(cal.dayIndex);

  const classStartAt = zonedWallClockToUtcDate(
    {
      year: cal.year,
      month: cal.month,
      day: cal.day,
      hour: startParts.hour,
      minute: startParts.minute,
    },
    tz
  );

  const durationMinutes =
    endParts && endParts.totalMinutes > startParts.totalMinutes
      ? endParts.totalMinutes - startParts.totalMinutes
      : 60;
  const classEndAt = new Date(classStartAt.getTime() + durationMinutes * 60 * 1000);

  return {
    timezone: tz,
    dateKey: cal.dateKey,
    dayIndex: cal.dayIndex,
    isScheduledDay,
    startTime: rawStart || schedule.startTime || '05:00 PM',
    endTime: rawEnd || schedule.endTime || '',
    classStartAt,
    classEndAt,
  };
}

/**
 * Detect if today's scheduled class ended within the recent notification dispatch window (0..10m after classEndAt).
 */
function computeEndedClassOccurrence(group, now = new Date(), fallbackTimeZone = 'Asia/Kolkata') {
  const tz = resolveValidTimeZone(group?.schedule?.timezone || fallbackTimeZone);
  const zonedNow = getZonedDateParts(now, tz);
  const window = resolveSessionWindowForDate(group, zonedNow.dateKey, tz);
  if (!window || !window.isScheduledDay) return null;

  const elapsedSinceEndMs = now.getTime() - window.classEndAt.getTime();
  if (elapsedSinceEndMs < 0 || elapsedSinceEndMs > 10 * 60 * 1000) {
    return null;
  }

  return {
    timezone: window.timezone,
    occurrenceDateKey: window.dateKey,
    dayIndex: window.dayIndex,
    dayName: DAY_NAMES_SHORT[window.dayIndex],
    startTime: window.startTime,
    endTime: window.endTime,
    classStartAt: window.classStartAt,
    classEndAt: window.classEndAt,
  };
}

module.exports = {
  DAY_NAMES_SHORT,
  parseTimeParts,
  parseTimeToMinutes,
  resolveValidTimeZone,
  getZonedDateParts,
  zonedWallClockToUtcDate,
  getBatchDayIndices,
  addCalendarDays,
  parseDateKey,
  resolveSessionWindowForDate,
  computeEndedClassOccurrence,
  computeNextClassOccurrence,
};
