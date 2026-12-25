const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const {
  clampNonNegativeCredits,
  parseNonNegativeCreditsInput,
  computeAttendanceDeduction,
  computeAttendanceRefund,
  computeManualCreditAdjustment,
  sanitizeNegativeCreditsInDatabase,
} = require('../src/utils/creditHelpers');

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

test('creditHelpers: clamps, validates, and floors all attendance/manual math at 0', () => {
  assert.equal(clampNonNegativeCredits(-10), 0);
  assert.equal(clampNonNegativeCredits(0), 0);
  assert.equal(clampNonNegativeCredits(7), 7);
  assert.equal(clampNonNegativeCredits(undefined, 0), 0);

  assert.equal(parseNonNegativeCreditsInput(-1).valid, false);
  assert.equal(parseNonNegativeCreditsInput(0).value, 0);
  assert.equal(parseNonNegativeCreditsInput(8).value, 8);

  // Attendance deduction 2 -> 1 -> 0 -> stays 0
  const d1 = computeAttendanceDeduction(2, 1);
  assert.deepEqual(d1, { shouldDeduct: true, actualDelta: -1, newBalance: 1, healLegacyNegative: false });

  const d2 = computeAttendanceDeduction(1, 1);
  assert.deepEqual(d2, { shouldDeduct: true, actualDelta: -1, newBalance: 0, healLegacyNegative: false });

  const d3 = computeAttendanceDeduction(0, 1);
  assert.deepEqual(d3, { shouldDeduct: false, actualDelta: 0, newBalance: 0, healLegacyNegative: false });

  const dLegacy = computeAttendanceDeduction(-4, 1);
  assert.deepEqual(dLegacy, { shouldDeduct: false, actualDelta: 0, newBalance: 0, healLegacyNegative: true });

  // Attendance refund starts from >= 0
  assert.deepEqual(computeAttendanceRefund(0, 1), { actualDelta: 1, newBalance: 1 });
  assert.deepEqual(computeAttendanceRefund(-5, 1), { actualDelta: 1, newBalance: 1 });

  // Manual credit adjustment rejects dropping below 0
  const mRejectZero = computeManualCreditAdjustment(0, -1);
  assert.equal(mRejectZero.allowed, false);

  const mRejectExceed = computeManualCreditAdjustment(3, -5);
  assert.equal(mRejectExceed.allowed, false);

  const mAllowExact = computeManualCreditAdjustment(3, -3);
  assert.equal(mAllowExact.allowed, true);
  assert.equal(mAllowExact.newBalance, 0);

  const mHealTopup = computeManualCreditAdjustment(-2, 8);
  assert.equal(mHealTopup.allowed, true);
  assert.equal(mHealTopup.newBalance, 8);
});

test('attendanceController.markAttendance: never drops student credits below 0 and avoids phantom refunds', async () => {
  const ctrlPath = require.resolve('../src/controllers/attendance.controller');
  const originalLoad = Module._load;
  delete require.cache[ctrlPath];

  const studentDoc = {
    _id: '670000000000000000000101',
    name: 'Kapil',
    enrolledCreditBalance: 1,
    async save() {
      return this;
    },
  };

  const attendances = [];
  const creditLogs = [];
  const payouts = [];
  const renewalTasks = [];

  class FakeAttendance {
    constructor(doc) {
      Object.assign(this, doc);
      this._id = this._id || `att_${attendances.length + 1}`;
    }
    async save() {
      const idx = attendances.findIndex((a) => a._id === this._id);
      if (idx >= 0) attendances[idx] = this;
      else attendances.push(this);
      return this;
    }
    static async findOne(query) {
      const sIds = (query.studentId?.$in || []).map(String);
      const start = query.classDate?.$gte ? query.classDate.$gte.getTime() : 0;
      const end = query.classDate?.$lte ? query.classDate.$lte.getTime() : Infinity;
      return (
        attendances.find(
          (a) =>
            sIds.includes(String(a.studentId)) &&
            a.classDate.getTime() >= start &&
            a.classDate.getTime() <= end
        ) || null
      );
    }
    static async deleteOne({ _id }) {
      const idx = attendances.findIndex((a) => a._id === _id);
      if (idx >= 0) attendances.splice(idx, 1);
    }
    static async updateMany() {}
  }

  Module._load = function (request, parent, isMain) {
    if (request === '../models/Attendance') return FakeAttendance;
    if (request === '../models/AttendanceSettings') {
      return {
        getSingleton: async () => ({
          allowFutureDates: true,
          teacherCanMarkStudentAttendance: true,
          enforceClassStartTimeForTeachers: false,
          permittedStudentStatuses: ['PRESENT', 'ABSENT', 'LEAVE', 'EXCUSED'],
        }),
      };
    }
    if (request === '../models/Student') {
      return { findById: async (id) => (String(id) === studentDoc._id ? studentDoc : null) };
    }
    if (request === '../models/User') return { findById: async () => null };
    if (request === '../models/Teacher') return { findById: async () => null };
    if (request === '../models/Group') {
      return {
        findById: async () => ({
          _id: '660000000000000000000201',
          title: 'Morning Batch',
          status: 'Active',
          teacherId: '670000000000000000000011',
          schedule: { startTime: '08:00 AM', endTime: '09:00 AM' },
        }),
      };
    }
    if (request === '../models/Credit') {
      return {
        create: async (doc) => {
          creditLogs.push(doc);
          return doc;
        },
      };
    }
    if (request === '../models/RenewalTask') {
      return {
        findOne: async () => renewalTasks[0] || null,
        create: async (doc) => {
          renewalTasks.push(doc);
          return doc;
        },
      };
    }
    if (request === '../models/TeacherLedger') return {};
    if (request === '../models/AuditLog') return {};
    if (request === '../models/ClassSessionTopic') {
      return {
        findOne: () => ({ lean: async () => null }),
        findOneAndUpdate: async () => null,
      };
    }
    if (request === '../models/TeacherRating') return {};
    if (request === '../models/Message') return {};
    if (request === '../utils/auditLogger') return { writeAuditLog: async () => {} };
    if (request === '../services/fcm.service') return { sendAttendanceNotification: async () => {} };
    if (request === '../services/payout.service') {
      return {
        recordTeacherEarning: async (p) => {
          payouts.push(p);
        },
        reverseTeacherEarning: async () => {},
      };
    }
    return originalLoad.apply(this, arguments);
  };

  try {
    const { markAttendance } = require('../src/controllers/attendance.controller');

    // Day 1: balance 1 -> 0 (creditDeducted = true)
    const res1 = createMockRes();
    await markAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', isDevAdmin: true },
        body: {
          groupId: '660000000000000000000201',
          classDate: '2026-12-20',
          records: [{ studentId: studentDoc._id, status: 'PRESENT' }],
        },
      },
      res1,
      (e) => {
        throw e;
      }
    );
    assert.equal(res1.statusCode, 200);
    assert.equal(studentDoc.enrolledCreditBalance, 0);
    assert.equal(creditLogs.length, 1);
    assert.equal(creditLogs[0].resultingBalance, 0);
    assert.equal(attendances[0].creditDeducted, true);

    // Day 2: balance is 0 -> mark PRESENT -> stays 0, NO -1 credit log, creditDeducted = false, payout STILL recorded
    const res2 = createMockRes();
    await markAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', isDevAdmin: true },
        body: {
          groupId: '660000000000000000000201',
          classDate: '2026-12-21',
          records: [{ studentId: studentDoc._id, status: 'PRESENT' }],
        },
      },
      res2,
      (e) => {
        throw e;
      }
    );
    assert.equal(res2.statusCode, 200);
    assert.equal(studentDoc.enrolledCreditBalance, 0);
    assert.equal(creditLogs.length, 1);
    assert.equal(attendances[1].creditDeducted, false);
    assert.equal(payouts.length, 2);

    // Change Day 2 (where creditDeducted was false) to EXCUSED -> NO phantom +1 refund
    const res3 = createMockRes();
    await markAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', isDevAdmin: true },
        body: {
          groupId: '660000000000000000000201',
          classDate: '2026-12-21',
          records: [{ studentId: studentDoc._id, status: 'EXCUSED' }],
        },
      },
      res3,
      (e) => {
        throw e;
      }
    );
    assert.equal(res3.statusCode, 200);
    assert.equal(studentDoc.enrolledCreditBalance, 0);
    assert.equal(creditLogs.length, 1);

    // Change Day 1 (where creditDeducted was true) to EXCUSED -> legitimate +1 refund (0 -> 1)
    const res4 = createMockRes();
    await markAttendance(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN', isDevAdmin: true },
        body: {
          groupId: '660000000000000000000201',
          classDate: '2026-12-20',
          records: [{ studentId: studentDoc._id, status: 'EXCUSED' }],
        },
      },
      res4,
      (e) => {
        throw e;
      }
    );
    assert.equal(res4.statusCode, 200);
    assert.equal(studentDoc.enrolledCreditBalance, 1);
    assert.equal(creditLogs.length, 2);
    assert.equal(creditLogs[1].delta, 1);
    assert.equal(creditLogs[1].resultingBalance, 1);
  } finally {
    Module._load = originalLoad;
    delete require.cache[ctrlPath];
  }
});

test('creditController.adjustCredits: blocks deductions that would produce negative balance', async () => {
  const ctrlPath = require.resolve('../src/controllers/credit.controller');
  const originalLoad = Module._load;
  delete require.cache[ctrlPath];

  const studentDoc = {
    _id: '670000000000000000000102',
    name: 'Test Student',
    enrolledCreditBalance: 2,
    constructor: { modelName: 'Student' },
    async save() {
      return this;
    },
  };

  let createdLedgerCount = 0;

  Module._load = function (request, parent, isMain) {
    if (request === '../models/Student') {
      return { findById: async (id) => (String(id) === studentDoc._id ? studentDoc : null) };
    }
    if (request === '../models/User') return { findById: async () => null };
    if (request === '../models/Admin') return {};
    if (request === '../models/Attendance') return {};
    if (request === '../models/Group') return {};
    if (request === '../models/Teacher') return {};
    if (request === '../models/RenewalTask') return { updateMany: async () => {} };
    if (request === '../models/Credit') {
      return {
        create: async (doc) => {
          createdLedgerCount += 1;
          return { ...doc, _id: `cr_${createdLedgerCount}`, async save() {} };
        },
      };
    }
    if (request === './invoice.controller') return { createInvoiceForCreditAdjustment: async () => null };
    if (request === '../config/socket') return { broadcastToUsers: () => {} };
    if (request === '../services/payout.service') return { recalculatePendingForStudent: async () => ({ updatedCount: 0 }) };
    return originalLoad.apply(this, arguments);
  };

  try {
    const { adjustCredits } = require('../src/controllers/credit.controller');

    // Attempt to deduct 5 from balance 2 -> rejected with 400
    const resReject = createMockRes();
    await adjustCredits(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN' },
        body: { studentId: studentDoc._id, delta: -5, reason: 'ADMIN_ADJUSTMENT' },
      },
      resReject,
      (e) => {
        throw e;
      }
    );
    assert.equal(resReject.statusCode, 400);
    assert.equal(resReject.payload.success, false);
    assert.equal(studentDoc.enrolledCreditBalance, 2);
    assert.equal(createdLedgerCount, 0);

    // Deduct 2 from balance 2 -> succeeds cleanly at 0
    const resZero = createMockRes();
    await adjustCredits(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN' },
        body: { studentId: studentDoc._id, delta: -2, reason: 'ADMIN_ADJUSTMENT' },
      },
      resZero,
      (e) => {
        throw e;
      }
    );
    assert.equal(resZero.statusCode, 200);
    assert.equal(studentDoc.enrolledCreditBalance, 0);
    assert.equal(createdLedgerCount, 1);

    // Attempt to deduct 1 from balance 0 -> rejected with 400
    const resZeroReject = createMockRes();
    await adjustCredits(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN' },
        body: { studentId: studentDoc._id, delta: -1, reason: 'ADMIN_ADJUSTMENT' },
      },
      resZeroReject,
      (e) => {
        throw e;
      }
    );
    assert.equal(resZeroReject.statusCode, 400);
    assert.equal(studentDoc.enrolledCreditBalance, 0);
    assert.equal(createdLedgerCount, 1);
  } finally {
    Module._load = originalLoad;
    delete require.cache[ctrlPath];
  }
});

test('sanitizeNegativeCreditsInDatabase updates all 4 collections consistently', async () => {
  const calls = [];
  const fakeDb = {
    collection(name) {
      return {
        async updateMany(filter, update) {
          calls.push({ name, filter, update });
          return { modifiedCount: 1 };
        },
      };
    },
  };
  const summary = await sanitizeNegativeCreditsInDatabase(fakeDb);
  assert.deepEqual(summary, {
    studentsFixed: 1,
    usersFixed: 1,
    creditsFixed: 1,
    renewalsFixed: 1,
  });
  assert.equal(calls.length, 4);
});
