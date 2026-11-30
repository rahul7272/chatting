const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { execFileSync } = require('child_process');
const mongoose = require('mongoose');

const BACKEND_ROOT = path.resolve(__dirname, '..');

const createMockRes = () => {
  const res = {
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
  };
  return res;
};

test('1. env.js rejects insecure or missing JWT secrets in production', () => {
  assert.throws(() => {
    execFileSync(
      process.execPath,
      ['-e', "require('./src/config/env')"],
      {
        cwd: BACKEND_ROOT,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          JWT_SECRET: 'fallback_secret_key_123',
          JWT_REFRESH_SECRET: 'super_secret_jwt_refresh_key_change_in_production_abcdef!',
        },
        stdio: 'pipe',
      }
    );
  });

  const out = execFileSync(
    process.execPath,
    [
      '-e',
      "const e = require('./src/config/env'); console.log(JSON.stringify({ allowDevAdminBypass: e.auth.allowDevAdminBypass, allowDevTestOtp: e.auth.allowDevTestOtp, requireGoogleIdToken: e.auth.requireGoogleIdToken }));",
    ],
    {
      cwd: BACKEND_ROOT,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        JWT_SECRET: 'prod_strong_access_secret_key_987654321!',
        JWT_REFRESH_SECRET: 'prod_strong_refresh_secret_key_123456789!',
        ALLOW_DEV_ADMIN_BYPASS: 'true',
        ALLOW_DEV_TEST_OTP: 'true',
        DEV_TEST_OTP: '123456',
      },
      encoding: 'utf8',
    }
  ).trim();

  const parsed = JSON.parse(out);
  assert.equal(parsed.allowDevAdminBypass, false);
  assert.equal(parsed.allowDevTestOtp, false);
  assert.equal(parsed.requireGoogleIdToken, true);
});

test('2. auth.middleware blocks x-admin-dev in production and rejects invalid Bearer tokens in dev', async () => {
  const env = require('../src/config/env');
  const { authenticate } = require('../src/middleware/auth.middleware');

  // Invalid Bearer token in dev must return 401 (never fall back to dev_admin_id)
  const reqBadToken = {
    headers: { authorization: 'Bearer invalid.jwt.token' },
    ip: '127.0.0.1',
  };
  const resBadToken = createMockRes();
  let nextCalled = false;
  await authenticate(reqBadToken, resBadToken, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(resBadToken.statusCode, 401);

  // Missing token + x-admin-dev from non-loopback in dev must return 401
  const prevFlag = process.env.ALLOW_DEV_ADMIN_BYPASS;
  delete process.env.ALLOW_DEV_ADMIN_BYPASS;
  const reqRemoteBypass = {
    headers: { 'x-admin-dev': 'true' },
    ip: '203.0.113.10',
    socket: { remoteAddress: '203.0.113.10' },
  };
  const resRemoteBypass = createMockRes();
  await authenticate(reqRemoteBypass, resRemoteBypass, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(resRemoteBypass.statusCode, 401);

  // Loopback local Admin panel dev bridge still works when nodeEnv !== production
  const origIsProd = env.isProduction;
  const origBypass = env.auth.allowDevAdminBypass;
  env.isProduction = false;
  env.auth.allowDevAdminBypass = true;
  const reqLocalAdmin = {
    headers: { 'x-admin-dev': 'true' },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  };
  const resLocalAdmin = createMockRes();
  let adminNext = false;
  await authenticate(reqLocalAdmin, resLocalAdmin, () => {
    adminNext = true;
  });
  assert.equal(adminNext, true);
  assert.equal(reqLocalAdmin.user.role, 'ADMIN');
  assert.equal(reqLocalAdmin.user.isDevAdmin, true);

  // Production setting rejects x-admin-dev even from loopback
  env.isProduction = true;
  env.auth.allowDevAdminBypass = false;
  const reqProdBypass = {
    headers: { 'x-admin-dev': 'true' },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  };
  const resProdBypass = createMockRes();
  let prodNext = false;
  await authenticate(reqProdBypass, resProdBypass, () => {
    prodNext = true;
  });
  assert.equal(prodNext, false);
  assert.equal(resProdBypass.statusCode, 401);

  env.isProduction = origIsProd;
  env.auth.allowDevAdminBypass = origBypass;
  if (prevFlag !== undefined) process.env.ALLOW_DEV_ADMIN_BYPASS = prevFlag;
});

test('3. userLocator phone normalization, anchored regex, and active status checks', () => {
  const {
    normalizeCanonicalPhone,
    phonesMatch,
    buildPhoneQuery,
    isAccountActive,
  } = require('../src/utils/userLocator');

  assert.equal(normalizeCanonicalPhone('+91 98290 12345'), '9829012345');
  assert.equal(normalizeCanonicalPhone('098290-12345'), '9829012345');
  assert.equal(phonesMatch('+91 98290 12345', '9829012345'), true);
  assert.equal(phonesMatch('9829012345', '9999999999'), false);

  const q = buildPhoneQuery('+919829012345', false);
  const regexCond = q.$or.find((c) => c.phoneNumber instanceof RegExp);
  assert.ok(regexCond);
  assert.equal(regexCond.phoneNumber.test('+91 98290 12345'), true);
  assert.equal(regexCond.phoneNumber.test('198290123459'), false);

  assert.equal(isAccountActive({ status: 'Active', isActive: true }).active, true);
  assert.equal(isAccountActive({ status: 'Left', isActive: true }).active, false);
  assert.equal(isAccountActive({ status: 'Inactive', isActive: true }).active, false);
  assert.equal(isAccountActive({ status: 'Active', isActive: false }).active, false);
});

test('4. otp.service hashes OTP, enforces cooldown & attempt limits, and disables 123456 by default', async () => {
  const env = require('../src/config/env');
  const OtpSession = require('../src/models/OtpSession');
  const otpService = require('../src/services/otp.service');
  const firebaseCfg = require('../src/config/firebase');

  const origAllowDevOtp = env.auth.allowDevTestOtp;
  const origDevOtp = env.auth.devTestOtp;
  const origFindOne = OtpSession.findOne;
  const origFindOneAndUpdate = OtpSession.findOneAndUpdate;
  const origDeleteOne = OtpSession.deleteOne;

  let storedSession = null;
  const origConsoleInfo = console.info;
  let capturedOtp = null;

  const logger = require('../src/utils/logger');
  const origLoggerInfo = logger.info;
  logger.info = (msg, ...args) => {
    const match = String(msg).match(/OTP=(\d{6})/);
    if (match) capturedOtp = match[1];
    return origLoggerInfo.call(logger, msg, ...args);
  };

  OtpSession.findOne = () => ({
    then(resolve, reject) {
      return Promise.resolve(storedSession).then(resolve, reject);
    },
    async lean() {
      return storedSession;
    },
  });
  OtpSession.findOneAndUpdate = async (_query, update) => {
    const data = {
      _id: 'otp_1',
      normalizedPhone: '9829012345',
      role: 'STUDENT',
      ...update.$set,
      async save() {
        storedSession = this;
        return this;
      },
    };
    storedSession = data;
    return data;
  };
  OtpSession.deleteOne = async () => {
    storedSession = null;
    return { deletedCount: 1 };
  };

  try {
    env.auth.allowDevTestOtp = false;
    env.auth.devTestOtp = '';

    // 1. Fixed '123456' must fail when no matching session exists
    await assert.rejects(
      () => otpService.verifyOtpChallenge({ phoneNumber: '+91 98290 12345', role: 'STUDENT', otp: '123456' }),
      (err) => err.statusCode === 401
    );

    // 2. Dispatch stores non-plaintext hash & generates real 6-digit OTP
    const dispatched = await otpService.createAndDispatchOtp({
      phoneNumber: '+91 98290 12345',
      role: 'STUDENT',
    });
    assert.equal(dispatched.normalizedPhone, '9829012345');
    assert.ok(storedSession);
    assert.equal(storedSession.otpHash.length, 64);
    assert.match(capturedOtp, /^\d{6}$/);

    // 3. Immediate resend hits cooldown 429
    await assert.rejects(
      () => otpService.createAndDispatchOtp({ phoneNumber: '+91 98290 12345', role: 'STUDENT' }),
      (err) => err.statusCode === 429
    );

    // 4. Valid OTP succeeds once and consumes session (single-use)
    const verified = await otpService.verifyOtpChallenge({
      phoneNumber: '+91 98290 12345',
      role: 'STUDENT',
      otp: capturedOtp,
    });
    assert.equal(verified.verified, true);
    assert.equal(storedSession, null);

    // Reusing the same OTP must be rejected
    await assert.rejects(
      () => otpService.verifyOtpChallenge({ phoneNumber: '+919829012345', role: 'STUDENT', otp: capturedOtp }),
      (err) => err.statusCode === 401
    );

    // 5. Re-create session and verify 5 failed attempts lock out cleanly
    await otpService.createAndDispatchOtp({ phoneNumber: '+91 98290 12345', role: 'STUDENT' });
    const wrongOtp = capturedOtp === '000000' ? '000001' : '000000';
    for (let i = 0; i < env.auth.otpMaxAttempts - 1; i++) {
      await assert.rejects(
        () => otpService.verifyOtpChallenge({ phoneNumber: '+919829012345', role: 'STUDENT', otp: wrongOtp }),
        (err) => err.statusCode === 401
      );
    }
    await assert.rejects(
      () => otpService.verifyOtpChallenge({ phoneNumber: '+919829012345', role: 'STUDENT', otp: wrongOtp }),
      (err) => err.statusCode === 429
    );
    assert.equal(storedSession, null);
  } finally {
    logger.info = origLoggerInfo;
    console.info = origConsoleInfo;
    env.auth.allowDevTestOtp = origAllowDevOtp;
    env.auth.devTestOtp = origDevOtp;
    OtpSession.findOne = origFindOne;
    OtpSession.findOneAndUpdate = origFindOneAndUpdate;
    OtpSession.deleteOne = origDeleteOne;
    void firebaseCfg;
  }
});

test('5. auth.controller enforces Teacher registration & blocks Left/Inactive Students across OTP, Google & Refresh', async () => {
  const Student = require('../src/models/Student');
  const Teacher = require('../src/models/Teacher');
  const Admin = require('../src/models/Admin');
  const User = require('../src/models/User');
  const otpService = require('../src/services/otp.service');
  const jwtHelper = require('../src/utils/jwtHelper');
  const fcmService = require('../src/services/fcm.service');
  const authController = require('../src/controllers/auth.controller');
  const env = require('../src/config/env');

  const stubs = {
    TeacherFindOne: Teacher.findOne,
    StudentFindOne: Student.findOne,
    StudentFindById: Student.findById,
    StudentCreate: Student.create,
    TeacherFindById: Teacher.findById,
    AdminFindOne: Admin.findOne,
    AdminFindById: Admin.findById,
    UserFindOne: User.findOne,
    UserFindById: User.findById,
    verifyChallenge: otpService.verifyOtpChallenge,
    unregisterToken: fcmService.unregisterToken,
  };

  try {
    Teacher.findOne = async () => null;
    Student.findOne = async () => ({
      _id: new mongoose.Types.ObjectId(),
      name: 'Former Student',
      phoneNumber: '+919800011122',
      email: 'left@student.com',
      role: 'STUDENT',
      status: 'Left',
      isActive: false,
      save: async () => {},
    });
    Admin.findOne = async () => null;
    otpService.verifyOtpChallenge = async () => ({ verified: true, method: 'mock_verified' });

    // A. Unregistered Teacher blocked on requestOtp & verifyOtp
    const resReqTeacher = createMockRes();
    await authController.requestOtp(
      { body: { phoneNumber: '+919829012345', role: 'TEACHER' } },
      resReqTeacher,
      (e) => { throw e; }
    );
    assert.equal(resReqTeacher.statusCode, 404);

    const resVerTeacher = createMockRes();
    await authController.verifyOtp(
      { body: { phoneNumber: '+919829012345', otp: '111222', role: 'TEACHER' } },
      resVerTeacher,
      (e) => { throw e; }
    );
    assert.equal(resVerTeacher.statusCode, 403);

    // B. Left Student blocked on OTP login
    const resLeftOtp = createMockRes();
    await authController.verifyOtp(
      { body: { phoneNumber: '+919800011122', otp: '111222', role: 'STUDENT' } },
      resLeftOtp,
      (e) => { throw e; }
    );
    assert.equal(resLeftOtp.statusCode, 403);

    // C. Left Student blocked on Google Sign-In
    const origReqGoogle = env.auth.requireGoogleIdToken;
    env.auth.requireGoogleIdToken = false;
    const resLeftGoogle = createMockRes();
    await authController.googleAuth(
      { body: { email: 'left@student.com', name: 'Former', role: 'STUDENT' } },
      resLeftGoogle,
      (e) => { throw e; }
    );
    assert.equal(resLeftGoogle.statusCode, 403);

    // D. Forged Google idToken is ALWAYS rejected even in non-production
    const resBadGoogleToken = createMockRes();
    await authController.googleAuth(
      { body: { idToken: 'forged.firebase.token', email: 'victim@student.com', role: 'STUDENT' } },
      resBadGoogleToken,
      (e) => { throw e; }
    );
    assert.equal(resBadGoogleToken.statusCode, 401);
    env.auth.requireGoogleIdToken = origReqGoogle;

    // E. Unregistered Student creates clean record without hardcoded 'Harmonium' / 'Student 1234'
    let createdStudent = null;
    Student.findOne = async () => null;
    Student.create = async (doc) => {
      createdStudent = { _id: new mongoose.Types.ObjectId(), ...doc, save: async () => {} };
      return createdStudent;
    };
    const resNewStudent = createMockRes();
    await authController.verifyOtp(
      { body: { phoneNumber: '+919988776655', otp: '654321', role: 'STUDENT' } },
      resNewStudent,
      (e) => { throw e; }
    );
    assert.equal(resNewStudent.statusCode, 200);
    assert.equal(resNewStudent.body.data.requiresProfileCompletion, true);
    assert.deepEqual(createdStudent.instruments, []);
    assert.notEqual(createdStudent.name, 'Student 6655');

    // F. Refresh token blocks Left user
    const leftId = new mongoose.Types.ObjectId();
    Student.findById = async () => ({
      _id: leftId,
      role: 'STUDENT',
      status: 'Left',
      isActive: false,
    });
    Teacher.findById = async () => null;
    Admin.findById = async () => null;
    User.findById = async () => null;
    const refreshTok = jwtHelper.generateRefreshToken({ userId: leftId.toString(), role: 'STUDENT' });
    const resRefreshLeft = createMockRes();
    await authController.refreshToken(
      { body: { refreshToken: refreshTok } },
      resRefreshLeft,
      (e) => { throw e; }
    );
    assert.equal(resRefreshLeft.statusCode, 403);

    // G. Logout unregisters FCM token cleanly
    let unregistered = null;
    fcmService.unregisterToken = async (uid, tok) => {
      unregistered = { uid, tok };
    };
    const resLogout = createMockRes();
    await authController.logout(
      { user: { userId: 'abc123' }, body: { fcmToken: 'fcm_tok_xyz_123456' } },
      resLogout,
      (e) => { throw e; }
    );
    assert.equal(resLogout.statusCode, 200);
    assert.deepEqual(unregistered, { uid: 'abc123', tok: 'fcm_tok_xyz_123456' });
  } finally {
    Teacher.findOne = stubs.TeacherFindOne;
    Student.findOne = stubs.StudentFindOne;
    Student.findById = stubs.StudentFindById;
    Student.create = stubs.StudentCreate;
    Teacher.findById = stubs.TeacherFindById;
    Admin.findOne = stubs.AdminFindOne;
    Admin.findById = stubs.AdminFindById;
    User.findOne = stubs.UserFindOne;
    User.findById = stubs.UserFindById;
    otpService.verifyOtpChallenge = stubs.verifyChallenge;
    fcmService.unregisterToken = stubs.unregisterToken;
  }
});

test('6. user.controller getMyProfile never leaks User.findOne() fallback & chat.controller requires authenticated userId', async () => {
  const userController = require('../src/controllers/user.controller');
  const chatController = require('../src/controllers/chat.controller');
  const notificationController = require('../src/controllers/notification.controller');
  const Student = require('../src/models/Student');
  const Teacher = require('../src/models/Teacher');
  const Admin = require('../src/models/Admin');
  const User = require('../src/models/User');

  const orig = {
    StudentFindById: Student.findById,
    TeacherFindById: Teacher.findById,
    AdminFindById: Admin.findById,
    UserFindById: User.findById,
    UserFindOne: User.findOne,
  };

  let userFindOneCalled = false;
  Student.findById = async () => null;
  Teacher.findById = async () => null;
  Admin.findById = async () => null;
  User.findById = async () => null;
  User.findOne = async () => {
    userFindOneCalled = true;
    return { _id: 'leaked', name: 'Other Person' };
  };

  try {
    const missingId = new mongoose.Types.ObjectId().toString();
    const resMe = createMockRes();
    await userController.getMyProfile({ user: { userId: missingId, role: 'STUDENT' } }, resMe, (e) => {
      throw e;
    });
    assert.equal(userFindOneCalled, false);
    assert.equal(resMe.statusCode, 404);

    // Unauthenticated chat/notification actions return 401 instead of saving dev_student_id/dev_user
    const resVote = createMockRes();
    await chatController.votePoll({ params: { messageId: 'm1' }, body: { optionIndex: 0 } }, resVote, (e) => {
      throw e;
    });
    assert.equal(resVote.statusCode, 401);

    const resRead = createMockRes();
    await chatController.markMessageAsRead({ params: { messageId: 'm1' }, body: {} }, resRead, (e) => {
      throw e;
    });
    assert.equal(resRead.statusCode, 401);

    const resReact = createMockRes();
    await chatController.reactToMessage({ params: { messageId: 'm1' }, body: { emoji: '👍' } }, resReact, (e) => {
      throw e;
    });
    assert.equal(resReact.statusCode, 401);

    const resNotif = createMockRes();
    await notificationController.markAsRead({ params: { id: 'n1' }, body: {} }, resNotif, (e) => {
      throw e;
    });
    assert.equal(resNotif.statusCode, 401);
  } finally {
    Student.findById = orig.StudentFindById;
    Teacher.findById = orig.TeacherFindById;
    Admin.findById = orig.AdminFindById;
    User.findById = orig.UserFindById;
    User.findOne = orig.UserFindOne;
  }
});

test('7. Teacher self-registration dispatches TEACHER_REGISTER OTP, creates PENDING inactive teacher, and prevents premature login', async () => {
  const Teacher = require('../src/models/Teacher');
  const otpService = require('../src/services/otp.service');
  const authController = require('../src/controllers/auth.controller');
  const teacherController = require('../src/controllers/teacher.controller');

  const stubs = {
    TeacherFindOne: Teacher.findOne,
    TeacherCreate: Teacher.create,
    TeacherFindByIdAndUpdate: Teacher.findByIdAndUpdate,
    createOtp: otpService.createAndDispatchOtp,
    verifyOtp: otpService.verifyOtpChallenge,
  };

  let createdTeacherDoc = null;
  let requestedRole = null;
  let verifiedRole = null;
  let adminUpdatedFields = null;

  try {
    Teacher.findOne = async () => createdTeacherDoc;
    Teacher.create = async (doc) => {
      createdTeacherDoc = {
        _id: new mongoose.Types.ObjectId(),
        ...doc,
        save: async () => {},
      };
      return createdTeacherDoc;
    };
    otpService.createAndDispatchOtp = async ({ phoneNumber, role }) => {
      requestedRole = role;
      return { normalizedPhone: '9876543210', expiresInSeconds: 300, resendCooldownSeconds: 30, channel: 'dev_console' };
    };
    otpService.verifyOtpChallenge = async ({ phoneNumber, role, otp }) => {
      verifiedRole = role;
      return { verified: true, method: 'otp_session', verifiedPhone: phoneNumber };
    };
    Teacher.findByIdAndUpdate = async (_id, updateData) => {
      adminUpdatedFields = updateData;
      return { _id, ...updateData };
    };

    // 1. Dispatch OTP for teacher registration
    const resOtp = createMockRes();
    await authController.requestTeacherRegistrationOtp(
      { body: { phoneNumber: '9876543210', email: 'meera.faculty@example.com' } },
      resOtp,
      (e) => { throw e; }
    );
    assert.equal(resOtp.statusCode, 200);
    assert.equal(requestedRole, 'TEACHER_REGISTER');

    // 2. Complete teacher registration -> creates Inactive + PENDING faculty record
    const resReg = createMockRes();
    await authController.registerTeacher(
      {
        body: {
          name: 'Meera Joshi',
          phoneNumber: '9876543210',
          email: 'meera.faculty@example.com',
          otp: '123456',
          instruments: ['Classical Vocal', 'Harmonium'],
          qualification: 'M.Mus',
          experienceYears: 6,
          city: 'Jaipur',
          state: 'Rajasthan',
        },
      },
      resReg,
      (e) => { throw e; }
    );
    assert.equal(resReg.statusCode, 201);
    assert.equal(verifiedRole, 'TEACHER_REGISTER');
    assert.equal(resReg.body.data.approvalPending, true);
    assert.equal(createdTeacherDoc.status, 'Inactive');
    assert.equal(createdTeacherDoc.isActive, false);
    assert.equal(createdTeacherDoc.approvalStatus, 'PENDING');
    assert.equal(createdTeacherDoc.registrationSource, 'SELF_SIGNUP');

    // 3. Pending teacher cannot sign in until admin approves
    const resPrematureLogin = createMockRes();
    await authController.requestOtp(
      { body: { phoneNumber: '9876543210', role: 'TEACHER' } },
      resPrematureLogin,
      (e) => { throw e; }
    );
    assert.equal(resPrematureLogin.statusCode, 403);
    assert.match(resPrematureLogin.body.message, /pending academy administrator approval/i);

    // 4. Duplicate registration request returns 409 Conflict
    const resDup = createMockRes();
    await authController.requestTeacherRegistrationOtp(
      { body: { phoneNumber: '9876543210', email: 'meera.faculty@example.com' } },
      resDup,
      (e) => { throw e; }
    );
    assert.equal(resDup.statusCode, 409);

    // 5. Admin approval marks approvalStatus = APPROVED and status = Active
    const resApprove = createMockRes();
    await teacherController.updateTeacher(
      { params: { id: createdTeacherDoc._id.toString() }, body: { status: 'Active' } },
      resApprove,
      (e) => { throw e; }
    );
    assert.equal(resApprove.statusCode, 200);
    assert.equal(adminUpdatedFields.isActive, true);
    assert.equal(adminUpdatedFields.approvalStatus, 'APPROVED');
  } finally {
    Teacher.findOne = stubs.TeacherFindOne;
    Teacher.create = stubs.TeacherCreate;
    Teacher.findByIdAndUpdate = stubs.TeacherFindByIdAndUpdate;
    otpService.createAndDispatchOtp = stubs.createOtp;
    otpService.verifyOtpChallenge = stubs.verifyOtp;
  }
});
