const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Attendance = require('../src/models/Attendance');
const Group = require('../src/models/Group');
const Student = require('../src/models/Student');
const Teacher = require('../src/models/Teacher');
const Admin = require('../src/models/Admin');
const User = require('../src/models/User');
const Credit = require('../src/models/Credit');
const RenewalTask = require('../src/models/RenewalTask');
const TeacherLedger = require('../src/models/TeacherLedger');
const AuditLog = require('../src/models/AuditLog');
const attendanceController = require('../src/controllers/attendance.controller');
const userController = require('../src/controllers/user.controller');
const payoutService = require('../src/services/payout.service');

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

test('Items 39 & 40: markAttendance allows LEAVE with zero credit/payout, rejects invalid status, and clears existing records back to empty', async () => {
  const restorer = [];
  try {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const groupId = new mongoose.Types.ObjectId().toString();
    const sPresentId = new mongoose.Types.ObjectId().toString();
    const sLeaveId = new mongoose.Types.ObjectId().toString();
    const sClearId = new mongoose.Types.ObjectId().toString();

    const studentsById = {
      [sPresentId]: {
        _id: sPresentId,
        enrolledCreditBalance: 5,
        async save() {},
      },
      [sLeaveId]: {
        _id: sLeaveId,
        enrolledCreditBalance: 5,
        async save() {},
      },
      [sClearId]: {
        _id: sClearId,
        enrolledCreditBalance: 4,
        async save() {},
      },
    };

    const existingClearAttendance = {
      _id: new mongoose.Types.ObjectId(),
      groupId,
      studentId: sClearId,
      status: 'PRESENT',
      creditDeducted: true,
      payoutCalculated: true,
    };

    const createdAttendances = [];
    const createdCredits = [];
    const reversedIds = [];
    const recordedEarnings = [];
    const deletedAttendanceIds = [];

    restorer.push(
      stubMethod(Group, 'findById', async () => ({
        _id: groupId,
        title: 'Tabla Morning',
        teacherId,
        teachers: [teacherId],
        schedule: { startTime: '00:01' },
      })),
      stubMethod(Attendance, 'findOne', async ({ studentId }) => {
        const candidates = studentId?.$in || [];
        if (candidates.some((x) => x.toString() === sClearId)) {
          return existingClearAttendance;
        }
        return null;
      }),
      stubMethod(Attendance, 'deleteOne', async ({ _id }) => {
        deletedAttendanceIds.push(_id.toString());
        return { deletedCount: 1 };
      }),
      stubMethod(Attendance.prototype, 'save', async function () {
        createdAttendances.push(this);
        return this;
      }),
      stubMethod(Student, 'findById', async (id) => studentsById[id.toString()] || null),
      stubMethod(Credit, 'create', async (doc) => {
        createdCredits.push(doc);
        return doc;
      }),
      stubMethod(RenewalTask, 'findOne', async () => ({ _id: 'rt1' })),
      stubMethod(AuditLog, 'create', async () => ({})),
      stubMethod(payoutService, 'recordTeacherEarning', async (payload) => {
        recordedEarnings.push(payload);
        return payload;
      }),
      stubMethod(payoutService, 'reverseTeacherEarning', async (attId) => {
        reversedIds.push(attId.toString());
        return { status: 'REVERSED' };
      })
    );

    // 1. Unknown status should return 400
    const badRes = createMockRes();
    await attendanceController.markAttendance(
      {
        user: { userId: teacherId, role: 'TEACHER' },
        body: {
          groupId,
          classDate: new Date().toISOString().split('T')[0],
          records: [{ studentId: sLeaveId, status: 'INVALID_STATUS' }],
        },
        ip: '127.0.0.1',
        get: () => 'test',
      },
      badRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(badRes.statusCode, 400);

    // 2. PRESENT + LEAVE + clearStudentIds
    const res = createMockRes();
    await attendanceController.markAttendance(
      {
        user: { userId: teacherId, role: 'TEACHER' },
        body: {
          groupId,
          classDate: new Date().toISOString().split('T')[0],
          records: [
            { studentId: sPresentId, status: 'PRESENT' },
            { studentId: sLeaveId, status: 'LEAVE' },
          ],
          clearStudentIds: [sClearId],
        },
        ip: '127.0.0.1',
        get: () => 'test',
      },
      res,
      (err) => {
        throw err;
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.summary.presentCount, 1);
    assert.equal(res.body.data.summary.leaveCount, 1);
    assert.equal(res.body.data.summary.clearedCount, 1);

    // Balance & credit & payout assertions:
    assert.equal(studentsById[sPresentId].enrolledCreditBalance, 4);
    assert.equal(studentsById[sLeaveId].enrolledCreditBalance, 5); // LEAVE deducts 0
    assert.equal(studentsById[sClearId].enrolledCreditBalance, 5); // Cleared record refunds +1

    assert.equal(recordedEarnings.length, 1);
    assert.equal(recordedEarnings[0].studentId.toString(), sPresentId);
    assert.deepEqual(reversedIds, [existingClearAttendance._id.toString()]);
    assert.deepEqual(deletedAttendanceIds, [existingClearAttendance._id.toString()]);
    assert.equal(createdCredits.some((c) => c.studentId.toString() === sLeaveId), false);
    assert.equal(createdCredits.some((c) => c.studentId.toString() === sClearId && c.delta === 1), true);
  } finally {
    while (restorer.length) restorer.pop()();
  }
});

test('Item 40: payoutService.recalculateLedgerRecords reverses ledger when attendance is cleared or LEAVE', async () => {
  const restorer = [];
  try {
    const attLeaveId = new mongoose.Types.ObjectId();
    const attClearedId = new mongoose.Types.ObjectId();
    const reversed = [];

    restorer.push(
      stubMethod(Attendance, 'findById', (id) => {
        if (id.toString() === attLeaveId.toString()) {
          return leanQuery({ _id: attLeaveId, status: 'LEAVE' });
        }
        return leanQuery(null);
      }),
      stubMethod(payoutService, 'reverseTeacherEarning', async (attId) => {
        reversed.push(attId.toString());
        return { status: 'REVERSED' };
      })
    );

    const out = await payoutService.recalculateLedgerRecords([
      { attendanceId: attLeaveId, attendanceStatus: 'PRESENT' },
      { attendanceId: attClearedId, attendanceStatus: 'ABSENT' },
    ]);

    assert.equal(out.updatedCount, 2);
    assert.deepEqual(reversed, [attLeaveId.toString(), attClearedId.toString()]);
  } finally {
    while (restorer.length) restorer.pop()();
  }
});

test('Item 40: getTeacherHistory includes leaveCount in todayMarkedSessions and supports assigned teachers', async () => {
  const restorer = [];
  try {
    const teacherId = new mongoose.Types.ObjectId();
    const groupId = new mongoose.Types.ObjectId();
    const todayIso = `${new Date().toISOString().split('T')[0]}T00:00:00.000Z`;
    let capturedGroupQuery = null;

    restorer.push(
      stubMethod(Group, 'find', (q) => {
        capturedGroupQuery = q;
        return leanQuery([{ _id: groupId, title: 'Flute Batch' }]);
      }),
      stubMethod(Attendance, 'find', () =>
        leanQuery([
          {
            groupId: { _id: groupId, title: 'Flute Batch', studentIds: ['s1', 's2'] },
            studentId: { _id: 's1', name: 'Aarav' },
            status: 'PRESENT',
            classDate: new Date(todayIso),
            markedBy: { name: 'Guru Ji' },
          },
          {
            groupId: { _id: groupId, title: 'Flute Batch', studentIds: ['s1', 's2'] },
            studentId: { _id: 's2', name: 'Meera' },
            status: 'LEAVE',
            classDate: new Date(todayIso),
            markedBy: { name: 'Guru Ji' },
          },
        ])
      )
    );

    const res = createMockRes();
    await attendanceController.getTeacherHistory(
      { user: { userId: teacherId.toString(), role: 'TEACHER', name: 'Guru Ji' } },
      res,
      (err) => {
        throw err;
      }
    );

    assert.equal(res.statusCode, 200);
    assert.ok(JSON.stringify(capturedGroupQuery).includes('teachers'));
    assert.equal(res.body.data.todayMarkedSessions[groupId.toString()].leaveCount, 1);
    assert.equal(res.body.data.todayMarkedSessions[groupId.toString()].presentCount, 1);
  } finally {
    while (restorer.length) restorer.pop()();
  }
});

test('Item 43: Students are blocked from self-editing registered mobile/email (403), while Admin updateUser succeeds & handles duplicate contact', async () => {
  const restorer = [];
  try {
    const studentId = new mongoose.Types.ObjectId();
    const studentAccount = {
      _id: studentId,
      name: 'Riya Sharma',
      phoneNumber: '+91 9876543210',
      normalizedPhone: '9876543210',
      email: 'riya@example.com',
      role: 'STUDENT',
      status: 'Active',
      isActive: true,
      async save() {
        return this;
      },
    };

    restorer.push(
      stubMethod(Student, 'findById', (id) =>
        leanQuery(id.toString() === studentId.toString() ? studentAccount : null)
      ),
      stubMethod(Teacher, 'findById', () => leanQuery(null)),
      stubMethod(Admin, 'findById', () => leanQuery(null)),
      stubMethod(User, 'findById', () => leanQuery(null)),
      stubMethod(User, 'findByIdAndUpdate', async () => null)
    );

    // 1. Student tries changing phone -> 403
    const resPhone = createMockRes();
    await userController.updateProfile(
      {
        user: { userId: studentId.toString(), role: 'STUDENT' },
        body: { name: 'Riya S.', phoneNumber: '+91 9999988888' },
      },
      resPhone,
      (err) => {
        throw err;
      }
    );
    assert.equal(resPhone.statusCode, 403);

    // 2. Student tries changing email -> 403
    const resEmail = createMockRes();
    await userController.updateProfile(
      {
        user: { userId: studentId.toString(), role: 'STUDENT' },
        body: { email: 'hacked@example.com' },
      },
      resEmail,
      (err) => {
        throw err;
      }
    );
    assert.equal(resEmail.statusCode, 403);

    // 3. Student updates city + name only -> 200 and contacts preserved
    const resOk = createMockRes();
    await userController.updateProfile(
      {
        user: { userId: studentId.toString(), role: 'STUDENT' },
        body: { name: 'Riya Verma', city: 'Pune' },
      },
      resOk,
      (err) => {
        throw err;
      }
    );
    assert.equal(resOk.statusCode, 200);
    assert.equal(studentAccount.name, 'Riya Verma');
    assert.equal(studentAccount.phoneNumber, '+91 9876543210');
    assert.equal(studentAccount.email, 'riya@example.com');

    // 4. Admin updateUser duplicate key -> 409 Conflict
    const restorerDup = stubMethod(Student, 'findByIdAndUpdate', async () => {
      const err = new Error('Duplicate key');
      err.code = 11000;
      err.keyPattern = { phoneNumber: 1 };
      throw err;
    });
    restorer.push(restorerDup);

    const adminDupRes = createMockRes();
    await userController.updateUser(
      { params: { id: studentId.toString() }, body: { phoneNumber: '+919111122222' } },
      adminDupRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(adminDupRes.statusCode, 409);
  } finally {
    while (restorer.length) restorer.pop()();
  }
});

test('Item 44: getMyChatLabels and updateMyChatLabels sanitize and persist per-user labels and group assignments', async () => {
  const restorer = [];
  try {
    const teacherId = new mongoose.Types.ObjectId();
    let savedDoc = null;
    const teacherAccount = {
      _id: teacherId,
      name: 'Teacher A',
      role: 'TEACHER',
      status: 'Active',
      isActive: true,
      chatLabels: [],
      chatLabelAssignments: {},
      markModified() {},
      async save() {
        savedDoc = {
          labels: this.chatLabels,
          assignments: this.chatLabelAssignments,
        };
        return this;
      },
    };

    restorer.push(
      stubMethod(Student, 'findById', () => leanQuery(null)),
      stubMethod(Teacher, 'findById', () => leanQuery(teacherAccount)),
      stubMethod(Admin, 'findById', () => leanQuery(null)),
      stubMethod(User, 'findById', () => leanQuery(null))
    );

    const putRes = createMockRes();
    await userController.updateMyChatLabels(
      {
        user: { userId: teacherId.toString(), role: 'TEACHER' },
        body: {
          labels: [
            { id: 'lbl_1', name: 'Morning Batches', colorValue: 0xFF059669, iconKey: 'music' },
            { id: '', name: 'Broken' },
          ],
          assignments: {
            group_a: ['lbl_1', 'unknown_lbl'],
            group_b: ['unknown_only'],
          },
        },
      },
      putRes,
      (err) => {
        throw err;
      }
    );

    assert.equal(putRes.statusCode, 200);
    assert.equal(savedDoc.labels.length, 1);
    assert.equal(savedDoc.labels[0].iconKey, 'music');
    assert.deepEqual(savedDoc.assignments, { group_a: ['lbl_1'] });

    const getRes = createMockRes();
    await userController.getMyChatLabels(
      { user: { userId: teacherId.toString(), role: 'TEACHER' } },
      getRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.body.data.labels.length, 1);
    assert.deepEqual(getRes.body.data.assignments, { group_a: ['lbl_1'] });
  } finally {
    while (restorer.length) restorer.pop()();
  }
});
