const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const AuditLog = require('../src/models/AuditLog');
const Student = require('../src/models/Student');
const User = require('../src/models/User');
const Teacher = require('../src/models/Teacher');
const Admin = require('../src/models/Admin');
const Group = require('../src/models/Group');
const Attendance = require('../src/models/Attendance');
const Credit = require('../src/models/Credit');
const RenewalTask = require('../src/models/RenewalTask');
const TeacherLedger = require('../src/models/TeacherLedger');
const payoutService = require('../src/services/payout.service');
const payoutController = require('../src/controllers/payout.controller');
const attendanceController = require('../src/controllers/attendance.controller');
const adminController = require('../src/controllers/admin.controller');

function createMockRes() {
  const res = {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.payload = body;
      return this;
    },
  };
  return res;
}

function stubMethod(target, methodName, impl) {
  const original = target[methodName];
  target[methodName] = impl;
  return () => {
    target[methodName] = original;
  };
}

function chainableQuery(result) {
  const q = {
    select() { return q; },
    sort() { return q; },
    skip() { return q; },
    limit() { return q; },
    lean() { return Promise.resolve(result); },
    then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
  };
  return q;
}

test('Phase 17: AuditLog & Attendance Negative-Fee Guards', async (t) => {
  await t.test('AuditLog accepts string batch entityId and non-ObjectId actorId', async () => {
    const logWithBatch = new AuditLog({
      actorId: 'dev_admin_id',
      actorName: 'Academy Admin',
      actorRole: 'ADMIN',
      action: 'PAYOUT_BATCH_PROCESSED',
      entity: 'TeacherLedger',
      entityId: 'PAYOUT-20261207-XPUY',
    });
    await logWithBatch.validate();

    const objId = new mongoose.Types.ObjectId();
    const logWithObjectId = new AuditLog({
      actorId: objId,
      action: 'PAYOUT_MANUALLY_REVERSED',
      entity: 'TeacherLedger',
      entityId: new mongoose.Types.ObjectId(),
    });
    await logWithObjectId.validate();
  });

  await t.test('payoutController resolves req.user.userId and logs PAYOUT-20261207-XPUY without error', async () => {
    const restorers = [];
    t.after(() => restorers.reverse().forEach((fn) => fn()));

    const adminObjId = new mongoose.Types.ObjectId().toString();
    const capturedLogs = [];

    restorers.push(
      stubMethod(payoutService, 'validatePayouts', async () => ({ modifiedCount: 2 })),
      stubMethod(payoutService, 'markBatchProcessed', async () => ({
        batchId: 'PAYOUT-20261207-XPUY',
        modifiedCount: 2,
        totalAmount: 150,
      })),
      stubMethod(AuditLog, 'create', async (doc) => {
        const model = new AuditLog(doc);
        await model.validate();
        capturedLogs.push(doc);
        return model;
      })
    );

    const validateRes = createMockRes();
    await payoutController.validatePayouts(
      {
        user: { userId: adminObjId, name: 'Super Admin', role: 'ADMIN' },
        body: { ledgerIds: [new mongoose.Types.ObjectId().toString()] },
        ip: '127.0.0.1',
        get: () => 'test-agent',
      },
      validateRes
    );
    assert.equal(validateRes.statusCode, 200);

    const batchRes = createMockRes();
    await payoutController.processBatchPayout(
      {
        user: { userId: 'dev_admin_id', name: 'Academy Admin', role: 'ADMIN' },
        body: { ledgerIds: [new mongoose.Types.ObjectId().toString()] },
        ip: '127.0.0.1',
        get: () => 'test-agent',
      },
      batchRes
    );
    assert.equal(batchRes.statusCode, 200);

    assert.equal(capturedLogs.length, 2);
    assert.equal(String(capturedLogs[0].actorId), adminObjId);
    assert.equal(capturedLogs[1].actorId, 'dev_admin_id');
    assert.equal(capturedLogs[1].entityId, 'PAYOUT-20261207-XPUY');
  });

  await t.test('adminController.getAuditLogs safely hydrates mixed ObjectId and string actors', async () => {
    const restorers = [];
    t.after(() => restorers.reverse().forEach((fn) => fn()));

    const adminId = new mongoose.Types.ObjectId();
    const rawLogs = [
      {
        _id: new mongoose.Types.ObjectId(),
        actorId: adminId,
        action: 'PAYOUTS_VALIDATED',
        entity: 'TeacherLedger',
        entityId: 'BATCH_VALIDATE',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        actorId: 'dev_admin_id',
        actorName: 'Academy Admin',
        actorRole: 'ADMIN',
        action: 'PAYOUT_BATCH_PROCESSED',
        entity: 'TeacherLedger',
        entityId: 'PAYOUT-20261207-XPUY',
      },
    ];

    restorers.push(
      stubMethod(AuditLog, 'find', () => chainableQuery(rawLogs)),
      stubMethod(User, 'find', () => chainableQuery([])),
      stubMethod(Teacher, 'find', () => chainableQuery([])),
      stubMethod(Admin, 'find', () => chainableQuery([{ _id: adminId, name: 'Principal Admin', email: 'admin@academy.in', role: 'ADMIN' }]))
    );

    const res = createMockRes();
    await adminController.getAuditLogs({ query: {} }, res, (err) => { throw err; });

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.data.logs.length, 2);
    assert.equal(res.payload.data.logs[0].actorId.name, 'Principal Admin');
    assert.equal(res.payload.data.logs[1].actorId.name, 'Academy Admin');
    assert.equal(res.payload.data.logs[1].entityId, 'PAYOUT-20261207-XPUY');
  });

  await t.test('Hydrated Student with legacy fee=-30 passes validateModifiedOnly when updating credits during attendance mark', async () => {
    const restorers = [];
    t.after(() => restorers.reverse().forEach((fn) => fn()));

    const teacherId = new mongoose.Types.ObjectId().toString();
    const groupId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId();

    const legacyStudent = Student.hydrate({
      _id: studentId,
      name: 'Legacy Negative Fee Student',
      phoneNumber: '9876543210',
      fee: -30,
      frequencyRate: 8,
      packageClasses: 8,
      enrolledCreditBalance: 4,
    });

    // Full validateSync SHOULD fail on legacy fee: -30, confirming reproduction
    const fullErr = legacyStudent.validateSync();
    assert.ok(fullErr && fullErr.errors.fee);

    let capturedSaveOptions = null;
    legacyStudent.save = async function (opts) {
      capturedSaveOptions = opts;
      // Run real Mongoose modified-only validation!
      await this.validate({ validateModifiedOnly: Boolean(opts && opts.validateModifiedOnly) });
      return this;
    };

    restorers.push(
      stubMethod(Group, 'findById', async () => ({
        _id: groupId,
        teacherId,
        studentIds: [studentId],
        schedule: { timezone: 'Asia/Kolkata', startTime: '12:00 AM' },
      })),
      stubMethod(Attendance, 'findOne', async () => null),
      stubMethod(Attendance.prototype, 'save', async function () { return this; }),
      stubMethod(Student, 'findById', async () => legacyStudent),
      stubMethod(Credit, 'create', async (doc) => doc),
      stubMethod(RenewalTask, 'findOne', async () => ({ _id: 'rt_1' })),
      stubMethod(payoutService, 'recordTeacherEarning', async () => ({ status: 'PENDING' })),
      stubMethod(AuditLog, 'create', async (doc) => doc)
    );

    const res = createMockRes();
    await attendanceController.markAttendance(
      {
        user: { userId: teacherId, role: 'TEACHER' },
        body: {
          groupId,
          classDate: new Date().toISOString().split('T')[0],
          records: [{ studentId: studentId.toString(), status: 'PRESENT' }],
        },
        ip: '127.0.0.1',
        get: () => 'test',
      },
      res,
      (err) => { throw err; }
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(capturedSaveOptions, { validateModifiedOnly: true });
    assert.equal(legacyStudent.enrolledCreditBalance, 3);
  });
});
