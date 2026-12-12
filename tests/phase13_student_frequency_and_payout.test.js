const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Student = require('../src/models/Student');
const Teacher = require('../src/models/Teacher');
const Admin = require('../src/models/Admin');
const User = require('../src/models/User');
const Credit = require('../src/models/Credit');
const RenewalTask = require('../src/models/RenewalTask');
const TeacherLedger = require('../src/models/TeacherLedger');
const payoutService = require('../src/services/payout.service');
const userController = require('../src/controllers/user.controller');
const teacherController = require('../src/controllers/teacher.controller');
const creditController = require('../src/controllers/credit.controller');
const payoutController = require('../src/controllers/payout.controller');
const Attendance = require('../src/models/Attendance');
const {
  resolveStudentBillingMetrics,
  parseFrequencyRate,
  parseStudentFee,
} = require('../src/utils/studentBilling');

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

test('1. studentBilling validates positive frequencyRate, preserves explicit ₹0 fee, and computes per-class fee', () => {
  assert.deepEqual(resolveStudentBillingMetrics({ fee: 2400, frequencyRate: 12 }), {
    studentFee: 2400,
    frequencyRate: 12,
    packageClasses: 12,
    effectiveClassFee: 200,
  });

  assert.deepEqual(resolveStudentBillingMetrics({ fee: 1600, packageClasses: 4 }), {
    studentFee: 1600,
    frequencyRate: 4,
    packageClasses: 4,
    effectiveClassFee: 400,
  });

  assert.deepEqual(resolveStudentBillingMetrics({ fee: 0, frequencyRate: 10 }), {
    studentFee: 0,
    frequencyRate: 10,
    packageClasses: 10,
    effectiveClassFee: 0,
  });

  assert.deepEqual(resolveStudentBillingMetrics({}), {
    studentFee: 800,
    frequencyRate: 8,
    packageClasses: 8,
    effectiveClassFee: 100,
  });

  assert.equal(parseFrequencyRate(0).valid, false);
  assert.equal(parseFrequencyRate(-4).valid, false);
  assert.equal(parseFrequencyRate(16).value, 16);
  assert.equal(parseStudentFee(-100).valid, false);
  assert.equal(parseStudentFee(0).value, 0);
});

test('2. payoutService.recordTeacherEarning uses per-student variable frequencyRate instead of fixed 8', async () => {
  const s1Id = new mongoose.Types.ObjectId();
  const s2Id = new mongoose.Types.ObjectId();
  const sFreeId = new mongoose.Types.ObjectId();
  const tCommId = new mongoose.Types.ObjectId();
  const tFixedId = new mongoose.Types.ObjectId();
  const grpId = new mongoose.Types.ObjectId();

  const origStuFindById = Student.findById;
  const origTeachFindById = Teacher.findById;
  const origUserFindById = User.findById;
  const origLedgerUpsert = TeacherLedger.findOneAndUpdate;
  const origLedgerFind = TeacherLedger.find;
  const origLedgerUpdateOne = TeacherLedger.updateOne;

  const upserts = [];
  try {
    Student.findById = (id) => {
      const k = id?.toString();
      if (k === s1Id.toString()) return leanQuery({ _id: s1Id, name: 'Aarav', fee: 1600, frequencyRate: 4, packageClasses: 4 });
      if (k === s2Id.toString()) return leanQuery({ _id: s2Id, name: 'Diya', fee: 2400, frequencyRate: 12, packageClasses: 12 });
      if (k === sFreeId.toString()) return leanQuery({ _id: sFreeId, name: 'Scholarship', fee: 0, frequencyRate: 8, packageClasses: 8 });
      return leanQuery(null);
    };
    Teacher.findById = (id) => {
      const k = id?.toString();
      if (k === tCommId.toString()) return leanQuery({ _id: tCommId, name: 'Tripti', payoutType: 'COMMISSION', commissionPercentage: 50 });
      if (k === tFixedId.toString()) return leanQuery({ _id: tFixedId, name: 'Pt. Ravi', payoutType: 'CLASS_RATE', hourlyOrClassRate: 500 });
      return leanQuery(null);
    };
    User.findById = () => leanQuery(null);
    TeacherLedger.find = () => leanQuery([]);
    TeacherLedger.updateOne = async () => ({ modifiedCount: 1 });
    TeacherLedger.findOneAndUpdate = async (_query, update) => {
      const doc = { ...update.$set };
      upserts.push(doc);
      return doc;
    };

    const e1 = await payoutService.recordTeacherEarning({
      teacherId: tCommId,
      studentId: s1Id,
      groupId: grpId,
      attendanceId: new mongoose.Types.ObjectId(),
      attendanceStatus: 'PRESENT',
    });
    assert.equal(e1.studentFee, 1600);
    assert.equal(e1.totalPackageClasses, 4);
    assert.equal(e1.effectiveClassFee, 400);
    assert.equal(e1.calculatedAmount, 200);
    assert.equal(e1.attendanceStatus, 'PRESENT');
    assert.equal(e1.calculationFormula, '(₹1600 ÷ 4) × 50% = ₹200');

    const e2 = await payoutService.recordTeacherEarning({
      teacherId: tCommId,
      studentId: s2Id,
      groupId: grpId,
      attendanceId: new mongoose.Types.ObjectId(),
      attendanceStatus: 'ABSENT',
    });
    assert.equal(e2.studentFee, 2400);
    assert.equal(e2.totalPackageClasses, 12);
    assert.equal(e2.effectiveClassFee, 200);
    assert.equal(e2.calculatedAmount, 100);
    assert.equal(e2.attendanceStatus, 'ABSENT');
    assert.equal(e2.calculationFormula, '(₹2400 ÷ 12) × 50% = ₹100');

    const eFree = await payoutService.recordTeacherEarning({
      teacherId: tCommId,
      studentId: sFreeId,
      groupId: grpId,
      attendanceId: new mongoose.Types.ObjectId(),
      attendanceStatus: 'PRESENT',
    });
    assert.equal(eFree.studentFee, 0);
    assert.equal(eFree.calculatedAmount, 0);

    const eFixed = await payoutService.recordTeacherEarning({
      teacherId: tFixedId,
      studentId: s1Id,
      groupId: grpId,
      attendanceId: new mongoose.Types.ObjectId(),
      attendanceStatus: 'PRESENT',
    });
    assert.equal(eFixed.payoutModel, 'CLASS_RATE');
    assert.equal(eFixed.totalPackageClasses, 4);
    assert.equal(eFixed.calculatedAmount, 500);
    assert.equal(upserts.length, 4);
  } finally {
    Student.findById = origStuFindById;
    Teacher.findById = origTeachFindById;
    User.findById = origUserFindById;
    TeacherLedger.findOneAndUpdate = origLedgerUpsert;
    TeacherLedger.find = origLedgerFind;
    TeacherLedger.updateOne = origLedgerUpdateOne;
  }
});

test('3. userController createUser & updateUser validate, sync frequencyRate/packageClasses, and recalculate ONLY PENDING rows on opt-in', async () => {
  const sId = new mongoose.Types.ObjectId();
  const origStuCreate = Student.create;
  const origStuFindById = Student.findById;
  const origStuUpdate = Student.findByIdAndUpdate;
  const origTeachFindById = Teacher.findById;
  const origAdminFindById = Admin.findById;
  const origAdminFindOne = Admin.findOne;
  const origUserFindById = User.findById;
  const origRecalc = payoutService.recalculatePendingForStudent;

  let createdDoc = null;
  let updatedPayload = null;
  let recalcCalls = 0;

  try {
    Student.create = async (doc) => {
      createdDoc = { _id: sId, ...doc };
      return createdDoc;
    };

    // Invalid frequency rejected cleanly
    const badRes = createMockRes();
    await userController.createUser(
      { body: { name: 'Bad Freq', role: 'STUDENT', fee: 1200, frequencyRate: 0 } },
      badRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(badRes.statusCode, 400);

    // Valid custom frequency + fee stored identically across both keys
    const createRes = createMockRes();
    await userController.createUser(
      { body: { name: 'Meera', role: 'STUDENT', fee: 2400, frequencyRate: 12, enrolledCreditBalance: 12 } },
      createRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(createRes.statusCode, 201);
    assert.equal(createdDoc.fee, 2400);
    assert.equal(createdDoc.frequencyRate, 12);
    assert.equal(createdDoc.packageClasses, 12);

    // updateUser syncs packageClasses <-> frequencyRate and optionally triggers pending recalculation
    Student.findById = () => leanQuery({ _id: sId, name: 'Meera', role: 'STUDENT' });
    Teacher.findById = () => leanQuery(null);
    Admin.findById = () => leanQuery(null);
    Admin.findOne = () => leanQuery(null);
    User.findById = () => leanQuery(null);
    Student.findByIdAndUpdate = async (_id, data) => {
      updatedPayload = { ...data };
      return { _id: sId, ...data };
    };
    payoutService.recalculatePendingForStudent = async () => {
      recalcCalls++;
      return { updatedCount: 3 };
    };

    const updRes = createMockRes();
    await userController.updateUser(
      {
        params: { id: sId.toString() },
        body: { fee: 3200, frequencyRate: 16 },
      },
      updRes,
      (err) => {
        throw err;
      }
    );
    assert.equal(updRes.statusCode, 200);
    assert.equal(updatedPayload.frequencyRate, 16);
    assert.equal(updatedPayload.packageClasses, 16);
    assert.equal(updatedPayload.recalculatePendingPayouts, undefined);
    assert.equal(recalcCalls, 1);
    assert.equal(updRes.body.data.recalculatedPendingCount, 3);
  } finally {
    Student.create = origStuCreate;
    Student.findById = origStuFindById;
    Student.findByIdAndUpdate = origStuUpdate;
    Teacher.findById = origTeachFindById;
    Admin.findById = origAdminFindById;
    Admin.findOne = origAdminFindOne;
    User.findById = origUserFindById;
    payoutService.recalculatePendingForStudent = origRecalc;
  }
});

test('4. creditController adjustCredits supports updating frequencyRate and fee on renewal', async () => {
  const sId = new mongoose.Types.ObjectId();
  const mockStudentDoc = {
    _id: sId,
    constructor: { modelName: 'Student' },
    enrolledCreditBalance: 1,
    fee: 800,
    frequencyRate: 8,
    packageClasses: 8,
    async save() {
      return this;
    },
  };

  const origStuFindById = Student.findById;
  const origUserFindById = User.findById;
  const origCreditCreate = Credit.create;
  const origRenewalUpdate = RenewalTask.updateMany;
  const origRecalc = payoutService.recalculatePendingForStudent;

  let creditRecalcCalls = 0;
  try {
    Student.findById = async () => mockStudentDoc;
    User.findById = async () => null;
    Credit.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    RenewalTask.updateMany = async () => ({ modifiedCount: 1 });
    payoutService.recalculatePendingForStudent = async () => {
      creditRecalcCalls++;
      return { updatedCount: 1 };
    };

    const res = createMockRes();
    await creditController.adjustCredits(
      {
        user: { userId: new mongoose.Types.ObjectId().toString() },
        body: {
          studentId: sId.toString(),
          delta: 12,
          reason: 'PACKAGE_RENEWAL',
          notes: 'Upgraded to 12 class pack',
          frequencyRate: 12,
          fee: 2400,
        },
      },
      res,
      (err) => {
        throw err;
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(mockStudentDoc.enrolledCreditBalance, 13);
    assert.equal(mockStudentDoc.frequencyRate, 12);
    assert.equal(mockStudentDoc.packageClasses, 12);
    assert.equal(mockStudentDoc.fee, 2400);
    assert.equal(creditRecalcCalls, 1);
    assert.equal(res.body.data.recalculatedPendingCount, 1);
  } finally {
    Student.findById = origStuFindById;
    User.findById = origUserFindById;
    Credit.create = origCreditCreate;
    RenewalTask.updateMany = origRenewalUpdate;
    payoutService.recalculatePendingForStudent = origRecalc;
  }
});

test('5. payoutController recalculatePending matches ObjectId/String teacherId & recalculates ÷ 8 stale entries using live frequencyRate', async () => {
  const tId = new mongoose.Types.ObjectId();
  const sId = new mongoose.Types.ObjectId();
  const gId = new mongoose.Types.ObjectId();
  const attId = new mongoose.Types.ObjectId();
  const ledgerId = new mongoose.Types.ObjectId();

  const origLedgerFind = TeacherLedger.find;
  const origLedgerFindOne = TeacherLedger.findOne;
  const origAttFindById = Attendance.findById;
  const origAttFind = Attendance.find;
    const origStuFindById = Student.findById;
    const origTeachFindById = Teacher.findById;
    const origUserFindById = User.findById;
    const origLedgerUpsert = TeacherLedger.findOneAndUpdate;
    const origLedgerUpdateOne = TeacherLedger.updateOne;

    let capturedFilter = null;
    let recalculatedRow = null;

    try {
      TeacherLedger.find = (q) => {
        capturedFilter = capturedFilter || q;
        return leanQuery([
          {
            _id: ledgerId,
            teacherId: tId.toString(),
            studentId: sId.toString(),
            groupId: gId.toString(),
            attendanceId: attId.toString(),
            classDate: new Date('2026-11-30T00:00:00.000Z'),
            attendanceStatus: 'ABSENT',
            status: 'PENDING',
          },
        ]);
      };
      TeacherLedger.findOne = async () => ({ _id: ledgerId });
      TeacherLedger.updateOne = async () => ({ modifiedCount: 1 });
      Attendance.findById = () => leanQuery({ _id: attId, status: 'ABSENT' });
      Attendance.find = () => leanQuery([]);
      Student.findById = () => leanQuery({ _id: sId, name: 'Kapil', fee: 700, frequencyRate: 4, packageClasses: 4 });
      Teacher.findById = () => leanQuery({ _id: tId, name: 'Praveen Joshi', payoutType: 'COMMISSION', commissionPercentage: 50 });
      User.findById = () => leanQuery(null);
      TeacherLedger.findOneAndUpdate = async (_q, update) => {
        recalculatedRow = { ...update.$set };
        return recalculatedRow;
      };

      const res = createMockRes();
      await payoutController.recalculatePending(
        {
          body: {
            date: '2026-11-30',
            teacherId: tId.toString(),
          },
        },
        res
      );

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.data.updatedCount, 1);
      assert.ok(Array.isArray(capturedFilter.teacherId.$in));
      assert.equal(recalculatedRow.studentFee, 700);
      assert.equal(recalculatedRow.totalPackageClasses, 4);
      assert.equal(recalculatedRow.effectiveClassFee, 175);
      assert.equal(recalculatedRow.calculatedAmount, 88);
      assert.equal(recalculatedRow.attendanceStatus, 'ABSENT');
      assert.equal(recalculatedRow.calculationFormula, '(₹700 ÷ 4) × 50% = ₹88');
    } finally {
      TeacherLedger.find = origLedgerFind;
      TeacherLedger.findOne = origLedgerFindOne;
      Attendance.findById = origAttFindById;
      Attendance.find = origAttFind;
      Student.findById = origStuFindById;
      Teacher.findById = origTeachFindById;
      User.findById = origUserFindById;
      TeacherLedger.findOneAndUpdate = origLedgerUpsert;
      TeacherLedger.updateOne = origLedgerUpdateOne;
    }
});

test('6. payoutService CLASS_RATE splits flat class rate across multi-student session & rebalances on reversal', async () => {
  const tId = new mongoose.Types.ObjectId();
  const gId = new mongoose.Types.ObjectId();
  const s1Id = new mongoose.Types.ObjectId();
  const s2Id = new mongoose.Types.ObjectId();
  const s3Id = new mongoose.Types.ObjectId();
  const a1 = new mongoose.Types.ObjectId();
  const a2 = new mongoose.Types.ObjectId();
  const a3 = new mongoose.Types.ObjectId();

  const origStuFindById = Student.findById;
  const origTeachFindById = Teacher.findById;
  const origUserFindById = User.findById;
  const origLedgerUpsert = TeacherLedger.findOneAndUpdate;
  const origLedgerFind = TeacherLedger.find;
  const origLedgerUpdateOne = TeacherLedger.updateOne;

  const store = [];
  try {
    Student.findById = (id) => leanQuery({ _id: id, name: 'Student', fee: 800, frequencyRate: 8 });
    Teacher.findById = () => leanQuery({ _id: tId, name: 'Praveen Joshi', payoutType: 'CLASS_RATE', hourlyOrClassRate: 500 });
    User.findById = () => leanQuery(null);

    TeacherLedger.findOneAndUpdate = async (query, update) => {
      const aKey = query.attendanceId?.toString();
      let row = store.find((r) => r.attendanceId === aKey);
      if (!row) {
        row = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(Date.now() + store.length * 10), ...update.$set };
        store.push(row);
      } else {
        Object.assign(row, update.$set);
      }
      return { ...row };
    };

    TeacherLedger.find = (q) => {
      const allowedStatuses = q?.status?.$in || null;
      const filtered = store.filter((r) => !allowedStatuses || allowedStatuses.includes(r.status));
      return leanQuery(filtered.map((r) => ({ ...r })));
    };

    TeacherLedger.updateOne = async ({ _id }, { $set }) => {
      const row = store.find((r) => r._id.toString() === _id.toString());
      if (row) Object.assign(row, $set);
      return { modifiedCount: row ? 1 : 0 };
    };

    const classDate = new Date('2026-11-30T00:00:00.000Z');
    await payoutService.recordTeacherEarning({ teacherId: tId, studentId: s1Id, groupId: gId, attendanceId: a1, classDate, attendanceStatus: 'ABSENT' });
    await payoutService.recordTeacherEarning({ teacherId: tId, studentId: s2Id, groupId: gId, attendanceId: a2, classDate, attendanceStatus: 'ABSENT' });
    await payoutService.recordTeacherEarning({ teacherId: tId, studentId: s3Id, groupId: gId, attendanceId: a3, classDate, attendanceStatus: 'PRESENT' });

    const totalAfterThree = store.reduce((sum, r) => sum + r.calculatedAmount, 0);
    assert.equal(totalAfterThree, 500);
    assert.deepEqual(store.map((r) => r.calculatedAmount), [167, 167, 166]);
    assert.equal(store[0].calculationFormula, '₹500 Fixed Rate / Class (3 students)');

    // Reversing student 3 leaves 2 active students -> rebalances to 250 + 250 = 500
    await payoutService.reverseTeacherEarning(a3, 'EXCUSED_LEAVE');
    const activeRows = store.filter((r) => r.status !== 'REVERSED');
    assert.equal(activeRows.length, 2);
    assert.deepEqual(activeRows.map((r) => r.calculatedAmount), [250, 250]);
  } finally {
    Student.findById = origStuFindById;
    Teacher.findById = origTeachFindById;
    User.findById = origUserFindById;
    TeacherLedger.findOneAndUpdate = origLedgerUpsert;
    TeacherLedger.find = origLedgerFind;
    TeacherLedger.updateOne = origLedgerUpdateOne;
  }
});

test('7. teacherController.updateTeacher recalculates PENDING entries on model/rate change & recalculatePending ignores date constraint when ledgerId given', async () => {
  const tId = new mongoose.Types.ObjectId();
  const sId = new mongoose.Types.ObjectId();
  const gId = new mongoose.Types.ObjectId();
  const l1Id = new mongoose.Types.ObjectId();
  const l2Id = new mongoose.Types.ObjectId();
  const a1 = new mongoose.Types.ObjectId();
  const a2 = new mongoose.Types.ObjectId();

  const origTeachUpdate = Teacher.findByIdAndUpdate;
  const origRecalcTeacher = payoutService.recalculatePendingForTeacher;
  const origLedgerFind = TeacherLedger.find;
  const origLedgerUpsert = TeacherLedger.findOneAndUpdate;
  const origLedgerUpdateOne = TeacherLedger.updateOne;
  const origAttFindById = Attendance.findById;
  const origStuFindById = Student.findById;
  const origTeachFindById = Teacher.findById;
  const origUserFindById = User.findById;

  let savedUpdate = null;
  let recalcCalls = 0;

  try {
    Teacher.findByIdAndUpdate = async (_id, data) => {
      savedUpdate = { ...data };
      return { _id: tId, name: 'Praveen Joshi', ...data };
    };
    payoutService.recalculatePendingForTeacher = async () => {
      recalcCalls++;
      return { updatedCount: 3 };
    };

    const res = createMockRes();
    await teacherController.updateTeacher(
      {
        params: { id: tId.toString() },
        body: { payoutType: 'CLASS_RATE', hourlyOrClassRate: 0 },
      },
      res,
      (err) => {
        throw err;
      }
    );

    assert.equal(res.statusCode, 200);
    assert.equal(savedUpdate.payoutType, 'CLASS_RATE');
    assert.equal(savedUpdate.hourlyOrClassRate, 0);
    assert.equal(savedUpdate.commissionPercentage, 0);
    assert.equal(recalcCalls, 1);
    assert.equal(res.body.data.recalculatedPendingCount, 3);

    // Also test recalculatePending({ ledgerId, date: 'different-day' }) ignores date restriction & rebalances siblings
    const ledgerDocs = [
      {
        _id: l1Id,
        teacherId: tId.toString(),
        studentId: sId.toString(),
        groupId: gId.toString(),
        attendanceId: a1.toString(),
        payoutModel: 'COMMISSION',
        classDate: new Date('2026-11-30T00:00:00.000Z'),
        attendanceStatus: 'PRESENT',
        status: 'PENDING',
        createdAt: new Date('2026-11-30T10:00:00.000Z'),
      },
      {
        _id: l2Id,
        teacherId: tId.toString(),
        studentId: sId.toString(),
        groupId: gId.toString(),
        attendanceId: a2.toString(),
        payoutModel: 'COMMISSION',
        classDate: new Date('2026-11-30T00:00:00.000Z'),
        attendanceStatus: 'ABSENT',
        status: 'PENDING',
        createdAt: new Date('2026-11-30T10:00:01.000Z'),
      },
    ];

    let firstQuerySeen = null;
    TeacherLedger.find = (q) => {
      if (!firstQuerySeen) firstQuerySeen = q;
      if (q._id) {
        const hit = ledgerDocs.find((d) => d._id.toString() === q._id.toString());
        return leanQuery(hit ? [{ ...hit }] : []);
      }
      if (q.payoutModel === 'CLASS_RATE') {
        return leanQuery(ledgerDocs.filter((d) => d.payoutModel === 'CLASS_RATE').map((d) => ({ ...d })));
      }
      return leanQuery(ledgerDocs.map((d) => ({ ...d })));
    };
    TeacherLedger.findOneAndUpdate = async (q, update) => {
      const target = ledgerDocs.find((d) => d.attendanceId === q.attendanceId);
      if (target) Object.assign(target, update.$set);
      return { ...target };
    };
    TeacherLedger.updateOne = async ({ _id }, { $set }) => {
      const target = ledgerDocs.find((d) => d._id.toString() === _id.toString());
      if (target) Object.assign(target, $set);
      return { modifiedCount: 1 };
    };
    Attendance.findById = (id) => {
      const row = ledgerDocs.find((d) => d.attendanceId === id?.toString());
      return leanQuery(row ? { _id: id, status: row.attendanceStatus } : null);
    };
    Student.findById = () => leanQuery({ _id: sId, name: 'Kapil', fee: 700, frequencyRate: 12 });
    Teacher.findById = () => leanQuery({ _id: tId, name: 'Praveen Joshi', payoutType: 'CLASS_RATE', hourlyOrClassRate: 500 });
    User.findById = () => leanQuery(null);

    const recalcRes = createMockRes();
    await payoutController.recalculatePending(
      { body: { ledgerId: l1Id.toString(), date: '2026-11-29' } },
      recalcRes
    );

    assert.equal(recalcRes.statusCode, 200);
    assert.equal(firstQuerySeen.classDate, undefined);
    assert.equal(recalcRes.body.data.updatedCount, 2);
    assert.deepEqual(ledgerDocs.map((d) => d.calculatedAmount), [250, 250]);
  } finally {
    Teacher.findByIdAndUpdate = origTeachUpdate;
    payoutService.recalculatePendingForTeacher = origRecalcTeacher;
    TeacherLedger.find = origLedgerFind;
    TeacherLedger.findOneAndUpdate = origLedgerUpsert;
    TeacherLedger.updateOne = origLedgerUpdateOne;
    Attendance.findById = origAttFindById;
    Student.findById = origStuFindById;
    Teacher.findById = origTeachFindById;
    User.findById = origUserFindById;
  }
});

test('8. payoutService.syncStalePendingEntries auto-heals stale PENDING COMMISSION & CLASS_RATE rows while keeping VALIDATED locked', async () => {
  const tCommId = new mongoose.Types.ObjectId();
  const tFixedId = new mongoose.Types.ObjectId();
  const g1Id = new mongoose.Types.ObjectId();
  const g2Id = new mongoose.Types.ObjectId();
  const s1Id = new mongoose.Types.ObjectId();
  const s2Id = new mongoose.Types.ObjectId();
  const a1 = new mongoose.Types.ObjectId();
  const a2 = new mongoose.Types.ObjectId();
  const a3 = new mongoose.Types.ObjectId();

  const origLedgerFind = TeacherLedger.find;
  const origLedgerUpsert = TeacherLedger.findOneAndUpdate;
  const origLedgerUpdateOne = TeacherLedger.updateOne;
  const origTeachFind = Teacher.find;
  const origTeachFindById = Teacher.findById;
  const origStuFind = Student.find;
  const origStuFindById = Student.findById;
  const origUserFind = User.find;
  const origUserFindById = User.findById;
  const origAttFindById = Attendance.findById;

  const store = [
    {
      _id: new mongoose.Types.ObjectId(),
      teacherId: tCommId.toString(),
      studentId: s1Id.toString(),
      groupId: g1Id.toString(),
      attendanceId: a1.toString(),
      studentFee: 700,
      totalPackageClasses: 8,
      payoutModel: 'COMMISSION',
      commissionPercent: 50,
      calculatedAmount: 44,
      calculationFormula: '(₹700 ÷ 8) × 50% = ₹44 [Absent - Billable]',
      attendanceStatus: 'ABSENT',
      classDate: new Date('2026-11-30T00:00:00.000Z'),
      status: 'PENDING',
    },
    {
      _id: new mongoose.Types.ObjectId(),
      teacherId: tFixedId.toString(),
      studentId: s2Id.toString(),
      groupId: g2Id.toString(),
      attendanceId: a2.toString(),
      studentFee: 700,
      totalPackageClasses: 8,
      payoutModel: 'COMMISSION',
      commissionPercent: 50,
      calculatedAmount: 44,
      calculationFormula: '(₹700 ÷ 8) × 50% = ₹44 [Present]',
      attendanceStatus: 'PRESENT',
      classDate: new Date('2026-11-30T00:00:00.000Z'),
      status: 'PENDING',
    },
    {
      _id: new mongoose.Types.ObjectId(),
      teacherId: tCommId.toString(),
      studentId: s1Id.toString(),
      groupId: g1Id.toString(),
      attendanceId: a3.toString(),
      studentFee: 700,
      totalPackageClasses: 8,
      payoutModel: 'COMMISSION',
      commissionPercent: 50,
      calculatedAmount: 44,
      calculationFormula: '(₹700 ÷ 8) × 50% = ₹44 [Present]',
      attendanceStatus: 'PRESENT',
      classDate: new Date('2026-11-30T00:00:00.000Z'),
      status: 'VALIDATED',
    },
  ];

  const teacherDocs = [
    { _id: tCommId, name: 'T1', payoutType: 'COMMISSION', commissionPercentage: 50 },
    { _id: tFixedId, name: 'Praveen Joshi', payoutType: 'CLASS_RATE', hourlyOrClassRate: 500 },
  ];
  const studentDocs = [
    { _id: s1Id, name: 'Kapil', fee: 700, frequencyRate: 12, packageClasses: 12 },
    { _id: s2Id, name: 'Management Team -SSA', fee: 800, frequencyRate: 8, packageClasses: 8 },
  ];

  try {
    Teacher.find = () => leanQuery(teacherDocs);
    Teacher.findById = (id) => leanQuery(teacherDocs.find((t) => t._id.toString() === id?.toString()) || null);
    Student.find = () => leanQuery(studentDocs);
    Student.findById = (id) => leanQuery(studentDocs.find((s) => s._id.toString() === id?.toString()) || null);
    User.find = () => leanQuery([]);
    User.findById = () => leanQuery(null);
    Attendance.findById = (id) => {
      const row = store.find((r) => r.attendanceId === id?.toString());
      return leanQuery(row ? { _id: id, status: row.attendanceStatus } : null);
    };
    TeacherLedger.find = (q = {}) => {
      const filtered = store.filter((r) => {
        if (typeof q.status === 'string' && r.status !== q.status) return false;
        if (q.status?.$in && !q.status.$in.includes(r.status)) return false;
        if (q.payoutModel && r.payoutModel !== q.payoutModel) return false;
        if (q.teacherId) {
          const allowed = q.teacherId.$in ? q.teacherId.$in.map(String) : [String(q.teacherId)];
          if (!allowed.includes(String(r.teacherId))) return false;
        }
        return true;
      });
      return leanQuery(filtered.map((r) => ({ ...r })));
    };
    TeacherLedger.findOneAndUpdate = async (q, update) => {
      const row = store.find((r) => r.attendanceId === q.attendanceId);
      if (row) Object.assign(row, update.$set);
      return { ...row };
    };
    TeacherLedger.updateOne = async ({ _id }, { $set }) => {
      const row = store.find((r) => r._id.toString() === _id.toString());
      if (row) Object.assign(row, $set);
      return { modifiedCount: 1 };
    };

    const syncRes = await payoutService.syncStalePendingEntries({});
    assert.equal(syncRes.updatedCount, 2);
    // PENDING Commission row updated to ÷ 12 = ₹29
    assert.equal(store[0].totalPackageClasses, 12);
    assert.equal(store[0].calculatedAmount, 29);
    assert.equal(store[0].attendanceStatus, 'ABSENT');
    assert.equal(store[0].calculationFormula, '(₹700 ÷ 12) × 50% = ₹29');
    // PENDING row for Fixed Class teacher converted cleanly to CLASS_RATE ₹500
    assert.equal(store[1].payoutModel, 'CLASS_RATE');
    assert.equal(store[1].calculatedAmount, 500);
    assert.equal(store[1].calculationFormula, '₹500 Fixed Rate / Class');
    // VALIDATED row remains locked at ₹44 / ÷ 8
    assert.equal(store[2].status, 'VALIDATED');
    assert.equal(store[2].totalPackageClasses, 8);
    assert.equal(store[2].calculatedAmount, 44);
  } finally {
    TeacherLedger.find = origLedgerFind;
    TeacherLedger.findOneAndUpdate = origLedgerUpsert;
    TeacherLedger.updateOne = origLedgerUpdateOne;
    Teacher.find = origTeachFind;
    Teacher.findById = origTeachFindById;
    Student.find = origStuFind;
    Student.findById = origStuFindById;
    User.find = origUserFind;
    User.findById = origUserFindById;
    Attendance.findById = origAttFindById;
  }
});

