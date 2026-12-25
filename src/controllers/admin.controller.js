const mongoose = require('mongoose');
const User = require('../models/User');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Admin = require('../models/Admin');
const Group = require('../models/Group');
const Attendance = require('../models/Attendance');
const RenewalTask = require('../models/RenewalTask');
const TeacherLedger = require('../models/TeacherLedger');
const AuditLog = require('../models/AuditLog');
const { resolveStudentBillingMetrics } = require('../utils/studentBilling');
const { clampNonNegativeCredits } = require('../utils/creditHelpers');
const { successResponse, errorResponse } = require('../utils/response');

/**
 * 1. GET /api/admin/dashboard-stats
 * Comprehensive Real-Time Platform Executive Analytics
 */
const getDashboardStats = async (req, res, next) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // 1. Parallel collection queries
    const [
      allStudents,
      allTeachers,
      allGroups,
      attendanceStats,
      todayAttendanceCount,
      ledgerStats,
      pendingRenewals,
      recentAttendance,
    ] = await Promise.all([
      // Students
      Student.find().select('name phoneNumber avatarUrl batchName enrolledCreditBalance fee frequencyRate packageClasses status').lean(),

      // Teachers
      Teacher.find().select('name phoneNumber avatarUrl subject payoutType commissionPercentage hourlyOrClassRate status').lean(),

      // Groups / Batches
      Group.find({ isActive: { $ne: false } })
        .populate('teacherId', 'name avatarUrl phoneNumber')
        .lean(),

      // Attendance Status Distribution
      Attendance.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),

      // Today's attendance count
      Attendance.countDocuments({ classDate: { $gte: today } }),

      // TeacherLedger Payout Status Distribution
      TeacherLedger.aggregate([
        {
          $group: {
            _id: '$status',
            totalAmount: { $sum: '$calculatedAmount' },
            count: { $sum: 1 },
          },
        },
      ]),

      // Pending Renewals
      RenewalTask.countDocuments({ status: 'PENDING' }),

      // Recent Activity (Latest completed class attendance logs)
      Attendance.find()
        .sort({ createdAt: -1 })
        .limit(8)
        .populate('studentId', 'name avatarUrl')
        .populate('teacherId', 'name')
        .populate('groupId', 'title name code subject')
        .lean(),
    ]);

    // ── 2. Process Students Analytics ──
    const totalStudents = allStudents.length;
    const activeStudents = allStudents.filter((s) => s.status !== 'INACTIVE').length;
    const lowCreditStudents = allStudents
      .filter((s) => clampNonNegativeCredits(s.enrolledCreditBalance, 0) <= 1)
      .sort(
        (a, b) =>
          clampNonNegativeCredits(a.enrolledCreditBalance, 0) -
          clampNonNegativeCredits(b.enrolledCreditBalance, 0)
      );

    const totalTuitionContracted = allStudents.reduce((sum, s) => {
      return sum + resolveStudentBillingMetrics(s).studentFee;
    }, 0);

    // ── 3. Process Faculty Analytics ──
    const totalTeachers = allTeachers.length;
    const activeTeachers = allTeachers.filter((t) => t.status !== 'INACTIVE').length;
    const fixedRateTeachers = allTeachers.filter(
      (t) => t.payoutType === 'CLASS_RATE' || (!t.payoutType && Number(t.hourlyOrClassRate) > 0 && !Number(t.commissionPercentage))
    ).length;
    const commissionTeachers = totalTeachers - fixedRateTeachers;

    // ── 4. Process Groups / Batches ──
    const totalGroups = allGroups.length;
    const batchList = allGroups.map((g) => {
      const studentIdsCount = Array.isArray(g.students)
        ? g.students.length
        : Array.isArray(g.studentIds)
        ? g.studentIds.length
        : 0;

      return {
        id: g._id,
        title: g.title || g.name || 'Class Batch',
        code: g.code || '',
        subject: g.subject || g.courseName || 'Music',
        teacherName: g.teacherName || g.teacherId?.name || 'Assigned Instructor',
        teacherAvatar: g.teacherId?.avatarUrl || '',
        scheduleTime: g.scheduleTime || '07:00 PM - 08:00 PM',
        scheduleDays: Array.isArray(g.scheduleDays) ? g.scheduleDays : ['Mon', 'Wed', 'Fri'],
        studentsCount: studentIdsCount,
        meetLink: g.meetLink || g.googleMeetUrl || g.meetingLink || 'https://meet.google.com/new',
      };
    });

    // ── 5. Process Attendance Analytics ──
    let presentCount = 0;
    let absentCount = 0;
    let excusedCount = 0;
    let totalAttendanceRecords = 0;

    attendanceStats.forEach((st) => {
      totalAttendanceRecords += st.count;
      if (st._id === 'PRESENT') presentCount = st.count;
      else if (st._id === 'ABSENT') absentCount = st.count;
      else if (st._id === 'EXCUSED' || st._id === 'LEAVE') excusedCount += st.count;
    });

    const attendanceRate =
      totalAttendanceRecords > 0
        ? Number(((presentCount / totalAttendanceRecords) * 100).toFixed(1))
        : 100;

    // ── 6. Process Financial & Compensation Analytics ──
    let disbursedAmount = 0;
    let disbursedCount = 0;
    let validatedAmount = 0;
    let validatedCount = 0;
    let pendingAmount = 0;
    let pendingCount = 0;

    ledgerStats.forEach((ls) => {
      if (ls._id === 'PROCESSED') {
        disbursedAmount = ls.totalAmount;
        disbursedCount = ls.count;
      } else if (ls._id === 'VALIDATED') {
        validatedAmount = ls.totalAmount;
        validatedCount = ls.count;
      } else if (ls._id === 'PENDING') {
        pendingAmount = ls.totalAmount;
        pendingCount = ls.count;
      }
    });

    const totalTeacherCompensation = disbursedAmount + validatedAmount + pendingAmount;
    const academyRetainedRevenue = Math.max(0, totalTuitionContracted - totalTeacherCompensation);
    const retainedMarginPercent =
      totalTuitionContracted > 0
        ? Number(((academyRetainedRevenue / totalTuitionContracted) * 100).toFixed(1))
        : 65;

    // ── 7. Process Recent Activity Logs ──
    const recentActivity = recentAttendance.map((item) => ({
      id: item._id,
      timestamp: item.createdAt || item.classDate,
      studentName: item.studentId?.name || 'Student',
      teacherName: item.teacherId?.name || 'Teacher',
      groupTitle: item.groupId?.title || item.groupId?.name || 'Class Batch',
      status: item.status,
      sessionTime: item.sessionTime || '07:00 PM - 08:00 PM',
      creditDeducted: item.creditDeducted,
    }));

    // Construct response
    return successResponse(res, {
      stats: {
        // Flat legacy fields for backward compatibility
        totalStudents,
        totalTeachers,
        totalGroups,
        pendingRenewals,
        todayAttendanceCount,
        pendingPayoutCount: pendingCount,

        // Structured domain analytics
        students: {
          total: totalStudents,
          active: activeStudents,
          lowCreditsCount: lowCreditStudents.length,
          totalTuitionContracted,
          lowCreditQueue: lowCreditStudents.slice(0, 10).map((s) => {
            const billing = resolveStudentBillingMetrics(s);
            return {
              id: s._id,
              name: s.name,
              phoneNumber: s.phoneNumber || '',
              avatarUrl: s.avatarUrl || '',
              batchName: s.batchName || 'General Roster',
              enrolledCreditBalance: clampNonNegativeCredits(s.enrolledCreditBalance, 0),
              fee: billing.studentFee,
              frequencyRate: billing.frequencyRate,
              packageClasses: billing.frequencyRate,
            };
          }),
        },
        teachers: {
          total: totalTeachers,
          active: activeTeachers,
          commissionCount: commissionTeachers,
          fixedRateCount: fixedRateTeachers,
        },
        batches: {
          total: totalGroups,
          active: totalGroups,
          list: batchList,
        },
        attendance: {
          totalSessions: totalAttendanceRecords,
          presentCount,
          absentCount,
          excusedCount,
          attendanceRate,
          todaySessionsCount: todayAttendanceCount,
        },
        financials: {
          grossTuitionContracted: totalTuitionContracted,
          disbursedAmount,
          disbursedCount,
          validatedAmount,
          validatedCount,
          pendingAmount,
          pendingCount,
          totalCompensation: totalTeacherCompensation,
          retainedRevenue: academyRetainedRevenue,
          retainedMarginPercent,
        },
        renewals: {
          pendingCount: pendingRenewals,
        },
        recentActivity,
      },
    }, 'Dashboard analytics retrieved successfully');
  } catch (err) {
    console.error('Error fetching dashboard stats:', err);
    next(err);
  }
};

/**
 * 2. GET /api/admin/audit-logs
 */
const getAuditLogs = async (req, res, next) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const skip = Math.max(0, (Math.max(1, Number(page) || 1) - 1) * lim);

    const rawLogs = await AuditLog.find()
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(lim)
      .lean();

    const actorObjectIds = [
      ...new Set(
        rawLogs
          .map((l) => (l.actorId !== null && l.actorId !== undefined ? String(l.actorId) : ''))
          .filter((id) => mongoose.Types.ObjectId.isValid(id))
      ),
    ];

    const actorMap = new Map();
    if (actorObjectIds.length > 0) {
      const [users, teachers, admins] = await Promise.all([
        User.find({ _id: { $in: actorObjectIds } }).select('name email role').lean().catch(() => []),
        Teacher.find({ _id: { $in: actorObjectIds } }).select('name email role').lean().catch(() => []),
        Admin.find({ _id: { $in: actorObjectIds } }).select('name email role').lean().catch(() => []),
      ]);
      users.forEach((u) => actorMap.set(String(u._id), u));
      teachers.forEach((t) => actorMap.set(String(t._id), t));
      admins.forEach((a) => actorMap.set(String(a._id), a));
    }

    const logs = rawLogs.map((log) => {
      const rawActor = log.actorId !== null && log.actorId !== undefined ? String(log.actorId) : '';
      const resolvedActor = rawActor ? actorMap.get(rawActor) : null;
      const actorObj =
        resolvedActor ||
        (typeof log.actorId === 'object' && log.actorId !== null && log.actorId.name
          ? log.actorId
          : {
              _id: rawActor || 'SYSTEM',
              name:
                log.actorName ||
                (rawActor === 'dev_admin_id' ? 'Academy Admin' : rawActor || 'System'),
              email: '',
              role: log.actorRole || '',
            });
      return {
        ...log,
        actorId: actorObj,
        entityId:
          log.entityId !== null && log.entityId !== undefined ? String(log.entityId) : '',
      };
    });

    return successResponse(res, { logs }, 'Audit logs retrieved successfully');
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getDashboardStats,
  getAuditLogs,
};
