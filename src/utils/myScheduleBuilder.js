const {
  DAY_NAMES_SHORT,
  parseTimeParts,
  resolveValidTimeZone,
  getZonedDateParts,
  zonedWallClockToUtcDate,
  getBatchDayIndices,
  addCalendarDays,
  parseDateKey,
  resolveSessionWindowForDate,
} = require('./classScheduleTime');

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function buildNormalizedSchedule(group = {}) {
  const raw = group?.schedule && typeof group.schedule === 'object' ? group.schedule : {};
  const normalized = { ...raw };

  // Fallback from legacy top-level scheduleTime ("07:00 PM - 08:00 PM")
  if ((!normalized.startTime || !normalized.endTime) && typeof group.scheduleTime === 'string' && group.scheduleTime.trim()) {
    const parts = group.scheduleTime.split('-');
    if (!normalized.startTime && parts[0]) normalized.startTime = parts[0].trim();
    if (!normalized.endTime && parts[1]) normalized.endTime = parts[1].trim();
  }

  // Fallback from legacy top-level scheduleDays ("Mon, Wed, Fri")
  const hasScheduleDays =
    (Array.isArray(normalized.daysOfWeek) && normalized.daysOfWeek.length > 0) ||
    (Array.isArray(normalized.dayNames) && normalized.dayNames.length > 0) ||
    (Array.isArray(normalized.days) && normalized.days.length > 0);

  if (!hasScheduleDays && typeof group.scheduleDays === 'string' && group.scheduleDays.trim()) {
    normalized.dayNames = group.scheduleDays
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean);
  }

  return normalized;
}

function formatDayNamesLabel(dayIndices = []) {
  if (!Array.isArray(dayIndices) || dayIndices.length === 0) return 'Not Scheduled';
  return dayIndices.map((idx) => DAY_NAMES_SHORT[idx] || '').filter(Boolean).join(', ');
}

function formatTimeDisplay(startTime, endTime, fallback = '') {
  const s = (startTime || '').trim();
  const e = (endTime || '').trim();
  if (s && e) return `${s} - ${e}`;
  if (s) return s;
  return (fallback || '').trim() || '05:00 PM - 06:00 PM';
}

function formatTeacherInfo(group = {}) {
  const primary = group.teacherId && typeof group.teacherId === 'object' ? group.teacherId : null;
  const teacherListRaw = Array.isArray(group.teacherIds) ? group.teacherIds : [];

  const coTeachers = [];
  const seenIds = new Set();

  if (primary && (primary._id || primary.id)) {
    seenIds.add(String(primary._id || primary.id));
  }

  for (const t of teacherListRaw) {
    if (!t || typeof t !== 'object') continue;
    const tid = String(t._id || t.id || '');
    if (!tid || seenIds.has(tid)) continue;
    seenIds.add(tid);
    coTeachers.push({
      id: tid,
      name: t.name || '',
      avatar: t.avatarUrl || t.avatar || null,
    });
  }

  const teacherName =
    (primary && primary.name) ||
    (typeof group.teacherName === 'string' && group.teacherName.trim()) ||
    (coTeachers[0] && coTeachers[0].name) ||
    'Assigned Instructor';

  const primaryTeacherId =
    (primary && (primary._id || primary.id) && String(primary._id || primary.id)) ||
    (typeof group.teacherId === 'string' ? group.teacherId : '') ||
    (coTeachers[0] && coTeachers[0].id) ||
    '';

  return {
    teacherId: primaryTeacherId,
    teacherName,
    teacherAvatar: (primary && (primary.avatarUrl || primary.avatar)) || null,
    coTeachers,
  };
}

function formatRelativeDayLabel(offset, cal) {
  if (offset === 0) return 'Today';
  if (offset === 1) return 'Tomorrow';
  return `${DAY_NAMES_SHORT[cal.dayIndex]}, ${String(cal.day).padStart(2, '0')} ${MONTHS_SHORT[cal.month - 1]}`;
}

function formatTimeDelta(minutes) {
  const abs = Math.abs(Math.round(minutes));
  if (abs < 60) return `${abs}m`;
  const hrs = Math.floor(abs / 60);
  const rem = abs % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

/**
 * Compute comprehensive Today + Upcoming Days + Full Batches Timetable payload
 * scoped to a user's batches (Teacher or Student).
 */
function buildMyScheduleOverview({
  groups = [],
  now = new Date(),
  days = 7,
  timeZone = 'Asia/Kolkata',
  referenceDateKey = null,
  attendanceRecords = [],
  sessionTopics = [],
  userId = '',
  role = 'STUDENT',
} = {}) {
  const lookaheadDays = Math.min(Math.max(parseInt(days, 10) || 7, 1), 30);
  const defaultTz = resolveValidTimeZone(timeZone || 'Asia/Kolkata');
  const nowZoned = getZonedDateParts(now, defaultTz);
  const parsedRef = referenceDateKey ? parseDateKey(referenceDateKey) : null;
  const anchorZoned = parsedRef || nowZoned;
  const todayDateKey = anchorZoned.dateKey;
  const isLiveTodayView = todayDateKey === nowZoned.dateKey;
  const normalizedRole = String(role || 'STUDENT').toUpperCase();
  const normalizedUserId = userId ? String(userId) : '';

  // Index today's attendance & topics by groupId
  const attendanceStatsByGroup = new Map();
  const studentStatusByGroup = new Map();
  for (const att of attendanceRecords) {
    const gId = att?.groupId ? String(att.groupId) : '';
    if (!gId) continue;
    if (!attendanceStatsByGroup.has(gId)) {
      attendanceStatsByGroup.set(gId, { present: 0, absent: 0, leave: 0, total: 0 });
    }
    const bucket = attendanceStatsByGroup.get(gId);
    bucket.total += 1;
    const st = String(att.status || '').toUpperCase();
    if (st === 'PRESENT') bucket.present += 1;
    else if (st === 'ABSENT') bucket.absent += 1;
    else if (st === 'LEAVE' || st === 'EXCUSED') bucket.leave += 1;

    const sId = att?.studentId ? String(att.studentId) : '';
    if (normalizedUserId && sId === normalizedUserId) {
      studentStatusByGroup.set(gId, st);
    }
  }

  const topicByGroup = new Map();
  for (const doc of sessionTopics) {
    const gId = doc?.groupId ? String(doc.groupId) : '';
    if (gId && doc.topic && String(doc.topic).trim()) {
      topicByGroup.set(gId, String(doc.topic).trim());
    }
  }

  const todaySessions = [];
  const upcomingDayMap = new Map();
  const upcomingFlat = [];
  const allBatchesTimetable = [];

  for (const group of groups) {
    const groupId = String(group._id || group.id || '');
    if (!groupId) continue;

    const normalizedSchedule = buildNormalizedSchedule(group);
    const batchTz = resolveValidTimeZone(normalizedSchedule.timezone || defaultTz);
    const dayIndices = getBatchDayIndices(normalizedSchedule);
    const hasExplicitSchedule = dayIndices.length > 0;
    const startParts = parseTimeParts(normalizedSchedule.startTime || '');
    const endParts = parseTimeParts(normalizedSchedule.endTime || '');
    const teacherInfo = formatTeacherInfo(group);
    const studentCount = Array.isArray(group.studentIds)
      ? group.studentIds.length
      : Number(group.memberCount || 0);
    const timeDisplay = formatTimeDisplay(
      normalizedSchedule.startTime,
      normalizedSchedule.endTime,
      group.scheduleTime
    );
    const scheduleDaysLabel = hasExplicitSchedule
      ? formatDayNamesLabel(dayIndices)
      : (typeof group.scheduleDays === 'string' && group.scheduleDays.trim()) || 'Not Scheduled';
    const durationMinutes =
      startParts && endParts && endParts.totalMinutes > startParts.totalMinutes
        ? endParts.totalMinutes - startParts.totalMinutes
        : 60;

    let hasClassToday = false;
    let todayStatus = null;
    let firstUpcoming = null;
    let todayStartMinutes = 9999;

    if (hasExplicitSchedule) {
      for (let offset = 0; offset <= lookaheadDays; offset++) {
        const cal = addCalendarDays(anchorZoned, offset);
        if (!dayIndices.includes(cal.dayIndex)) continue;

        const syntheticGroup = { ...group, schedule: normalizedSchedule };
        const window = resolveSessionWindowForDate(syntheticGroup, cal.dateKey, batchTz);
        if (!window) continue;

        const startMins = startParts ? startParts.totalMinutes : 17 * 60;
        const startAtMs = window.classStartAt.getTime();
        const endAtMs = window.classEndAt.getTime();
        const nowMs = now.getTime();

        if (offset === 0) {
          hasClassToday = true;
          todayStartMinutes = startMins;
          let sessionStatus = 'UPCOMING';
          let countdownLabel = `Starts at ${window.startTime}`;
          const startsInMinutes = Math.round((startAtMs - nowMs) / 60000);
          const endsInMinutes = Math.round((endAtMs - nowMs) / 60000);

          if (!isLiveTodayView) {
            if (todayDateKey < nowZoned.dateKey) {
              sessionStatus = 'COMPLETED';
              countdownLabel = 'Completed';
            } else {
              sessionStatus = 'UPCOMING';
              countdownLabel = `Scheduled at ${window.startTime}`;
            }
          } else if (nowMs >= startAtMs && nowMs <= endAtMs) {
            sessionStatus = 'LIVE';
            countdownLabel = endsInMinutes > 0 ? `Live now · ${formatTimeDelta(endsInMinutes)} left` : 'Live now';
          } else if (nowMs > endAtMs) {
            sessionStatus = 'COMPLETED';
            countdownLabel = 'Class ended';
          } else {
            sessionStatus = 'UPCOMING';
            countdownLabel =
              startsInMinutes <= 180
                ? `Starts in ${formatTimeDelta(Math.max(1, startsInMinutes))}`
                : `Today · ${window.startTime}`;
          }

          todayStatus = sessionStatus;

          const attStats = attendanceStatsByGroup.get(groupId) || {
            present: 0,
            absent: 0,
            leave: 0,
            total: 0,
          };
          const myAttendanceStatus = studentStatusByGroup.get(groupId) || null;
          const todayTopic = topicByGroup.get(groupId) || '';

          const sessionItem = {
            groupId,
            title: group.title || 'Untitled Batch',
            code: group.code || '',
            subject: group.subject || 'Music',
            level: group.level || 'Beginner',
            avatar: group.avatarUrl || group.avatar || null,
            meetUrl: group.meetUrl || '',
            teacherId: teacherInfo.teacherId,
            teacherName: teacherInfo.teacherName,
            teacherAvatar: teacherInfo.teacherAvatar,
            coTeachers: teacherInfo.coTeachers,
            studentCount,
            dateKey: cal.dateKey,
            dayOffset: 0,
            dayIndex: cal.dayIndex,
            dayName: DAY_NAMES_SHORT[cal.dayIndex],
            dayLabel: 'Today',
            startTime: window.startTime,
            endTime: window.endTime,
            timeDisplay,
            scheduleDays: scheduleDaysLabel,
            timezone: window.timezone,
            durationMinutes,
            startMinutes: startMins,
            classStartAt: window.classStartAt.toISOString(),
            classEndAt: window.classEndAt.toISOString(),
            status: sessionStatus,
            isStartingSoon: sessionStatus === 'UPCOMING' && startsInMinutes >= 0 && startsInMinutes <= 30,
            startsInMinutes,
            endsInMinutes,
            countdownLabel,
            attendanceLogged: attStats.total > 0,
            attendanceSummary: attStats,
            myAttendanceStatus,
            todayTopic,
            notes: normalizedSchedule.notes || '',
          };

          todaySessions.push(sessionItem);

          if ((sessionStatus === 'LIVE' || sessionStatus === 'UPCOMING') && !firstUpcoming) {
            firstUpcoming = {
              dateKey: cal.dateKey,
              dayOffset: 0,
              label: sessionStatus === 'LIVE' ? `Live now · ${window.startTime}` : `Today · ${window.startTime}`,
              classStartAt: window.classStartAt.toISOString(),
            };
          }
          if (sessionStatus === 'UPCOMING') {
            upcomingFlat.push(sessionItem);
          }
        } else {
          const dayLabel = formatRelativeDayLabel(offset, cal);
          const upcomingItem = {
            groupId,
            title: group.title || 'Untitled Batch',
            code: group.code || '',
            subject: group.subject || 'Music',
            level: group.level || 'Beginner',
            avatar: group.avatarUrl || group.avatar || null,
            meetUrl: group.meetUrl || '',
            teacherId: teacherInfo.teacherId,
            teacherName: teacherInfo.teacherName,
            teacherAvatar: teacherInfo.teacherAvatar,
            coTeachers: teacherInfo.coTeachers,
            studentCount,
            dateKey: cal.dateKey,
            dayOffset: offset,
            dayIndex: cal.dayIndex,
            dayName: DAY_NAMES_SHORT[cal.dayIndex],
            dayLabel,
            startTime: window.startTime,
            endTime: window.endTime,
            timeDisplay,
            scheduleDays: scheduleDaysLabel,
            timezone: window.timezone,
            durationMinutes,
            startMinutes: startMins,
            classStartAt: window.classStartAt.toISOString(),
            classEndAt: window.classEndAt.toISOString(),
            status: 'UPCOMING',
            isStartingSoon: false,
            startsInMinutes: Math.round((startAtMs - nowMs) / 60000),
            endsInMinutes: Math.round((endAtMs - nowMs) / 60000),
            countdownLabel: `${dayLabel} · ${window.startTime}`,
            attendanceLogged: false,
            attendanceSummary: { present: 0, absent: 0, leave: 0, total: 0 },
            myAttendanceStatus: null,
            todayTopic: '',
            notes: normalizedSchedule.notes || '',
          };

          if (!upcomingDayMap.has(cal.dateKey)) {
            upcomingDayMap.set(cal.dateKey, {
              dateKey: cal.dateKey,
              dayOffset: offset,
              dayIndex: cal.dayIndex,
              dayName: DAY_NAMES_SHORT[cal.dayIndex],
              dayLabel,
              sessions: [],
            });
          }
          upcomingDayMap.get(cal.dateKey).sessions.push(upcomingItem);
          upcomingFlat.push(upcomingItem);

          if (!firstUpcoming) {
            firstUpcoming = {
              dateKey: cal.dateKey,
              dayOffset: offset,
              label: `${dayLabel} · ${window.startTime}`,
              classStartAt: window.classStartAt.toISOString(),
            };
          }
        }
      }
    }

    allBatchesTimetable.push({
      groupId,
      title: group.title || 'Untitled Batch',
      code: group.code || '',
      subject: group.subject || 'Music',
      level: group.level || 'Beginner',
      avatar: group.avatarUrl || group.avatar || null,
      meetUrl: group.meetUrl || '',
      teacherId: teacherInfo.teacherId,
      teacherName: teacherInfo.teacherName,
      coTeachers: teacherInfo.coTeachers,
      studentCount,
      scheduleDays: scheduleDaysLabel,
      daysOfWeek: dayIndices,
      startTime: normalizedSchedule.startTime || '',
      endTime: normalizedSchedule.endTime || '',
      timeDisplay,
      timezone: batchTz,
      hasSchedule: hasExplicitSchedule,
      hasClassToday,
      todayStatus,
      todayStartMinutes,
      nextClassDateKey: firstUpcoming ? firstUpcoming.dateKey : null,
      nextClassLabel: firstUpcoming
        ? firstUpcoming.label
        : (hasExplicitSchedule ? scheduleDaysLabel : 'Schedule not set'),
      nextClassAt: firstUpcoming ? firstUpcoming.classStartAt : null,
    });
  }

  // Sort today's sessions chronologically
  todaySessions.sort((a, b) => a.startMinutes - b.startMinutes || a.title.localeCompare(b.title));

  // Sort upcoming days and their inner sessions
  const upcomingDays = Array.from(upcomingDayMap.values())
    .sort((a, b) => a.dayOffset - b.dayOffset)
    .map((dayGroup) => ({
      ...dayGroup,
      sessions: dayGroup.sessions.sort(
        (a, b) => a.startMinutes - b.startMinutes || a.title.localeCompare(b.title)
      ),
    }));

  upcomingFlat.sort(
    (a, b) =>
      new Date(a.classStartAt).getTime() - new Date(b.classStartAt).getTime() ||
      a.title.localeCompare(b.title)
  );

  // Sort allBatchesTimetable: today's batches first (by time), then upcoming batches by nextClassAt
  allBatchesTimetable.sort((a, b) => {
    if (a.hasClassToday !== b.hasClassToday) return a.hasClassToday ? -1 : 1;
    if (a.hasClassToday && b.hasClassToday) {
      return a.todayStartMinutes - b.todayStartMinutes || a.title.localeCompare(b.title);
    }
    if (a.nextClassAt && b.nextClassAt) {
      return new Date(a.nextClassAt).getTime() - new Date(b.nextClassAt).getTime();
    }
    if (a.nextClassAt || b.nextClassAt) return a.nextClassAt ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  const liveNowCount = todaySessions.filter((s) => s.status === 'LIVE').length;
  const upcomingTodayCount = todaySessions.filter((s) => s.status === 'UPCOMING').length;
  const completedTodayCount = todaySessions.filter((s) => s.status === 'COMPLETED').length;
  const nextSession =
    todaySessions.find((s) => s.status === 'LIVE') ||
    todaySessions.find((s) => s.status === 'UPCOMING') ||
    upcomingFlat[0] ||
    null;

  return {
    role: normalizedRole,
    dateKey: todayDateKey,
    dayIndex: anchorZoned.dayIndex,
    dayName: DAY_NAMES_SHORT[anchorZoned.dayIndex],
    timezone: defaultTz,
    lookaheadDays,
    summary: {
      totalBatches: allBatchesTimetable.length,
      todayCount: todaySessions.length,
      liveNowCount,
      upcomingTodayCount,
      completedTodayCount,
      upcomingWeekCount: upcomingFlat.length,
      batchesWithNoClassToday: Math.max(0, allBatchesTimetable.length - todaySessions.length),
      nextSession: nextSession
        ? {
            groupId: nextSession.groupId,
            title: nextSession.title,
            timeDisplay: nextSession.timeDisplay,
            dayLabel: nextSession.dayLabel,
            status: nextSession.status,
            countdownLabel: nextSession.countdownLabel,
            meetUrl: nextSession.meetUrl,
          }
        : null,
    },
    today: todaySessions,
    upcomingDays,
    upcoming: upcomingFlat,
    allBatchesTimetable,
  };
}

module.exports = {
  buildNormalizedSchedule,
  buildMyScheduleOverview,
};
