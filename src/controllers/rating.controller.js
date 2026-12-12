const mongoose = require('mongoose');
const Group = require('../models/Group');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const ClassSessionTopic = require('../models/ClassSessionTopic');
const TeacherRating = require('../models/TeacherRating');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const { ROLES } = require('../constants/roles');
const {
  getZonedDateParts,
  addCalendarDays,
  resolveSessionWindowForDate,
} = require('../utils/classScheduleTime');

const toIdCandidates = (id) => {
  const str = (id || '').toString().trim();
  if (!str) return [];
  const candidates = [str];
  if (mongoose.Types.ObjectId.isValid(str)) {
    candidates.push(new mongoose.Types.ObjectId(str));
  }
  return candidates;
};

const findStudentDoc = async (userId) => {
  if (!userId) return null;
  let doc = await Student.findById(userId);
  if (!doc) doc = await User.findById(userId);
  return doc;
};

const findTeacherDoc = async (teacherId) => {
  if (!teacherId) return null;
  let doc = await Teacher.findById(teacherId);
  if (!doc) doc = await User.findById(teacherId);
  return doc;
};

const resolveGroupTeacher = async (group) => {
  if (!group) return { teacherId: null, teacherName: '', teacherAvatar: '' };
  let rawTeacherId = group.teacherId || null;
  if (!rawTeacherId && Array.isArray(group.teacherIds) && group.teacherIds.length > 0) {
    rawTeacherId = group.teacherIds[0]?._id || group.teacherIds[0];
  }
  if (!rawTeacherId && Array.isArray(group.teachers) && group.teachers.length > 0) {
    rawTeacherId = group.teachers[0]?._id || group.teachers[0];
  }

  let teacherDoc = rawTeacherId ? await findTeacherDoc(rawTeacherId) : null;
  if (!teacherDoc && group.teacherName) {
    teacherDoc = await Teacher.findOne({ name: group.teacherName.trim() }).catch(() => null);
    if (teacherDoc && !rawTeacherId) {
      rawTeacherId = teacherDoc._id;
    }
  }

  return {
    teacherId: rawTeacherId ? rawTeacherId.toString() : null,
    teacherName: teacherDoc?.name || group.teacherName || 'Teacher',
    teacherAvatar: teacherDoc?.avatarUrl || '',
  };
};

const recalculateTeacherRatingSummary = async (teacherId) => {
  if (!teacherId) return { averageRating: 0, totalRatings: 0, ratingBreakdown: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } };
  const candidates = toIdCandidates(teacherId);
  const rows = await TeacherRating.find({ teacherId: { $in: candidates } }).lean();

  const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  let count = 0;

  for (const r of rows) {
    const val = Math.round(Number(r.rating) || 0);
    if (val >= 1 && val <= 5) {
      breakdown[val] = (breakdown[val] || 0) + 1;
      sum += val;
      count += 1;
    }
  }

  const averageRating = count > 0 ? Number((sum / count).toFixed(1)) : 0;
  await Teacher.findByIdAndUpdate(teacherId, {
    $set: {
      averageRating,
      totalRatings: count,
      ratingBreakdown: breakdown,
    },
  }).catch(() => {});

  return { averageRating, totalRatings: count, ratingBreakdown: breakdown };
};

const hasSessionEnded = async ({ group, groupId, sessionDateKey, now = new Date() }) => {
  const tz = group?.schedule?.timezone || 'Asia/Kolkata';
  const todayStr = getZonedDateParts(now, tz).dateKey;
  if (sessionDateKey > todayStr) {
    return { ended: false, reason: 'Cannot rate a future live class session.' };
  }

  const window = resolveSessionWindowForDate(group, sessionDateKey, tz);
  if (window && now.getTime() >= window.classEndAt.getTime()) {
    return { ended: true, window };
  }

  // Also unlock if attendance or a class topic was already recorded for that session
  const startOfDay = new Date(`${sessionDateKey}T00:00:00.000Z`);
  const endOfDay = new Date(`${sessionDateKey}T23:59:59.999Z`);
  const gCandidates = toIdCandidates(groupId);
  const [existingAtt, existingTopic] = await Promise.all([
    Attendance.findOne({ groupId: { $in: gCandidates }, classDate: { $gte: startOfDay, $lte: endOfDay } }).lean().catch(() => null),
    ClassSessionTopic.findOne({ groupId: { $in: gCandidates }, classDateKey: sessionDateKey }).lean().catch(() => null),
  ]);

  if (existingAtt || existingTopic) {
    return { ended: true, window };
  }

  return {
    ended: false,
    reason: 'You can rate this class once the scheduled live session has ended.',
  };
};

/**
 * 1. Student: Submit or update 1-5 star rating for a finished live class session
 * POST /api/v1/ratings
 */
const submitRating = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    const { groupId, rating, comment = '', sessionDateKey: rawDateKey } = req.body;

    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }
    if (!groupId) {
      return errorResponse(res, 'groupId is required.', statusCodes.BAD_REQUEST);
    }

    const numericRating = Number(rating);
    if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
      return errorResponse(res, 'Rating must be an integer between 1 and 5 stars.', statusCodes.BAD_REQUEST);
    }

    const group = await Group.findById(groupId).lean();
    if (!group) {
      return errorResponse(res, 'Class batch not found.', statusCodes.NOT_FOUND);
    }

    const studentDoc = await findStudentDoc(userId);
    const studentIdSet = new Set([userId.toString()]);
    if (studentDoc?._id) studentIdSet.add(studentDoc._id.toString());

    const enrolledIds = Array.isArray(group.studentIds)
      ? group.studentIds.map((id) => (id?._id || id || '').toString())
      : [];
    const isEnrolled = enrolledIds.some((id) => studentIdSet.has(id));
    if (!isEnrolled) {
      return errorResponse(
        res,
        'Only enrolled students in this batch can rate the live class.',
        statusCodes.FORBIDDEN
      );
    }

    const tz = group?.schedule?.timezone || 'Asia/Kolkata';
    const sessionDateKey =
      rawDateKey && /^\d{4}-\d{2}-\d{2}$/.test(String(rawDateKey).trim())
        ? String(rawDateKey).trim()
        : getZonedDateParts(new Date(), tz).dateKey;

    const endCheck = await hasSessionEnded({ group, groupId, sessionDateKey });
    if (!endCheck.ended) {
      return errorResponse(res, endCheck.reason, statusCodes.BAD_REQUEST);
    }

    const { teacherId, teacherName } = await resolveGroupTeacher(group);
    if (!teacherId) {
      return errorResponse(
        res,
        'No assigned teacher found for this batch to receive the rating.',
        statusCodes.BAD_REQUEST
      );
    }

    const gCandidates = toIdCandidates(groupId);
    const topicDoc = await ClassSessionTopic.findOne({
      groupId: { $in: gCandidates },
      classDateKey: sessionDateKey,
    }).lean().catch(() => null);

    const gIdObj = mongoose.Types.ObjectId.isValid(groupId.toString())
      ? new mongoose.Types.ObjectId(groupId.toString())
      : groupId;
    const sIdObj = mongoose.Types.ObjectId.isValid((studentDoc?._id || userId).toString())
      ? new mongoose.Types.ObjectId((studentDoc?._id || userId).toString())
      : userId;
    const tIdObj = mongoose.Types.ObjectId.isValid(teacherId)
      ? new mongoose.Types.ObjectId(teacherId)
      : teacherId;

    const classDate = new Date(`${sessionDateKey}T00:00:00.000Z`);
    const cleanComment = String(comment || '').trim().slice(0, 500);
    const studentName = studentDoc?.name || req.user?.name || 'Student';

    const saved = await TeacherRating.findOneAndUpdate(
      {
        groupId: gIdObj,
        studentId: sIdObj,
        sessionDateKey,
      },
      {
        $set: {
          groupId: gIdObj,
          studentId: sIdObj,
          teacherId: tIdObj,
          sessionDateKey,
          classDate,
          rating: numericRating,
          comment: cleanComment,
          classTopic: topicDoc?.topic || '',
          batchTitle: group.title || 'Class Batch',
          studentName,
          teacherName,
        },
      },
      { upsert: true, new: true, runValidators: true }
    );

    const summary = await recalculateTeacherRatingSummary(teacherId);

    // Real-time update to Teacher (and group room)
    try {
      const { broadcastToUsers } = require('../config/socket');
      broadcastToUsers(
        'teacher_rating_updated',
        {
          teacherId,
          groupId: groupId.toString(),
          batchTitle: saved.batchTitle,
          sessionDateKey,
          rating: saved.rating,
          averageRating: summary.averageRating,
          totalRatings: summary.totalRatings,
          ratingBreakdown: summary.ratingBreakdown,
          latestRating: {
            id: saved._id?.toString() || '',
            rating: saved.rating,
            comment: saved.comment,
            studentName: saved.studentName,
            batchTitle: saved.batchTitle,
            classTopic: saved.classTopic,
            sessionDateKey: saved.sessionDateKey,
          },
        },
        [teacherId]
      );
    } catch (_) {}

    return successResponse(
      res,
      {
        rating: saved,
        teacherSummary: summary,
      },
      'Thank you! Your teacher rating has been submitted.'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * 2. Student: List recently ended live classes awaiting a 1-5 star rating from this student
 * GET /api/v1/ratings/pending
 */
const getPendingRatings = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }

    const sCandidates = toIdCandidates(userId);
    const studentDoc = await findStudentDoc(userId);
    if (studentDoc?._id) {
      for (const c of toIdCandidates(studentDoc._id)) {
        if (!sCandidates.some((x) => x.toString() === c.toString())) {
          sCandidates.push(c);
        }
      }
    }

    const groups = await Group.find({
      studentIds: { $in: sCandidates },
      isActive: { $ne: false },
    }).lean();

    if (!groups || groups.length === 0) {
      return successResponse(res, { pendingRatings: [] });
    }

    const now = new Date();
    const candidateDatesByGroup = new Map();
    const allDateKeys = new Set();

    for (const g of groups) {
      const tz = g?.schedule?.timezone || 'Asia/Kolkata';
      const todayParts = getZonedDateParts(now, tz);
      const yesterdayParts = addCalendarDays(todayParts, -1);
      const dateList = [];

      for (const dk of [todayParts.dateKey, yesterdayParts.dateKey]) {
        const win = resolveSessionWindowForDate(g, dk, tz);
        if (win && win.isScheduledDay && now.getTime() >= win.classEndAt.getTime()) {
          dateList.push({ dateKey: dk, window: win });
          allDateKeys.add(dk);
        }
      }
      if (dateList.length > 0) {
        candidateDatesByGroup.set(g._id.toString(), dateList);
      }
    }

    // Also include any group+date where attendance was marked for this student in last 2 days
    const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
    const recentAttendances = await Attendance.find({
      studentId: { $in: sCandidates },
      classDate: { $gte: twoDaysAgo },
    }).lean().catch(() => []);

    for (const att of recentAttendances) {
      if (!att.groupId || !att.classDate) continue;
      const gId = att.groupId.toString();
      const dk = new Date(att.classDate).toISOString().split('T')[0];
      allDateKeys.add(dk);
      const list = candidateDatesByGroup.get(gId) || [];
      if (!list.some((x) => x.dateKey === dk)) {
        const grp = groups.find((g) => g._id.toString() === gId);
        const win = grp ? resolveSessionWindowForDate(grp, dk, grp?.schedule?.timezone || 'Asia/Kolkata') : null;
        list.push({ dateKey: dk, window: win, topicHint: att.topic || '' });
        candidateDatesByGroup.set(gId, list);
      }
    }

    if (candidateDatesByGroup.size === 0 || allDateKeys.size === 0) {
      return successResponse(res, { pendingRatings: [] });
    }

    const groupIdCandidates = Array.from(candidateDatesByGroup.keys()).flatMap(toIdCandidates);
    const [existingRatings, topics] = await Promise.all([
      TeacherRating.find({
        studentId: { $in: sCandidates },
        groupId: { $in: groupIdCandidates },
        sessionDateKey: { $in: Array.from(allDateKeys) },
      }).lean(),
      ClassSessionTopic.find({
        groupId: { $in: groupIdCandidates },
        classDateKey: { $in: Array.from(allDateKeys) },
      }).lean().catch(() => []),
    ]);

    const ratedSet = new Set(
      existingRatings.map((r) => `${r.groupId.toString()}_${r.sessionDateKey}`)
    );
    const topicMap = new Map(
      topics.map((t) => [`${t.groupId.toString()}_${t.classDateKey}`, t.topic || ''])
    );

    const pendingRatings = [];
    for (const g of groups) {
      const gid = g._id.toString();
      const entries = candidateDatesByGroup.get(gid) || [];
      if (entries.length === 0) continue;

      const { teacherId, teacherName, teacherAvatar } = await resolveGroupTeacher(g);
      if (!teacherId) continue;

      for (const item of entries) {
        const key = `${gid}_${item.dateKey}`;
        if (ratedSet.has(key)) continue;

        pendingRatings.push({
          groupId: gid,
          batchTitle: g.title || 'Class Batch',
          subject: g.subject || '',
          teacherId,
          teacherName,
          teacherAvatar,
          sessionDateKey: item.dateKey,
          scheduleTime:
            item.window?.startTime && item.window?.endTime
              ? `${item.window.startTime} - ${item.window.endTime}`
              : g.schedule?.startTime || '',
          endedAt: item.window?.classEndAt ? item.window.classEndAt.toISOString() : now.toISOString(),
          classTopic: topicMap.get(key) || item.topicHint || '',
        });
      }
    }

    pendingRatings.sort((a, b) => b.sessionDateKey.localeCompare(a.sessionDateKey));
    return successResponse(res, { pendingRatings });
  } catch (err) {
    next(err);
  }
};

/**
 * 3. Student: Get all ratings already submitted by logged-in student
 * GET /api/v1/ratings/my-submitted
 */
const getMySubmittedRatings = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }
    const sCandidates = toIdCandidates(userId);
    const studentDoc = await findStudentDoc(userId);
    if (studentDoc?._id) {
      for (const c of toIdCandidates(studentDoc._id)) {
        if (!sCandidates.some((x) => x.toString() === c.toString())) {
          sCandidates.push(c);
        }
      }
    }

    const ratings = await TeacherRating.find({ studentId: { $in: sCandidates } })
      .sort({ sessionDateKey: -1, createdAt: -1 })
      .lean();

    return successResponse(res, { ratings });
  } catch (err) {
    next(err);
  }
};

const buildTeacherRatingsPayload = async (teacherId, { includeStudentDetails = true, groupId = null } = {}) => {
  const tCandidates = toIdCandidates(teacherId);
  const filter = { teacherId: { $in: tCandidates } };
  if (groupId && groupId !== 'ALL') {
    filter.groupId = { $in: toIdCandidates(groupId) };
  }

  const allTeacherRows = await TeacherRating.find({ teacherId: { $in: tCandidates } })
    .sort({ sessionDateKey: -1, createdAt: -1 })
    .lean();

  const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  const byBatch = {};

  for (const row of allTeacherRows) {
    const val = Math.round(Number(row.rating) || 0);
    if (val >= 1 && val <= 5) {
      breakdown[val] = (breakdown[val] || 0) + 1;
      sum += val;
    }
    const gid = row.groupId?.toString() || 'unknown';
    if (!byBatch[gid]) {
      byBatch[gid] = {
        groupId: gid,
        batchTitle: row.batchTitle || 'Class Batch',
        totalRatings: 0,
        sum: 0,
        averageRating: 0,
      };
    }
    byBatch[gid].totalRatings += 1;
    byBatch[gid].sum += val;
  }

  const batchSummaries = Object.values(byBatch).map((b) => ({
    groupId: b.groupId,
    batchTitle: b.batchTitle,
    totalRatings: b.totalRatings,
    averageRating: b.totalRatings > 0 ? Number((b.sum / b.totalRatings).toFixed(1)) : 0,
  }));

  const totalRatings = allTeacherRows.length;
  const averageRating = totalRatings > 0 ? Number((sum / totalRatings).toFixed(1)) : 0;

  const filteredRows = groupId && groupId !== 'ALL'
    ? allTeacherRows.filter((r) => r.groupId?.toString() === groupId.toString())
    : allTeacherRows;

  const reviews = filteredRows.map((r) => ({
    id: r._id?.toString() || '',
    groupId: r.groupId?.toString() || '',
    batchTitle: r.batchTitle || 'Class Batch',
    sessionDateKey: r.sessionDateKey || '',
    classDate: r.classDate,
    rating: r.rating,
    comment: r.comment || '',
    classTopic: r.classTopic || '',
    studentName: includeStudentDetails ? (r.studentName || 'Student') : 'Academy Student',
    createdAt: r.createdAt,
  }));

  return {
    averageRating,
    totalRatings,
    ratingBreakdown: breakdown,
    batchSummaries,
    reviews,
  };
};

/**
 * 4. Teacher: Get own ratings, star distribution, batch summary, and student feedback comments
 * GET /api/v1/ratings/teacher/me
 */
const getMyTeacherRatings = async (req, res, next) => {
  try {
    const teacherId = req.user?.userId;
    if (!teacherId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }

    const { groupId } = req.query;
    const payload = await buildTeacherRatingsPayload(teacherId, {
      includeStudentDetails: true,
      groupId,
    });

    return successResponse(res, payload);
  } catch (err) {
    next(err);
  }
};

/**
 * 5. Admin / Teacher / Student: Get teacher ratings summary & feedback by teacherId
 * GET /api/v1/ratings/teacher/:teacherId
 */
const getTeacherRatingsById = async (req, res, next) => {
  try {
    const { teacherId } = req.params;
    const { groupId } = req.query;
    const callerRole = (req.user?.role || '').toUpperCase();
    const isAdminOrOwner =
      callerRole === ROLES.ADMIN ||
      callerRole === ROLES.MANAGER ||
      req.user?.userId?.toString() === teacherId?.toString();

    const payload = await buildTeacherRatingsPayload(teacherId, {
      includeStudentDetails: isAdminOrOwner,
      groupId,
    });

    if (!isAdminOrOwner) {
      return successResponse(res, {
        averageRating: payload.averageRating,
        totalRatings: payload.totalRatings,
        ratingBreakdown: payload.ratingBreakdown,
      });
    }

    return successResponse(res, payload);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  submitRating,
  getPendingRatings,
  getMySubmittedRatings,
  getMyTeacherRatings,
  getTeacherRatingsById,
  recalculateTeacherRatingSummary,
};
