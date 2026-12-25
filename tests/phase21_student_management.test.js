const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const {
  VALID_CATEGORIES,
  buildStudentManagementDataset,
  queryCategoryRows,
} = require('../src/utils/studentClassification');

const NOW = new Date('2026-12-22T06:00:00.000Z');
const FIVE_DAYS_AGO = new Date('2026-12-17T06:00:00.000Z');
const SIXTY_DAYS_AGO = new Date('2026-10-20T06:00:00.000Z');

test('Classification separates never-enrolled registrations, recent admissions, active, inactive, and completed accurately', () => {
  const stuRegId = '650000000000000000000001';
  const stuRecentId = '650000000000000000000002';
  const stuMultiId = '650000000000000000000003';
  const stuOldActiveId = '650000000000000000000004';
  const stuLeftId = '650000000000000000000005';
  const legacyDupId = '650000000000000000000006';
  const legacyOnlyRegId = '650000000000000000000007';

  const grpTablaId = '660000000000000000000001';
  const grpVocalId = '660000000000000000000002';
  const grpKeysPausedId = '660000000000000000000003';

  const dataset = buildStudentManagementDataset({
    now: NOW,
    admissionWindowDays: 30,
    students: [
      {
        _id: stuRegId,
        name: 'Fresh Self Signup',
        phoneNumber: '+919999000001',
        email: 'fresh@test.com',
        instruments: [],
        enrolledCreditBalance: 0,
        status: 'Active',
        isActive: true,
        createdAt: FIVE_DAYS_AGO,
      },
      {
        _id: stuRecentId,
        name: 'Aditi Recent Admission',
        phoneNumber: '+919999000002',
        email: 'aditi@test.com',
        enrollmentNo: 'ENR-101',
        instruments: ['Vocal'],
        fee: 3000,
        enrolledCreditBalance: 8,
        status: 'Active',
        isActive: true,
        admissionDate: FIVE_DAYS_AGO,
        createdAt: FIVE_DAYS_AGO,
      },
      {
        _id: stuMultiId,
        name: 'Rohan Multi Course',
        phoneNumber: '+919999000003',
        email: 'rohan@test.com',
        enrollmentNo: 'ENR-102',
        instruments: ['Tabla', 'Vocal', 'Keyboard / Piano'],
        fee: 4500,
        enrolledCreditBalance: 12,
        status: 'Active',
        isActive: true,
        admissionDate: SIXTY_DAYS_AGO,
        createdAt: SIXTY_DAYS_AGO,
      },
      {
        _id: stuOldActiveId,
        name: 'Stale Login Active',
        phoneNumber: '+919999000004',
        email: 'stale@test.com',
        enrollmentNo: 'ENR-103',
        instruments: ['Vocal'],
        fee: 2000,
        enrolledCreditBalance: 6,
        status: 'Active',
        isActive: true,
        lastSeenAt: SIXTY_DAYS_AGO,
        admissionDate: SIXTY_DAYS_AGO,
        createdAt: SIXTY_DAYS_AGO,
      },
      {
        _id: stuLeftId,
        name: 'Meera Discontinued',
        phoneNumber: '+919999000005',
        email: 'meera@test.com',
        enrollmentNo: 'ENR-104',
        instruments: ['Vocal'],
        fee: 2000,
        enrolledCreditBalance: 0,
        status: 'Left',
        isActive: false,
        admissionDate: SIXTY_DAYS_AGO,
        updatedAt: FIVE_DAYS_AGO,
      },
    ],
    legacyUsers: [
      {
        _id: legacyDupId,
        role: 'STUDENT',
        name: 'Aditi Duplicate Legacy',
        phoneNumber: '+919999000002', // same phone as stuRecentId -> deduplicated
        email: 'aditi@test.com',
        instruments: [],
        isActive: true,
      },
      {
        _id: legacyOnlyRegId,
        role: 'STUDENT',
        name: 'Legacy Never Enrolled',
        phoneNumber: '+919999000009',
        email: 'legacy.reg@test.com',
        instruments: [],
        isActive: true,
        createdAt: FIVE_DAYS_AGO,
      },
    ],
    groups: [
      {
        _id: grpTablaId,
        title: 'Tabla Morning',
        code: 'TBL-1',
        subject: 'Tabla',
        status: 'Active',
        isActive: true,
        studentIds: [stuMultiId],
      },
      {
        _id: grpVocalId,
        title: 'Vocal Evening',
        code: 'VOC-1',
        subject: 'Vocal',
        status: 'Active',
        isActive: true,
        studentIds: [stuRecentId, stuMultiId, stuOldActiveId, stuLeftId],
      },
      {
        _id: grpKeysPausedId,
        title: 'Keys Paused Batch',
        code: 'KEY-1',
        subject: 'Keyboard / Piano',
        status: 'Paused',
        isActive: false,
        studentIds: [stuMultiId],
        updatedAt: FIVE_DAYS_AGO,
      },
    ],
    credits: [
      {
        studentId: stuRecentId,
        delta: 8,
        resultingBalance: 8,
        reason: 'INITIAL_GRANT',
        createdAt: FIVE_DAYS_AGO,
      },
    ],
    progressRecords: [
      {
        studentId: stuMultiId,
        groupId: grpTablaId,
        currentLevel: 'Advanced',
        overallPercentage: 100,
        updatedAt: FIVE_DAYS_AGO,
      },
      {
        studentId: stuMultiId,
        groupId: grpVocalId,
        currentLevel: 'Intermediate',
        overallPercentage: 65,
        updatedAt: FIVE_DAYS_AGO,
      },
    ],
    certificates: [
      {
        studentId: stuMultiId,
        groupId: grpTablaId,
        certificateNumber: 'SSA-2026-0001',
        courseTitle: 'Tabla',
        issueDate: FIVE_DAYS_AGO,
      },
    ],
    renewalTasks: [],
  });

  // 1. New registrations: Fresh Self Signup + Legacy Never Enrolled only (dedup skips legacyDupId, enrolled excluded)
  assert.deepEqual(
    dataset.categories['new-registrations'].map((r) => r.name).sort(),
    ['Fresh Self Signup', 'Legacy Never Enrolled']
  );

  // 2. New admissions (within 30d window): Aditi only (Rohan/Stale/Meera admitted 60d ago)
  assert.deepEqual(
    dataset.categories['new-admissions'].map((r) => r.name),
    ['Aditi Recent Admission']
  );

  // 3. Active enrollments: Aditi (Vocal), Rohan (Vocal), Stale Login Active (Vocal - NOT inactivated by lastSeenAt!)
  const activePairs = dataset.categories.active.map((r) => `${r.name}:${r.courseName}`).sort();
  assert.deepEqual(activePairs, [
    'Aditi Recent Admission:Vocal',
    'Rohan Multi Course:Vocal',
    'Stale Login Active:Vocal',
  ]);

  // 4. Inactive enrollments: Rohan (Keyboard / Piano from Paused batch) + Meera (Vocal from Student Left)
  const inactivePairs = dataset.categories.inactive.map((r) => `${r.name}:${r.courseName}:${r.inactiveStatusCode}`).sort();
  assert.deepEqual(inactivePairs, [
    'Meera Discontinued:Vocal:LEFT',
    'Rohan Multi Course:Keyboard / Piano:PAUSED',
  ]);

  // 5. Completed enrollments: Rohan (Tabla) with issued certificate
  assert.equal(dataset.categories.completed.length, 1);
  assert.equal(dataset.categories.completed[0].name, 'Rohan Multi Course');
  assert.equal(dataset.categories.completed[0].courseName, 'Tabla');
  assert.equal(dataset.categories.completed[0].certificateStatus, 'ISSUED');

  // 6. Counts match list totals and distinct student totals
  assert.deepEqual(dataset.counts, {
    newRegistrations: 2,
    newAdmissions: 1,
    active: 3,
    inactive: 2,
    completed: 1,
    distinctActiveStudents: 3,
    distinctInactiveStudents: 2,
    distinctCompletedStudents: 1,
  });
});

test('queryCategoryRows supports server-side search, course/batch/payment/date filters, sorting, and pagination', () => {
  const sampleRows = [
    {
      rowId: '1',
      studentId: 's1',
      name: 'Zoya Khan',
      email: 'zoya@test.com',
      phoneNumber: '+919111111111',
      enrollmentNo: 'ENR-01',
      groupId: 'g1',
      courseName: 'Vocal',
      courses: ['Vocal'],
      enrollmentDate: '2026-12-10T00:00:00.000Z',
      paymentStatus: 'PAID',
      progressPercentage: 40,
      enrollmentStatus: 'Active',
    },
    {
      rowId: '2',
      studentId: 's2',
      name: 'Aarav Sharma',
      email: 'aarav@test.com',
      phoneNumber: '+919222222222',
      enrollmentNo: 'ENR-02',
      groupId: 'g2',
      courseName: 'Tabla',
      courses: ['Tabla'],
      enrollmentDate: '2026-12-18T00:00:00.000Z',
      paymentStatus: 'UNPAID',
      progressPercentage: 85,
      enrollmentStatus: 'Active',
    },
    {
      rowId: '3',
      studentId: 's3',
      name: 'Kabir Mehta',
      email: 'kabir@test.com',
      phoneNumber: '+919333333333',
      enrollmentNo: 'ENR-03',
      groupId: 'g1',
      courseName: 'Vocal',
      courses: ['Vocal'],
      enrollmentDate: '2026-12-15T00:00:00.000Z',
      paymentStatus: 'PAID',
      progressPercentage: 70,
      enrollmentStatus: 'Active',
    },
  ];

  // Search by phone
  const phoneRes = queryCategoryRows(sampleRows, 'active', { search: '922222' });
  assert.equal(phoneRes.items.length, 1);
  assert.equal(phoneRes.items[0].name, 'Aarav Sharma');

  // Filter by course + paymentStatus + batch
  const filteredRes = queryCategoryRows(sampleRows, 'active', {
    course: 'Vocal',
    batchId: 'g1',
    paymentStatus: 'PAID',
    sortBy: 'NAME_ASC',
    page: 1,
    limit: 1,
  });
  assert.equal(filteredRes.pagination.total, 2);
  assert.equal(filteredRes.pagination.pages, 2);
  assert.equal(filteredRes.items.length, 1);
  assert.equal(filteredRes.items[0].name, 'Kabir Mehta');

  // Page 2
  const page2 = queryCategoryRows(sampleRows, 'active', {
    course: 'Vocal',
    batchId: 'g1',
    paymentStatus: 'PAID',
    sortBy: 'NAME_ASC',
    page: 2,
    limit: 1,
  });
  assert.equal(page2.items[0].name, 'Zoya Khan');

  // Date range
  const dateRes = queryCategoryRows(sampleRows, 'active', {
    fromDate: '2026-12-12',
    toDate: '2026-12-16',
  });
  assert.equal(dateRes.items.length, 1);
  assert.equal(dateRes.items[0].name, 'Kabir Mehta');
});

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

test('Controller endpoints validate params, return counts/lists, and mark completion safely', async () => {
  const sid = '650000000000000000000010';
  const gid = '660000000000000000000010';
  let progressSaved = null;
  let certCreated = null;

  const mocks = {
    Student: (makeChain) => ({
      find: () =>
        makeChain([
          {
            _id: sid,
            name: 'Ananya Verma',
            phoneNumber: '+919876543210',
            email: 'ananya@test.com',
            instruments: ['Vocal'],
            enrolledCreditBalance: 10,
            status: 'Active',
            isActive: true,
            admissionDate: NOW,
            createdAt: NOW,
          },
        ]),
      findById: () => makeChain({ _id: sid, name: 'Ananya Verma', studentLevel: 'Beginner', instruments: ['Vocal'] }),
    }),
    User: (makeChain) => ({
      find: () => makeChain([]),
      findOne: () => makeChain(null),
    }),
    Group: (makeChain) => ({
      find: () =>
        makeChain([
          {
            _id: gid,
            title: 'Vocal Batch A',
            code: 'VOC-A',
            subject: 'Vocal',
            status: 'Active',
            isActive: true,
            studentIds: [sid],
            teacherName: 'Dr. Sunita Rao',
          },
        ]),
      findById: () => makeChain({ _id: gid, title: 'Vocal Batch A', subject: 'Vocal' }),
    }),
    Course: (makeChain) => ({
      find: () => makeChain([{ name: 'Vocal', code: 'VOC', isActive: true }]),
    }),
    Credit: (makeChain) => ({
      find: () => makeChain([{ studentId: sid, delta: 10, resultingBalance: 10, reason: 'INITIAL_GRANT', createdAt: NOW }]),
    }),
    Progress: (makeChain) => ({
      find: () => makeChain([]),
      findOneAndUpdate: async (query, update) => {
        progressSaved = { query, update };
        return { _id: 'prog_1', ...query, ...update.$set };
      },
    }),
    Certificate: (makeChain) => ({
      find: () => makeChain([]),
      findOne: async () => null,
      create: async (doc) => {
        certCreated = doc;
        return { _id: 'cert_1', ...doc };
      },
    }),
    RenewalTask: (makeChain) => ({
      find: () => makeChain([]),
    }),
    Admin: (makeChain) => ({
      findOne: () => makeChain({ _id: '670000000000000000000001' }),
    }),
  };

  await withMockedUserController(mocks, async (ctrl) => {
    // 1. Counts
    const countsRes = createMockRes();
    await ctrl.getStudentManagementCounts({ query: {} }, countsRes, (e) => {
      throw e;
    });
    assert.equal(countsRes.statusCode, 200);
    assert.equal(countsRes.payload.data.counts.active, 1);
    assert.equal(countsRes.payload.data.counts.newAdmissions, 1);

    // 2. Invalid category rejected
    const badCatRes = createMockRes();
    await ctrl.getStudentManagementList({ params: { category: 'unknown' }, query: {} }, badCatRes, (e) => {
      throw e;
    });
    assert.equal(badCatRes.statusCode, 400);

    // 3. Valid category returns enriched items + filterOptions
    const listRes = createMockRes();
    await ctrl.getStudentManagementList({ params: { category: 'active' }, query: { search: 'Ananya' } }, listRes, (e) => {
      throw e;
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.payload.data.items.length, 1);
    assert.equal(listRes.payload.data.items[0].enrolledGroups.length, 1);
    assert.equal(listRes.payload.data.filterOptions.courses.includes('Vocal'), true);

    // 4. Mark completed upserts Progress=100 + issues Certificate
    const compRes = createMockRes();
    await ctrl.markStudentCourseCompleted(
      {
        user: { userId: 'dev_admin_id', role: 'ADMIN' },
        body: { studentId: sid, groupId: gid, courseTitle: 'Vocal', issueCertificate: true },
      },
      compRes,
      (e) => {
        throw e;
      }
    );
    assert.equal(compRes.statusCode, 200);
    assert.equal(progressSaved.update.$set.overallPercentage, 100);
    assert.equal(certCreated.courseTitle, 'Vocal');
    assert.match(certCreated.certificateNumber, /^SSA-\d{4}-[A-F0-9]{6}$/);
  });
});

test('user.routes mounts student-management routes cleanly above /:id', () => {
  const router = require('../src/routes/user.routes');
  const routePaths = router.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
  const idxCounts = routePaths.indexOf('/student-management/counts');
  const idxMark = routePaths.indexOf('/student-management/mark-completed');
  const idxCat = routePaths.indexOf('/student-management/:category');
  const idxById = routePaths.indexOf('/:id');

  assert.notEqual(idxCounts, -1);
  assert.notEqual(idxMark, -1);
  assert.notEqual(idxCat, -1);
  assert.notEqual(idxById, -1);
  assert.equal(idxCounts < idxById, true);
  assert.equal(idxMark < idxById, true);
  assert.equal(idxCat < idxById, true);
  assert.equal(VALID_CATEGORIES.length, 5);
});
