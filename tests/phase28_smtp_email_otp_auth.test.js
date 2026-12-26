const net = require('net');
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const bcrypt = require('bcryptjs');

const { encryptSecret, decryptSecret, maskSecret } = require('../src/utils/secretCrypto');
const { buildStudentManagementDataset } = require('../src/utils/studentClassification');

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

test('secretCrypto encrypts/decrypts round-trip with distinct IVs and masks previews safely', () => {
  const plain = 'my-gmail-app-password-1234';
  const a = encryptSecret(plain);
  const b = encryptSecret(plain);

  assert.ok(a.encrypted && a.iv && a.tag);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.encrypted, plain);
  assert.equal(decryptSecret(a), plain);
  assert.equal(decryptSecret({}), '');
  assert.equal(encryptSecret('').encrypted, '');

  const masked = maskSecret(plain);
  assert.ok(!masked.includes('my-gmail'));
  assert.ok(masked.endsWith('1234'));
});

test('emailOtp lifecycle enforces cooldown, attempt tracking, SMTP failure rollback, and single-use deletion', async () => {
  const otpSvcPath = require.resolve('../src/services/otp.service');
  const emailSvcPath = require.resolve('../src/services/email.service');
  const modelPath = require.resolve('../src/models/EmailOtpSession');
  const originalLoad = Module._load;

  delete require.cache[otpSvcPath];

  let storedSession = null;
  let mailShouldFail = false;
  const sentEmails = [];

  const fakeEmailOtpSession = {
    findOne(q) {
      const exec = async () => {
        if (
          storedSession &&
          storedSession.normalizedEmail === q.normalizedEmail &&
          storedSession.purpose === q.purpose &&
          storedSession.role === q.role
        ) {
          return {
            ...storedSession,
            async save() {
              storedSession = { ...this };
              return storedSession;
            },
          };
        }
        return null;
      };
      return {
        lean: exec,
        then(resolve, reject) {
          return exec().then(resolve, reject);
        },
      };
    },
    async findOneAndUpdate(filter, update) {
      storedSession = {
        _id: 'email_otp_1',
        ...filter,
        ...(update.$set || {}),
      };
      return storedSession;
    },
    async deleteOne() {
      storedSession = null;
      return { deletedCount: 1 };
    },
  };

  const fakeEmailService = {
    async sendOtpEmail(payload) {
      if (mailShouldFail) {
        const err = new Error('SMTP connection refused');
        err.statusCode = 503;
        throw err;
      }
      sentEmails.push(payload);
      return { deliveredVia: 'smtp', toEmail: payload.toEmail };
    },
  };

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === otpSvcPath) {
      if (request === '../models/EmailOtpSession') return fakeEmailOtpSession;
      if (request === './email.service') return fakeEmailService;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const otpService = require(otpSvcPath);

    // 1. SMTP failure rolls back EmailOtpSession so retry does not hit cooldown
    mailShouldFail = true;
    await assert.rejects(
      () =>
        otpService.issueAndSendEmailOtp({
          email: 'learner@example.com',
          purpose: 'EMAIL_LOGIN',
          role: 'STUDENT',
          recipientName: 'Aarav',
        }),
      /SMTP connection refused/
    );
    assert.equal(storedSession, null);

    // 2. Successful dispatch + immediate cooldown rejection
    mailShouldFail = false;
    const issued = await otpService.issueAndSendEmailOtp({
      email: 'learner@example.com',
      purpose: 'EMAIL_LOGIN',
      role: 'STUDENT',
      recipientName: 'Aarav',
    });
    assert.equal(issued.deliveredVia, 'smtp');
    assert.equal(sentEmails.length, 1);
    const otpCode = sentEmails[0].otp;
    assert.match(otpCode, /^\d{6}$/);

    await assert.rejects(
      () =>
        otpService.issueAndSendEmailOtp({
          email: 'learner@example.com',
          purpose: 'EMAIL_LOGIN',
          role: 'STUDENT',
        }),
      (err) => err.statusCode === 429
    );

    // 3. Wrong OTP increments attempts; right OTP verifies & deletes session (single-use)
    const wrongOtp = otpCode === '000000' ? '111111' : '000000';
    await assert.rejects(
      () =>
        otpService.verifyEmailOtpChallenge({
          email: 'learner@example.com',
          purpose: 'EMAIL_LOGIN',
          role: 'STUDENT',
          otp: wrongOtp,
        }),
      (err) => err.statusCode === 401
    );
    assert.equal(storedSession.attempts, 1);

    const verified = await otpService.verifyEmailOtpChallenge({
      email: 'learner@example.com',
      purpose: 'EMAIL_LOGIN',
      role: 'STUDENT',
      otp: otpCode,
    });
    assert.equal(verified.verified, true);
    assert.equal(storedSession, null);

    // Reusing consumed OTP fails
    await assert.rejects(
      () =>
        otpService.verifyEmailOtpChallenge({
          email: 'learner@example.com',
          purpose: 'EMAIL_LOGIN',
          role: 'STUDENT',
          otp: otpCode,
        }),
      (err) => err.statusCode === 401
    );
  } finally {
    Module._load = originalLoad;
    delete require.cache[otpSvcPath];
    void modelPath;
    void emailSvcPath;
  }
});

test('authController end-to-end: registration -> New Registrations classification, Phone/Email Email-OTP, Password login & Forgot Password reset', async () => {
  const authCtrlPath = require.resolve('../src/controllers/auth.controller');
  const userLocatorPath = require.resolve('../src/utils/userLocator');
  const authServicePath = require.resolve('../src/services/auth.service');
  const originalLoad = Module._load;
  delete require.cache[authCtrlPath];
  delete require.cache[userLocatorPath];
  delete require.cache[authServicePath];

  const students = [];
  const teachers = [
    {
      _id: '670000000000000000000201',
      name: 'Pt. Rajendra Sharma',
      phoneNumber: '+91 9829012345',
      normalizedPhone: '9829012345',
      email: 'rajendra.faculty@saptaswar.com',
      role: 'TEACHER',
      status: 'Active',
      isActive: true,
      emailVerified: false,
      passwordHash: null,
      passwordUpdatedAt: null,
      async save() {
        const idx = teachers.findIndex((t) => t._id === this._id);
        if (idx >= 0) {
          const preservedHash = teachers[idx].passwordHash;
          Object.assign(teachers[idx], this);
          if (!('passwordHash' in this) && preservedHash) {
            teachers[idx].passwordHash = preservedHash;
          }
        }
        return this;
      },
      toObject() {
        return { ...this };
      },
    },
  ];
  const courses = [
    { name: 'Harmonium', isActive: true },
    { name: 'Classical Vocal', isActive: true },
  ];

  const emailOtps = new Map();
  let broadcastCalls = 0;

  function matchesQuery(doc, query) {
    if (!query || Object.keys(query).length === 0) return true;
    for (const [k, v] of Object.entries(query)) {
      if (k === '$or') {
        if (!v.some((sub) => matchesQuery(doc, sub))) return false;
        continue;
      }
      const docVal = doc[k];
      if (v && typeof v === 'object' && Array.isArray(v.$in)) {
        if (!v.$in.includes(docVal)) return false;
      } else if (v instanceof RegExp) {
        if (!v.test(String(docVal || ''))) return false;
      } else if (docVal !== v) {
        return false;
      }
    }
    return true;
  }

  function makeQueryStub(collection, q) {
    let includePasswordHash = false;
    const obj = {
      select(fields) {
        if (String(fields || '').includes('+passwordHash')) {
          includePasswordHash = true;
        }
        return obj;
      },
      lean() {
        return obj;
      },
      then(resolve, reject) {
        const match = collection.find((d) => matchesQuery(d, q)) || null;
        if (!match) return Promise.resolve(null).then(resolve, reject);
        if (includePasswordHash) return Promise.resolve(match).then(resolve, reject);
        // Simulate Mongoose select:false stripping passwordHash cleanly when +passwordHash wasn't requested
        const clone = Object.assign(
          Object.create(Object.getPrototypeOf(match)),
          match
        );
        delete clone.passwordHash;
        return Promise.resolve(clone).then(resolve, reject);
      },
    };
    return obj;
  }

  const fakeStudentModel = {
    findOne(q) {
      return makeQueryStub(students, q);
    },
    async create(doc) {
      const created = {
        _id: `6700000000000000000000${students.length + 1}`,
        role: 'STUDENT',
        ...doc,
        async save() {
          const idx = students.findIndex((s) => s._id === this._id);
          if (idx >= 0) {
            const preservedHash = students[idx].passwordHash;
            Object.assign(students[idx], this);
            if (!('passwordHash' in this) && preservedHash) {
              students[idx].passwordHash = preservedHash;
            }
          }
          return this;
        },
        toObject() {
          return { ...this };
        },
      };
      students.push(created);
      return created;
    },
  };

  const fakeTeacherModel = {
    findOne(q) {
      return makeQueryStub(teachers, q);
    },
  };

  const fakeUserModel = {
    findOne() {
      return makeQueryStub([], {});
    },
    async updateOne() {
      return { acknowledged: true };
    },
  };

  const fakeCourseModel = {
    async countDocuments() {
      return courses.length;
    },
    find(filter) {
      const filtered = courses.filter((c) => matchesQuery(c, filter));
      return {
        select() {
          return this;
        },
        lean() {
          return Promise.resolve(filtered);
        },
      };
    },
  };

  const fakeOtpService = {
    async issueAndSendEmailOtp({ email, purpose, role }) {
      const code = '654321';
      emailOtps.set(`${email.toLowerCase()}:${purpose}:${role}`, code);
      return {
        normalizedEmail: email.toLowerCase(),
        expiresInSeconds: 300,
        resendCooldownSeconds: 30,
        deliveredVia: 'smtp',
      };
    },
    async verifyEmailOtpChallenge({ email, purpose, role, otp }) {
      const key = `${email.toLowerCase()}:${purpose}:${role}`;
      const expected = emailOtps.get(key);
      if (!expected || expected !== String(otp).trim()) {
        const err = new Error('Invalid verification code.');
        err.statusCode = 401;
        throw err;
      }
      emailOtps.delete(key);
      return { verified: true };
    },
  };

  Module._load = function (request, parent, isMain) {
    if (
      parent &&
      (parent.filename === authCtrlPath || parent.filename === userLocatorPath)
    ) {
      if (request === '../models/Student') return fakeStudentModel;
      if (request === '../models/Teacher') return fakeTeacherModel;
      if (request === '../models/User') return fakeUserModel;
    }
    if (parent && parent.filename === authCtrlPath) {
      if (request === '../models/Course') return fakeCourseModel;
      if (request === '../services/otp.service') return fakeOtpService;
      if (request === '../config/socket') {
        return {
          broadcast: () => {
            broadcastCalls++;
          },
        };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const authCtrl = require(authCtrlPath);

    // 1. Self-registration OTP request validates course & sends email OTP
    const reqRegOtp = {
      body: {
        name: 'Meera Kapoor',
        phoneNumber: '9876543210',
        email: 'meera.student@gmail.com',
        dob: '2006-05-14',
        preferredCourse: 'harmonium',
      },
    };
    const resRegOtp = createMockRes();
    await authCtrl.requestStudentRegisterEmailOtp(reqRegOtp, resRegOtp, (e) => {
      throw e;
    });
    assert.equal(resRegOtp.statusCode, 200);
    assert.equal(resRegOtp.payload.data.preferredCourse, 'Harmonium');

    // 2. Complete registration -> creates Student in New Registrations with hashed password & empty instruments
    const reqReg = {
      body: {
        ...reqRegOtp.body,
        password: 'MusicPassword123',
        otp: '654321',
      },
    };
    const resReg = createMockRes();
    await authCtrl.registerStudent(reqReg, resReg, (e) => {
      throw e;
    });
    assert.equal(resReg.statusCode, 201);
    assert.ok(resReg.payload.data.accessToken);
    assert.equal(resReg.payload.data.user.passwordHash, undefined);
    assert.equal(resReg.payload.data.user.hasPassword, true);
    assert.equal(resReg.payload.data.user.preferredCourse, 'Harmonium');
    assert.deepEqual(resReg.payload.data.user.instruments, []);
    assert.equal(broadcastCalls, 1);

    // Verify Student Classification keeps this learner under New Registrations (never prematurely enrolled)
    const classified = buildStudentManagementDataset({
      students: students.map((s) => ({ ...s, createdAt: new Date() })),
    });
    assert.equal(classified.counts.newRegistrations, 1);
    assert.equal(classified.counts.active, 0);
    assert.equal(
      classified.categories['new-registrations'][0].preferredCourse,
      'Harmonium'
    );

    // 3. Phone-or-Email login via Email OTP: typing Phone dispatches OTP to registered Email
    const reqLoginOtp = {
      body: { identifier: '98765 43210', role: 'STUDENT' },
    };
    const resLoginOtp = createMockRes();
    await authCtrl.requestEmailLoginOtp(reqLoginOtp, resLoginOtp, (e) => {
      throw e;
    });
    assert.equal(resLoginOtp.statusCode, 200);
    assert.match(resLoginOtp.payload.data.destinationMasked, /^m\*+t@gmail\.com$/);

    const resVerifyLoginOtp = createMockRes();
    await authCtrl.verifyEmailLoginOtp(
      { body: { identifier: '9876543210', otp: '654321', role: 'STUDENT' } },
      resVerifyLoginOtp,
      (e) => {
        throw e;
      }
    );
    assert.equal(resVerifyLoginOtp.statusCode, 200);
    assert.ok(resVerifyLoginOtp.payload.data.accessToken);
    assert.equal(resVerifyLoginOtp.payload.data.user.passwordHash, undefined);

    // 4. Password Login using Email (or Phone) succeeds and rejects wrong password
    const resBadPwd = createMockRes();
    await authCtrl.loginWithPassword(
      {
        body: {
          identifier: 'meera.student@gmail.com',
          password: 'WrongPassword1',
          role: 'STUDENT',
        },
      },
      resBadPwd,
      (e) => {
        throw e;
      }
    );
    assert.equal(resBadPwd.statusCode, 401);

    const resGoodPwd = createMockRes();
    await authCtrl.loginWithPassword(
      {
        body: {
          identifier: 'meera.student@gmail.com',
          password: 'MusicPassword123',
          role: 'STUDENT',
        },
      },
      resGoodPwd,
      (e) => {
        throw e;
      }
    );
    assert.equal(resGoodPwd.statusCode, 200);
    assert.ok(resGoodPwd.payload.data.accessToken);
    assert.equal(resGoodPwd.payload.data.user.passwordHash, undefined);

    // 5. Teacher without password gets clear prompt on password login, then sets password via Forgot Password
    const resTeacherNoPwd = createMockRes();
    await authCtrl.loginWithPassword(
      {
        body: {
          identifier: '9829012345',
          password: 'AnyPassword123',
          role: 'TEACHER',
        },
      },
      resTeacherNoPwd,
      (e) => {
        throw e;
      }
    );
    assert.equal(resTeacherNoPwd.statusCode, 400);
    assert.match(resTeacherNoPwd.payload.message, /No password has been set/);

    const resForgotReq = createMockRes();
    await authCtrl.requestForgotPasswordOtp(
      { body: { identifier: '9829012345', role: 'TEACHER' } },
      resForgotReq,
      (e) => {
        throw e;
      }
    );
    assert.equal(resForgotReq.statusCode, 200);
    assert.match(resForgotReq.payload.data.destinationMasked, /@saptaswar\.com$/);

    const resForgotReset = createMockRes();
    await authCtrl.resetPasswordWithOtp(
      {
        body: {
          identifier: 'rajendra.faculty@saptaswar.com',
          otp: '654321',
          newPassword: 'FacultyNewPass2026',
          role: 'TEACHER',
        },
      },
      resForgotReset,
      (e) => {
        throw e;
      }
    );
    assert.equal(resForgotReset.statusCode, 200);
    assert.equal(
      await bcrypt.compare('FacultyNewPass2026', teachers[0].passwordHash),
      true
    );

    const resTeacherPwdLogin = createMockRes();
    await authCtrl.loginWithPassword(
      {
        body: {
          identifier: '9829012345',
          password: 'FacultyNewPass2026',
          role: 'TEACHER',
        },
      },
      resTeacherPwdLogin,
      (e) => {
        throw e;
      }
    );
    assert.equal(resTeacherPwdLogin.statusCode, 200);
    assert.equal(resTeacherPwdLogin.payload.data.role, 'TEACHER');
    assert.equal(resTeacherPwdLogin.payload.data.user.passwordHash, undefined);
  } finally {
    Module._load = originalLoad;
    delete require.cache[authCtrlPath];
    delete require.cache[userLocatorPath];
    delete require.cache[authServicePath];
  }
});

test('smtpConfigController persists encrypted password, preserves password on blank update, and logs test email status', async () => {
  const ctrlPath = require.resolve('../src/controllers/smtpConfig.controller');
  const mongoose = require('mongoose');
  const originalLoad = Module._load;
  const originalReadyState = mongoose.connection.readyState;
  delete require.cache[ctrlPath];

  let dbDoc = null;
  const auditEvents = [];

  const fakeSmtpConfigModel = {
    async getSingleton() {
      return dbDoc ? { ...dbDoc } : null;
    },
    toSafeAdminJson(doc) {
      if (!doc) {
        return {
          enabled: true,
          host: '',
          port: 587,
          secure: false,
          username: '',
          hasPassword: false,
          passwordPreview: '',
          fromName: 'Sapta Swar Academy',
          fromEmail: '',
          replyTo: '',
          otpSubjectPrefix: 'Sapta Swar Academy',
          lastTestStatus: 'IDLE',
        };
      }
      return {
        enabled: doc.enabled !== false,
        host: doc.host,
        port: doc.port,
        secure: doc.secure,
        username: doc.username,
        hasPassword: Boolean(doc.passwordEncrypted && doc.passwordIv && doc.passwordTag),
        passwordPreview: doc.passwordEncrypted ? '•••' : '',
        fromName: doc.fromName,
        fromEmail: doc.fromEmail,
        replyTo: doc.replyTo,
        otpSubjectPrefix: doc.otpSubjectPrefix,
        lastTestedAt: doc.lastTestedAt || null,
        lastTestRecipient: doc.lastTestRecipient || '',
        lastTestStatus: doc.lastTestStatus || 'IDLE',
        lastTestError: doc.lastTestError || '',
      };
    },
    findOneAndUpdate(_filter, update) {
      dbDoc = {
        _id: 'smtp_cfg_1',
        ...(dbDoc || {}),
        ...(update.$set || {}),
      };
      return {
        lean: () => Promise.resolve({ ...dbDoc }),
      };
    },
    findOneAndDelete() {
      const prev = dbDoc;
      dbDoc = null;
      return {
        lean: () => Promise.resolve(prev),
      };
    },
  };

  let lastSentTestConfig = null;
  const fakeEmailService = {
    invalidateTransporterCache() {},
    async sendTestEmail({ overrideConfig }) {
      lastSentTestConfig = overrideConfig;
      return { messageId: 'msg-test-001' };
    },
  };

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === ctrlPath) {
      if (request === '../models/SmtpConfig') return fakeSmtpConfigModel;
      if (request === '../services/email.service') return fakeEmailService;
      if (request === '../utils/auditLogger') {
        return {
          writeAuditLog: async (ev) => {
            auditEvents.push(ev);
          },
        };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  Object.defineProperty(mongoose.connection, 'readyState', {
    configurable: true,
    value: 1,
  });

  try {
    const smtpCtrl = require(ctrlPath);

    // 1. Save SMTP credentials -> encrypts password, never returns raw password
    const resSave = createMockRes();
    await smtpCtrl.updateAdminSmtpConfig(
      {
        user: { userId: 'adm1', name: 'Super Admin', role: 'ADMIN' },
        body: {
          enabled: true,
          host: 'smtp.gmail.com',
          port: 587,
          secure: false,
          username: 'academy@gmail.com',
          password: 'super-secret-app-password',
          fromName: 'Sapta Swar Academy',
          fromEmail: 'academy@gmail.com',
        },
      },
      resSave,
      (e) => {
        throw e;
      }
    );
    assert.equal(resSave.statusCode, 200);
    assert.equal(resSave.payload.data.configured, true);
    assert.equal(resSave.payload.data.source, 'database');
    assert.equal(resSave.payload.data.config.hasPassword, true);
    assert.equal(resSave.payload.data.config.password, undefined);
    assert.equal(
      decryptSecret({
        encrypted: dbDoc.passwordEncrypted,
        iv: dbDoc.passwordIv,
        tag: dbDoc.passwordTag,
      }),
      'super-secret-app-password'
    );

    // 2. Partial update without password preserves existing encrypted secret
    const resUpdateHost = createMockRes();
    await smtpCtrl.updateAdminSmtpConfig(
      {
        user: { userId: 'adm1', name: 'Super Admin', role: 'ADMIN' },
        body: {
          enabled: true,
          host: 'smtp.gmail.com',
          port: 465,
          username: 'academy@gmail.com',
          fromEmail: 'academy@gmail.com',
        },
      },
      resUpdateHost,
      (e) => {
        throw e;
      }
    );
    assert.equal(resUpdateHost.statusCode, 200);
    assert.equal(resUpdateHost.payload.data.config.secure, true);
    assert.equal(
      decryptSecret({
        encrypted: dbDoc.passwordEncrypted,
        iv: dbDoc.passwordIv,
        tag: dbDoc.passwordTag,
      }),
      'super-secret-app-password'
    );

    // 3. Test email reuses saved decrypted password if password field omitted
    const resTest = createMockRes();
    await smtpCtrl.sendTestSmtpEmail(
      {
        user: { userId: 'adm1', name: 'Super Admin', role: 'ADMIN' },
        body: {
          toEmail: 'verify@saptaswar.com',
          host: 'smtp.gmail.com',
          port: 465,
          username: 'academy@gmail.com',
        },
      },
      resTest,
      (e) => {
        throw e;
      }
    );
    assert.equal(resTest.statusCode, 200);
    assert.equal(lastSentTestConfig.password, 'super-secret-app-password');
    assert.equal(dbDoc.lastTestStatus, 'SUCCESS');
    assert.equal(dbDoc.lastTestRecipient, 'verify@saptaswar.com');
    assert.equal(auditEvents.length, 3);
  } finally {
    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      value: originalReadyState,
    });
    Module._load = originalLoad;
    delete require.cache[ctrlPath];
  }
});

test('emailService loads without nodemailer installed and delivers SMTP email via built-in Node client', async () => {
  const emailSvcPath = require.resolve('../src/services/email.service');
  const originalLoad = Module._load;
  delete require.cache[emailSvcPath];

  const transcript = [];
  let inData = false;
  let dataBody = '';

  const server = net.createServer((socket) => {
    socket.write('220 mock.smtp.local ESMTP\r\n');
    let chunkBuf = '';
    socket.on('data', (chunk) => {
      chunkBuf += chunk.toString('utf8');
      while (chunkBuf.includes('\r\n')) {
        const idx = chunkBuf.indexOf('\r\n');
        const line = chunkBuf.slice(0, idx);
        chunkBuf = chunkBuf.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 2.0.0 OK queued\r\n');
          } else {
            dataBody += `${line}\r\n`;
          }
          continue;
        }
        transcript.push(line);
        if (line.startsWith('EHLO')) {
          socket.write('250-mock.smtp.local\r\n250 AUTH LOGIN PLAIN\r\n');
        } else if (line === 'AUTH LOGIN') {
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (transcript.filter((l) => l === 'AUTH LOGIN').length === 1 && !line.startsWith('MAIL FROM') && !line.startsWith('RCPT TO') && line !== 'DATA' && line !== 'QUIT') {
          const authCount = transcript.slice(transcript.lastIndexOf('AUTH LOGIN') + 1).length;
          socket.write(authCount === 1 ? '334 UGFzc3dvcmQ6\r\n' : '235 2.7.0 Authentication successful\r\n');
        } else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:')) {
          socket.write('250 OK\r\n');
        } else if (line === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (line === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  Module._load = function (request, parent, isMain) {
    if (request === 'nodemailer') {
      const err = new Error("Cannot find module 'nodemailer'");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const emailService = require(emailSvcPath);
    const res = await emailService.sendMail({
      to: 'student@example.com',
      subject: 'Test Subject',
      text: 'Hello OTP 123456',
      html: '<p>Hello OTP <strong>123456</strong></p>',
      overrideConfig: {
        enabled: true,
        host: '127.0.0.1',
        port,
        secure: false,
        username: 'academy@gmail.com',
        password: 'app-password',
        fromName: 'Sapta Swar Academy',
        fromEmail: 'academy@gmail.com',
      },
    });

    assert.ok(res.messageId);
    assert.ok(transcript.includes('MAIL FROM:<academy@gmail.com>'));
    assert.ok(transcript.includes('RCPT TO:<student@example.com>'));
    assert.ok(dataBody.includes('Subject: Test Subject'));
    assert.ok(
      dataBody.includes(Buffer.from('Hello OTP 123456', 'utf8').toString('base64'))
    );
  } finally {
    Module._load = originalLoad;
    delete require.cache[emailSvcPath];
    await new Promise((resolve) => server.close(resolve));
  }
});

test('teacherController hashes password on create/update without leaking passwordHash and preserves hash on partial update', async () => {
  const teacherCtrlPath = require.resolve('../src/controllers/teacher.controller');
  const originalLoad = Module._load;
  delete require.cache[teacherCtrlPath];

  const teacherDocs = [];
  const fakeTeacherModel = {
    async create(doc) {
      const created = {
        _id: `67000000000000000000030${teacherDocs.length + 1}`,
        ...doc,
        toObject() {
          return { ...this };
        },
      };
      teacherDocs.push(created);
      return created;
    },
    async findByIdAndUpdate(id, update) {
      const idx = teacherDocs.findIndex((t) => t._id === id);
      if (idx < 0) return null;
      teacherDocs[idx] = {
        ...teacherDocs[idx],
        ...update,
        toObject() {
          return { ...this };
        },
      };
      return teacherDocs[idx];
    },
  };

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === teacherCtrlPath) {
      if (request === '../models/Teacher') return fakeTeacherModel;
      if (request === '../services/payout.service') {
        return {
          hasExplicitNumber: (v) =>
            v !== undefined && v !== null && String(v).trim() !== '' && Number.isFinite(Number(v)),
          recalculatePendingForTeacher: async () => ({ updatedCount: 0 }),
        };
      }
      if (request === '../services/accountDeletion.service') {
        return { deleteAccountWithCleanup: async () => ({}) };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const teacherCtrl = require(teacherCtrlPath);

    // 1. Short password rejected cleanly
    const resShort = createMockRes();
    await teacherCtrl.createTeacher(
      {
        body: {
          name: 'Guru Short',
          phoneNumber: '9876500001',
          email: 'short@academy.com',
          password: '123',
        },
      },
      resShort,
      (e) => {
        throw e;
      }
    );
    assert.equal(resShort.statusCode, 400);

    // 2. Valid createTeacher hashes password, sets hasPassword: true, strips passwordHash
    const resCreate = createMockRes();
    await teacherCtrl.createTeacher(
      {
        body: {
          name: 'Pt. Mohan Lal',
          phoneNumber: '9876500002',
          email: 'mohan.guru@academy.com',
          password: 'SwarTeacher2026!',
        },
      },
      resCreate,
      (e) => {
        throw e;
      }
    );
    assert.equal(resCreate.statusCode, 201);
    assert.equal(resCreate.payload.data.teacher.hasPassword, true);
    assert.equal(resCreate.payload.data.teacher.passwordHash, undefined);
    assert.equal(
      await bcrypt.compare('SwarTeacher2026!', teacherDocs[0].passwordHash),
      true
    );

    // 3. Partial update without password keeps original passwordHash intact
    const resPartial = createMockRes();
    await teacherCtrl.updateTeacher(
      {
        params: { id: teacherDocs[0]._id },
        body: { name: 'Pt. Mohan Lal Ji' },
      },
      resPartial,
      (e) => {
        throw e;
      }
    );
    assert.equal(resPartial.statusCode, 200);
    assert.equal(resPartial.payload.data.teacher.hasPassword, true);
    assert.equal(resPartial.payload.data.teacher.passwordHash, undefined);
    assert.equal(
      await bcrypt.compare('SwarTeacher2026!', teacherDocs[0].passwordHash),
      true
    );

    // 4. Update with new password rotates passwordHash cleanly
    const resRotate = createMockRes();
    await teacherCtrl.updateTeacher(
      {
        params: { id: teacherDocs[0]._id },
        body: { password: 'NewTeacherPass99!' },
      },
      resRotate,
      (e) => {
        throw e;
      }
    );
    assert.equal(resRotate.statusCode, 200);
    assert.equal(resRotate.payload.data.teacher.passwordHash, undefined);
    assert.equal(
      await bcrypt.compare('NewTeacherPass99!', teacherDocs[0].passwordHash),
      true
    );
  } finally {
    Module._load = originalLoad;
    delete require.cache[teacherCtrlPath];
  }
});
