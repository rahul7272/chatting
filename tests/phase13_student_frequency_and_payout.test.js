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
const creditController = require('../src/controllers/credit.controller');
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
    assert.equal(e1.calculationFormula, '(₹1600 ÷ 4) × 50% = ₹200 [Present]');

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
    assert.equal(e2.calculationFormula, '(₹2400 ÷ 12) × 50% = ₹100 [Absent - Billable]');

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
        body: { fee: 3200, frequencyRate: 16, recalculatePendingPayouts: true },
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

  try {
    Student.findById = async () => mockStudentDoc;
    User.findById = async () => null;
    Credit.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    RenewalTask.updateMany = async () => ({ modifiedCount: 1 });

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
  } finally {
    Student.findById = origStuFindById;
    User.findById = origUserFindById;
    Credit.create = origCreditCreate;
    RenewalTask.updateMany = origRenewalUpdate;
  }
});
