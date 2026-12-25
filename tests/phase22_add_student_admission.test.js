const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { buildStudentManagementDataset } = require('../src/utils/studentClassification');

function withMockedUserController(mocks, fn) {
  const controllerPath = require.resolve('../src/controllers/user.controller');
  const originalLoad = Module._load;
  delete require.cache[controllerPath];

  const makeChain = (data) => {
    const chain = {
      select() {
        return chain;
      },
      sort() {
        return chain;
      },
      async lean() {
        return data;
      },
      then(resolve, reject) {
        return Promise.resolve(data).then(resolve, reject);
      },
    };
    return chain;
  };

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === controllerPath) {
      if (request === '../models/Student' && mocks.Student) return mocks.Student(makeChain);
      if (request === '../models/User' && mocks.User) return mocks.User(makeChain);
      if (request === '../models/Group' && mocks.Group) return mocks.Group(makeChain);
      if (request === '../models/Course' && mocks.Course) return mocks.Course(makeChain);
      if (request === '../models/Credit' && mocks.Credit) return mocks.Credit(makeChain);
      if (request === '../models/Progress' && mocks.Progress) return mocks.Progress(makeChain);
      if (request === '../models/Certificate' && mocks.Certificate) return mocks.Certificate(makeChain);
      if (request === '../models/RenewalTask' && mocks.RenewalTask) return mocks.RenewalTask(makeChain);
      if (request === '../models/Admin' && mocks.Admin) return mocks.Admin(makeChain);
      if (request === '../utils/userLocator' && mocks.userLocator) return mocks.userLocator;
      if (request === '../config/socket') return { broadcast: () => {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  return (async () => {
    try {
      const userController = require('../src/controllers/user.controller');
      return await fn(userController);
    } finally {
      Module._load = originalLoad;
      delete require.cache[controllerPath];
    }
  })();
}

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

test('createUser in REGISTRATION_ONLY mode creates an un-enrolled profile under New Registrations', async () => {
  let savedDoc = null;
  let creditCreated = false;
  let groupUpdated = false;

  const mocks = {
    Student: (makeChain) => ({
      findOne: () => makeChain(null),
      create: async (doc) => {
        savedDoc = { _id: '650000000000000000000101', createdAt: new Date('2026-12-21T00:00:00.000Z'), ...doc };
        return savedDoc;
      },
    }),
    Group: (makeChain) => ({
      find: () => makeChain([]),
      updateMany: async () => {
        groupUpdated = true;
      },
    }),
    Credit: () => ({
      create: async () => {
        creditCreated = true;
      },
    }),
  };

  await withMockedUserController(mocks, async (ctrl) => {
    // Requires at least phone or email in registration-only mode
    const badRes = createMockRes();
    await ctrl.createUser(
      { user: { userId: 'dev_admin_id' }, body: { name: 'No Contact', mode: 'REGISTRATION_ONLY' } },
      badRes,
      (e) => {
        throw e;
      }
    );
    assert.equal(badRes.statusCode, 400);

    const okRes = createMockRes();
    await ctrl.createUser(
      {
        user: { userId: 'dev_admin_id' },
        body: {
          name: 'Quick Reg Student',
          phoneNumber: '+91 98111 22334',
          email: 'quick.reg@test.com',
          mode: 'REGISTRATION_ONLY',
          city: 'Pune',
          state: 'Maharashtra',
        },
      },
      okRes,
      (e) => {
        throw e;
      }
    );

    assert.equal(okRes.statusCode, 201);
    assert.equal(savedDoc.enrollmentNo, '');
    assert.deepEqual(savedDoc.instruments, []);
    assert.equal(savedDoc.enrolledCreditBalance, 0);
    assert.equal(creditCreated, false);
    assert.equal(groupUpdated, false);

    // Must land exclusively in New Registrations
    const dataset = buildStudentManagementDataset({
      students: [savedDoc],
      now: new Date('2026-12-22T00:00:00.000Z'),
    });
    assert.equal(dataset.categories['new-registrations'].length, 1);
    assert.equal(dataset.categories['new-admissions'].length, 0);
    assert.equal(dataset.categories.active.length, 0);
  });
});

test('createUser in ADMISSION mode saves admissionDate, links groups, writes INITIAL_GRANT credit, and rejects duplicates', async () => {
  const grpId = '660000000000000000000201';
  const stuId = '650000000000000000000202';
  let savedStudent = null;
  let groupUpdateCall = null;
  let creditDoc = null;
  let conflictMode = false;

  const mocks = {
    Student: (makeChain) => ({
      findOne: () =>
        makeChain(
          conflictMode
            ? { _id: stuId, name: 'Existing Student', phoneNumber: '+919988776655', email: 'dup@test.com' }
            : null
        ),
      create: async (doc) => {
        savedStudent = { _id: stuId, createdAt: new Date('2026-12-21T00:00:00.000Z'), ...doc };
        return savedStudent;
      },
    }),
    Group: (makeChain) => ({
      find: () =>
        makeChain([
          { _id: grpId, title: 'Sitar Evening Batch', code: 'SIT-1', subject: 'Sitar' },
        ]),
      updateMany: async (filter, update) => {
        groupUpdateCall = { filter, update };
        return { modifiedCount: 1 };
      },
    }),
    Credit: () => ({
      create: async (doc) => {
        creditDoc = doc;
        return { _id: 'crd_1', ...doc };
      },
    }),
  };

  await withMockedUserController(mocks, async (ctrl) => {
    const res = createMockRes();
    await ctrl.createUser(
      {
        user: { userId: '670000000000000000000001' },
        body: {
          mode: 'ADMISSION',
          name: 'Meera Nair',
          phoneNumber: '+919988776655',
          email: 'meera@test.com',
          admissionDate: '2026-12-15',
          fee: 3200,
          frequencyRate: 8,
          enrolledCreditBalance: 8,
          teachers: ['Pt. Rajendra Sharma'],
          groupIds: [grpId],
        },
      },
      res,
      (e) => {
        throw e;
      }
    );

    assert.equal(res.statusCode, 201);
    assert.equal(savedStudent.admissionDate instanceof Date, true);
    assert.equal(savedStudent.admissionDate.toISOString().slice(0, 10), '2026-12-15');
    assert.equal(savedStudent.batchName, 'Sitar Evening Batch');
    assert.deepEqual(savedStudent.instruments, ['Sitar']);
    assert.equal(groupUpdateCall.update.$addToSet.studentIds, stuId);
    assert.equal(creditDoc.reason, 'INITIAL_GRANT');
    assert.equal(creditDoc.delta, 8);

    // Duplicate phone/email returns 409 Conflict
    conflictMode = true;
    const dupRes = createMockRes();
    await ctrl.createUser(
      {
        user: { userId: '670000000000000000000001' },
        body: {
          mode: 'ADMISSION',
          name: 'Duplicate Entry',
          phoneNumber: '+919988776655',
        },
      },
      dupRes,
      (e) => {
        throw e;
      }
    );
    assert.equal(dupRes.statusCode, 409);
    assert.match(dupRes.payload.message, /Admit Existing Registration/i);
  });
});

test('admitExistingStudent promotes a registered student into full admission without conflict', async () => {
  const regId = '650000000000000000000301';
  const grpId = '660000000000000000000302';
  let updatedDoc = null;
  let creditDoc = null;
  let grpSynced = false;

  const existingStudent = {
    _id: regId,
    name: 'Self Signed Learner',
    phoneNumber: '+919111222333',
    email: 'learner@test.com',
    instruments: [],
    enrolledCreditBalance: 0,
    enrollmentNo: '',
    status: 'Active',
    isActive: true,
    createdAt: new Date('2026-12-18T00:00:00.000Z'),
  };

  const studentModelMock = {
    findByIdAndUpdate: async (_id, update) => {
      updatedDoc = { ...existingStudent, ...update };
      return updatedDoc;
    },
  };

  const mocks = {
    Student: () => studentModelMock,
    User: () => ({}),
    Group: (makeChain) => ({
      find: () =>
        makeChain([{ _id: grpId, title: 'Flute Morning', code: 'FLT-1', subject: 'Flute' }]),
      updateMany: async () => {
        grpSynced = true;
        return { modifiedCount: 1 };
      },
    }),
    Credit: () => ({
      create: async (doc) => {
        creditDoc = doc;
        return doc;
      },
    }),
    userLocator: {
      normalizeCanonicalPhone: (p) => String(p || '').replace(/\D/g, '').slice(-10),
      isAccountActive: () => ({ active: true }),
      findAccountById: async () => ({
        type: 'STUDENT',
        account: existingStudent,
        Model: studentModelMock,
      }),
    },
  };

  await withMockedUserController(mocks, async (ctrl) => {
    const res = createMockRes();
    await ctrl.admitExistingStudent(
      {
        params: { id: regId },
        user: { userId: 'dev_admin_id' },
        body: {
          admissionDate: '2026-12-20',
          instruments: ['Flute'],
          teachers: ['Dr. Sunita Rao'],
          fee: 2400,
          frequencyRate: 8,
          enrolledCreditBalance: 8,
          groupIds: [grpId],
        },
      },
      res,
      (e) => {
        throw e;
      }
    );

    assert.equal(res.statusCode, 200);
    assert.match(updatedDoc.enrollmentNo, /^ENR-/);
    assert.deepEqual(updatedDoc.instruments, ['Flute']);
    assert.equal(updatedDoc.enrolledCreditBalance, 8);
    assert.equal(creditDoc.reason, 'INITIAL_GRANT');
    assert.equal(creditDoc.delta, 8);
    assert.equal(grpSynced, true);

    // Moves cleanly out of New Registrations into New Admissions + Active
    const dataset = buildStudentManagementDataset({
      students: [updatedDoc],
      groups: [
        { _id: grpId, title: 'Flute Morning', code: 'FLT-1', subject: 'Flute', status: 'Active', isActive: true, studentIds: [regId] },
      ],
      credits: [creditDoc],
      now: new Date('2026-12-22T00:00:00.000Z'),
    });
    assert.equal(dataset.categories['new-registrations'].length, 0);
    assert.equal(dataset.categories['new-admissions'].length, 1);
    assert.equal(dataset.categories.active.length, 1);
  });
});

test('user.routes mounts POST /student-management/admit/:id before /:id', () => {
  const router = require('../src/routes/user.routes');
  const paths = router.stack.filter((l) => l.route).map((l) => l.route.path);
  const idxAdmit = paths.indexOf('/student-management/admit/:id');
  const idxById = paths.indexOf('/:id');
  assert.notEqual(idxAdmit, -1);
  assert.equal(idxAdmit < idxById, true);
});
