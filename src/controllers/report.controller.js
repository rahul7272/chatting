const mongoose = require('mongoose');
const Teacher = require('../models/Teacher');
const Group = require('../models/Group');
const Student = require('../models/Student');
const Attendance = require('../models/Attendance');
const ClassSessionTopic = require('../models/ClassSessionTopic');
const TeacherRating = require('../models/TeacherRating');
const TeacherSessionLog = require('../models/TeacherSessionLog');
const Message = require('../models/Message');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');

const toIsoDateKey = (date) => {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().split('T')[0];
};

/**
 * Resolve start/end Date boundaries (UTC day-aligned) for weekly, monthly, or custom reports.
 */
const resolveDateRange = ({ period = 'monthly', date, month, startDate, endDate } = {}) => {
  const normalizedPeriod = String(period || 'monthly').toLowerCase();
  const now = new Date();

  if (normalizedPeriod === 'custom' && startDate && endDate) {
    const startKey = toIsoDateKey(startDate);
    const endKey = toIsoDateKey(endDate);
    if (startKey && endKey && startKey <= endKey) {
      return {
        period: 'custom',
        startKey,
        endKey,
        startAt: new Date(`${startKey}T00:00:00.000Z`),
        endAt: new Date(`${endKey}T23:59:59.999Z`),
        label: `${startKey} to ${endKey}`,
      };
    }
  }

  if (normalizedPeriod === 'weekly') {
    const anchor = date ? new Date(`${toIsoDateKey(date)}T00:00:00.000Z`) : new Date(`${toIsoDateKey(now)}T00:00:00.000Z`);
    const safeAnchor = Number.isNaN(anchor.getTime())
      ? new Date(`${toIsoDateKey(now)}T00:00:00.000Z`)
      : anchor;
    // Monday-to-Sunday week
    const dayOfWeek = safeAnchor.getUTCDay(); // 0=Sun..6=Sat
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(safeAnchor.getTime() + diffToMonday * 86400000);
    const sunday = new Date(monday.getTime() + 6 * 86400000);
    const startKey = toIsoDateKey(monday);
    const endKey = toIsoDateKey(sunday);
    return {
      period: 'weekly',
      startKey,
      endKey,
      startAt: new Date(`${startKey}T00:00:00.000Z`),
      endAt: new Date(`${endKey}T23:59:59.999Z`),
      label: `Week ${startKey} to ${endKey}`,
    };
  }

  // Monthly (default): accepts month='YYYY-MM' or falls back to current month
  let year = now.getUTCFullYear();
  let monthIndex = now.getUTCMonth(); // 0..11
  if (month && /^\d{4}-\d{2}$/.test(String(month).trim())) {
    const [y, m] = String(month).trim().split('-').map(Number);
    if (y >= 2000 && m >= 1 && m <= 12) {
      year = y;
      monthIndex = m - 1;
    }
  } else if (date) {
    const parsed = new Date(date);
    if (!Number.isNaN(parsed.getTime())) {
      year = parsed.getUTCFullYear();
      monthIndex = parsed.getUTCMonth();
    }
  }

  const firstDay = new Date(Date.UTC(year, monthIndex, 1));
  const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0));
  const startKey = toIsoDateKey(firstDay);
  const endKey = toIsoDateKey(lastDay);
  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  return {
    period: 'monthly',
    startKey,
    endKey,
    startAt: new Date(`${startKey}T00:00:00.000Z`),
    endAt: new Date(`${endKey}T23:59:59.999Z`),
    label: `${monthNames[monthIndex]} ${year}`,
  };
};

const collectGroupTeacherIds = (group) => {
  const ids = new Set();
  if (group.teacherId) {
    ids.add((group.teacherId._id || group.teacherId).toString());
  }
  if (Array.isArray(group.teacherIds)) {
    for (const t of group.teacherIds) {
      if (t) ids.add((t._id || t).toString());
    }
  }
  return Array.from(ids);
};

const DAY_SHORT_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const formatGroupScheduleDays = (g) => {
  if (!g?.schedule) return '';
  if (Array.isArray(g.schedule.dayNames) && g.schedule.dayNames.length > 0) {
    return g.schedule.dayNames
      .map((d) => String(d || '').trim().slice(0, 3))
      .filter(Boolean)
      .join(', ');
  }
  if (Array.isArray(g.schedule.daysOfWeek) && g.schedule.daysOfWeek.length > 0) {
    return g.schedule.daysOfWeek
      .map((n) => DAY_SHORT_NAMES[Number(n)])
      .filter(Boolean)
      .join(', ');
  }
  return '';
};

const formatGroupScheduleTime = (g) => {
  if (!g) return '';
  if (g.schedule?.hasTime && g.schedule?.timeStr) return g.schedule.timeStr;
  if (g.schedule?.startTime && g.schedule?.endTime) {
    return `${g.schedule.startTime} - ${g.schedule.endTime}`;
  }
  return g.scheduleTime || '';
};

const serializeRatingDoc = (r, { studentById, groupById, teacherById, startKey, endKey }) => {
  const gId = (r.groupId?._id || r.groupId || '').toString();
  const sId = (r.studentId?._id || r.studentId || '').toString();
  const tId = (r.teacherId?._id || r.teacherId || '').toString();
  const gDoc = groupById.get(gId);
  const sDoc = studentById.get(sId);
  const tDoc = teacherById.get(tId);
  const dk = String(r.sessionDateKey || '').trim() || toIsoDateKey(r.classDate || r.createdAt);
  const inSelectedPeriod = Boolean(dk && startKey && endKey && dk >= startKey && dk <= endKey);

  return {
    id: r._id?.toString() || `${tId}_${gId}_${sId}_${dk}`,
    teacherId: tId,
    teacherName: r.teacherName || tDoc?.name || 'Teacher',
    groupId: gId,
    batchTitle: r.batchTitle || gDoc?.title || 'Class Batch',
    batchCode: gDoc?.code || '',
    studentId: sId,
    studentName: sDoc?.name || r.studentName || 'Student',
    studentPhone: sDoc?.phoneNumber || '',
    studentStatus: sDoc?.status || '',
    rating: Number(r.rating || 0),
    comment: r.comment || '',
    classTopic: r.classTopic || '',
    sessionDateKey: dk,
    inSelectedPeriod,
    createdAt: r.createdAt || r.classDate || null,
  };
};

const buildRatingStats = (list = []) => {
  const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  let count = 0;
  for (const r of list) {
    const val = Math.round(Number(r.rating) || 0);
    if (val >= 1 && val <= 5) {
      breakdown[val] = (breakdown[val] || 0) + 1;
      sum += val;
      count += 1;
    }
  }
  return {
    count,
    average: count > 0 ? Number((sum / count).toFixed(1)) : 0,
    breakdown,
  };
};

/**
 * GET /api/v1/reports/teachers
 * Comprehensive Weekly / Monthly / Custom Teacher Performance Report
 */
const getTeacherReports = async (req, res, next) => {
  try {
    const {
      period = 'monthly',
      date,
      month,
      startDate,
      endDate,
      teacherId: filterTeacherId,
      groupId: filterGroupId,
    } = req.query;

    const range = resolveDateRange({ period, date, month, startDate, endDate });

    const groupQuery = {};
    if (filterGroupId && filterGroupId !== 'ALL') {
      groupQuery._id = filterGroupId;
    }

    const ratingQuery = {};
    if (filterTeacherId && filterTeacherId !== 'ALL') {
      ratingQuery.teacherId = filterTeacherId;
    }
    if (filterGroupId && filterGroupId !== 'ALL') {
      ratingQuery.groupId = filterGroupId;
    }

    const [
      allTeachersDocs,
      groups,
      students,
      attendances,
      sessionLogs,
      topics,
      allRawRatings,
      noteMessages,
    ] = await Promise.all([
      Teacher.find({})
        .select('name email phoneNumber avatarUrl instruments status isActive averageRating totalRatings experienceYears')
        .sort({ name: 1 })
        .lean(),
      Group.find(groupQuery)
        .select('title code subject level avatar profilePic teacherId teacherIds teacherName studentIds resources status isActive schedule scheduleTime')
        .lean(),
      Student.find({})
        .select('name phoneNumber email status isActive teacherName teachers batchName updatedAt createdAt')
        .lean(),
      Attendance.find({
        classDate: { $gte: range.startAt, $lte: range.endAt },
        ...(filterGroupId && filterGroupId !== 'ALL' ? { groupId: filterGroupId } : {}),
      })
        .select('groupId studentId teacherId markedBy classDate status topic')
        .lean(),
      TeacherSessionLog.find({
        sessionDateKey: { $gte: range.startKey, $lte: range.endKey },
        ...(filterGroupId && filterGroupId !== 'ALL' ? { groupId: filterGroupId } : {}),
      })
        .sort({ sessionDateKey: -1, createdAt: -1 })
        .lean(),
      ClassSessionTopic.find({
        classDateKey: { $gte: range.startKey, $lte: range.endKey },
        ...(filterGroupId && filterGroupId !== 'ALL' ? { groupId: filterGroupId } : {}),
      })
        .select('groupId teacherId classDateKey topic sharedToChat')
        .lean()
        .catch(() => []),
      TeacherRating.find(ratingQuery)
        .select('groupId teacherId studentId sessionDateKey classDate rating comment studentName teacherName batchTitle classTopic createdAt')
        .sort({ sessionDateKey: -1, createdAt: -1 })
        .lean()
        .catch(() => []),
      Message.find({
        createdAt: { $gte: range.startAt, $lte: range.endAt },
        isDeleted: { $ne: true },
        $or: [
          { type: { $in: ['DOCUMENT', 'FILE', 'PDF'] } },
          { 'metadata.isSyllabusUpdate': true },
          { 'metadata.isNote': true },
        ],
        ...(filterGroupId && filterGroupId !== 'ALL' ? { groupId: filterGroupId } : {}),
      })
        .select('groupId senderId senderName type text metadata createdAt')
        .lean()
        .catch(() => []),
    ]);

    const teachers =
      filterTeacherId && filterTeacherId !== 'ALL'
        ? allTeachersDocs.filter((t) => t._id.toString() === String(filterTeacherId))
        : allTeachersDocs;

    const teacherById = new Map(allTeachersDocs.map((t) => [t._id.toString(), t]));
    const groupById = new Map(groups.map((g) => [g._id.toString(), g]));
    const studentById = new Map(students.map((s) => [s._id.toString(), s]));

    const serializedRatings = (allRawRatings || []).map((r) =>
      serializeRatingDoc(r, {
        studentById,
        groupById,
        teacherById,
        startKey: range.startKey,
        endKey: range.endKey,
      })
    );
    const periodRatingsList = serializedRatings.filter((r) => r.inSelectedPeriod);

    // Index groups per teacherId (with legacy teacherName fallback when teacherId/teacherIds are unset)
    const teacherIdByNameLower = new Map(
      teachers
        .filter((t) => t.name)
        .map((t) => [String(t.name).trim().toLowerCase(), t._id.toString()])
    );
    const groupsByTeacher = new Map();
    for (const g of groups) {
      const tIds = collectGroupTeacherIds(g);
      if (tIds.length === 0 && g.teacherName) {
        const matchedTid = teacherIdByNameLower.get(String(g.teacherName).trim().toLowerCase());
        if (matchedTid) tIds.push(matchedTid);
      }
      for (const tid of tIds) {
        if (!groupsByTeacher.has(tid)) groupsByTeacher.set(tid, []);
        groupsByTeacher.get(tid).push(g);
      }
    }

    const teacherRows = teachers.map((t) => {
      const tid = t._id.toString();
      const tNameLower = (t.name || '').trim().toLowerCase();
      const assignedGroups = groupsByTeacher.get(tid) || [];
      const assignedGroupIds = new Set(assignedGroups.map((g) => g._id.toString()));

      // 1. Attendance sessions conducted & Student Present/Absent/Leave ratio
      const conductedSessionKeys = new Set();
      let presentCount = 0;
      let absentCount = 0;
      let leaveCount = 0;

      const batchStatsMap = new Map();
      const ensureBatchStat = (gId) => {
        if (!batchStatsMap.has(gId)) {
          const g = groupById.get(gId);
          const leadTid = (g?.teacherId?._id || g?.teacherId || '').toString();
          batchStatsMap.set(gId, {
            groupId: gId,
            title: g?.title || 'Class Batch',
            code: g?.code || '',
            subject: g?.subject || '',
            level: g?.level || '',
            scheduleTime: formatGroupScheduleTime(g),
            role: !leadTid || leadTid === tid ? 'Lead Teacher' : 'Co-Teacher',
            conductedKeys: new Set(),
            cancelledClasses: 0,
            rescheduledClasses: 0,
            lateJoinCount: 0,
            totalLateMinutes: 0,
            earlyEndCount: 0,
            totalEarlyEndMinutes: 0,
            otherIssuesCount: 0,
            notesKeys: new Set(),
            resourceNotesCount: 0,
            chatNotesCount: 0,
            topics: [],
            presentCount: 0,
            absentCount: 0,
            leaveCount: 0,
          });
        }
        return batchStatsMap.get(gId);
      };

      for (const g of assignedGroups) {
        ensureBatchStat(g._id.toString());
      }

      for (const att of attendances) {
        const gId = (att.groupId?._id || att.groupId || '').toString();
        const attTeacherId = (att.teacherId?._id || att.teacherId || '').toString();
        const markedById = (att.markedBy?._id || att.markedBy || '').toString();
        const belongsToTeacher =
          attTeacherId === tid ||
          markedById === tid ||
          (!attTeacherId && assignedGroupIds.has(gId));
        if (!belongsToTeacher) continue;

        const dk = toIsoDateKey(att.classDate);
        if (dk) {
          conductedSessionKeys.add(`${gId}_${dk}`);
          ensureBatchStat(gId).conductedKeys.add(dk);
        }

        const st = String(att.status || '').toUpperCase();
        if (st === 'PRESENT') {
          presentCount += 1;
          ensureBatchStat(gId).presentCount += 1;
        } else if (st === 'ABSENT') {
          absentCount += 1;
          ensureBatchStat(gId).absentCount += 1;
        } else if (st === 'LEAVE' || st === 'EXCUSED') {
          leaveCount += 1;
          ensureBatchStat(gId).leaveCount += 1;
        }
      }

      // 2. Teacher Session Audit Logs (Conducted / Cancelled / Rescheduled / Late Join / Early End / Notes / Issues)
      const teacherLogs = sessionLogs.filter(
        (log) => (log.teacherId?._id || log.teacherId || '').toString() === tid
      );
      let cancelledClasses = 0;
      let rescheduledClasses = 0;
      let lateJoinCount = 0;
      let totalLateMinutes = 0;
      let earlyEndCount = 0;
      let totalEarlyEndMinutes = 0;
      let otherIssuesCount = 0;
      const notesSessionKeys = new Set();
      const issuesList = [];

      for (const log of teacherLogs) {
        const gId = (log.groupId?._id || log.groupId || '').toString();
        const bStat = ensureBatchStat(gId);
        const dk = log.sessionDateKey;

        if (log.status === 'CONDUCTED') {
          if (dk) {
            conductedSessionKeys.add(`${gId}_${dk}`);
            bStat.conductedKeys.add(dk);
          }
        } else if (log.status === 'CANCELLED') {
          cancelledClasses += 1;
          bStat.cancelledClasses += 1;
          conductedSessionKeys.delete(`${gId}_${dk}`);
          bStat.conductedKeys.delete(dk);
        } else if (log.status === 'RESCHEDULED') {
          rescheduledClasses += 1;
          bStat.rescheduledClasses += 1;
        }

        if (log.lateJoin) {
          lateJoinCount += 1;
          totalLateMinutes += Number(log.lateMinutes) || 0;
          bStat.lateJoinCount += 1;
          bStat.totalLateMinutes += Number(log.lateMinutes) || 0;
        }
        if (log.earlyEnd) {
          earlyEndCount += 1;
          totalEarlyEndMinutes += Number(log.earlyEndMinutes) || 0;
          bStat.earlyEndCount += 1;
          bStat.totalEarlyEndMinutes += Number(log.earlyEndMinutes) || 0;
        }
        if (log.notesSent && dk) {
          notesSessionKeys.add(`${gId}_${dk}`);
          bStat.notesKeys.add(dk);
        }
        if (log.otherIssue) {
          otherIssuesCount += 1;
          bStat.otherIssuesCount += 1;
          issuesList.push({
            id: log._id?.toString() || '',
            groupId: gId,
            batchTitle: log.batchTitle || groupById.get(gId)?.title || 'Class Batch',
            sessionDateKey: dk,
            category: log.otherIssueCategory || 'Other Issue',
            note: log.otherIssueNote || log.remarks || '',
          });
        }
      }

      // 3. Notes Sent count (Group.resources + teacher document/syllabus messages + logged notesSent)
      let resourceNotesCount = 0;
      for (const g of assignedGroups) {
        const gId = g._id.toString();
        const bStat = ensureBatchStat(gId);
        const leadTid = (g.teacherId?._id || g.teacherId || '').toString();
        const isLeadForGroup = !leadTid || leadTid === tid;
        const otherTeacherNames = collectGroupTeacherIds(g)
          .filter((id) => id !== tid)
          .map((id) => (teacherById.get(id)?.name || '').trim().toLowerCase())
          .filter(Boolean);

        if (Array.isArray(g.resources)) {
          for (const resItem of g.resources) {
            const created = resItem.createdAt ? new Date(resItem.createdAt) : null;
            if (!created || created < range.startAt || created > range.endAt) continue;
            const addedBy = String(resItem.addedBy || '').trim().toLowerCase();
            const matchedSelf = Boolean(tNameLower && (addedBy === tNameLower || addedBy.includes(tNameLower)));
            const matchedOther = !matchedSelf && otherTeacherNames.some((n) => addedBy === n || addedBy.includes(n));
            const isGenericAdmin = !addedBy || addedBy === 'instructor / admin' || addedBy === 'admin';
            if (matchedSelf || (!matchedOther && isGenericAdmin && isLeadForGroup)) {
              resourceNotesCount += 1;
              bStat.resourceNotesCount += 1;
              const dk = toIsoDateKey(created);
              if (dk) {
                notesSessionKeys.add(`${gId}_${dk}`);
                bStat.notesKeys.add(dk);
              }
            }
          }
        }
      }

      let chatNotesCount = 0;
      for (const msg of noteMessages) {
        const gId = (msg.groupId?._id || msg.groupId || '').toString();
        const senderId = (msg.senderId?._id || msg.senderId || '').toString();
        if (senderId === tid || (assignedGroupIds.has(gId) && (msg.senderName || '').trim().toLowerCase() === tNameLower)) {
          chatNotesCount += 1;
          const bStat = ensureBatchStat(gId);
          bStat.chatNotesCount += 1;
          const dk = toIsoDateKey(msg.createdAt);
          if (dk) {
            notesSessionKeys.add(`${gId}_${dk}`);
            bStat.notesKeys.add(dk);
          }
        }
      }

      // 4. Syllabus Topics logged in period
      const teacherTopics = topics.filter((tp) => {
        const gId = (tp.groupId?._id || tp.groupId || '').toString();
        const tpTeacherId = (tp.teacherId?._id || tp.teacherId || '').toString();
        return (tpTeacherId === tid || (!tpTeacherId && assignedGroupIds.has(gId))) && tp.topic && tp.topic.trim();
      });
      for (const tp of teacherTopics) {
        const gId = (tp.groupId?._id || tp.groupId || '').toString();
        ensureBatchStat(gId).topics.push({
          classDateKey: tp.classDateKey || '',
          topic: tp.topic.trim(),
        });
      }

      // 5. Student Ratings in period & all-time attribution
      const teacherAllRatings = serializedRatings.filter((r) => r.teacherId === tid);
      const teacherPeriodRatings = teacherAllRatings.filter((r) => r.inSelectedPeriod);
      const periodRatingStats = buildRatingStats(teacherPeriodRatings);
      const allTimeRatingStats = buildRatingStats(teacherAllRatings);
      const overallAvgRating =
        allTimeRatingStats.count > 0 ? allTimeRatingStats.average : Number(t.averageRating || 0);
      const periodRatingCount = periodRatingStats.count;
      const periodAvgRating =
        periodRatingCount > 0 ? periodRatingStats.average : overallAvgRating;

      // 6. Student Drop (Left Student) Ratio across teacher's batches & teacher-linked students
      const teacherStudentMap = new Map();
      for (const g of assignedGroups) {
        if (Array.isArray(g.studentIds)) {
          for (const rawSid of g.studentIds) {
            const sid = (rawSid?._id || rawSid || '').toString();
            const doc = studentById.get(sid);
            if (doc) teacherStudentMap.set(sid, doc);
          }
        }
      }
      for (const s of students) {
        const sid = s._id.toString();
        if (teacherStudentMap.has(sid)) continue;
        const primaryMatch = tNameLower && (s.teacherName || '').trim().toLowerCase() === tNameLower;
        const listMatch =
          tNameLower &&
          Array.isArray(s.teachers) &&
          s.teachers.some((tn) => String(tn || '').trim().toLowerCase() === tNameLower);
        if (primaryMatch || listMatch) {
          teacherStudentMap.set(sid, s);
        }
      }

      const allTeacherStudents = Array.from(teacherStudentMap.values());
      const leftStudentDocs = allTeacherStudents.filter(
        (s) => s.status === 'Left' || s.isActive === false
      );
      const totalStudents = allTeacherStudents.length;
      const leftStudentsCount = leftStudentDocs.length;
      const activeStudentsCount = Math.max(0, totalStudents - leftStudentsCount);
      const dropRatioPct =
        totalStudents > 0 ? Number(((leftStudentsCount / totalStudents) * 100).toFixed(1)) : 0;

      const totalAttendanceMarks = presentCount + absentCount + leaveCount;
      const presentRatioPct =
        totalAttendanceMarks > 0
          ? Number(((presentCount / totalAttendanceMarks) * 100).toFixed(1))
          : 0;
      const absentRatioPct =
        totalAttendanceMarks > 0
          ? Number(((absentCount / totalAttendanceMarks) * 100).toFixed(1))
          : 0;

      const notesSentCount = Math.max(notesSessionKeys.size, resourceNotesCount + chatNotesCount);

      const enrichedBatches = Array.from(batchStatsMap.values()).map((b) => {
        const gDoc = groupById.get(b.groupId);
        const batchStudentMap = new Map();
        if (Array.isArray(gDoc?.studentIds)) {
          for (const rawSid of gDoc.studentIds) {
            const sid = (rawSid?._id || rawSid || '').toString();
            const sDoc = studentById.get(sid);
            if (sDoc) batchStudentMap.set(sid, sDoc);
          }
        }
        const batchStudents = Array.from(batchStudentMap.values());
        const batchLeftDocs = batchStudents.filter((s) => s.status === 'Left' || s.isActive === false);
        const batchTotalStudents = batchStudents.length;
        const batchLeftCount = batchLeftDocs.length;
        const batchActiveStudents = Math.max(0, batchTotalStudents - batchLeftCount);
        const batchDropRatioPct =
          batchTotalStudents > 0 ? Number(((batchLeftCount / batchTotalStudents) * 100).toFixed(1)) : 0;

        const bTotalMarks = b.presentCount + b.absentCount + b.leaveCount;
        const bPresentRatioPct = bTotalMarks > 0 ? Number(((b.presentCount / bTotalMarks) * 100).toFixed(1)) : 0;
        const bAbsentRatioPct = bTotalMarks > 0 ? Number(((b.absentCount / bTotalMarks) * 100).toFixed(1)) : 0;
        const bNotesSentCount = Math.max(b.notesKeys.size, b.resourceNotesCount + b.chatNotesCount);

        const batchAllRatings = teacherAllRatings.filter((r) => r.groupId === b.groupId);
        const batchPeriodRatings = batchAllRatings.filter((r) => r.inSelectedPeriod);
        const bPeriodRateStats = buildRatingStats(batchPeriodRatings);
        const bAllTimeRateStats = buildRatingStats(batchAllRatings);
        const bAverageRating =
          bPeriodRateStats.count > 0 ? bPeriodRateStats.average : bAllTimeRateStats.average;

        const leadTid = (gDoc?.teacherId?._id || gDoc?.teacherId || '').toString();
        const otherTeachers = gDoc
          ? collectGroupTeacherIds(gDoc)
              .filter((id) => id !== tid)
              .map((id) => {
                const otherDoc = teacherById.get(id);
                return {
                  id,
                  name: otherDoc?.name || 'Teacher',
                  role: leadTid === id ? 'Lead Teacher' : 'Co-Teacher',
                };
              })
          : [];

        return {
          groupId: b.groupId,
          teacherId: tid,
          teacherName: t.name || 'Teacher',
          title: b.title,
          code: b.code,
          subject: b.subject,
          level: b.level,
          avatar: gDoc?.avatar || gDoc?.profilePic || '',
          status: gDoc?.status || (gDoc?.isActive === false ? 'Inactive' : 'Active'),
          scheduleDays: formatGroupScheduleDays(gDoc),
          scheduleTime: b.scheduleTime,
          role: b.role,
          otherTeachers,
          conductedClasses: b.conductedKeys.size,
          cancelledClasses: b.cancelledClasses,
          rescheduledClasses: b.rescheduledClasses,
          lateJoinCount: b.lateJoinCount,
          avgLateMinutes: b.lateJoinCount > 0 ? Math.round(b.totalLateMinutes / b.lateJoinCount) : 0,
          earlyEndCount: b.earlyEndCount,
          avgEarlyEndMinutes: b.earlyEndCount > 0 ? Math.round(b.totalEarlyEndMinutes / b.earlyEndCount) : 0,
          notesSentCount: bNotesSentCount,
          topicsLoggedCount: b.topics.length,
          topics: b.topics,
          otherIssuesCount: b.otherIssuesCount,
          presentCount: b.presentCount,
          absentCount: b.absentCount,
          leaveCount: b.leaveCount,
          totalAttendanceMarks: bTotalMarks,
          presentRatioPct: bPresentRatioPct,
          absentRatioPct: bAbsentRatioPct,
          totalStudents: batchTotalStudents,
          activeStudents: batchActiveStudents,
          leftStudents: batchLeftCount,
          dropRatioPct: batchDropRatioPct,
          leftStudentList: batchLeftDocs.map((s) => ({
            id: s._id.toString(),
            name: s.name || 'Student',
            phoneNumber: s.phoneNumber || '',
            status: s.status || 'Left',
          })),
          averageRating: bAverageRating,
          periodAverageRating: bPeriodRateStats.average,
          periodRatingsCount: bPeriodRateStats.count,
          allTimeAverageRating: bAllTimeRateStats.average,
          allTimeRatingsCount: bAllTimeRateStats.count,
          ratingBreakdown: bPeriodRateStats.count > 0 ? bPeriodRateStats.breakdown : bAllTimeRateStats.breakdown,
          ratings: batchPeriodRatings,
          allRatings: batchAllRatings,
        };
      });

      // Keep Lead Teacher batches first, then Active batches, then alphabetical by title
      enrichedBatches.sort((a, b) => {
        const roleDiff = (a.role === 'Lead Teacher' ? 0 : 1) - (b.role === 'Lead Teacher' ? 0 : 1);
        if (roleDiff !== 0) return roleDiff;
        const activeDiff = (a.status === 'Active' ? 0 : 1) - (b.status === 'Active' ? 0 : 1);
        if (activeDiff !== 0) return activeDiff;
        return String(a.title || '').localeCompare(String(b.title || ''));
      });

      return {
        teacherId: tid,
        name: t.name || 'Teacher',
        email: t.email || '',
        phoneNumber: t.phoneNumber || '',
        avatarUrl: t.avatarUrl || '',
        instruments: t.instruments || [],
        status: t.status || (t.isActive === false ? 'Inactive' : 'Active'),
        assignedBatchesCount: assignedGroups.length,
        conductedClasses: conductedSessionKeys.size,
        cancelledClasses,
        lateJoinCount,
        totalLateMinutes,
        avgLateMinutes:
          lateJoinCount > 0 ? Math.round(totalLateMinutes / lateJoinCount) : 0,
        earlyEndCount,
        totalEarlyEndMinutes,
        avgEarlyEndMinutes:
          earlyEndCount > 0 ? Math.round(totalEarlyEndMinutes / earlyEndCount) : 0,
        rescheduledClasses,
        notesSentCount,
        topicsLoggedCount: teacherTopics.length,
        otherIssuesCount,
        presentCount,
        absentCount,
        leaveCount,
        totalAttendanceMarks,
        presentRatioPct,
        absentRatioPct,
        totalStudents,
        activeStudents: activeStudentsCount,
        leftStudents: leftStudentsCount,
        dropRatioPct,
        averageRating: periodAvgRating,
        periodAverageRating: periodRatingStats.average,
        periodRatingsCount: periodRatingCount,
        overallAverageRating: overallAvgRating,
        totalRatingsAllTime: Math.max(allTimeRatingStats.count, Number(t.totalRatings || 0)),
        ratingBreakdown: periodRatingCount > 0 ? periodRatingStats.breakdown : allTimeRatingStats.breakdown,
        allTimeRatingBreakdown: allTimeRatingStats.breakdown,
        ratings: teacherPeriodRatings,
        allRatings: teacherAllRatings,
        batches: enrichedBatches,
        sessionLogs: teacherLogs.map((l) => ({
          id: l._id?.toString() || '',
          groupId: (l.groupId?._id || l.groupId || '').toString(),
          batchTitle: l.batchTitle || groupById.get((l.groupId?._id || l.groupId || '').toString())?.title || 'Class Batch',
          sessionDateKey: l.sessionDateKey,
          status: l.status,
          lateJoin: Boolean(l.lateJoin),
          lateMinutes: Number(l.lateMinutes || 0),
          earlyEnd: Boolean(l.earlyEnd),
          earlyEndMinutes: Number(l.earlyEndMinutes || 0),
          rescheduledToDate: l.rescheduledToDate || '',
          notesSent: Boolean(l.notesSent),
          otherIssue: Boolean(l.otherIssue),
          otherIssueCategory: l.otherIssueCategory || '',
          otherIssueNote: l.otherIssueNote || '',
          remarks: l.remarks || '',
          loggedByName: l.loggedByName || 'Admin',
        })),
        issues: issuesList,
        leftStudentList: leftStudentDocs.map((s) => ({
          id: s._id.toString(),
          name: s.name || 'Student',
          phoneNumber: s.phoneNumber || '',
          batchName: s.batchName || '',
          status: s.status || 'Left',
        })),
      };
    });

    const visibleTeacherRows =
      filterGroupId && filterGroupId !== 'ALL' && (!filterTeacherId || filterTeacherId === 'ALL')
        ? teacherRows.filter((t) => (t.batches || []).length > 0 || t.conductedClasses > 0)
        : teacherRows;

    // Sort teachers handling multiple groups and active sessions to the top, then alphabetically
    visibleTeacherRows.sort((a, b) => {
      const batchDiff = (b.batches?.length || 0) - (a.batches?.length || 0);
      if (batchDiff !== 0) return batchDiff;
      const condDiff = (b.conductedClasses || 0) - (a.conductedClasses || 0);
      if (condDiff !== 0) return condDiff;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });

    const batchReports = visibleTeacherRows.flatMap((t) => t.batches || []);
    const uniqueGroupIds = new Set(batchReports.map((b) => b.groupId).filter(Boolean));
    const overallSummaryPeriodRate = buildRatingStats(periodRatingsList);
    const overallSummaryAllRate = buildRatingStats(serializedRatings);

    // Aggregate Academy Summary
    const summary = visibleTeacherRows.reduce(
      (acc, r) => {
        acc.totalTeachers += 1;
        acc.teacherBatchAssignmentsCount += (r.batches || []).length;
        if ((r.batches || []).length > 1) acc.multiGroupTeachersCount += 1;
        acc.conductedClasses += r.conductedClasses;
        acc.cancelledClasses += r.cancelledClasses;
        acc.lateJoinCount += r.lateJoinCount;
        acc.earlyEndCount += r.earlyEndCount;
        acc.rescheduledClasses += r.rescheduledClasses;
        acc.notesSentCount += r.notesSentCount;
        acc.otherIssuesCount += r.otherIssuesCount;
        acc.presentCount += r.presentCount;
        acc.absentCount += r.absentCount;
        acc.leaveCount += r.leaveCount;
        acc.totalStudents += r.totalStudents;
        acc.leftStudents += r.leftStudents;
        return acc;
      },
      {
        totalTeachers: 0,
        totalBatchesCount: uniqueGroupIds.size,
        uniqueBatchesCount: uniqueGroupIds.size,
        teacherBatchAssignmentsCount: 0,
        multiGroupTeachersCount: 0,
        conductedClasses: 0,
        cancelledClasses: 0,
        lateJoinCount: 0,
        earlyEndCount: 0,
        rescheduledClasses: 0,
        notesSentCount: 0,
        otherIssuesCount: 0,
        presentCount: 0,
        absentCount: 0,
        leaveCount: 0,
        totalStudents: 0,
        leftStudents: 0,
      }
    );

    const totalMarks = summary.presentCount + summary.absentCount + summary.leaveCount;
    summary.presentRatioPct = totalMarks > 0 ? Number(((summary.presentCount / totalMarks) * 100).toFixed(1)) : 0;
    summary.absentRatioPct = totalMarks > 0 ? Number(((summary.absentCount / totalMarks) * 100).toFixed(1)) : 0;
    summary.dropRatioPct =
      summary.totalStudents > 0
        ? Number(((summary.leftStudents / summary.totalStudents) * 100).toFixed(1))
        : 0;
    summary.periodRatingsCount = overallSummaryPeriodRate.count;
    summary.periodAverageRating = overallSummaryPeriodRate.average;
    summary.totalRatingsAllTime = overallSummaryAllRate.count;
    summary.overallAverageRating = overallSummaryAllRate.average;
    summary.averageRating =
      overallSummaryPeriodRate.count > 0 ? overallSummaryPeriodRate.average : overallSummaryAllRate.average;
    summary.ratingBreakdown =
      overallSummaryPeriodRate.count > 0 ? overallSummaryPeriodRate.breakdown : overallSummaryAllRate.breakdown;
    summary.allTimeRatingBreakdown = overallSummaryAllRate.breakdown;

    return successResponse(res, {
      range,
      summary,
      teachers: visibleTeacherRows,
      batchReports,
      studentRatings: serializedRatings,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/reports/session-logs
 * Log or update a teacher class session audit entry (Cancelled, Rescheduled, Late Join, Early End, Notes Sent, Other Issue)
 */
const saveSessionLog = async (req, res, next) => {
  try {
    const {
      groupId,
      teacherId,
      sessionDateKey: rawDateKey,
      status = 'CONDUCTED',
      lateJoin = false,
      lateMinutes = 0,
      earlyEnd = false,
      earlyEndMinutes = 0,
      rescheduledToDate = '',
      notesSent = false,
      otherIssue = false,
      otherIssueCategory = '',
      otherIssueNote = '',
      remarks = '',
    } = req.body;

    if (!groupId || !teacherId || !rawDateKey) {
      return errorResponse(
        res,
        'groupId, teacherId, and sessionDateKey (YYYY-MM-DD) are required.',
        statusCodes.BAD_REQUEST
      );
    }

    const sessionDateKey = toIsoDateKey(rawDateKey);
    if (!sessionDateKey) {
      return errorResponse(res, 'Invalid sessionDateKey date format.', statusCodes.BAD_REQUEST);
    }

    const validStatuses = ['CONDUCTED', 'CANCELLED', 'RESCHEDULED'];
    const normalizedStatus = String(status || 'CONDUCTED').toUpperCase();
    if (!validStatuses.includes(normalizedStatus)) {
      return errorResponse(
        res,
        `status must be one of: ${validStatuses.join(', ')}`,
        statusCodes.BAD_REQUEST
      );
    }

    const [groupDoc, teacherDoc] = await Promise.all([
      Group.findById(groupId).select('title').lean().catch(() => null),
      Teacher.findById(teacherId).select('name').lean().catch(() => null),
    ]);

    const classDate = new Date(`${sessionDateKey}T00:00:00.000Z`);

    const saved = await TeacherSessionLog.findOneAndUpdate(
      { groupId, teacherId, sessionDateKey },
      {
        $set: {
          groupId,
          teacherId,
          teacherName: teacherDoc?.name || 'Teacher',
          batchTitle: groupDoc?.title || 'Class Batch',
          sessionDateKey,
          classDate,
          status: normalizedStatus,
          lateJoin: Boolean(lateJoin),
          lateMinutes: lateJoin ? Math.max(0, Number(lateMinutes) || 0) : 0,
          earlyEnd: Boolean(earlyEnd),
          earlyEndMinutes: earlyEnd ? Math.max(0, Number(earlyEndMinutes) || 0) : 0,
          rescheduledToDate: normalizedStatus === 'RESCHEDULED' ? String(rescheduledToDate || '').trim() : '',
          notesSent: Boolean(notesSent),
          otherIssue: Boolean(otherIssue),
          otherIssueCategory: otherIssue ? String(otherIssueCategory || '').trim() : '',
          otherIssueNote: otherIssue ? String(otherIssueNote || '').trim().slice(0, 600) : '',
          remarks: String(remarks || '').trim().slice(0, 600),
          loggedBy: req.user?.userId || '',
          loggedByName: req.user?.name || 'Admin',
        },
      },
      { upsert: true, new: true, runValidators: true }
    );

    return successResponse(res, { sessionLog: saved }, 'Teacher session log saved successfully.');
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/v1/reports/session-logs/:id
 */
const deleteSessionLog = async (req, res, next) => {
  try {
    const { id } = req.params;
    const deleted = await TeacherSessionLog.findByIdAndDelete(id);
    if (!deleted) {
      return errorResponse(res, 'Session log not found.', statusCodes.NOT_FOUND);
    }
    return successResponse(res, { deletedId: id }, 'Session log removed.');
  } catch (err) {
    next(err);
  }
};

module.exports = {
  resolveDateRange,
  getTeacherReports,
  saveSessionLog,
  deleteSessionLog,
};
