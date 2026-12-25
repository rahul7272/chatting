const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const {
  calculateAttendancePercentage,
  countScheduledDatesForGroup,
  getIstDateKey,
  resolveReportPeriodRange,
} = require('../src/utils/attendanceHelpers');

function createMockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.payload = data;
      return this;
    },
  };
}

test('attendanceHelpers: excludes unmarked sessions from absent math and applies late/half-day rules', () => {
  // Unmarked returns null (never 0% / never marked absent)
  assert.equal(calculateAttendancePercentage({ presentCount: 0, absentCount: 0 }), null);

  // 3 present, 1 late (counts as present), 2 half day (0.5 weight), 0 absent out of 6 marked = (3 + 1 + 1) / 6 = 83%
  const pct1 = calculateAttendancePercentage(
    { presentCount: 3, absentCount: 0, lateCount: 1, halfDayCount: 2 },
    { lateCountsAsPresent: true, halfDayWeight: 0.5 }
  );
  assert.equal(pct1, 83);

  // When lateCountsAsPresent = false -> (3 + 0 + 1) / 6 = 67%
  const pct2 = calculateAttendancePercentage(
    { presentCount: 3, absentCount: 0, lateCount: 1, halfDayCount: 2 },
    { lateCountsAsPresent: false, halfDayWeight: 0.5 }
  );
  assert.equal(pct2, 67);

  // Only count scheduled weekday classes in a week (Mon & Thu in 2026-12-07..2026-12-13)
  const monThuBatch = { schedule: { daysOfWeek: [1, 4] } };
  assert.equal(countScheduledDatesForGroup(monThuBatch, '2026-12-07', '2026-12-13', '2026-12-20'), 2);
  assert.equal(countScheduledDatesForGroup({ schedule: { daysOfWeek: [] } }, '2026-12-07', '2026-12-13', '2026-12-20'), 0);

  const range = resolveReportPeriodRange({ period: 'monthly', month: '2026-12' });
  assert.equal(range.startKey, '2026-12-01');
  assert.equal(range.endKey, '2026-12-31');
});

test('teacherAttendanceController: strict separation, RBAC, duplicate prevention, time validation, and edit flow', async () => {
  const ctrlPath = require.resolve('../src/controllers/teacherAttendance.controller');
  const originalLoad = Module._load;
  delete require.cache[ctrlPath];

  const teacherRecords = [];
  const auditLogs = [];
  let emittedEvents = [];

  const sampleTeacher = {
    _id: '670000000000000000000011',
    name: 'Pt. Rajendra Sharma',
    instruments: ['Harmonium', 'Vocal'],
    status: 'Active',
    email: 'raj@academy.com',
    phoneNumber: '9829012345',
    avatarUrl: '',
  };

  const makeChain = (rows) => ({
    select() { return this; },
    sort() { return this; },
    populate() { return this; },
    lean: async () => rows,
  });

  Module._load = function (request, parent, isMain) {
    if (request === '../models/Teacher') {
      return { find: () => makeChain([sampleTeacher]) };
    }
    if (request === '../models/Group') {
      return {
        find: () =>
          makeChain([
            {
              _id: '660000000000000000000201',
              title: 'Morning Vocal',
              code: 'VOC-AM',
              subject: 'Vocal',
              status: 'Active',
              teacherId: sampleTeacher._id,
              teacherIds: [sampleTeacher._id],
              schedule: { daysOfWeek: [1, 3, 5] },
            },
          ]),
      };
    }
    if (request === '../models/TeacherAttendance') {
      return {
        find: (q = {}) => {
          const rows = teacherRecords.filter((r) => {
            if (q.attendanceDateKey && typeof q.attendanceDateKey === 'string') {
              return r.attendanceDateKey === q.attendanceDateKey;
            }
            return true;
          });
          return makeChain(rows);
        },
        findOne: async (q) =>
          teacherRecords.find(
            (r) =>
              r.teacherId === q.teacherId &&
              r.attendanceDateKey === q.attendanceDateKey &&
              (r.groupId || null) === (q.groupId || null)
          ) || null,
        create: async (doc) => {
          const created = {
            ...doc,
            _id: `680000000000000000000${teacherRecords.length + 1}`,
            createdAt: new Date(),
            updatedAt: new Date(),
            async save() {
              this.updatedAt = new Date();
              return this;
            },
          };
          teacherRecords.push(created);
          return created;
        },
        deleteOne: async ({ _id }) => {
          const idx = teacherRecords.findIndex((r) => r._id === _id);
          if (idx >= 0) teacherRecords.splice(idx, 1);
        },
      };
    }
    if (request === '../models/AttendanceSettings') {
      return {
        getSingleton: async () => ({
          permittedTeacherStatuses: ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE'],
          minimumAttendancePercentage: 75,
          lateArrivalGraceMinutes: 15,
          lateCountsAsPresent: true,
          halfDayWeight: 0.5,
          allowFutureDates: false,
        }),
      };
    }
    if (request === '../utils/auditLogger') {
      return {
        writeAuditLog: async (entry) => {
          auditLogs.push(entry);
          return entry;
        },
      };
    }
    if (request === '../config/socket') {
      return {
        broadcast: (event, data) => emittedEvents.push({ event, data }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const controller = require(ctrlPath);
    const today = getIstDateKey();

    // 1. Non-admin cannot mark teacher attendance
    const resForbidden = createMockRes();
    await controller.markTeacherAttendance(
      { user: { userId: sampleTeacher._id, role: 'TEACHER' }, body: { attendanceDate: today, records: [{ teacherId: sampleTeacher._id, status: 'PRESENT' }] } },
      resForbidden,
      (e) => { throw e; }
    );
    assert.equal(resForbidden.statusCode, 403);

    // 2. Check-out before check-in rejected
    const resBadTime = createMockRes();
    await controller.markTeacherAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', isDevAdmin: true },
        body: {
          attendanceDate: today,
          records: [{ teacherId: sampleTeacher._id, status: 'PRESENT', checkInTime: '18:00', checkOutTime: '17:00' }],
        },
      },
      resBadTime,
      (e) => { throw e; }
    );
    assert.equal(resBadTime.statusCode, 400);

    // 3. Admin creates initial record
    const resCreate = createMockRes();
    await controller.markTeacherAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', name: 'Admin', isDevAdmin: true },
        body: {
          attendanceDate: today,
          records: [{ teacherId: sampleTeacher._id, status: 'PRESENT', checkInTime: '09:05', checkOutTime: '18:00', remarks: 'On time' }],
        },
      },
      resCreate,
      (e) => { throw e; }
    );
    assert.equal(resCreate.statusCode, 200);
    assert.equal(teacherRecords.length, 1);
    assert.equal(auditLogs.at(-1).action, 'TEACHER_ATTENDANCE_MARKED');
    assert.equal(emittedEvents.at(-1).event, 'teacher_attendance_updated');

    // 4. Subsequent update modifies existing record without duplicating
    const resUpdate = createMockRes();
    await controller.markTeacherAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', name: 'Admin', isDevAdmin: true },
        body: {
          attendanceDate: today,
          records: [{ teacherId: sampleTeacher._id, status: 'LATE', checkInTime: '09:25', checkOutTime: '18:00', remarks: 'Traffic delay' }],
        },
      },
      resUpdate,
      (e) => { throw e; }
    );
    assert.equal(resUpdate.statusCode, 200);
    assert.equal(teacherRecords.length, 1);
    assert.equal(teacherRecords[0].status, 'LATE');
    assert.equal(auditLogs.at(-1).action, 'TEACHER_ATTENDANCE_UPDATED');

    // 5. allowOverwrite: false skips duplicate cleanly
    const resSkipDup = createMockRes();
    await controller.markTeacherAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', name: 'Admin', isDevAdmin: true },
        body: {
          attendanceDate: today,
          allowOverwrite: false,
          records: [{ teacherId: sampleTeacher._id, status: 'ABSENT' }],
        },
      },
      resSkipDup,
      (e) => { throw e; }
    );
    assert.equal(resSkipDup.statusCode, 200);
    assert.equal(resSkipDup.payload.data.skippedDuplicates.length, 1);
    assert.equal(teacherRecords[0].status, 'LATE');

    // 6. Future date rejected when allowFutureDates = false
    const resFuture = createMockRes();
    await controller.markTeacherAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', isDevAdmin: true },
        body: { attendanceDate: '2099-01-01', records: [{ teacherId: sampleTeacher._id, status: 'PRESENT' }] },
      },
      resFuture,
      (e) => { throw e; }
    );
    assert.equal(resFuture.statusCode, 400);
  } finally {
    Module._load = originalLoad;
  }
});

test('attendanceSettingsController: validates required statuses and threshold limits', async () => {
  const ctrlPath = require.resolve('../src/controllers/attendanceSettings.controller');
  const originalLoad = Module._load;
  delete require.cache[ctrlPath];

  let storedSettings = {
    key: 'global',
    permittedStudentStatuses: ['PRESENT', 'ABSENT', 'LEAVE', 'EXCUSED'],
    permittedTeacherStatuses: ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE'],
    minimumAttendancePercentage: 75,
  };

  Module._load = function (request, parent, isMain) {
    if (request === '../models/AttendanceSettings') {
      const model = {
        getSingleton: async () => storedSettings,
        findOneAndUpdate: (_filter, { $set }) => ({
          lean: async () => {
            storedSettings = { ...storedSettings, ...$set };
            return storedSettings;
          },
        }),
      };
      model.ALL_STUDENT_STATUSES = ['PRESENT', 'ABSENT', 'LEAVE', 'EXCUSED', 'LATE', 'HALF_DAY'];
      model.ALL_TEACHER_STATUSES = ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE'];
      return model;
    }
    if (request === '../utils/auditLogger') {
      return { writeAuditLog: async () => null };
    }
    if (request === '../config/socket') {
      return { broadcast: () => {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const ctrl = require(ctrlPath);

    // Reject removing ABSENT
    const badRes = createMockRes();
    await ctrl.updateSettings(
      { user: { name: 'Admin' }, body: { permittedStudentStatuses: ['PRESENT'] } },
      badRes,
      (e) => { throw e; }
    );
    assert.equal(badRes.statusCode, 400);

    // Accept valid update
    const okRes = createMockRes();
    await ctrl.updateSettings(
      { user: { name: 'Admin' }, body: { minimumAttendancePercentage: 80, deductCreditOnHalfDay: true } },
      okRes,
      (e) => { throw e; }
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.payload.data.settings.minimumAttendancePercentage, 80);
    assert.equal(okRes.payload.data.settings.deductCreditOnHalfDay, true);
  } finally {
    Module._load = originalLoad;
  }
});

test('attendanceAnalyticsController & routes: separates student/teacher counts, computes low attendance, and mounts routes cleanly', async () => {
  const ctrlPath = require.resolve('../src/controllers/attendanceAnalytics.controller');
  const routesPath = require.resolve('../src/routes/attendance.routes');
  const originalLoad = Module._load;
  delete require.cache[ctrlPath];
  delete require.cache[routesPath];

  const today = getIstDateKey();
  const sampleStudent = {
    _id: '650000000000000000000001',
    name: 'Aarav Verma',
    enrollmentNo: 'STU-101',
    status: 'Active',
    enrolledCreditBalance: 7,
  };
  const sampleTeacher = {
    _id: '670000000000000000000011',
    name: 'Guru Meera',
    instruments: ['Vocal'],
    status: 'Active',
  };
  const sampleGroup = {
    _id: '660000000000000000000501',
    title: 'Vocal Evening',
    code: 'VOC-EVE',
    subject: 'Vocal',
    level: 'Beginner',
    status: 'Active',
    teacherId: sampleTeacher,
    teacherIds: [sampleTeacher._id],
    studentIds: [sampleStudent],
    schedule: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startTime: '06:00 PM', endTime: '07:00 PM' },
  };
  const sampleStudentRecords = [
    {
      _id: '690000000000000000000001',
      groupId: sampleGroup,
      studentId: sampleStudent,
      teacherId: sampleTeacher,
      classDate: new Date(`${today}T00:00:00.000Z`),
      status: 'ABSENT',
      creditDeducted: true,
      remarks: 'Sick',
      updatedAt: new Date(),
    },
  ];
  const sampleTeacherRecords = [
    {
      _id: '680000000000000000000001',
      teacherId: sampleTeacher,
      attendanceDateKey: today,
      attendanceDate: new Date(`${today}T00:00:00.000Z`),
      status: 'PRESENT',
      checkInTime: '17:55',
      checkOutTime: '19:05',
      updatedAt: new Date(),
    },
  ];

  const makeChain = (rows) => ({
    populate() { return this; },
    select() { return this; },
    sort() { return this; },
    lean: async () => rows,
  });

  Module._load = function (request, parent, isMain) {
    if (request === '../models/Attendance') {
      return { find: () => makeChain(sampleStudentRecords) };
    }
    if (request === '../models/TeacherAttendance') {
      return { find: () => makeChain(sampleTeacherRecords) };
    }
    if (request === '../models/AttendanceSettings') {
      return {
        getSingleton: async () => ({
          permittedStudentStatuses: ['PRESENT', 'ABSENT', 'LEAVE', 'EXCUSED', 'LATE', 'HALF_DAY'],
          permittedTeacherStatuses: ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE'],
          minimumAttendancePercentage: 75,
          lateCountsAsPresent: true,
          halfDayWeight: 0.5,
        }),
      };
    }
    if (request === '../models/Student') {
      return { countDocuments: async () => 1, findById: () => makeChain(sampleStudent) };
    }
    if (request === '../models/Teacher') {
      return { find: () => makeChain([sampleTeacher]) };
    }
    if (request === '../models/Group') {
      return { find: () => makeChain([sampleGroup]) };
    }
    if (request === '../models/ClassSessionTopic') {
      return { find: () => makeChain([]) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const analyticsCtrl = require(ctrlPath);
    const dashRes = createMockRes();
    await analyticsCtrl.getAttendanceDashboard(
      { query: { date: today } },
      dashRes,
      (e) => { throw e; }
    );
    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.payload.data.summary.totalStudents, 1);
    assert.equal(dashRes.payload.data.summary.studentsAbsentToday, 1);
    assert.equal(dashRes.payload.data.summary.teachersPresentToday, 1);
    assert.equal(dashRes.payload.data.summary.attendanceNotMarked, 0);

    const reportRes = createMockRes();
    await analyticsCtrl.getStudentReports(
      { query: { period: 'daily', date: today } },
      reportRes,
      (e) => { throw e; }
    );
    assert.equal(reportRes.statusCode, 200);
    assert.equal(reportRes.payload.data.reports.length, 1);
    assert.equal(reportRes.payload.data.reports[0].attendancePercentage, 0);
    assert.equal(reportRes.payload.data.reports[0].isLowAttendance, true);

    const monthlyRes = createMockRes();
    await analyticsCtrl.getMonthlySummary(
      { query: { category: 'teachers', month: today.slice(5, 7), year: today.slice(0, 4) } },
      monthlyRes,
      (e) => { throw e; }
    );
    assert.equal(monthlyRes.statusCode, 200);
    assert.equal(monthlyRes.payload.data.rows.length, 1);
    assert.equal(monthlyRes.payload.data.rows[0].attendancePercentage, 100);
    assert.equal(monthlyRes.payload.data.rows[0].isLowAttendance, false);

    // Verify Group-First overview endpoint (single_date)
    const groupsOvRes = createMockRes();
    await analyticsCtrl.getGroupAttendanceOverview(
      { query: { mode: 'single_date', date: today } },
      groupsOvRes,
      (e) => { throw e; }
    );
    assert.equal(groupsOvRes.statusCode, 200);
    assert.equal(groupsOvRes.payload.data.groups.length, 1);
    assert.equal(groupsOvRes.payload.data.groups[0].enrolledCount, 1);
    assert.equal(groupsOvRes.payload.data.groups[0].attendanceStats.markedCount, 1);
    assert.equal(groupsOvRes.payload.data.groups[0].attendanceStats.absentCount, 1);
    assert.equal(groupsOvRes.payload.data.groups[0].attendanceStats.isMarked, true);
    assert.equal(groupsOvRes.payload.data.summary.markedGroupsCount, 1);

    // Verify route mounting table
    const router = require(routesPath);
    const routePaths = router.stack.filter((s) => s.route).map((s) => s.route.path);
    assert.ok(routePaths.includes('/dashboard'));
    assert.ok(routePaths.includes('/groups-overview'));
    assert.ok(routePaths.includes('/teachers/mark'));
    assert.ok(routePaths.includes('/students/reports'));
    assert.ok(routePaths.includes('/monthly-summary'));
    assert.ok(routePaths.includes('/settings'));
    assert.ok(routePaths.indexOf('/teachers/roster') < routePaths.indexOf('/group/:groupId'));
  } finally {
    Module._load = originalLoad;
  }
});
