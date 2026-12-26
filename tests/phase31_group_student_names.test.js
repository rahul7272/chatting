const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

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

test('listGroups (mobile & admin) and getGroupById populate student names & pictures across Student and legacy User models', async () => {
  const controllerPath = require.resolve('../src/controllers/group.controller');
  const originalLoad = Module._load;
  delete require.cache[controllerPath];

  const teacherId = '670000000000000000000010';
  const studentOneId = '6ac22b228bc5001570082970';
  const studentTwoId = '6aff5bb3b02c53202181a4ce';
  const studentLegacyUserId = '6af5ee7042d09f6a82de5dc0';

  const sampleGroups = [
    {
      _id: '660000000000000000000301',
      title: 'rahul',
      code: 'ASDASD',
      subject: 'Keyboard / Piano',
      status: 'Active',
      isActive: true,
      teacherId: { _id: teacherId, name: 'Dr. Sunita Rao' },
      teacherIds: [{ _id: teacherId, name: 'Dr. Sunita Rao' }],
      studentIds: [studentOneId, studentTwoId, studentLegacyUserId],
      activityLogs: [],
      recordings: [],
      resources: [],
    },
  ];

  const studentDocs = [
    {
      _id: studentOneId,
      name: 'Kapil Sharma',
      phoneNumber: '9876543210',
      email: 'kapil@example.com',
      enrolledCreditBalance: 12,
      avatarUrl: '/uploads/kapil.jpg',
      studentLevel: 'Beginner',
      status: 'Active',
    },
    {
      _id: studentTwoId,
      fullName: 'Aarav Mehta',
      phoneNumber: '9876543211',
      email: 'aarav@example.com',
      enrolledCreditBalance: 6,
      avatar: 'https://cdn.example.com/aarav.jpg',
      studentLevel: 'Intermediate',
      status: 'Active',
    },
  ];

  const userDocs = [
    {
      _id: studentLegacyUserId,
      name: 'Priya Nair',
      phoneNumber: '9876543212',
      email: 'priya@example.com',
      avatarUrl: 'https://cdn.example.com/priya.jpg',
      studentLevel: 'Beginner',
      status: 'Active',
    },
  ];

  const makeChain = (data) => {
    const chain = {
      select() { return chain; },
      populate() { return chain; },
      sort() { return chain; },
      skip() { return chain; },
      limit() { return chain; },
      lean() { return Promise.resolve(data); },
      then(resolve, reject) { return Promise.resolve(data).then(resolve, reject); },
    };
    return chain;
  };

  const makeFindChain = (docs) => ({
    select() { return this; },
    lean() { return Promise.resolve(docs); },
  });

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === controllerPath) {
      if (request === '../models/Group') {
        return {
          find() { return makeChain(sampleGroups); },
          countDocuments: async () => sampleGroups.length,
          findById(id) {
            const doc = sampleGroups.find((g) => g._id === id) || null;
            return makeChain(doc);
          },
        };
      }
      if (request === '../models/Student') {
        return {
          find(q = {}) {
            const ids = (q?._id?.$in || []).map((v) => v.toString());
            return makeFindChain(studentDocs.filter((d) => ids.includes(d._id)));
          },
          countDocuments: async () => studentDocs.length,
        };
      }
      if (request === '../models/User') {
        return {
          find(q = {}) {
            const ids = (q?._id?.$in || []).map((v) => v.toString());
            return makeFindChain(userDocs.filter((d) => ids.includes(d._id)));
          },
          findById: () => makeChain(null),
        };
      }
      if (request === '../models/Teacher') {
        return {
          findById: () => makeChain({ _id: teacherId, name: 'Dr. Sunita Rao' }),
          countDocuments: async () => 1,
        };
      }
      if (request === '../models/Message') {
        return { aggregate: async () => [] };
      }
      if (request === '../models/Notification') {
        return { create: async () => null };
      }
      if (request === '../config/socket') {
        return { broadcast: () => {}, broadcastToUsers: () => {} };
      }
      if (request === '../services/chat.service') {
        return {
          isUserMemberOfGroup: () => true,
          sendSystemMessage: () => {},
        };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const groupController = require('../src/controllers/group.controller');

    // 1. Mobile Student listGroups MUST populate studentIds with names & avatars (no phone/credit leaks)
    const resMobileStudent = createMockRes();
    await groupController.listGroups(
      { user: { userId: studentOneId, role: 'STUDENT' }, query: {} },
      resMobileStudent,
      (err) => { throw err; }
    );

    assert.equal(resMobileStudent.statusCode, 200);
    const mobileGroup = resMobileStudent.payload.data.groups[0];
    assert.equal(mobileGroup.memberCount, 3);
    assert.deepEqual(
      mobileGroup.studentIds.map((s) => s.name),
      ['Kapil Sharma', 'Aarav Mehta', 'Priya Nair']
    );
    assert.deepEqual(
      mobileGroup.studentIds.map((s) => s.avatarUrl),
      ['/uploads/kapil.jpg', 'https://cdn.example.com/aarav.jpg', 'https://cdn.example.com/priya.jpg']
    );
    assert.equal(mobileGroup.studentIds[0].phoneNumber, undefined);
    assert.equal(mobileGroup.studentIds[0].enrolledCreditBalance, undefined);

    // 2. Mobile Teacher listGroups also gets hydrated student names
    const resMobileTeacher = createMockRes();
    await groupController.listGroups(
      { user: { userId: teacherId, role: 'TEACHER' }, query: {} },
      resMobileTeacher,
      (err) => { throw err; }
    );
    assert.equal(resMobileTeacher.statusCode, 200);
    assert.deepEqual(
      resMobileTeacher.payload.data.groups[0].studentIds.map((s) => s.name),
      ['Kapil Sharma', 'Aarav Mehta', 'Priya Nair']
    );

    // 3. getGroupById hydrates student names & avatars from both Student and User
    const resDetails = createMockRes();
    await groupController.getGroupById(
      {
        params: { id: '660000000000000000000301' },
        user: { userId: studentOneId, role: 'STUDENT' },
      },
      resDetails,
      (err) => { throw err; }
    );
    assert.equal(resDetails.statusCode, 200);
    assert.deepEqual(
      resDetails.payload.data.group.studentIds.map((s) => s.name),
      ['Kapil Sharma', 'Aarav Mehta', 'Priya Nair']
    );
    assert.equal(resDetails.payload.data.group.studentIds[0].avatarUrl, '/uploads/kapil.jpg');

    // 4. Admin listGroups preserves full fields + hydrated names
    const resAdmin = createMockRes();
    await groupController.listGroups(
      { user: { userId: '670000000000000000000001', role: 'ADMIN' }, query: {} },
      resAdmin,
      (err) => { throw err; }
    );
    assert.equal(resAdmin.statusCode, 200);
    assert.equal(resAdmin.payload.data.groups[0].studentIds[0].phoneNumber, '9876543210');
    assert.equal(resAdmin.payload.data.groups[0].studentIds[2].name, 'Priya Nair');
  } finally {
    Module._load = originalLoad;
    delete require.cache[controllerPath];
  }
});

test('chatService.isUserMemberOfGroup handles populated student/teacher objects as well as ObjectIds/strings', () => {
  const chatService = require('../src/services/chat.service');
  const populatedGroup = {
    teacherId: { _id: '670000000000000000000010', name: 'Dr. Sunita Rao' },
    teacherIds: [{ _id: '670000000000000000000010', name: 'Dr. Sunita Rao' }],
    teacherName: 'Dr. Sunita Rao',
    studentIds: [
      { _id: '6ac22b228bc5001570082970', name: 'Kapil Sharma' },
      '6aff5bb3b02c53202181a4ce',
    ],
  };

  assert.equal(
    chatService.isUserMemberOfGroup(populatedGroup, '6ac22b228bc5001570082970', 'STUDENT', 'Kapil Sharma'),
    true
  );
  assert.equal(
    chatService.isUserMemberOfGroup(populatedGroup, '6aff5bb3b02c53202181a4ce', 'STUDENT', 'Aarav'),
    true
  );
  assert.equal(
    chatService.isUserMemberOfGroup(populatedGroup, '670000000000000000000099', 'STUDENT', 'Stranger'),
    false
  );
  assert.equal(
    chatService.isUserMemberOfGroup(populatedGroup, '670000000000000000000010', 'TEACHER', 'Different Display'),
    true
  );
});
