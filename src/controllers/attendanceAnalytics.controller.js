const mongoose = require('mongoose');
const Attendance = require('../models/Attendance');
const TeacherAttendance = require('../models/TeacherAttendance');
const AttendanceSettings = require('../models/AttendanceSettings');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Group = require('../models/Group');
const ClassSessionTopic = require('../models/ClassSessionTopic');
const { clampNonNegativeCredits } = require('../utils/creditHelpers');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const {
  getIstDateKey,
  parseDateKey,
  buildUtcDayRange,
  buildIdCandidates,
  isGroupScheduledOnDate,
  listDateKeysInRange,
  countScheduledDatesForGroup,
  resolveReportPeriodRange,
  calculateAttendancePercentage,
} = require('../utils/attendanceHelpers');

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const extractEntityId = (ref) => {
  if (!ref) return '';
  if (typeof ref === 'object' && ref._id) return ref._id.toString();
  return ref.toString();
};

const formatStudentCode = (st, fallbackId) => {
  if (st?.enrollmentNo && String(st.enrollmentNo).trim()) return String(st.enrollmentNo).trim();
  const s = (fallbackId || '').toString();
  return s.length >= 6 ? `STU-${s.slice(-6).toUpperCase()}` : `STU-${s.toUpperCase()}`;
};

const formatTeacherCode = (id) => {
  const s = (id || '').toString();
  return s.length >= 6 ? `TCH-${s.slice(-6).toUpperCase()}` : `TCH-${s.toUpperCase()}`;
};

const matchesGroupCourseAndTeacher = (group, { course, groupId, teacherId }) => {
  if (!group) return false;
  if (groupId && groupId !== 'ALL' && group._id.toString() !== groupId.toString()) return false;
  if (course && course !== 'ALL') {
    if ((group.subject || '').trim().toLowerCase() !== String(course).trim().toLowerCase()) return false;
  }
  if (teacherId && teacherId !== 'ALL') {
    const tid = teacherId.toString();
    const matchesPrimary = group.teacherId && extractEntityId(group.teacherId) === tid;
    const matchesSecondary =
      Array.isArray(group.teacherIds) && group.teacherIds.some((t) => extractEntityId(t) === tid);
    if (!matchesPrimary && !matchesSecondary) return false;
  }
  return true;
};

/**
 * GET /api/v1/attendance/dashboard
 * Full live backend dashboard overview, trends, comparisons, and recent activity
 */
const getAttendanceDashboard = async (req, res, next) => {
  try {
    const {
      date,
      course = 'ALL',
      groupId = 'ALL',
      teacherId = 'ALL',
    } = req.query;

    const targetDateKey = parseDateKey(date) || getIstDateKey();
    const dayRange = buildUtcDayRange(targetDateKey);

    // Build 14-day window ending on targetDateKey & 6-month window ending on target month
    const targetDt = new Date(`${targetDateKey}T00:00:00.000Z`);
    const trend14StartDt = new Date(targetDt.getTime() - 13 * 86400000);
    const trend14StartKey = trend14StartDt.toISOString().split('T')[0];

    const monthStartDt = new Date(Date.UTC(targetDt.getUTCFullYear(), targetDt.getUTCMonth() - 5, 1));
    const monthStartKey = monthStartDt.toISOString().split('T')[0];

    const [
      settings,
      allGroups,
      activeStudentsCount,
      allTeachers,
      recentStudentAtt,
      recentTeacherAtt,
    ] = await Promise.all([
      AttendanceSettings.getSingleton(),
      Group.find({ status: { $ne: 'Archived' } })
        .populate('teacherId', 'name avatarUrl email phoneNumber instruments status')
        .populate('studentIds', 'name avatarUrl enrollmentNo phoneNumber email status enrolledCreditBalance')
        .lean(),
      Student.countDocuments({ status: 'Active', isActive: { $ne: false } }),
      Teacher.find({ status: 'Active' })
        .select('name avatarUrl instruments status email phoneNumber')
        .sort({ name: 1 })
        .lean(),
      Attendance.find({
        classDate: { $gte: monthStartDt, $lte: dayRange.endOfDay },
      })
        .populate('studentId', 'name enrollmentNo avatarUrl')
        .populate('groupId', 'title code subject teacherName')
        .populate('teacherId', 'name')
        .sort({ updatedAt: -1 })
        .lean(),
      TeacherAttendance.find({
        attendanceDateKey: { $gte: monthStartKey, $lte: targetDateKey },
        groupId: null,
      })
        .populate('teacherId', 'name avatarUrl instruments')
        .sort({ updatedAt: -1 })
        .lean(),
    ]);

    const coursesSet = new Set();
    allGroups.forEach((g) => g.subject && coursesSet.add(g.subject));

    const filteredGroups = allGroups.filter((g) =>
      matchesGroupCourseAndTeacher(g, { course, groupId, teacherId })
    );
    const filteredGroupIds = new Set(filteredGroups.map((g) => g._id.toString()));

    const filteredTeachers = allTeachers.filter((t) => {
      const tid = t._id.toString();
      if (teacherId && teacherId !== 'ALL' && tid !== teacherId.toString()) return false;
      if (course && course !== 'ALL') {
        const cLow = course.trim().toLowerCase();
        const teachesCourse =
          (Array.isArray(t.instruments) && t.instruments.some((i) => i.toLowerCase() === cLow)) ||
          filteredGroups.some((g) => extractEntityId(g.teacherId) === tid);
        if (!teachesCourse) return false;
      }
      if (groupId && groupId !== 'ALL') {
        const inGroup = filteredGroups.some(
          (g) =>
            extractEntityId(g.teacherId) === tid ||
            (Array.isArray(g.teacherIds) && g.teacherIds.some((x) => extractEntityId(x) === tid))
        );
        if (!inGroup) return false;
      }
      return true;
    });
    const filteredTeacherIds = new Set(filteredTeachers.map((t) => t._id.toString()));

    // Enrolled unique students in filtered scope (or total active students if unfiltered)
    const hasFilter =
      (course && course !== 'ALL') ||
      (groupId && groupId !== 'ALL') ||
      (teacherId && teacherId !== 'ALL');

    const enrolledUniqueIds = new Set();
    filteredGroups.forEach((g) => {
      if (g.status !== 'Active') return;
      (g.studentIds || []).forEach((s) => {
        const sid = extractEntityId(s);
        if (sid) enrolledUniqueIds.add(sid);
      });
    });
    const totalStudents = hasFilter
      ? enrolledUniqueIds.size
      : Math.max(activeStudentsCount, enrolledUniqueIds.size);
    const totalTeachers = filteredTeachers.length;

    // Scope attendance records by selected filters
    const scopedStudentRecords = recentStudentAtt.filter((r) =>
      filteredGroupIds.has(extractEntityId(r.groupId))
    );
    const scopedTeacherRecords = recentTeacherAtt.filter((r) =>
      filteredTeacherIds.has(extractEntityId(r.teacherId))
    );

    const todayStudentRecords = scopedStudentRecords.filter(
      (r) => parseDateKey(r.classDate) === targetDateKey
    );
    const todayTeacherRecords = scopedTeacherRecords.filter(
      (r) => r.attendanceDateKey === targetDateKey
    );

    const studentsPresentToday = todayStudentRecords.filter((r) => r.status === 'PRESENT').length;
    const studentsAbsentToday = todayStudentRecords.filter((r) => r.status === 'ABSENT').length;
    const studentsLateToday = todayStudentRecords.filter((r) => r.status === 'LATE').length;
    const studentsHalfDayToday = todayStudentRecords.filter((r) => r.status === 'HALF_DAY').length;
    const studentsLeaveToday = todayStudentRecords.filter(
      (r) => r.status === 'LEAVE' || r.status === 'EXCUSED'
    ).length;

    const teachersPresentToday = todayTeacherRecords.filter((r) => r.status === 'PRESENT').length;
    const teachersAbsentToday = todayTeacherRecords.filter((r) => r.status === 'ABSENT').length;
    const teachersLateToday = todayTeacherRecords.filter((r) => r.status === 'LATE').length;
    const teachersHalfDayToday = todayTeacherRecords.filter((r) => r.status === 'HALF_DAY').length;
    const teachersLeaveToday = todayTeacherRecords.filter((r) => r.status === 'LEAVE').length;

    // Calculate Attendance Not Marked on targetDateKey without guessing unscheduled days as absent
    const markedPairsOnTargetDate = new Set(
      todayStudentRecords.map((r) => `${extractEntityId(r.groupId)}_${extractEntityId(r.studentId)}`)
    );
    let studentsNotMarked = 0;
    let scheduledBatchesTodayCount = 0;
    let markedBatchesTodayCount = 0;

    for (const g of filteredGroups) {
      if (g.status !== 'Active') continue;
      const gId = g._id.toString();
      const scheduledToday = isGroupScheduledOnDate(g, targetDateKey);
      const rosterIds = (g.studentIds || []).map((s) => extractEntityId(s)).filter(Boolean);
      const batchMarkedCount = rosterIds.filter((sid) => markedPairsOnTargetDate.has(`${gId}_${sid}`)).length;
      if (scheduledToday) {
        scheduledBatchesTodayCount += 1;
        if (batchMarkedCount > 0) markedBatchesTodayCount += 1;
        studentsNotMarked += Math.max(0, rosterIds.length - batchMarkedCount);
      }
    }

    const markedTeacherIdsToday = new Set(todayTeacherRecords.map((r) => extractEntityId(r.teacherId)));
    const teachersNotMarked = filteredTeachers.filter(
      (t) => !markedTeacherIdsToday.has(t._id.toString())
    ).length;

    const attendanceNotMarked = studentsNotMarked + teachersNotMarked;

    const studentRateToday = calculateAttendancePercentage(
      {
        presentCount: studentsPresentToday,
        absentCount: studentsAbsentToday,
        lateCount: studentsLateToday,
        halfDayCount: studentsHalfDayToday,
        leaveCount: studentsLeaveToday,
      },
      settings
    );
    const teacherRateToday = calculateAttendancePercentage(
      {
        presentCount: teachersPresentToday,
        absentCount: teachersAbsentToday,
        lateCount: teachersLateToday,
        halfDayCount: teachersHalfDayToday,
        leaveCount: teachersLeaveToday,
      },
      settings
    );

    const overallAttendancePercentage = calculateAttendancePercentage(
      {
        presentCount: studentsPresentToday + teachersPresentToday,
        absentCount: studentsAbsentToday + teachersAbsentToday,
        lateCount: studentsLateToday + teachersLateToday,
        halfDayCount: studentsHalfDayToday + teachersHalfDayToday,
        leaveCount: studentsLeaveToday + teachersLeaveToday,
      },
      settings
    );

    // 14-day Daily Trend
    const last14Keys = listDateKeysInRange(trend14StartKey, targetDateKey);
    const dailyTrend = last14Keys.map((dk) => {
      const sDay = scopedStudentRecords.filter((r) => parseDateKey(r.classDate) === dk);
      const tDay = scopedTeacherRecords.filter((r) => r.attendanceDateKey === dk);
      const sRate = calculateAttendancePercentage(
        {
          presentCount: sDay.filter((r) => r.status === 'PRESENT').length,
          absentCount: sDay.filter((r) => r.status === 'ABSENT').length,
          lateCount: sDay.filter((r) => r.status === 'LATE').length,
          halfDayCount: sDay.filter((r) => r.status === 'HALF_DAY').length,
          leaveCount: sDay.filter((r) => r.status === 'LEAVE' || r.status === 'EXCUSED').length,
        },
        settings
      );
      const tRate = calculateAttendancePercentage(
        {
          presentCount: tDay.filter((r) => r.status === 'PRESENT').length,
          absentCount: tDay.filter((r) => r.status === 'ABSENT').length,
          lateCount: tDay.filter((r) => r.status === 'LATE').length,
          halfDayCount: tDay.filter((r) => r.status === 'HALF_DAY').length,
          leaveCount: tDay.filter((r) => r.status === 'LEAVE').length,
        },
        settings
      );
      return {
        dateKey: dk,
        label: dk.slice(5), // MM-DD
        studentPresent: sDay.filter((r) => r.status === 'PRESENT').length,
        studentAbsent: sDay.filter((r) => r.status === 'ABSENT').length,
        studentMarked: sDay.length,
        studentRate: sRate,
        teacherPresent: tDay.filter((r) => r.status === 'PRESENT').length,
        teacherAbsent: tDay.filter((r) => r.status === 'ABSENT').length,
        teacherMarked: tDay.length,
        teacherRate: tRate,
      };
    });

    // 6-month Monthly Trend
    const monthlyTrend = [];
    for (let offset = 5; offset >= 0; offset--) {
      const mDt = new Date(Date.UTC(targetDt.getUTCFullYear(), targetDt.getUTCMonth() - offset, 1));
      const ym = `${mDt.getUTCFullYear()}-${String(mDt.getUTCMonth() + 1).padStart(2, '0')}`;
      const sMonth = scopedStudentRecords.filter((r) => parseDateKey(r.classDate)?.startsWith(ym));
      const tMonth = scopedTeacherRecords.filter((r) => r.attendanceDateKey?.startsWith(ym));
      monthlyTrend.push({
        monthKey: ym,
        label: `${MONTH_LABELS[mDt.getUTCMonth()]} ${mDt.getUTCFullYear()}`,
        studentMarked: sMonth.length,
        studentRate: calculateAttendancePercentage(
          {
            presentCount: sMonth.filter((r) => r.status === 'PRESENT').length,
            absentCount: sMonth.filter((r) => r.status === 'ABSENT').length,
            lateCount: sMonth.filter((r) => r.status === 'LATE').length,
            halfDayCount: sMonth.filter((r) => r.status === 'HALF_DAY').length,
            leaveCount: sMonth.filter((r) => r.status === 'LEAVE' || r.status === 'EXCUSED').length,
          },
          settings
        ),
        teacherMarked: tMonth.length,
        teacherRate: calculateAttendancePercentage(
          {
            presentCount: tMonth.filter((r) => r.status === 'PRESENT').length,
            absentCount: tMonth.filter((r) => r.status === 'ABSENT').length,
            lateCount: tMonth.filter((r) => r.status === 'LATE').length,
            halfDayCount: tMonth.filter((r) => r.status === 'HALF_DAY').length,
            leaveCount: tMonth.filter((r) => r.status === 'LEAVE').length,
          },
          settings
        ),
      });
    }

    // Recent Attendance Activity (combined & separated by category)
    const studentActivity = scopedStudentRecords.slice(0, 12).map((r) => ({
      id: `stu_${r._id.toString()}`,
      category: 'STUDENT',
      personName: r.studentId?.name || 'Student',
      personAvatar: r.studentId?.avatarUrl || '',
      contextLabel: r.groupId?.title || 'Batch',
      subject: r.groupId?.subject || '',
      dateKey: parseDateKey(r.classDate),
      status: r.status,
      timestamp: r.updatedAt || r.createdAt,
    }));

    const teacherActivity = scopedTeacherRecords.slice(0, 12).map((r) => ({
      id: `tch_${r._id.toString()}`,
      category: 'TEACHER',
      personName: r.teacherId?.name || 'Teacher',
      personAvatar: r.teacherId?.avatarUrl || '',
      contextLabel: r.batchTitle || 'Faculty Roll Call',
      subject: r.subject || '',
      dateKey: r.attendanceDateKey,
      status: r.status,
      checkInTime: r.checkInTime || '',
      timestamp: r.updatedAt || r.createdAt,
    }));

    const recentActivity = [...studentActivity, ...teacherActivity]
      .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
      .slice(0, 15);

    // Scheduled batches overview for selected date
    const batchesOverview = filteredGroups
      .filter((g) => g.status === 'Active')
      .map((g) => {
        const gId = g._id.toString();
        const enrolledCount = (g.studentIds || []).length;
        const recs = todayStudentRecords.filter((r) => extractEntityId(r.groupId) === gId);
        return {
          _id: gId,
          title: g.title,
          code: g.code,
          subject: g.subject,
          level: g.level,
          teacherName: g.teacherId?.name || g.teacherName || 'Unassigned',
          scheduleTime:
            g.schedule?.startTime && g.schedule?.endTime
              ? `${g.schedule.startTime} - ${g.schedule.endTime}`
              : g.schedule?.startTime || g.scheduleTime || '',
          scheduledOnDate: isGroupScheduledOnDate(g, targetDateKey),
          enrolledCount,
          markedCount: recs.length,
          presentCount: recs.filter((r) => r.status === 'PRESENT').length,
          absentCount: recs.filter((r) => r.status === 'ABSENT').length,
          lateCount: recs.filter((r) => r.status === 'LATE').length,
          leaveCount: recs.filter((r) => r.status === 'LEAVE' || r.status === 'EXCUSED').length,
        };
      });

    return successResponse(res, {
      dateKey: targetDateKey,
      summary: {
        totalStudents,
        studentsPresentToday,
        studentsAbsentToday,
        studentsLateToday,
        studentsHalfDayToday,
        studentsLeaveToday,
        studentsMarkedToday: todayStudentRecords.length,
        totalTeachers,
        teachersPresentToday,
        teachersAbsentToday,
        teachersLateToday,
        teachersHalfDayToday,
        teachersLeaveToday,
        teachersMarkedToday: todayTeacherRecords.length,
        studentsNotMarked,
        teachersNotMarked,
        attendanceNotMarked,
        scheduledBatchesTodayCount,
        markedBatchesTodayCount,
        overallAttendancePercentage: overallAttendancePercentage ?? 0,
      },
      comparison: {
        students: {
          total: totalStudents,
          marked: todayStudentRecords.length,
          present: studentsPresentToday,
          absent: studentsAbsentToday,
          late: studentsLateToday,
          halfDay: studentsHalfDayToday,
          leave: studentsLeaveToday,
          notMarked: studentsNotMarked,
          rate: studentRateToday ?? 0,
        },
        teachers: {
          total: totalTeachers,
          marked: todayTeacherRecords.length,
          present: teachersPresentToday,
          absent: teachersAbsentToday,
          late: teachersLateToday,
          halfDay: teachersHalfDayToday,
          leave: teachersLeaveToday,
          notMarked: teachersNotMarked,
          rate: teacherRateToday ?? 0,
        },
      },
      dailyTrend,
      monthlyTrend,
      recentActivity,
      batchesOverview,
      filters: {
        courses: Array.from(coursesSet).sort(),
        groups: allGroups.map((g) => ({
          _id: g._id.toString(),
          title: g.title,
          code: g.code,
          subject: g.subject,
          status: g.status,
        })),
        teachers: allTeachers.map((t) => ({
          _id: t._id.toString(),
          name: t.name,
          instruments: t.instruments || [],
        })),
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/attendance/students/roster
 * Load enrolled student roster & saved attendance for /attendance/students/mark
 */
const getStudentRoster = async (req, res, next) => {
  try {
    const {
      date,
      course = 'ALL',
      groupId = 'ALL',
      teacherId = 'ALL',
      sessionTime = 'ALL',
      search = '',
    } = req.query;

    const dateKey = parseDateKey(date) || getIstDateKey();
    const dayRange = buildUtcDayRange(dateKey);

    const [settings, activeGroups, topics] = await Promise.all([
      AttendanceSettings.getSingleton(),
      Group.find({ status: 'Active' })
        .populate('teacherId', 'name avatarUrl email phoneNumber')
        .populate(
          'studentIds',
          'name enrollmentNo avatarUrl avatar phoneNumber email studentLevel enrolledCreditBalance status'
        )
        .sort({ title: 1 })
        .lean(),
      ClassSessionTopic.find({ classDateKey: dateKey }).lean().catch(() => []),
    ]);

    const topicByGroup = new Map();
    topics.forEach((t) => t.groupId && topicByGroup.set(t.groupId.toString(), t.topic || ''));

    const matchedGroups = activeGroups.filter((g) => {
      if (!matchesGroupCourseAndTeacher(g, { course, groupId, teacherId })) return false;
      if (sessionTime && sessionTime !== 'ALL') {
        const gTime =
          g.schedule?.startTime && g.schedule?.endTime
            ? `${g.schedule.startTime} - ${g.schedule.endTime}`
            : g.schedule?.startTime || g.scheduleTime || '';
        if (gTime !== sessionTime) return false;
      }
      return true;
    });

    const groupIdCandidates = matchedGroups.flatMap((g) => buildIdCandidates(g._id));
    const savedAttendance =
      groupIdCandidates.length > 0
        ? await Attendance.find({
            groupId: { $in: groupIdCandidates },
            classDate: { $gte: dayRange.startOfDay, $lte: dayRange.endOfDay },
          }).lean()
        : [];

    const savedMap = new Map();
    savedAttendance.forEach((rec) => {
      const key = `${extractEntityId(rec.groupId)}_${extractEntityId(rec.studentId)}`;
      savedMap.set(key, rec);
    });

    const q = String(search || '').trim().toLowerCase();
    const roster = [];

    for (const g of matchedGroups) {
      const gId = g._id.toString();
      const tName = g.teacherId?.name || g.teacherName || 'Unassigned';
      const timeSlot =
        g.schedule?.startTime && g.schedule?.endTime
          ? `${g.schedule.startTime} - ${g.schedule.endTime}`
          : g.schedule?.startTime || g.scheduleTime || '';
      const studentsList = Array.isArray(g.studentIds) ? g.studentIds : [];

      for (const st of studentsList) {
        if (!st || typeof st !== 'object') continue;
        const sid = st._id.toString();
        const stCode = formatStudentCode(st, sid);

        if (q) {
          const ok =
            (st.name || '').toLowerCase().includes(q) ||
            stCode.toLowerCase().includes(q) ||
            (st.email || '').toLowerCase().includes(q) ||
            (st.phoneNumber || '').toLowerCase().includes(q) ||
            (g.title || '').toLowerCase().includes(q);
          if (!ok) continue;
        }

        const saved = savedMap.get(`${gId}_${sid}`) || null;
        roster.push({
          studentId: sid,
          studentCode: stCode,
          enrollmentNo: st.enrollmentNo || '',
          name: st.name || 'Student',
          avatarUrl: st.avatarUrl || st.avatar || '',
          phoneNumber: st.phoneNumber || '',
          email: st.email || '',
          studentLevel: st.studentLevel || 'Beginner',
          enrolledCreditBalance: clampNonNegativeCredits(st.enrolledCreditBalance, 0),
          groupId: gId,
          batchTitle: g.title,
          batchCode: g.code,
          course: g.subject,
          teacherId: extractEntityId(g.teacherId),
          teacherName: tName,
          sessionTime: saved?.sessionTime || timeSlot,
          attendanceRecordId: saved ? saved._id.toString() : null,
          status: saved ? saved.status : null,
          remarks: saved ? saved.remarks || '' : '',
          topic: saved?.topic || topicByGroup.get(gId) || '',
          alreadyMarked: Boolean(saved),
          creditDeducted: Boolean(saved?.creditDeducted),
        });
      }
    }

    const courses = [...new Set(activeGroups.map((g) => g.subject).filter(Boolean))].sort();
    const sessionTimes = [
      ...new Set(
        activeGroups
          .map((g) =>
            g.schedule?.startTime && g.schedule?.endTime
              ? `${g.schedule.startTime} - ${g.schedule.endTime}`
              : g.schedule?.startTime || g.scheduleTime || ''
          )
          .filter(Boolean)
      ),
    ].sort();

    return successResponse(res, {
      dateKey,
      roster,
      sessionTopic: groupId && groupId !== 'ALL' ? topicByGroup.get(groupId) || '' : '',
      filters: {
        courses,
        sessionTimes,
        groups: activeGroups.map((g) => ({
          _id: g._id.toString(),
          title: g.title,
          code: g.code,
          subject: g.subject,
          teacherId: extractEntityId(g.teacherId),
          teacherName: g.teacherId?.name || g.teacherName || 'Unassigned',
          scheduleTime:
            g.schedule?.startTime && g.schedule?.endTime
              ? `${g.schedule.startTime} - ${g.schedule.endTime}`
              : g.schedule?.startTime || g.scheduleTime || '',
        })),
      },
      settings: {
        permittedStudentStatuses: settings.permittedStudentStatuses,
        allowFutureDates: settings.allowFutureDates,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/attendance/students/records
 * Paginated, searchable, sortable saved student attendance records
 */
const getStudentRecords = async (req, res, next) => {
  try {
    const {
      startDate,
      endDate,
      course = 'ALL',
      groupId = 'ALL',
      teacherId = 'ALL',
      status = 'ALL',
      sessionTime = 'ALL',
      search = '',
      page = 1,
      limit = 20,
      sortBy = 'classDate',
      sortDir = 'desc',
    } = req.query;

    const query = {};
    if (groupId && groupId !== 'ALL') {
      query.groupId = { $in: buildIdCandidates(groupId) };
    }
    if (status && status !== 'ALL') {
      const upper = String(status).trim().toUpperCase();
      query.status = upper === 'LEAVE' || upper === 'EXCUSED' ? { $in: ['LEAVE', 'EXCUSED'] } : upper;
    }

    const sKey = parseDateKey(startDate);
    const eKey = parseDateKey(endDate);
    if (sKey || eKey) {
      query.classDate = {};
      if (sKey) query.classDate.$gte = new Date(`${sKey}T00:00:00.000Z`);
      if (eKey) query.classDate.$lte = new Date(`${eKey}T23:59:59.999Z`);
    }

    const [rawRecords, topicDocs] = await Promise.all([
      Attendance.find(query)
        .populate('studentId', 'name enrollmentNo phoneNumber email avatarUrl avatar enrolledCreditBalance')
        .populate('groupId', 'title code subject teacherName schedule scheduleTime')
        .populate('teacherId', 'name avatarUrl')
        .populate('markedBy', 'name role')
        .sort({ classDate: sortDir === 'asc' ? 1 : -1, updatedAt: -1 })
        .lean(),
      ClassSessionTopic.find({}).lean().catch(() => []),
    ]);

    const topicMap = new Map();
    topicDocs.forEach((td) => {
      if (td.groupId && td.classDateKey) {
        topicMap.set(`${td.groupId.toString()}_${td.classDateKey}`, td.topic || '');
      }
    });

    const q = String(search || '').trim().toLowerCase();
    const mapped = [];

    for (const r of rawRecords) {
      const g = r.groupId && typeof r.groupId === 'object' ? r.groupId : null;
      const st = r.studentId && typeof r.studentId === 'object' ? r.studentId : null;
      const t = r.teacherId && typeof r.teacherId === 'object' ? r.teacherId : null;
      const gId = extractEntityId(r.groupId);
      const sId = extractEntityId(r.studentId);
      const tId = extractEntityId(r.teacherId);
      const dKey = parseDateKey(r.classDate);

      if (course && course !== 'ALL') {
        if ((g?.subject || '').trim().toLowerCase() !== String(course).trim().toLowerCase()) continue;
      }
      if (teacherId && teacherId !== 'ALL') {
        if (tId !== teacherId.toString()) continue;
      }

      const derivedSession =
        r.sessionTime ||
        (g?.schedule?.startTime && g?.schedule?.endTime
          ? `${g.schedule.startTime} - ${g.schedule.endTime}`
          : g?.schedule?.startTime || g?.scheduleTime || '');

      if (sessionTime && sessionTime !== 'ALL' && derivedSession !== sessionTime) continue;

      const stCode = formatStudentCode(st, sId);
      const studentName = st?.name || 'Student';
      const batchTitle = g?.title || 'Batch';
      const topic = r.topic || topicMap.get(`${gId}_${dKey}`) || '';

      if (q) {
        const ok =
          studentName.toLowerCase().includes(q) ||
          stCode.toLowerCase().includes(q) ||
          (st?.email || '').toLowerCase().includes(q) ||
          (st?.phoneNumber || '').toLowerCase().includes(q) ||
          batchTitle.toLowerCase().includes(q) ||
          (g?.subject || '').toLowerCase().includes(q) ||
          topic.toLowerCase().includes(q);
        if (!ok) continue;
      }

      mapped.push({
        _id: r._id.toString(),
        id: r._id.toString(),
        classDate: r.classDate,
        dateKey: dKey,
        studentId: sId,
        studentCode: stCode,
        studentName,
        studentAvatar: st?.avatarUrl || st?.avatar || '',
        studentPhone: st?.phoneNumber || '',
        studentEmail: st?.email || '',
        enrolledCreditBalance: clampNonNegativeCredits(st?.enrolledCreditBalance, 0),
        groupId: gId,
        batchTitle,
        batchCode: g?.code || '',
        course: g?.subject || '',
        teacherId: tId,
        teacherName: t?.name || g?.teacherName || 'Unassigned',
        sessionTime: derivedSession,
        status: r.status,
        creditDeducted: Boolean(r.creditDeducted),
        remarks: r.remarks || '',
        topic,
        markedByName: r.markedBy?.name || 'Admin',
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      });
    }

    if (sortBy === 'studentName') {
      mapped.sort((a, b) =>
        sortDir === 'asc'
          ? a.studentName.localeCompare(b.studentName)
          : b.studentName.localeCompare(a.studentName)
      );
    } else if (sortBy === 'status') {
      mapped.sort((a, b) =>
        sortDir === 'asc' ? a.status.localeCompare(b.status) : b.status.localeCompare(a.status)
      );
    }

    const total = mapped.length;
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const startIdx = (pageNum - 1) * limitNum;
    const records = mapped.slice(startIdx, startIdx + limitNum);

    return successResponse(res, {
      records,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
      },
      summary: {
        total,
        presentCount: mapped.filter((x) => x.status === 'PRESENT').length,
        absentCount: mapped.filter((x) => x.status === 'ABSENT').length,
        lateCount: mapped.filter((x) => x.status === 'LATE').length,
        halfDayCount: mapped.filter((x) => x.status === 'HALF_DAY').length,
        leaveCount: mapped.filter((x) => x.status === 'LEAVE' || x.status === 'EXCUSED').length,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/v1/attendance/students/records/:id
 * Update a single saved student attendance record using shared markAttendance lifecycle rules
 */
const updateSingleStudentRecord = async (req, res, next) => {
  try {
    const { id } = req.params;
    const existing = await Attendance.findById(id).lean();
    if (!existing) {
      return errorResponse(res, 'Student attendance record not found.', statusCodes.NOT_FOUND);
    }

    const { status, remarks, topic } = req.body || {};
    const attendanceController = require('./attendance.controller');
    req.body = {
      groupId: extractEntityId(existing.groupId),
      classDate: parseDateKey(existing.classDate),
      records: [
        {
          studentId: extractEntityId(existing.studentId),
          status: status !== undefined ? status : existing.status,
          remarks: remarks !== undefined ? remarks : existing.remarks,
        },
      ],
      ...(topic !== undefined ? { topic } : {}),
    };

    return attendanceController.markAttendance(req, res, next);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/attendance/students/reports
 * Daily / Weekly / Monthly / Custom student attendance reports
 */
const getStudentReports = async (req, res, next) => {
  try {
    const {
      period = 'monthly',
      date,
      month,
      year,
      startDate,
      endDate,
      course = 'ALL',
      groupId = 'ALL',
      teacherId = 'ALL',
      search = '',
    } = req.query;

    const range = resolveReportPeriodRange({ period, date, month, year, startDate, endDate });
    const todayKey = getIstDateKey();

    const [settings, groups, records] = await Promise.all([
      AttendanceSettings.getSingleton(),
      Group.find({ status: { $ne: 'Archived' } })
        .populate('teacherId', 'name')
        .populate('studentIds', 'name enrollmentNo phoneNumber email avatarUrl avatar status')
        .lean(),
      Attendance.find({
        classDate: { $gte: range.startAt, $lte: range.endAt },
      }).lean(),
    ]);

    const filteredGroups = groups.filter((g) =>
      matchesGroupCourseAndTeacher(g, { course, groupId, teacherId })
    );
    const groupById = new Map(filteredGroups.map((g) => [g._id.toString(), g]));

    // Map student enrollments per matching batch so scheduled sessions match actual batch enrollments
    const rowsMap = new Map();
    for (const g of filteredGroups) {
      const gId = g._id.toString();
      const scheduledInRange =
        g.status === 'Active'
          ? countScheduledDatesForGroup(g, range.startKey, range.endKey, todayKey)
          : 0;

      for (const st of g.studentIds || []) {
        if (!st || typeof st !== 'object') continue;
        const sid = st._id.toString();
        const key = `${sid}_${gId}`;
        rowsMap.set(key, {
          studentId: sid,
          studentCode: formatStudentCode(st, sid),
          name: st.name || 'Student',
          avatarUrl: st.avatarUrl || st.avatar || '',
          phoneNumber: st.phoneNumber || '',
          email: st.email || '',
          groupId: gId,
          batchTitle: g.title,
          batchCode: g.code,
          course: g.subject,
          teacherName: g.teacherId?.name || g.teacherName || 'Unassigned',
          scheduledSessions: scheduledInRange,
          presentCount: 0,
          absentCount: 0,
          lateCount: 0,
          halfDayCount: 0,
          leaveCount: 0,
          totalMarked: 0,
        });
      }
    }

    // Aggregate marked Attendance rows
    for (const r of records) {
      const gId = extractEntityId(r.groupId);
      const sId = extractEntityId(r.studentId);
      if (!groupById.has(gId)) continue;
      const g = groupById.get(gId);
      const key = `${sId}_${gId}`;

      if (!rowsMap.has(key)) {
        const sDoc = await Student.findById(sId)
          .select('name enrollmentNo phoneNumber email avatarUrl avatar')
          .lean()
          .catch(() => null);
        rowsMap.set(key, {
          studentId: sId,
          studentCode: formatStudentCode(sDoc, sId),
          name: sDoc?.name || 'Student',
          avatarUrl: sDoc?.avatarUrl || sDoc?.avatar || '',
          phoneNumber: sDoc?.phoneNumber || '',
          email: sDoc?.email || '',
          groupId: gId,
          batchTitle: g.title,
          batchCode: g.code,
          course: g.subject,
          teacherName: g.teacherId?.name || g.teacherName || 'Unassigned',
          scheduledSessions:
            g.status === 'Active'
              ? countScheduledDatesForGroup(g, range.startKey, range.endKey, todayKey)
              : 0,
          presentCount: 0,
          absentCount: 0,
          lateCount: 0,
          halfDayCount: 0,
          leaveCount: 0,
          totalMarked: 0,
        });
      }

      const row = rowsMap.get(key);
      row.totalMarked += 1;
      if (r.status === 'PRESENT') row.presentCount += 1;
      else if (r.status === 'ABSENT') row.absentCount += 1;
      else if (r.status === 'LATE') row.lateCount += 1;
      else if (r.status === 'HALF_DAY') row.halfDayCount += 1;
      else if (r.status === 'LEAVE' || r.status === 'EXCUSED') row.leaveCount += 1;
    }

    const q = String(search || '').trim().toLowerCase();
    const minThreshold = settings.minimumAttendancePercentage || 75;
    const reports = [];

    for (const row of rowsMap.values()) {
      if (q) {
        const ok =
          row.name.toLowerCase().includes(q) ||
          row.studentCode.toLowerCase().includes(q) ||
          row.batchTitle.toLowerCase().includes(q) ||
          row.course.toLowerCase().includes(q);
        if (!ok) continue;
      }

      const unmarkedCount = Math.max(0, row.scheduledSessions - row.totalMarked);
      const attendancePercentage = calculateAttendancePercentage(row, settings);
      reports.push({
        ...row,
        unmarkedCount,
        attendancePercentage,
        isLowAttendance: attendancePercentage !== null && attendancePercentage < minThreshold,
      });
    }

    reports.sort((a, b) => a.name.localeCompare(b.name));

    const totalPresent = reports.reduce((s, r) => s + r.presentCount, 0);
    const totalAbsent = reports.reduce((s, r) => s + r.absentCount, 0);
    const totalLate = reports.reduce((s, r) => s + r.lateCount, 0);
    const totalHalfDay = reports.reduce((s, r) => s + r.halfDayCount, 0);
    const totalLeave = reports.reduce((s, r) => s + r.leaveCount, 0);
    const overallPct = calculateAttendancePercentage(
      {
        presentCount: totalPresent,
        absentCount: totalAbsent,
        lateCount: totalLate,
        halfDayCount: totalHalfDay,
        leaveCount: totalLeave,
      },
      settings
    );

    return successResponse(res, {
      range,
      minimumAttendancePercentage: minThreshold,
      summary: {
        totalRecordsRows: reports.length,
        totalPresent,
        totalAbsent,
        totalLate,
        totalHalfDay,
        totalLeave,
        totalMarked: totalPresent + totalAbsent + totalLate + totalHalfDay + totalLeave,
        overallAttendancePercentage: overallPct ?? 0,
        lowAttendanceCount: reports.filter((r) => r.isLowAttendance).length,
      },
      reports,
      filters: {
        courses: [...new Set(groups.map((g) => g.subject).filter(Boolean))].sort(),
        groups: groups.map((g) => ({ _id: g._id.toString(), title: g.title, code: g.code, subject: g.subject })),
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/attendance/monthly-summary
 * Unified Monthly Summary with day-by-day grid and low-attendance flagging
 */
const getMonthlySummary = async (req, res, next) => {
  try {
    const todayKey = getIstDateKey();
    const {
      month = todayKey.slice(5, 7),
      year = todayKey.slice(0, 4),
      category = 'students',
      course = 'ALL',
      groupId = 'ALL',
      search = '',
      onlyLowAttendance = 'false',
    } = req.query;

    const range = resolveReportPeriodRange({ period: 'monthly', month, year });
    const dayKeys = listDateKeysInRange(range.startKey, range.endKey);
    const settings = await AttendanceSettings.getSingleton();
    const minPct = settings.minimumAttendancePercentage || 75;
    const cat = String(category || 'students').toLowerCase() === 'teachers' ? 'teachers' : 'students';
    const q = String(search || '').trim().toLowerCase();
    const filterLowOnly = String(onlyLowAttendance) === 'true';

    const groups = await Group.find({ status: { $ne: 'Archived' } })
      .populate('teacherId', 'name')
      .populate('studentIds', 'name enrollmentNo avatarUrl avatar phoneNumber email')
      .lean();

    const filteredGroups = groups.filter((g) =>
      matchesGroupCourseAndTeacher(g, { course, groupId, teacherId: 'ALL' })
    );
    const filteredGroupIds = new Set(filteredGroups.map((g) => g._id.toString()));

    let rows = [];

    if (cat === 'students') {
      const records = await Attendance.find({
        classDate: { $gte: range.startAt, $lte: range.endAt },
      }).lean();

      const entityMap = new Map();
      for (const g of filteredGroups) {
        const gId = g._id.toString();
        const scheduled =
          g.status === 'Active'
            ? countScheduledDatesForGroup(g, range.startKey, range.endKey, todayKey)
            : 0;
        for (const st of g.studentIds || []) {
          if (!st || typeof st !== 'object') continue;
          const sid = st._id.toString();
          const rowKey = `${sid}_${gId}`;
          entityMap.set(rowKey, {
            id: rowKey,
            entityId: sid,
            code: formatStudentCode(st, sid),
            name: st.name || 'Student',
            avatarUrl: st.avatarUrl || st.avatar || '',
            course: g.subject,
            batchTitle: g.title,
            batchCode: g.code,
            scheduledDays: scheduled,
            dailyMap: {},
            presentCount: 0,
            absentCount: 0,
            lateCount: 0,
            halfDayCount: 0,
            leaveCount: 0,
            totalMarked: 0,
          });
        }
      }

      for (const r of records) {
        const gId = extractEntityId(r.groupId);
        const sId = extractEntityId(r.studentId);
        if (!filteredGroupIds.has(gId)) continue;
        const dk = parseDateKey(r.classDate);
        if (!dk) continue;
        const rowKey = `${sId}_${gId}`;
        if (!entityMap.has(rowKey)) continue;

        const entry = entityMap.get(rowKey);
        entry.dailyMap[dk] = r.status;
        entry.totalMarked += 1;
        if (r.status === 'PRESENT') entry.presentCount += 1;
        else if (r.status === 'ABSENT') entry.absentCount += 1;
        else if (r.status === 'LATE') entry.lateCount += 1;
        else if (r.status === 'HALF_DAY') entry.halfDayCount += 1;
        else if (r.status === 'LEAVE' || r.status === 'EXCUSED') entry.leaveCount += 1;
      }

      rows = Array.from(entityMap.values());
    } else {
      const [teachers, records] = await Promise.all([
        Teacher.find({ status: 'Active' })
          .select('name avatarUrl instruments email phoneNumber')
          .sort({ name: 1 })
          .lean(),
        TeacherAttendance.find({
          attendanceDateKey: { $gte: range.startKey, $lte: range.endAt },
          groupId: null,
        }).lean(),
      ]);

      const entityMap = new Map();
      for (const t of teachers) {
        const tid = t._id.toString();
        const assignedBatches = groups.filter(
          (g) =>
            extractEntityId(g.teacherId) === tid ||
            (Array.isArray(g.teacherIds) && g.teacherIds.some((x) => extractEntityId(x) === tid))
        );
        if (course && course !== 'ALL') {
          const cLow = course.trim().toLowerCase();
          const hasCourse =
            (t.instruments || []).some((i) => i.toLowerCase() === cLow) ||
            assignedBatches.some((b) => (b.subject || '').toLowerCase() === cLow);
          if (!hasCourse) continue;
        }
        if (groupId && groupId !== 'ALL') {
          if (!assignedBatches.some((b) => b._id.toString() === groupId.toString())) continue;
        }

        const scheduled = assignedBatches.reduce(
          (mx, b) =>
            Math.max(
              mx,
              b.status === 'Active'
                ? countScheduledDatesForGroup(b, range.startKey, range.endKey, todayKey)
                : 0
            ),
          0
        );

        entityMap.set(tid, {
          id: tid,
          entityId: tid,
          code: formatTeacherCode(tid),
          name: t.name,
          avatarUrl: t.avatarUrl || '',
          course: (t.instruments || []).join(', '),
          batchTitle: assignedBatches.map((b) => b.title).slice(0, 2).join(', '),
          scheduledDays: scheduled,
          dailyMap: {},
          presentCount: 0,
          absentCount: 0,
          lateCount: 0,
          halfDayCount: 0,
          leaveCount: 0,
          totalMarked: 0,
        });
      }

      for (const r of records) {
        const tid = extractEntityId(r.teacherId);
        if (!entityMap.has(tid)) continue;
        const entry = entityMap.get(tid);
        entry.dailyMap[r.attendanceDateKey] = r.status;
        entry.totalMarked += 1;
        if (r.status === 'PRESENT') entry.presentCount += 1;
        else if (r.status === 'ABSENT') entry.absentCount += 1;
        else if (r.status === 'LATE') entry.lateCount += 1;
        else if (r.status === 'HALF_DAY') entry.halfDayCount += 1;
        else if (r.status === 'LEAVE') entry.leaveCount += 1;
      }

      rows = Array.from(entityMap.values());
    }

    const enriched = rows
      .filter((row) => {
        if (!q) return true;
        return (
          row.name.toLowerCase().includes(q) ||
          row.code.toLowerCase().includes(q) ||
          (row.course || '').toLowerCase().includes(q) ||
          (row.batchTitle || '').toLowerCase().includes(q)
        );
      })
      .map((row) => {
        const pct = calculateAttendancePercentage(row, settings);
        const isLowAttendance = pct !== null && pct < minPct;
        return {
          ...row,
          unmarkedCount: Math.max(0, row.scheduledDays - row.totalMarked),
          attendancePercentage: pct,
          isLowAttendance,
        };
      })
      .filter((row) => !filterLowOnly || row.isLowAttendance)
      .sort((a, b) => a.name.localeCompare(b.name));

    const dailySummary = dayKeys.map((dk) => {
      let present = 0;
      let absent = 0;
      let late = 0;
      let halfDay = 0;
      let leave = 0;
      for (const row of enriched) {
        const st = row.dailyMap[dk];
        if (st === 'PRESENT') present += 1;
        else if (st === 'ABSENT') absent += 1;
        else if (st === 'LATE') late += 1;
        else if (st === 'HALF_DAY') halfDay += 1;
        else if (st === 'LEAVE' || st === 'EXCUSED') leave += 1;
      }
      return {
        dateKey: dk,
        day: Number(dk.slice(8, 10)),
        present,
        absent,
        late,
        halfDay,
        leave,
        totalMarked: present + absent + late + halfDay + leave,
      };
    });

    return successResponse(res, {
      category: cat,
      range,
      dayKeys,
      minimumAttendancePercentage: minPct,
      summary: {
        totalRows: enriched.length,
        totalPresent: enriched.reduce((s, r) => s + r.presentCount, 0),
        totalAbsent: enriched.reduce((s, r) => s + r.absentCount, 0),
        totalLate: enriched.reduce((s, r) => s + r.lateCount, 0),
        totalHalfDay: enriched.reduce((s, r) => s + r.halfDayCount, 0),
        totalLeave: enriched.reduce((s, r) => s + r.leaveCount, 0),
        lowAttendanceCount: enriched.filter((r) => r.isLowAttendance).length,
        averageAttendancePercentage:
          calculateAttendancePercentage(
            {
              presentCount: enriched.reduce((s, r) => s + r.presentCount, 0),
              absentCount: enriched.reduce((s, r) => s + r.absentCount, 0),
              lateCount: enriched.reduce((s, r) => s + r.lateCount, 0),
              halfDayCount: enriched.reduce((s, r) => s + r.halfDayCount, 0),
              leaveCount: enriched.reduce((s, r) => s + r.leaveCount, 0),
            },
            settings
          ) ?? 0,
      },
      rows: enriched,
      dailySummary,
      filters: {
        courses: [...new Set(groups.map((g) => g.subject).filter(Boolean))].sort(),
        groups: groups.map((g) => ({ _id: g._id.toString(), title: g.title, code: g.code, subject: g.subject })),
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/attendance/groups-overview
 * Returns Batches/Groups directory with real attendance tallies for a selected date, range, or month
 */
const getGroupAttendanceOverview = async (req, res, next) => {
  try {
    const todayKey = getIstDateKey();
    const {
      mode = 'single_date',
      period,
      date,
      startDate,
      endDate,
      month,
      year,
      course = 'ALL',
      teacherId = 'ALL',
      search = '',
    } = req.query;

    let startKey = todayKey;
    let endKey = todayKey;
    let label = todayKey;
    const effectivePeriod = period || (mode === 'monthly' ? 'monthly' : mode === 'range' ? 'custom' : 'daily');

    if (effectivePeriod === 'custom' && (startDate || endDate)) {
      const resolved = resolveReportPeriodRange({
        period: 'custom',
        startDate: startDate || endDate,
        endDate: endDate || startDate,
      });
      startKey = resolved.startKey;
      endKey = resolved.endKey;
      label = resolved.label;
    } else if (effectivePeriod === 'weekly' || effectivePeriod === 'monthly' || effectivePeriod === 'daily') {
      const resolved = resolveReportPeriodRange({
        period: effectivePeriod,
        date: date || todayKey,
        month,
        year,
        startDate,
        endDate,
      });
      startKey = resolved.startKey;
      endKey = resolved.endKey;
      label = resolved.label;
    } else {
      const dk = parseDateKey(date) || todayKey;
      startKey = dk;
      endKey = dk;
      label = dk;
    }

    const startAt = new Date(`${startKey}T00:00:00.000Z`);
    const endAt = new Date(`${endKey}T23:59:59.999Z`);
    const isSingleDate = startKey === endKey;

    const [settings, rawGroups, attendanceRows, topicRows] = await Promise.all([
      AttendanceSettings.getSingleton(),
      Group.find({ status: { $ne: 'Archived' } })
        .populate('teacherId', 'name avatarUrl email phoneNumber')
        .populate('teacherIds', 'name avatarUrl')
        .sort({ createdAt: -1 })
        .lean(),
      Attendance.find({
        classDate: { $gte: startAt, $lte: endAt },
      })
        .select('groupId studentId classDate status topic')
        .lean(),
      isSingleDate
        ? ClassSessionTopic.find({ classDateKey: startKey }).lean().catch(() => [])
        : Promise.resolve([]),
    ]);

    const minPct = settings.minimumAttendancePercentage || 75;
    const topicByGroup = new Map();
    topicRows.forEach((td) => td?.groupId && topicByGroup.set(td.groupId.toString(), td.topic || ''));

    // Index attendance records by groupId
    const recordsByGroup = new Map();
    attendanceRows.forEach((r) => {
      const gId = extractEntityId(r.groupId);
      if (!gId) return;
      if (!recordsByGroup.has(gId)) recordsByGroup.set(gId, []);
      recordsByGroup.get(gId).push(r);
    });

    const coursesSet = new Set();
    const teachersMap = new Map();
    rawGroups.forEach((g) => {
      if (g.subject) coursesSet.add(g.subject);
      if (g.teacherId && typeof g.teacherId === 'object' && g.teacherId._id) {
        teachersMap.set(g.teacherId._id.toString(), g.teacherId.name);
      } else if (g.teacherId && g.teacherName) {
        teachersMap.set(g.teacherId.toString(), g.teacherName);
      }
    });

    const q = String(search || '').trim().toLowerCase();

    const groups = [];
    for (const g of rawGroups) {
      if (!matchesGroupCourseAndTeacher(g, { course, groupId: 'ALL', teacherId })) continue;
      if (g.status === 'Draft' || g.status === 'Inactive') continue;

      const gId = g._id.toString();
      const tName = g.teacherId?.name || g.teacherName || 'Unassigned';

      if (q) {
        const ok =
          (g.title || '').toLowerCase().includes(q) ||
          (g.code || '').toLowerCase().includes(q) ||
          (g.subject || '').toLowerCase().includes(q) ||
          tName.toLowerCase().includes(q);
        if (!ok) continue;
      }

      const recs = recordsByGroup.get(gId) || [];
      const enrolledCount = Array.isArray(g.studentIds) ? g.studentIds.length : 0;
      const presentCount = recs.filter((r) => r.status === 'PRESENT').length;
      const absentCount = recs.filter((r) => r.status === 'ABSENT').length;
      const lateCount = recs.filter((r) => r.status === 'LATE').length;
      const halfDayCount = recs.filter((r) => r.status === 'HALF_DAY').length;
      const leaveCount = recs.filter((r) => r.status === 'LEAVE' || r.status === 'EXCUSED').length;
      const markedCount = recs.length;

      const scheduledOnDate = isSingleDate ? isGroupScheduledOnDate(g, startKey) : true;
      const scheduledSessions = isSingleDate
        ? (scheduledOnDate ? 1 : 0)
        : countScheduledDatesForGroup(g, startKey, endKey, todayKey);
      const expectedTotal = isSingleDate ? enrolledCount : enrolledCount * Math.max(scheduledSessions, 0);
      const unmarkedCount = Math.max(0, expectedTotal - markedCount);

      // Compute per-student low-attendance count for ranges
      let lowAttendanceCount = 0;
      if (recs.length > 0) {
        const perStudent = new Map();
        recs.forEach((r) => {
          const sid = extractEntityId(r.studentId);
          if (!perStudent.has(sid)) {
            perStudent.set(sid, { presentCount: 0, absentCount: 0, lateCount: 0, halfDayCount: 0, leaveCount: 0 });
          }
          const b = perStudent.get(sid);
          if (r.status === 'PRESENT') b.presentCount += 1;
          else if (r.status === 'ABSENT') b.absentCount += 1;
          else if (r.status === 'LATE') b.lateCount += 1;
          else if (r.status === 'HALF_DAY') b.halfDayCount += 1;
          else if (r.status === 'LEAVE' || r.status === 'EXCUSED') b.leaveCount += 1;
        });
        perStudent.forEach((counts) => {
          const pct = calculateAttendancePercentage(counts, settings);
          if (pct !== null && pct < minPct) lowAttendanceCount += 1;
        });
      }

      const attendancePercentage = calculateAttendancePercentage(
        { presentCount, absentCount, lateCount, halfDayCount, leaveCount },
        settings
      );

      groups.push({
        ...g,
        _id: gId,
        teacherName: tName,
        enrolledCount,
        attendanceStats: {
          scheduledOnDate,
          scheduledSessions,
          markedCount,
          presentCount,
          absentCount,
          lateCount,
          halfDayCount,
          leaveCount,
          unmarkedCount,
          isMarked: markedCount > 0,
          attendancePercentage,
          lowAttendanceCount,
          sessionTopic: topicByGroup.get(gId) || '',
        },
      });
    }

    return successResponse(res, {
      dateWindow: {
        mode: effectivePeriod,
        startKey,
        endKey,
        isSingleDate,
        label,
      },
      minimumAttendancePercentage: minPct,
      summary: {
        totalGroups: groups.length,
        markedGroupsCount: groups.filter((g) => g.attendanceStats.isMarked).length,
        pendingGroupsCount: groups.filter((g) => !g.attendanceStats.isMarked).length,
        totalEnrolledStudents: groups.reduce((s, g) => s + g.enrolledCount, 0),
        totalMarkedRecords: groups.reduce((s, g) => s + g.attendanceStats.markedCount, 0),
      },
      groups,
      filters: {
        courses: Array.from(coursesSet).sort(),
        teachers: Array.from(teachersMap.entries()).map(([id, name]) => ({ _id: id, name })),
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getAttendanceDashboard,
  getGroupAttendanceOverview,
  getStudentRoster,
  getStudentRecords,
  updateSingleStudentRecord,
  getStudentReports,
  getMonthlySummary,
};
