const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Teacher = require('../src/models/Teacher');
const Group = require('../src/models/Group');
const Student = require('../src/models/Student');
const Attendance = require('../src/models/Attendance');
const ClassSessionTopic = require('../src/models/ClassSessionTopic');
const TeacherRating = require('../src/models/TeacherRating');
const TeacherSessionLog = require('../src/models/TeacherSessionLog');
const Message = require('../src/models/Message');
const User = require('../src/models/User');
const Credit = require('../src/models/Credit');
const RenewalTask = require('../src/models/RenewalTask');
const AuditLog = require('../src/models/AuditLog');
const payoutService = require('../src/services/payout.service');
const reportController = require('../src/controllers/report.controller');
const groupController = require('../src/controllers/group.controller');
const attendanceController = require('../src/controllers/attendance.controller');

const createMockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

const leanQuery = (val) => ({
  populate() {
    return this;
  },
  select() {
    return this;
  },
  sort() {
    return this;
  },
  limit() {
    return this;
  },
  lean() {
    return Promise.resolve(val);
  },
  then(resolve, reject) {
    return Promise.resolve(val).then(resolve, reject);
  },
});

function stubMethod(obj, method, fn) {
  const original = obj[method];
  obj[method] = fn;
  return () => {
    obj[method] = original;
  };
}

test('Item 53: resolveDateRange computes weekly, monthly, and custom ranges accurately', () => {
  const weekly = reportController.resolveDateRange({ period: 'weekly', date: '2026-04-08' }); // Wed
  assert.equal(weekly.startKey, '2026-04-06'); // Mon
  assert.equal(weekly.endKey, '2026-04-12'); // Sun

  const monthly = reportController.resolveDateRange({ period: 'monthly', month: '2026-02' });
  assert.equal(monthly.startKey, '2026-02-01');
  assert.equal(monthly.endKey, '2026-02-28');

  const custom = reportController.resolveDateRange({
    period: 'custom',
    startDate: '2026-04-01',
    endDate: '2026-04-15',
  });
  assert.equal(custom.startKey, '2026-04-01');
  assert.equal(custom.endKey, '2026-04-15');
});

test('Item 53: getTeacherReports aggregates conducted, cancelled, late join, early end, rescheduled, notes, issues, present/absent ratio, and drop ratio', async () => {
  const restorers = [];
  try {
    const tId = new mongoose.Types.ObjectId();
    const gId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();
    const s3 = new mongoose.Types.ObjectId();
    const s4 = new mongoose.Types.ObjectId();

    restorers.push(
      stubMethod(Teacher, 'find', () =>
        leanQuery([
          {
            _id: tId,
            name: 'Pandit Sharma',
            email: 'pandit@academy.com',
            phoneNumber: '9876543210',
            averageRating: 4.5,
            totalRatings: 2,
            status: 'Active',
          },
        ])
      )
    );
    restorers.push(
      stubMethod(Group, 'find', () =>
        leanQuery([
          {
            _id: gId,
            title: 'Vocal Morning',
            code: 'VOC-1',
            subject: 'Vocal',
            teacherId: tId,
            teacherIds: [tId],
            studentIds: [s1, s2, s3, s4],
            resources: [
              { title: 'Raag Yaman PDF', createdAt: new Date('2026-04-07T10:00:00Z'), addedBy: 'Pandit Sharma' },
            ],
          },
        ])
      )
    );
    restorers.push(
      stubMethod(Student, 'find', () =>
        leanQuery([
          { _id: s1, name: 'Aarav', status: 'Active', isActive: true },
          { _id: s2, name: 'Meera', status: 'Active', isActive: true },
          { _id: s3, name: 'Kabir', status: 'Active', isActive: true },
          { _id: s4, name: 'Riya', status: 'Left', isActive: false, batchName: 'Vocal Morning' },
        ])
      )
    );
    restorers.push(
      stubMethod(Attendance, 'find', () =>
        leanQuery([
          { groupId: gId, studentId: s1, teacherId: tId, classDate: new Date('2026-04-06T00:00:00Z'), status: 'PRESENT' },
          { groupId: gId, studentId: s2, teacherId: tId, classDate: new Date('2026-04-06T00:00:00Z'), status: 'ABSENT' },
          { groupId: gId, studentId: s1, teacherId: tId, classDate: new Date('2026-04-08T00:00:00Z'), status: 'PRESENT' },
          { groupId: gId, studentId: s2, teacherId: tId, classDate: new Date('2026-04-08T00:00:00Z'), status: 'PRESENT' },
        ])
      )
    );
    restorers.push(
      stubMethod(TeacherSessionLog, 'find', () =>
        leanQuery([
          {
            _id: new mongoose.Types.ObjectId(),
            groupId: gId,
            teacherId: tId,
            sessionDateKey: '2026-04-06',
            status: 'CONDUCTED',
            lateJoin: true,
            lateMinutes: 12,
            earlyEnd: true,
            earlyEndMinutes: 8,
            notesSent: true,
            otherIssue: true,
            otherIssueCategory: 'Audio Issue',
            otherIssueNote: 'Mic disconnected for 5 mins',
          },
          {
            _id: new mongoose.Types.ObjectId(),
            groupId: gId,
            teacherId: tId,
            sessionDateKey: '2026-04-09',
            status: 'CANCELLED',
          },
          {
            _id: new mongoose.Types.ObjectId(),
            groupId: gId,
            teacherId: tId,
            sessionDateKey: '2026-04-10',
            status: 'RESCHEDULED',
            rescheduledToDate: '2026-04-11',
          },
        ])
      )
    );
    restorers.push(stubMethod(ClassSessionTopic, 'find', () => leanQuery([{ groupId: gId, teacherId: tId, classDateKey: '2026-04-06', topic: 'Raag Yaman' }])));
    restorers.push(stubMethod(TeacherRating, 'find', () => leanQuery([{ groupId: gId, teacherId: tId, sessionDateKey: '2026-04-06', rating: 5 }])));
    restorers.push(stubMethod(Message, 'find', () => leanQuery([])));

    const res = createMockRes();
    await reportController.getTeacherReports(
      { query: { period: 'weekly', date: '2026-04-08' } },
      res,
      (err) => assert.fail(err)
    );

    assert.equal(res.statusCode, 200);
    const row = res.body.data.teachers[0];
    assert.equal(row.conductedClasses, 2); // Apr 6 & Apr 8
    assert.equal(row.cancelledClasses, 1); // Apr 9
    assert.equal(row.rescheduledClasses, 1); // Apr 10
    assert.equal(row.lateJoinCount, 1);
    assert.equal(row.avgLateMinutes, 12);
    assert.equal(row.earlyEndCount, 1);
    assert.equal(row.avgEarlyEndMinutes, 8);
    assert.equal(row.notesSentCount, 2); // Apr 6 log + Apr 7 resource
    assert.equal(row.otherIssuesCount, 1);
    assert.equal(row.presentCount, 3);
    assert.equal(row.absentCount, 1);
    assert.equal(row.presentRatioPct, 75);
    assert.equal(row.absentRatioPct, 25);
    assert.equal(row.totalStudents, 4);
    assert.equal(row.leftStudents, 1);
    assert.equal(row.dropRatioPct, 25);
    assert.equal(row.averageRating, 5);
  } finally {
    restorers.reverse().forEach((r) => r());
  }
});

test('Item 53: saveSessionLog validates fields and persists incident log; deleteSessionLog removes it', async () => {
  const restorers = [];
  try {
    const gId = new mongoose.Types.ObjectId().toString();
    const tId = new mongoose.Types.ObjectId().toString();
    const logId = new mongoose.Types.ObjectId().toString();

    restorers.push(stubMethod(Group, 'findById', () => leanQuery({ _id: gId, title: 'Sitar Batch' })));
    restorers.push(stubMethod(Teacher, 'findById', () => leanQuery({ _id: tId, name: 'Guru Ji' })));
    restorers.push(
      stubMethod(TeacherSessionLog, 'findOneAndUpdate', async (_q, update) => ({
        _id: logId,
        ...update.$set,
      }))
    );
    restorers.push(stubMethod(TeacherSessionLog, 'findByIdAndDelete', async (id) => ({ _id: id })));

    const badRes = createMockRes();
    await reportController.saveSessionLog({ body: { groupId: gId }, user: {} }, badRes, (err) => assert.fail(err));
    assert.equal(badRes.statusCode, 400);

    const okRes = createMockRes();
    await reportController.saveSessionLog(
      {
        body: {
          groupId: gId,
          teacherId: tId,
          sessionDateKey: '2026-04-09',
          status: 'CANCELLED',
          remarks: 'Teacher unwell',
        },
        user: { userId: 'admin_1', name: 'Admin' },
      },
      okRes,
      (err) => assert.fail(err)
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.data.sessionLog.status, 'CANCELLED');

    const delRes = createMockRes();
    await reportController.deleteSessionLog({ params: { id: logId } }, delRes, (err) => assert.fail(err));
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.body.data.deletedId, logId);
  } finally {
    restorers.reverse().forEach((r) => r());
  }
});

test('Item 54: updateGroup persists Lead + 2nd Co-Teacher, and markAttendance credits the conducting 2nd teacher', async () => {
  const restorers = [];
  try {
    const groupId = new mongoose.Types.ObjectId().toString();
    const teacher1 = new mongoose.Types.ObjectId().toString();
    const teacher2 = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();

    const groupDoc = {
      _id: groupId,
      title: 'Tabla Evening',
      code: 'TAB-1',
      teacherId: teacher1,
      teacherIds: [teacher1],
      teacherName: 'Lead Guru',
      studentIds: [studentId],
      schedule: {
        daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
        startTime: '00:01',
        endTime: '23:59',
        toObject() {
          return { daysOfWeek: this.daysOfWeek, startTime: this.startTime, endTime: this.endTime };
        },
      },
      chatSettings: { toObject: () => ({ chatEnabled: true }) },
      teacherHistory: [],
      activityLogs: [],
      async save() {},
    };

    let callCount = 0;
    restorers.push(
      stubMethod(Group, 'findById', () => {
        callCount += 1;
        // 1st call inside updateGroup returns mutable doc; 2nd call populates; 3rd call inside markAttendance returns doc
        if (callCount === 1 || callCount === 3) return Promise.resolve(groupDoc);
        return leanQuery(groupDoc);
      })
    );
    restorers.push(
      stubMethod(Teacher, 'findById', (id) =>
        leanQuery({ _id: id, name: id.toString() === teacher1 ? 'Lead Guru' : 'Second Co-Teacher' })
      )
    );
    restorers.push(stubMethod(User, 'findById', () => leanQuery(null)));

    // 1. Admin edits batch adding a 2nd Co-Teacher via updateGroup
    const updRes = createMockRes();
    await groupController.updateGroup(
      {
        params: { id: groupId },
        body: { teacherId: teacher1, teacherIds: [teacher1, teacher2] },
        user: { userId: 'admin_1', name: 'Admin', role: 'ADMIN' },
      },
      updRes,
      (err) => assert.fail(err)
    );
    assert.equal(updRes.statusCode, 200);
    assert.deepEqual(groupDoc.teacherIds, [teacher1, teacher2]);
    assert.equal(groupDoc.teacherId, teacher1);
    assert.equal(groupDoc.teacherHistory.length, 1);
    assert.equal(groupDoc.teacherHistory[0].teacherId, teacher2);

    // 2. 2nd Co-Teacher conducts class and marks attendance -> Attendance & Payout credit teacher2!
    let savedAttendanceTeacherId = null;
    restorers.push(stubMethod(ClassSessionTopic, 'findOne', () => leanQuery(null)));
    restorers.push(stubMethod(Attendance, 'findOne', async () => null));
    restorers.push(
      stubMethod(Attendance.prototype, 'save', async function () {
        savedAttendanceTeacherId = this.teacherId?.toString() || null;
        return this;
      })
    );
    restorers.push(
      stubMethod(Student, 'findById', () =>
        leanQuery({ _id: studentId, enrolledCreditBalance: 5, async save() {} })
      )
    );
    restorers.push(stubMethod(Credit, 'create', async () => ({ _id: new mongoose.Types.ObjectId() })));
    restorers.push(stubMethod(RenewalTask, 'findOne', async () => null));
    restorers.push(stubMethod(payoutService, 'recordTeacherEarning', async () => ({})));
    restorers.push(stubMethod(AuditLog, 'create', async () => ({ _id: new mongoose.Types.ObjectId() })));

    const attRes = createMockRes();
    await attendanceController.markAttendance(
      {
        body: {
          groupId,
          classDate: new Date().toISOString().split('T')[0],
          records: [{ studentId, status: 'PRESENT' }],
        },
        user: { userId: teacher2, role: 'TEACHER', name: 'Second Co-Teacher' },
        ip: '127.0.0.1',
        get: () => 'node-test',
      },
      attRes,
      (err) => assert.fail(err)
    );
    assert.equal(attRes.statusCode, 200);
    assert.equal(savedAttendanceTeacherId, teacher2);
  } finally {
    restorers.reverse().forEach((r) => r());
  }
});
