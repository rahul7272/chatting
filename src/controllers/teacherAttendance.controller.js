const mongoose = require('mongoose');
const Teacher = require('../models/Teacher');
const Group = require('../models/Group');
const TeacherAttendance = require('../models/TeacherAttendance');
const AttendanceSettings = require('../models/AttendanceSettings');
const { writeAuditLog } = require('../utils/auditLogger');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const socketEvents = require('../constants/socketEvents');
const {
  getIstDateKey,
  parseDateKey,
  buildUtcDayRange,
  resolveReportPeriodRange,
  calculateAttendancePercentage,
  countScheduledDatesForGroup,
  isAdminOrManagerCaller,
} = require('../utils/attendanceHelpers');

const formatShortCode = (id) => {
  const s = (id || '').toString();
  return s.length >= 6 ? `TCH-${s.slice(-6).toUpperCase()}` : `TCH-${s.toUpperCase()}`;
};

const isValidTimeString = (val) => {
  if (!val) return true;
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(val).trim());
};

const resolveTeacherBatchesMap = async () => {
  const groups = await Group.find({ status: { $ne: 'Archived' } })
    .select('title code subject level status teacherId teacherIds schedule scheduleTime')
    .lean();

  const map = new Map();
  for (const g of groups) {
    const tIds = new Set();
    if (g.teacherId) tIds.add(g.teacherId.toString());
    if (Array.isArray(g.teacherIds)) {
      g.teacherIds.forEach((t) => t && tIds.add(t.toString()));
    }
    tIds.forEach((tid) => {
      if (!map.has(tid)) map.set(tid, []);
      map.get(tid).push({
        _id: g._id.toString(),
        title: g.title,
        code: g.code,
        subject: g.subject,
        level: g.level,
        status: g.status,
        schedule: g.schedule,
        scheduleTime: g.scheduleTime,
      });
    });
  }
  return { groups, teacherBatchesMap: map };
};

/**
 * GET /api/v1/attendance/teachers/roster
 * Load teacher roster + saved attendance for a target date
 */
const getTeacherRoster = async (req, res, next) => {
  try {
    const {
      date,
      search = '',
      subject = 'ALL',
      groupId = 'ALL',
      teacherStatus = 'Active',
    } = req.query;

    const dateKey = parseDateKey(date) || getIstDateKey();
    const isAdmin = isAdminOrManagerCaller(req);
    const callerId = (req.user?.userId || '').toString();

    const [{ groups, teacherBatchesMap }, teachers, savedRecords, settings] = await Promise.all([
      resolveTeacherBatchesMap(),
      Teacher.find({})
        .select('name avatarUrl email phoneNumber instruments status isActive qualification')
        .sort({ name: 1 })
        .lean(),
      TeacherAttendance.find({ attendanceDateKey: dateKey, groupId: null }).lean(),
      AttendanceSettings.getSingleton(),
    ]);

    const savedByTeacherId = new Map();
    savedRecords.forEach((rec) => {
      if (rec.teacherId) {
        savedByTeacherId.set(rec.teacherId.toString(), rec);
      }
    });

    const q = String(search || '').trim().toLowerCase();
    const filterSubject = subject && subject !== 'ALL' ? String(subject).trim().toLowerCase() : null;
    const filterGroupId = groupId && groupId !== 'ALL' ? String(groupId).trim() : null;
    const filterTeacherStatus =
      teacherStatus && teacherStatus !== 'ALL' ? String(teacherStatus).trim().toLowerCase() : null;

    const allSubjectsSet = new Set();
    const roster = [];

    for (const t of teachers) {
      const tid = t._id.toString();
      const shortCode = formatShortCode(tid);
      const instruments = Array.isArray(t.instruments) ? t.instruments : [];
      instruments.forEach((inst) => inst && allSubjectsSet.add(inst));

      const assignedBatches = teacherBatchesMap.get(tid) || [];
      assignedBatches.forEach((b) => b.subject && allSubjectsSet.add(b.subject));

      if (filterTeacherStatus && (t.status || 'Active').toLowerCase() !== filterTeacherStatus) {
        continue;
      }

      if (filterSubject) {
        const matchInst = instruments.some((inst) => inst.toLowerCase() === filterSubject);
        const matchBatchSub = assignedBatches.some((b) => (b.subject || '').toLowerCase() === filterSubject);
        if (!matchInst && !matchBatchSub) continue;
      }

      if (filterGroupId && !assignedBatches.some((b) => b._id === filterGroupId)) {
        continue;
      }

      if (q) {
        const matchName = (t.name || '').toLowerCase().includes(q);
        const matchId = tid.toLowerCase().includes(q) || shortCode.toLowerCase().includes(q);
        const matchEmail = isAdmin && (t.email || '').toLowerCase().includes(q);
        const matchPhone = isAdmin && (t.phoneNumber || '').toLowerCase().includes(q);
        const matchSubject = instruments.some((i) => i.toLowerCase().includes(q));
        if (!matchName && !matchId && !matchEmail && !matchPhone && !matchSubject) continue;
      }

      const existing = savedByTeacherId.get(tid) || null;
      const canSeePrivateContact = isAdmin || callerId === tid;

      roster.push({
        teacherId: tid,
        teacherCode: shortCode,
        name: t.name,
        avatarUrl: t.avatarUrl || '',
        email: canSeePrivateContact ? t.email || '' : '',
        phoneNumber: canSeePrivateContact ? t.phoneNumber || '' : '',
        instruments,
        teacherStatus: t.status || 'Active',
        assignedBatches,
        attendanceRecordId: existing ? existing._id.toString() : null,
        status: existing ? existing.status : null,
        checkInTime: existing ? existing.checkInTime || '' : '',
        checkOutTime: existing ? existing.checkOutTime || '' : '',
        remarks: existing ? existing.remarks || '' : '',
        alreadyMarked: Boolean(existing),
        markedByName: existing ? existing.markedByName || '' : '',
        updatedAt: existing ? existing.updatedAt : null,
      });
    }

    return successResponse(res, {
      dateKey,
      roster,
      groups: groups.map((g) => ({
        _id: g._id.toString(),
        title: g.title,
        code: g.code,
        subject: g.subject,
        status: g.status,
      })),
      subjects: Array.from(allSubjectsSet).sort(),
      settings: {
        permittedTeacherStatuses: settings.permittedTeacherStatuses,
        lateArrivalGraceMinutes: settings.lateArrivalGraceMinutes,
        allowFutureDates: settings.allowFutureDates,
      },
      summary: {
        totalListed: roster.length,
        markedCount: roster.filter((r) => r.alreadyMarked).length,
        presentCount: roster.filter((r) => r.status === 'PRESENT').length,
        absentCount: roster.filter((r) => r.status === 'ABSENT').length,
        lateCount: roster.filter((r) => r.status === 'LATE').length,
        halfDayCount: roster.filter((r) => r.status === 'HALF_DAY').length,
        leaveCount: roster.filter((r) => r.status === 'LEAVE').length,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/attendance/teachers/mark
 * Batch create/update daily teacher attendance (independent of student attendance)
 */
const markTeacherAttendance = async (req, res, next) => {
  try {
    if (!isAdminOrManagerCaller(req)) {
      return errorResponse(
        res,
        'Only administrators or managers can mark or modify teacher attendance.',
        statusCodes.FORBIDDEN
      );
    }

    const { attendanceDate, records, allowOverwrite = true } = req.body || {};
    const dayRange = buildUtcDayRange(attendanceDate);
    if (!dayRange || !Array.isArray(records) || records.length === 0) {
      return errorResponse(
        res,
        'Valid attendanceDate and non-empty records array are required.',
        statusCodes.BAD_REQUEST
      );
    }

    const settings = await AttendanceSettings.getSingleton();
    const todayKey = getIstDateKey();
    if (!settings.allowFutureDates && dayRange.dateKey > todayKey) {
      return errorResponse(
        res,
        'Teacher attendance cannot be marked for future dates.',
        statusCodes.BAD_REQUEST
      );
    }

    const permitted = new Set(settings.permittedTeacherStatuses || ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE']);
    const actorId = req.user?.userId || 'dev_admin_id';
    const actorName = req.user?.name || 'Admin Console';

    const teacherIds = records
      .map((r) => r?.teacherId)
      .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)));
    const [teacherDocs, { teacherBatchesMap }] = await Promise.all([
      Teacher.find({ _id: { $in: teacherIds } })
        .select('name instruments status')
        .lean(),
      resolveTeacherBatchesMap(),
    ]);
    const teacherMap = new Map(teacherDocs.map((t) => [t._id.toString(), t]));

    const processed = [];
    const clearedTeacherIds = [];
    const skippedDuplicates = [];

    for (const item of records) {
      if (!item || !item.teacherId) continue;
      const tid = String(item.teacherId).trim();
      if (!mongoose.Types.ObjectId.isValid(tid) || !teacherMap.has(tid)) {
        return errorResponse(res, `Invalid or unknown teacherId: ${tid}`, statusCodes.BAD_REQUEST);
      }

      const rawStatus = item.status === null || item.status === undefined ? '' : String(item.status).trim().toUpperCase();
      const shouldClear = item.clear === true || rawStatus === '' || rawStatus === 'CLEAR' || rawStatus === 'UNMARKED';

      const existing = await TeacherAttendance.findOne({
        teacherId: tid,
        attendanceDateKey: dayRange.dateKey,
        groupId: null,
      });

      if (shouldClear) {
        if (existing) {
          await writeAuditLog({
            req,
            action: 'TEACHER_ATTENDANCE_CLEARED',
            entity: 'TeacherAttendance',
            entityId: existing._id,
            oldValue: { status: existing.status, checkInTime: existing.checkInTime, checkOutTime: existing.checkOutTime },
            newValue: { status: null },
          });
          await TeacherAttendance.deleteOne({ _id: existing._id });
        }
        clearedTeacherIds.push(tid);
        continue;
      }

      if (!permitted.has(rawStatus)) {
        return errorResponse(
          res,
          `Status "${rawStatus}" is not enabled in Attendance Settings.`,
          statusCodes.BAD_REQUEST
        );
      }

      const checkInTime = String(item.checkInTime || '').trim();
      const checkOutTime = String(item.checkOutTime || '').trim();
      if (!isValidTimeString(checkInTime) || !isValidTimeString(checkOutTime)) {
        return errorResponse(
          res,
          'Check-in and check-out times must use HH:mm (24-hour) format.',
          statusCodes.BAD_REQUEST
        );
      }
      if (checkInTime && checkOutTime && checkOutTime < checkInTime) {
        return errorResponse(
          res,
          'Check-out time cannot be earlier than check-in time.',
          statusCodes.BAD_REQUEST
        );
      }

      if (existing && !allowOverwrite) {
        skippedDuplicates.push(tid);
        continue;
      }

      const tDoc = teacherMap.get(tid);
      const assignedBatches = teacherBatchesMap.get(tid) || [];
      const batchSummary = assignedBatches.map((b) => b.title).slice(0, 3).join(', ');
      const subjectSummary = (tDoc.instruments || []).join(', ');
      const remarks = String(item.remarks || '').trim().slice(0, 500);

      if (existing) {
        const oldSnapshot = {
          status: existing.status,
          checkInTime: existing.checkInTime,
          checkOutTime: existing.checkOutTime,
          remarks: existing.remarks,
        };
        existing.status = rawStatus;
        existing.checkInTime = checkInTime;
        existing.checkOutTime = checkOutTime;
        existing.remarks = remarks;
        existing.subject = subjectSummary;
        existing.batchTitle = batchSummary;
        existing.updatedBy = actorId;
        existing.updatedByName = actorName;
        await existing.save();

        await writeAuditLog({
          req,
          action: 'TEACHER_ATTENDANCE_UPDATED',
          entity: 'TeacherAttendance',
          entityId: existing._id,
          oldValue: oldSnapshot,
          newValue: { status: rawStatus, checkInTime, checkOutTime, remarks },
        });
        processed.push(existing);
      } else {
        const created = await TeacherAttendance.create({
          teacherId: tid,
          groupId: null,
          attendanceDateKey: dayRange.dateKey,
          attendanceDate: dayRange.normalizedDate,
          status: rawStatus,
          checkInTime,
          checkOutTime,
          subject: subjectSummary,
          batchTitle: batchSummary,
          remarks,
          markedBy: actorId,
          markedByName: actorName,
          updatedBy: actorId,
          updatedByName: actorName,
        });

        await writeAuditLog({
          req,
          action: 'TEACHER_ATTENDANCE_MARKED',
          entity: 'TeacherAttendance',
          entityId: created._id,
          oldValue: null,
          newValue: { status: rawStatus, attendanceDateKey: dayRange.dateKey, checkInTime, checkOutTime },
        });
        processed.push(created);
      }
    }

    try {
      const { broadcast } = require('../config/socket');
      broadcast(
        socketEvents.TEACHER_ATTENDANCE_UPDATED,
        {
          attendanceDateKey: dayRange.dateKey,
          updatedCount: processed.length,
          clearedCount: clearedTeacherIds.length,
        },
        null
      );
    } catch (_) {}

    return successResponse(
      res,
      {
        attendanceDateKey: dayRange.dateKey,
        records: processed,
        clearedTeacherIds,
        skippedDuplicates,
      },
      `Saved attendance for ${processed.length} teacher(s).`
    );
  } catch (err) {
    if (err && err.code === 11000) {
      return errorResponse(
        res,
        'Duplicate teacher attendance detected for the same teacher and date.',
        statusCodes.CONFLICT || 409
      );
    }
    next(err);
  }
};

/**
 * GET /api/v1/attendance/teachers/records
 * Paginated saved teacher attendance records
 */
const getTeacherRecords = async (req, res, next) => {
  try {
    const {
      startDate,
      endDate,
      teacherId = 'ALL',
      status = 'ALL',
      search = '',
      page = 1,
      limit = 20,
      sortBy = 'attendanceDate',
      sortDir = 'desc',
    } = req.query;

    const query = {};
    if (teacherId && teacherId !== 'ALL' && mongoose.Types.ObjectId.isValid(String(teacherId))) {
      query.teacherId = teacherId;
    }
    if (status && status !== 'ALL') {
      query.status = String(status).trim().toUpperCase();
    }
    const sKey = parseDateKey(startDate);
    const eKey = parseDateKey(endDate);
    if (sKey || eKey) {
      query.attendanceDateKey = {};
      if (sKey) query.attendanceDateKey.$gte = sKey;
      if (eKey) query.attendanceDateKey.$lte = eKey;
    }

    const isAdmin = isAdminOrManagerCaller(req);
    const callerId = (req.user?.userId || '').toString();

    const [rawRecords, { teacherBatchesMap }] = await Promise.all([
      TeacherAttendance.find(query)
        .populate('teacherId', 'name avatarUrl email phoneNumber instruments status')
        .sort({ [sortBy === 'status' ? 'status' : 'attendanceDateKey']: sortDir === 'asc' ? 1 : -1, updatedAt: -1 })
        .lean(),
      resolveTeacherBatchesMap(),
    ]);

    const q = String(search || '').trim().toLowerCase();
    const mapped = [];
    for (const rec of rawRecords) {
      const t = rec.teacherId && typeof rec.teacherId === 'object' ? rec.teacherId : null;
      const tid = (t?._id || rec.teacherId || '').toString();
      const shortCode = formatShortCode(tid);
      const tName = t?.name || 'Teacher';
      const batches = teacherBatchesMap.get(tid) || [];
      const canSeePrivate = isAdmin || callerId === tid;

      if (q) {
        const matches =
          tName.toLowerCase().includes(q) ||
          tid.toLowerCase().includes(q) ||
          shortCode.toLowerCase().includes(q) ||
          (rec.subject || '').toLowerCase().includes(q) ||
          (rec.remarks || '').toLowerCase().includes(q) ||
          (canSeePrivate && (t?.email || '').toLowerCase().includes(q)) ||
          (canSeePrivate && (t?.phoneNumber || '').toLowerCase().includes(q));
        if (!matches) continue;
      }

      mapped.push({
        _id: rec._id.toString(),
        id: rec._id.toString(),
        teacherId: tid,
        teacherCode: shortCode,
        teacherName: tName,
        teacherAvatar: t?.avatarUrl || '',
        teacherEmail: canSeePrivate ? t?.email || '' : '',
        teacherPhone: canSeePrivate ? t?.phoneNumber || '' : '',
        teacherStatus: t?.status || 'Active',
        instruments: t?.instruments || [],
        assignedBatches: batches,
        batchTitle: rec.batchTitle || batches.map((b) => b.title).slice(0, 3).join(', '),
        subject: rec.subject || (t?.instruments || []).join(', '),
        attendanceDateKey: rec.attendanceDateKey,
        attendanceDate: rec.attendanceDate,
        status: rec.status,
        checkInTime: rec.checkInTime || '',
        checkOutTime: rec.checkOutTime || '',
        remarks: rec.remarks || '',
        markedByName: rec.markedByName || 'Admin',
        updatedByName: rec.updatedByName || rec.markedByName || 'Admin',
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      });
    }

    if (sortBy === 'teacherName') {
      mapped.sort((a, b) =>
        sortDir === 'asc'
          ? a.teacherName.localeCompare(b.teacherName)
          : b.teacherName.localeCompare(a.teacherName)
      );
    }

    const total = mapped.length;
    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const startIdx = (pageNum - 1) * limitNum;
    const records = mapped.slice(startIdx, startIdx + limitNum);

    const summary = {
      total,
      presentCount: mapped.filter((r) => r.status === 'PRESENT').length,
      absentCount: mapped.filter((r) => r.status === 'ABSENT').length,
      lateCount: mapped.filter((r) => r.status === 'LATE').length,
      halfDayCount: mapped.filter((r) => r.status === 'HALF_DAY').length,
      leaveCount: mapped.filter((r) => r.status === 'LEAVE').length,
    };

    return successResponse(res, {
      records,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
      },
      summary,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/v1/attendance/teachers/records/:id
 */
const updateSingleTeacherRecord = async (req, res, next) => {
  try {
    if (!isAdminOrManagerCaller(req)) {
      return errorResponse(
        res,
        'Only administrators or managers can edit teacher attendance records.',
        statusCodes.FORBIDDEN
      );
    }

    const { id } = req.params;
    const record = await TeacherAttendance.findById(id);
    if (!record) {
      return errorResponse(res, 'Teacher attendance record not found.', statusCodes.NOT_FOUND);
    }

    const settings = await AttendanceSettings.getSingleton();
    const { status, checkInTime, checkOutTime, remarks } = req.body || {};

    const oldSnapshot = {
      status: record.status,
      checkInTime: record.checkInTime,
      checkOutTime: record.checkOutTime,
      remarks: record.remarks,
    };

    if (status !== undefined) {
      const normalized = String(status).trim().toUpperCase();
      if (!(settings.permittedTeacherStatuses || []).includes(normalized)) {
        return errorResponse(
          res,
          `Status "${normalized}" is not enabled in Attendance Settings.`,
          statusCodes.BAD_REQUEST
        );
      }
      record.status = normalized;
    }

    const nextIn = checkInTime !== undefined ? String(checkInTime).trim() : record.checkInTime;
    const nextOut = checkOutTime !== undefined ? String(checkOutTime).trim() : record.checkOutTime;
    if (!isValidTimeString(nextIn) || !isValidTimeString(nextOut)) {
      return errorResponse(res, 'Times must be in HH:mm format.', statusCodes.BAD_REQUEST);
    }
    if (nextIn && nextOut && nextOut < nextIn) {
      return errorResponse(res, 'Check-out time cannot be earlier than check-in time.', statusCodes.BAD_REQUEST);
    }

    record.checkInTime = nextIn;
    record.checkOutTime = nextOut;
    if (remarks !== undefined) {
      record.remarks = String(remarks || '').trim().slice(0, 500);
    }
    record.updatedBy = req.user?.userId || 'dev_admin_id';
    record.updatedByName = req.user?.name || 'Admin Console';

    await record.save();

    await writeAuditLog({
      req,
      action: 'TEACHER_ATTENDANCE_UPDATED',
      entity: 'TeacherAttendance',
      entityId: record._id,
      oldValue: oldSnapshot,
      newValue: {
        status: record.status,
        checkInTime: record.checkInTime,
        checkOutTime: record.checkOutTime,
        remarks: record.remarks,
      },
    });

    try {
      const { broadcast } = require('../config/socket');
      broadcast(
        socketEvents.TEACHER_ATTENDANCE_UPDATED,
        { attendanceDateKey: record.attendanceDateKey, recordId: record._id.toString() },
        null
      );
    } catch (_) {}

    return successResponse(res, { record }, 'Teacher attendance updated successfully.');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/attendance/teachers/reports
 * Aggregated daily / weekly / monthly / custom teacher attendance report
 */
const getTeacherReports = async (req, res, next) => {
  try {
    const {
      period = 'monthly',
      date,
      month,
      year,
      startDate,
      endDate,
      subject = 'ALL',
      groupId = 'ALL',
      teacherStatus = 'Active',
      search = '',
    } = req.query;

    const range = resolveReportPeriodRange({ period, date, month, year, startDate, endDate });
    const [{ groups, teacherBatchesMap }, teachers, records, settings] = await Promise.all([
      resolveTeacherBatchesMap(),
      Teacher.find({})
        .select('name avatarUrl email phoneNumber instruments status')
        .sort({ name: 1 })
        .lean(),
      TeacherAttendance.find({
        attendanceDateKey: { $gte: range.startKey, $lte: range.endKey },
      }).lean(),
      AttendanceSettings.getSingleton(),
    ]);

    const todayKey = getIstDateKey();
    const byTeacherId = new Map();
    for (const r of records) {
      const tid = (r.teacherId || '').toString();
      if (!byTeacherId.has(tid)) byTeacherId.set(tid, []);
      byTeacherId.get(tid).push(r);
    }

    const q = String(search || '').trim().toLowerCase();
    const filterSubject = subject && subject !== 'ALL' ? String(subject).trim().toLowerCase() : null;
    const filterGroupId = groupId && groupId !== 'ALL' ? String(groupId).trim() : null;
    const filterStatus = teacherStatus && teacherStatus !== 'ALL' ? String(teacherStatus).trim().toLowerCase() : null;

    const rows = [];
    for (const t of teachers) {
      const tid = t._id.toString();
      const shortCode = formatShortCode(tid);
      const instruments = Array.isArray(t.instruments) ? t.instruments : [];
      const batches = teacherBatchesMap.get(tid) || [];

      if (filterStatus && (t.status || 'Active').toLowerCase() !== filterStatus) continue;
      if (filterSubject) {
        const hasSub =
          instruments.some((i) => i.toLowerCase() === filterSubject) ||
          batches.some((b) => (b.subject || '').toLowerCase() === filterSubject);
        if (!hasSub) continue;
      }
      if (filterGroupId && !batches.some((b) => b._id === filterGroupId)) continue;
      if (q) {
        const ok =
          (t.name || '').toLowerCase().includes(q) ||
          tid.toLowerCase().includes(q) ||
          shortCode.toLowerCase().includes(q) ||
          instruments.some((i) => i.toLowerCase().includes(q));
        if (!ok) continue;
      }

      const recs = byTeacherId.get(tid) || [];
      const presentCount = recs.filter((r) => r.status === 'PRESENT').length;
      const absentCount = recs.filter((r) => r.status === 'ABSENT').length;
      const lateCount = recs.filter((r) => r.status === 'LATE').length;
      const halfDayCount = recs.filter((r) => r.status === 'HALF_DAY').length;
      const leaveCount = recs.filter((r) => r.status === 'LEAVE').length;
      const totalMarked = recs.length;

      // Compute scheduled session days across teacher's active batches without treating unmarked as absent
      const activeBatches = batches.filter((b) => b.status === 'Active');
      const targetBatches = filterGroupId
        ? activeBatches.filter((b) => b._id === filterGroupId)
        : activeBatches;
      let scheduledDays = 0;
      if (targetBatches.length > 0) {
        // Count unique calendar days where at least one assigned batch was scheduled
        const cappedEnd = range.endKey > todayKey ? todayKey : range.endKey;
        const maxDaysCount = targetBatches.reduce(
          (acc, b) => Math.max(acc, countScheduledDatesForGroup(b, range.startKey, cappedEnd, todayKey)),
          0
        );
        scheduledDays = maxDaysCount;
      }
      const unmarkedCount = Math.max(0, scheduledDays - totalMarked);

      const attendancePercentage = calculateAttendancePercentage(
        { presentCount, absentCount, lateCount, halfDayCount, leaveCount },
        settings
      );

      rows.push({
        teacherId: tid,
        teacherCode: shortCode,
        name: t.name,
        avatarUrl: t.avatarUrl || '',
        email: t.email || '',
        phoneNumber: t.phoneNumber || '',
        instruments,
        assignedBatchCount: batches.length,
        assignedBatchesSummary: batches.map((b) => b.title).join(', '),
        presentCount,
        absentCount,
        lateCount,
        halfDayCount,
        leaveCount,
        totalMarked,
        scheduledDays,
        unmarkedCount,
        attendancePercentage,
        isLowAttendance:
          attendancePercentage !== null &&
          attendancePercentage < (settings.minimumAttendancePercentage || 75),
      });
    }

    const totalPresent = rows.reduce((s, r) => s + r.presentCount, 0);
    const totalAbsent = rows.reduce((s, r) => s + r.absentCount, 0);
    const totalLate = rows.reduce((s, r) => s + r.lateCount, 0);
    const totalHalfDay = rows.reduce((s, r) => s + r.halfDayCount, 0);
    const totalLeave = rows.reduce((s, r) => s + r.leaveCount, 0);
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
      minimumAttendancePercentage: settings.minimumAttendancePercentage || 75,
      summary: {
        totalTeachers: rows.length,
        totalPresent,
        totalAbsent,
        totalLate,
        totalHalfDay,
        totalLeave,
        totalMarked: totalPresent + totalAbsent + totalLate + totalHalfDay + totalLeave,
        overallAttendancePercentage: overallPct ?? 0,
        lowAttendanceCount: rows.filter((r) => r.isLowAttendance).length,
      },
      reports: rows,
      groups: groups.map((g) => ({ _id: g._id.toString(), title: g.title, code: g.code, subject: g.subject })),
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getTeacherRoster,
  markTeacherAttendance,
  getTeacherRecords,
  updateSingleTeacherRecord,
  getTeacherReports,
};
