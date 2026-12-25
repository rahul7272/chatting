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

test('group lifecycle: Draft/Inactive creation, listGroups/getGroupById visibility, Paused read-only, and bulk updates', async () => {
  const controllerPath = require.resolve('../src/controllers/group.controller');
  const originalLoad = Module._load;
  delete require.cache[controllerPath];

  const capturedFilters = [];
  const emittedUserEvents = [];
  let createdDocs = [];
  let bulkUpdateArgs = null;

  const sampleGroups = [
    {
      _id: '660000000000000000000101',
      title: 'Live Vocal',
      code: 'LIVE-1',
      subject: 'Vocal',
      status: 'Active',
      isActive: true,
      teacherId: '670000000000000000000010',
      teacherIds: ['670000000000000000000010'],
      studentIds: ['670000000000000000000020'],
      activityLogs: [],
      recordings: [],
      resources: [],
    },
    {
      _id: '660000000000000000000102',
      title: 'Paused Tabla',
      code: 'PAUSE-1',
      subject: 'Tabla',
      status: 'Paused',
      isActive: false,
      teacherId: '670000000000000000000010',
      teacherIds: ['670000000000000000000010'],
      studentIds: ['670000000000000000000020'],
      activityLogs: [],
      recordings: [],
      resources: [],
      saveCalled: false,
      async save() {
        this.saveCalled = true;
        return this;
      },
    },
    {
      _id: '660000000000000000000103',
      title: 'Draft Sitara',
      code: 'DRAFT-1',
      subject: 'Sitar',
      status: 'Draft',
      isActive: false,
      teacherId: '670000000000000000000010',
      teacherIds: ['670000000000000000000010'],
      studentIds: ['670000000000000000000020'],
      activityLogs: [],
    },
    {
      _id: '660000000000000000000104',
      title: 'Inactive Guitar',
      code: 'INACT-1',
      subject: 'Guitar',
      status: 'Inactive',
      isActive: false,
      teacherId: '670000000000000000000010',
      teacherIds: ['670000000000000000000010'],
      studentIds: ['670000000000000000000020'],
      activityLogs: [],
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

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === controllerPath) {
      if (request === '../models/Group') {
        return {
          find(filter = {}) {
            capturedFilters.push(filter);
            const matched = sampleGroups.filter((g) => {
              if (filter.status && g.status !== filter.status) return false;
              const isMobileVisibilityClause =
                Array.isArray(filter.$and) &&
                filter.$and.some(
                  (c) =>
                    Array.isArray(c.$or) &&
                    c.$or.some((o) => o.status && Array.isArray(o.status.$in))
                );
              if (isMobileVisibilityClause && !['Active', 'Paused'].includes(g.status)) {
                return false;
              }
              return true;
            });
            return makeChain(matched);
          },
          countDocuments: async () => sampleGroups.length,
          findOne: async () => null,
          findById(id) {
            const doc = sampleGroups.find((g) => g._id === id) || null;
            return makeChain(doc);
          },
          create: async (doc) => {
            const created = { _id: `66000000000000000000020${createdDocs.length}`, ...doc };
            createdDocs.push(created);
            sampleGroups.push(created);
            return created;
          },
          updateMany: async (query, update) => {
            bulkUpdateArgs = { query, update };
            return { modifiedCount: query._id.$in.length };
          },
        };
      }
      if (request === '../models/Teacher') {
        return {
          findById: () => makeChain({ _id: '670000000000000000000010', name: 'Test Teacher' }),
          countDocuments: async () => 1,
        };
      }
      if (request === '../models/User') {
        return { findById: () => makeChain(null) };
      }
      if (request === '../models/Student') {
        return { countDocuments: async () => 1 };
      }
      if (request === '../models/Message') {
        return { aggregate: async () => [] };
      }
      if (request === '../models/Notification') {
        return { create: async () => null };
      }
      if (request === '../config/socket') {
        return {
          broadcast: () => {},
          broadcastToUsers: (ev, data, userIds) => emittedUserEvents.push({ ev, userIds }),
        };
      }
      if (request === '../services/chat.service') {
        return { sendSystemMessage: () => {} };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const groupController = require('../src/controllers/group.controller');

    // 1. Admin creates batch directly with Initial Status = Inactive
    const resCreateInactive = createMockRes();
    await groupController.createGroup(
      {
        user: { userId: '670000000000000000000001', role: 'ADMIN', name: 'Admin' },
        body: { title: 'Dormant Batch', code: 'DORM-1', subject: 'Flute', status: 'Inactive' },
      },
      resCreateInactive,
      (err) => { throw err; }
    );
    assert.equal(resCreateInactive.statusCode, 201);
    assert.equal(createdDocs[0].status, 'Inactive');
    assert.equal(createdDocs[0].isActive, false);

    // 2. Teacher listGroups sees ONLY Active & Paused (Draft & Inactive hidden)
    const resTeacherList = createMockRes();
    await groupController.listGroups(
      { user: { userId: '670000000000000000000010', role: 'TEACHER' }, query: {} },
      resTeacherList,
      (err) => { throw err; }
    );
    assert.deepEqual(
      resTeacherList.payload.data.groups.map((g) => g.status).sort(),
      ['Active', 'Paused']
    );

    // 3. Student listGroups sees ONLY Active & Paused (Draft & Inactive hidden)
    const resStudentList = createMockRes();
    await groupController.listGroups(
      { user: { userId: '670000000000000000000020', role: 'STUDENT' }, query: {} },
      resStudentList,
      (err) => { throw err; }
    );
    assert.deepEqual(
      resStudentList.payload.data.groups.map((g) => g.status).sort(),
      ['Active', 'Paused']
    );

    // 4. getGroupById hides Draft and Inactive from Teachers & Students, allows Admin
    const resDraftTeacher = createMockRes();
    await groupController.getGroupById(
      { params: { id: '660000000000000000000103' }, user: { userId: '670000000000000000000010', role: 'TEACHER' } },
      resDraftTeacher,
      (err) => { throw err; }
    );
    assert.equal(resDraftTeacher.statusCode, 404);

    const resInactiveAdmin = createMockRes();
    await groupController.getGroupById(
      { params: { id: '660000000000000000000104' }, user: { userId: '670000000000000000000001', role: 'ADMIN' } },
      resInactiveAdmin,
      (err) => { throw err; }
    );
    assert.equal(resInactiveAdmin.statusCode, 200);

    // 5. Teacher cannot add recordings or resources when batch is Paused
    const resPausedRec = createMockRes();
    await groupController.addRecording(
      {
        params: { id: '660000000000000000000102' },
        user: { userId: '670000000000000000000010', role: 'TEACHER', name: 'Teacher' },
        body: { title: 'Test Rec', url: 'https://youtu.be/test' },
      },
      resPausedRec,
      (err) => { throw err; }
    );
    assert.equal(resPausedRec.statusCode, 403);

    const resPausedNote = createMockRes();
    await groupController.addResource(
      {
        params: { id: '660000000000000000000102' },
        user: { userId: '670000000000000000000010', role: 'TEACHER', name: 'Teacher' },
        body: { title: 'Test Note' },
      },
      resPausedNote,
      (err) => { throw err; }
    );
    assert.equal(resPausedNote.statusCode, 403);

    // 6. Bulk PAUSE sets isActive: false cleanly
    const resBulkPause = createMockRes();
    await groupController.bulkUpdateGroups(
      {
        user: { userId: '670000000000000000000001', role: 'ADMIN' },
        body: { groupIds: ['660000000000000000000101'], action: 'PAUSE' },
      },
      resBulkPause,
      (err) => { throw err; }
    );
    assert.equal(resBulkPause.statusCode, 200);
    assert.deepEqual(bulkUpdateArgs.update.$set, { status: 'Paused', isActive: false });

    // 7. Stats expose per-status breakdown counts
    const resStats = createMockRes();
    await groupController.getGroupStats({}, resStats, (err) => { throw err; });
    assert.equal(resStats.payload.data.stats.activeGroups, 1);
    assert.equal(resStats.payload.data.stats.pausedGroups, 1);
    assert.equal(resStats.payload.data.stats.draftGroups, 1);
    assert.equal(resStats.payload.data.stats.onlyInactiveGroups, 2);
  } finally {
    Module._load = originalLoad;
    delete require.cache[controllerPath];
  }
});

test('chatService blocks messaging, poll voting, reactions, editing, pinning, forwarding & scheduling when batch is Paused', async () => {
  const servicePath = require.resolve('../src/services/chat.service');
  const originalLoad = Module._load;
  delete require.cache[servicePath];

  const pausedGroup = {
    _id: '660000000000000000000301',
    title: 'Paused Vocal',
    status: 'Paused',
    isActive: false,
    teacherId: '670000000000000000000010',
    teacherIds: ['670000000000000000000010'],
    studentIds: ['670000000000000000000020'],
    chatSettings: { chatEnabled: true, pollsEnabled: true },
  };

  const pollMsg = {
    _id: '680000000000000000000001',
    groupId: pausedGroup._id,
    senderId: '670000000000000000000010',
    type: 'POLL',
    text: 'Class timing?',
    pollData: { question: 'Class timing?', options: [{ text: '6 PM', votes: [], voters: [] }], closed: false },
  };

  const makeChain = (data) => ({
    select() { return this; },
    lean() { return Promise.resolve(data); },
    then(resolve, reject) { return Promise.resolve(data).then(resolve, reject); },
  });

  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === servicePath) {
      if (request === '../models/Group') {
        return { findById: () => makeChain(pausedGroup) };
      }
      if (request === '../models/Message') {
        return { findById: () => makeChain(pollMsg) };
      }
      if (request === '../models/Student') {
        return {
          findById: (id) =>
            makeChain(
              String(id) === '670000000000000000000020'
                ? { _id: '670000000000000000000020', name: 'Student', role: 'STUDENT' }
                : null
            ),
        };
      }
      if (request === '../models/Teacher') {
        return {
          findById: (id) =>
            makeChain(
              String(id) === '670000000000000000000010'
                ? { _id: '670000000000000000000010', name: 'Teacher', role: 'TEACHER' }
                : null
            ),
        };
      }
      if (request === '../models/User') {
        return { findById: () => makeChain(null) };
      }
      if (request === '../models/Admin') {
        return { findById: () => makeChain(null) };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const chatService = require('../src/services/chat.service');

    await assert.rejects(
      () => chatService.createMessageWithStatus(
        pausedGroup._id,
        { text: 'Hello teacher', type: 'TEXT' },
        { userId: '670000000000000000000020', role: 'STUDENT', name: 'Student' }
      ),
      /paused by administrator/i
    );

    await assert.rejects(
      () => chatService.createMessageWithStatus(
        pausedGroup._id,
        { text: 'Teacher announcement', type: 'TEXT' },
        { userId: '670000000000000000000010', role: 'TEACHER', name: 'Teacher' }
      ),
      /paused by administrator/i
    );

    await assert.rejects(
      () => chatService.votePoll(pollMsg._id, 0, { userId: '670000000000000000000020', role: 'STUDENT' }),
      /paused by administrator/i
    );

    await assert.rejects(
      () => chatService.toggleReaction(pollMsg._id, '👍', { userId: '670000000000000000000020', role: 'STUDENT' }),
      /paused by administrator/i
    );

    await assert.rejects(
      () => chatService.editMessage(pollMsg._id, 'Edited', { userId: '670000000000000000000010', role: 'TEACHER' }),
      /paused by administrator/i
    );

    await assert.rejects(
      () => chatService.togglePin(pollMsg._id, { userId: '670000000000000000000010', role: 'TEACHER' }),
      /paused by administrator/i
    );

    await assert.rejects(
      () => chatService.scheduleMessage(
        pausedGroup._id,
        { text: 'Reminder', scheduledFor: new Date(Date.now() + 60000).toISOString() },
        { userId: '670000000000000000000010', role: 'TEACHER' }
      ),
      /paused by administrator/i
    );

    await assert.rejects(
      () => chatService.forwardMessage(
        pollMsg._id,
        [pausedGroup._id],
        { userId: '670000000000000000000020', role: 'STUDENT' }
      ),
      /disabled by administrator/i
    );
  } finally {
    Module._load = originalLoad;
    delete require.cache[servicePath];
  }
});
