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

test('bulkImportStudents in REGISTRATION_ONLY mode saves short fields, custom dates, and avoids pre-filling extras', async () => {
  const createdDocs = [];
  let seq = 1;

  const mocks = {
    Student: (makeChain) => ({
      find: () => makeChain([]),
      create: async (doc) => {
        const saved = { _id: `65000000000000000000040${seq++}`, ...doc };
        createdDocs.push(saved);
        return saved;
      },
    }),
    User: (makeChain) => ({ find: () => makeChain([]) }),
    Group: (makeChain) => ({ find: () => makeChain([]) }),
    Credit: () => ({
      create: async () => {
        throw new Error('Credit ledger should not be created in REGISTRATION_ONLY mode');
      },
    }),
  };

  await withMockedUserController(mocks, async (ctrl) => {
    const res = createMockRes();
    await ctrl.bulkImportStudents(
      {
        user: { userId: 'dev_admin_id' },
        body: {
          mode: 'REGISTRATION_ONLY',
          defaultDate: '2026-12-20',
          rows: [
            { name: 'Rahul Sharma', phoneNumber: '9876543210', email: 'rahul@test.com', date: '2026-12-18' },
            { name: 'Ananya Verma', phoneNumber: '9811223344', email: '' },
            { name: 'Duplicate In File', phoneNumber: '+91 98765 43210', email: 'other@test.com' },
            { name: '', phoneNumber: '9000000000', email: '' },
          ],
        },
      },
      res,
      (e) => {
        throw e;
      }
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload.data.summary, {
      total: 4,
      created: 2,
      promotedOrUpdated: 0,
      skipped: 1,
      failed: 1,
    });
    assert.equal(createdDocs.length, 2);
    assert.equal(createdDocs[0].enrollmentNo, '');
    assert.deepEqual(createdDocs[0].instruments, []);
    assert.equal(createdDocs[0].fee, 0);
    assert.equal(createdDocs[0].enrolledCreditBalance, 0);
    assert.equal(createdDocs[0].createdAt.toISOString().slice(0, 10), '2026-12-18');
    assert.equal(createdDocs[1].createdAt.toISOString().slice(0, 10), '2026-12-20');

    // Verify they classify strictly in New Registrations with accurate registrationDate
    const dataset = buildStudentManagementDataset({
      students: createdDocs,
      now: new Date('2026-12-22T00:00:00.000Z'),
    });
    assert.equal(dataset.categories['new-registrations'].length, 2);
    assert.equal(dataset.categories['new-admissions'].length, 0);
  });
});

test('bulkImportStudents in ADMISSION mode links batches, writes credits only when provided, and promotes existing registrations', async () => {
  const grpId = '660000000000000000000501';
  const existingRegId = '650000000000000000000502';
  const createdDocs = [];
  const updatedRecords = [];
  const creditGrants = [];
  const groupAdds = [];

  const mocks = {
    Student: (makeChain) => ({
      find: () =>
        makeChain([
          {
            _id: existingRegId,
            name: 'Existing Reg Student',
            phoneNumber: '+919900001111',
            email: 'existing.reg@test.com',
            enrollmentNo: '',
            instruments: [],
            enrolledCreditBalance: 0,
            status: 'Active',
            isActive: true,
          },
        ]),
      create: async (doc) => {
        const saved = { _id: '650000000000000000000509', ...doc };
        createdDocs.push(saved);
        return saved;
      },
      findByIdAndUpdate: async (id, upd) => {
        updatedRecords.push({ id, ...upd.$set });
        return { _id: id, ...upd.$set };
      },
    }),
    User: (makeChain) => ({ find: () => makeChain([]) }),
    Group: (makeChain) => ({
      find: () =>
        makeChain([
          { _id: grpId, title: 'Tabla Morning', code: 'TBL-1', subject: 'Tabla', studentIds: [] },
        ]),
      findByIdAndUpdate: async (id, upd) => {
        groupAdds.push({ id, students: upd.$addToSet.studentIds.$each });
      },
    }),
    Credit: () => ({
      create: async (doc) => {
        creditGrants.push(doc);
        return doc;
      },
    }),
  };

  await withMockedUserController(mocks, async (ctrl) => {
    const res = createMockRes();
    await ctrl.bulkImportStudents(
      {
        user: { userId: 'dev_admin_id' },
        body: {
          mode: 'ADMISSION',
          defaultDate: '2026-12-22',
          overrideRowDates: true,
          duplicateStrategy: 'PROMOTE_OR_UPDATE',
          rows: [
            {
              name: 'Existing Reg Student',
              phoneNumber: '9900001111',
              course: 'Tabla',
              batch: 'Tabla Morning',
              fee: 3000,
              credits: 12,
              date: '2025-01-01', // overridden by overrideRowDates
            },
            {
              name: 'Brand New Short Admission',
              phoneNumber: '9900002222',
              course: 'Classical Vocal',
              // No fee, no credits, no batch -> stays 0 / empty without fake defaults
            },
          ],
        },
      },
      res,
      (e) => {
        throw e;
      }
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload.data.summary, {
      total: 2,
      created: 1,
      promotedOrUpdated: 1,
      skipped: 0,
      failed: 0,
    });

    assert.equal(updatedRecords.length, 1);
    assert.equal(updatedRecords[0].admissionDate.toISOString().slice(0, 10), '2026-12-22');
    assert.equal(updatedRecords[0].fee, 3000);
    assert.equal(updatedRecords[0].enrolledCreditBalance, 12);

    assert.equal(createdDocs.length, 1);
    assert.equal(createdDocs[0].fee, 0);
    assert.equal(createdDocs[0].enrolledCreditBalance, 0);
    assert.deepEqual(createdDocs[0].instruments, ['Classical Vocal']);

    // Credit grant only created for the row with credits > 0
    assert.equal(creditGrants.length, 1);
    assert.equal(creditGrants[0].reason, 'INITIAL_GRANT');
    assert.equal(creditGrants[0].delta, 12);

    // Group synced cleanly
    assert.equal(groupAdds.length, 1);
    assert.equal(groupAdds[0].id, grpId);
    assert.equal(groupAdds[0].students.length, 1);
  });
});

test('user.routes mounts POST /student-management/bulk-import before /:id', () => {
  const router = require('../src/routes/user.routes');
  const paths = router.stack.filter((l) => l.route).map((l) => l.route.path);
  const idxBulk = paths.indexOf('/student-management/bulk-import');
  const idxById = paths.indexOf('/:id');
  assert.notEqual(idxBulk, -1);
  assert.equal(idxBulk < idxById, true);
});
