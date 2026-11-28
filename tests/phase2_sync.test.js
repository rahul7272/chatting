const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Message = require('../src/models/Message');
const Group = require('../src/models/Group');
const Student = require('../src/models/Student');
const Teacher = require('../src/models/Teacher');
const User = require('../src/models/User');
const chatService = require('../src/services/chat.service');
const chatController = require('../src/controllers/chat.controller');
const syncController = require('../src/controllers/sync.controller');
const fcmService = require('../src/services/fcm.service');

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
  populate() {
    return this;
  },
  sort() {
    return this;
  },
  skip() {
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

test('1. Message schema defines clientTempId, partial unique idempotency index, and updatedAt delta index', () => {
  assert.ok(Message.schema.path('clientTempId'));
  const indexes = Message.schema.indexes();

  const tempIdIdx = indexes.find(
    ([fields]) => fields.groupId === 1 && fields.senderId === 1 && fields.clientTempId === 1
  );
  assert.ok(tempIdIdx, 'Expected compound { groupId, senderId, clientTempId } index');
  assert.equal(tempIdIdx[1].unique, true);
  assert.deepEqual(tempIdIdx[1].partialFilterExpression, {
    clientTempId: { $type: 'string', $gt: '' },
  });

  const deltaIdx = indexes.find(([fields]) => fields.groupId === 1 && fields.updatedAt === -1);
  assert.ok(deltaIdx, 'Expected { groupId: 1, updatedAt: -1 } index for delta sync');
});

test('2. createMessageWithStatus deduplicates by clientTempId, enforces membership, and handles 11000 race', async () => {
  const studentId = new mongoose.Types.ObjectId();
  const groupId = new mongoose.Types.ObjectId();
  const outsiderId = new mongoose.Types.ObjectId();
  const msgId = new mongoose.Types.ObjectId();

  const stubs = {
    StudentFindById: Student.findById,
    TeacherFindById: Teacher.findById,
    UserFindById: User.findById,
    GroupFindById: Group.findById,
    MessageFindOne: Message.findOne,
    MessageFindById: Message.findById,
    MessageCreate: Message.create,
    fcmChat: fcmService.sendChatMessageNotification,
  };

  const mockGroup = {
    _id: groupId,
    studentIds: [studentId],
    teacherIds: [],
    chatSettings: { chatEnabled: true, pollsEnabled: true },
  };
  let createdCount = 0;
  let storedDoc = null;

  try {
    Student.findById = (id) =>
      leanQuery(
        id?.toString() === studentId.toString()
          ? { _id: studentId, name: 'Aarav', role: 'STUDENT', status: 'Active', isActive: true }
          : null
      );
    Teacher.findById = () => leanQuery(null);
    User.findById = () => leanQuery(null);
    Group.findById = async () => mockGroup;
    fcmService.sendChatMessageNotification = async () => {};

    Message.findOne = () => leanQuery(storedDoc);
    Message.findById = () => leanQuery(storedDoc);
    Message.create = async (doc) => {
      createdCount++;
      storedDoc = {
        ...doc,
        _id: msgId,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return storedDoc;
    };

    // First send inserts once
    const first = await chatService.createMessageWithStatus(
      groupId.toString(),
      { text: 'Hello offline', clientTempId: 'temp_abc_1' },
      { userId: studentId.toString(), role: 'STUDENT', name: 'Aarav' }
    );
    assert.equal(first.deduplicated, false);
    assert.equal(createdCount, 1);
    assert.equal(first.message.clientTempId, 'temp_abc_1');

    // Second send with identical clientTempId returns existing doc via sendMessage controller (HTTP 200)
    const resDup = createMockRes();
    await chatController.sendMessage(
      {
        params: { groupId: groupId.toString() },
        headers: {},
        body: { text: 'Hello offline', clientTempId: 'temp_abc_1' },
        user: { userId: studentId.toString(), role: 'STUDENT', name: 'Aarav' },
      },
      resDup,
      (e) => {
        throw e;
      }
    );
    assert.equal(resDup.statusCode, 200);
    assert.equal(resDup.body.data.deduplicated, true);
    assert.equal(createdCount, 1);

    // Non-member student is blocked with 403
    const resOutsider = createMockRes();
    await chatController.sendMessage(
      {
        params: { groupId: groupId.toString() },
        headers: {},
        body: { text: 'Sneak in', clientTempId: 'temp_outsider' },
        user: { userId: outsiderId.toString(), role: 'STUDENT', name: 'Stranger' },
      },
      resOutsider,
      (e) => {
        throw e;
      }
    );
    assert.equal(resOutsider.statusCode, 403);

    // Concurrent race producing Mongo E11000 resolves cleanly to existing winner
    let calls = 0;
    Message.findOne = () => leanQuery(calls === 0 ? null : storedDoc);
    Message.create = async () => {
      calls++;
      const dupErr = new Error('E11000 duplicate key error');
      dupErr.code = 11000;
      throw dupErr;
    };
    const race = await chatService.createMessageWithStatus(
      groupId.toString(),
      { text: 'Hello offline', clientTempId: 'temp_abc_1' },
      { userId: studentId.toString(), role: 'STUDENT', name: 'Aarav' }
    );
    assert.equal(race.deduplicated, true);
    assert.equal(race.message._id.toString(), msgId.toString());
  } finally {
    Student.findById = stubs.StudentFindById;
    Teacher.findById = stubs.TeacherFindById;
    User.findById = stubs.UserFindById;
    Group.findById = stubs.GroupFindById;
    Message.findOne = stubs.MessageFindOne;
    Message.findById = stubs.MessageFindById;
    Message.create = stubs.MessageCreate;
    fcmService.sendChatMessageNotification = stubs.fcmChat;
  }
});

test('3. fetchHistory and getMessages support incremental delta cursor (?after=) and deletedIds', async () => {
  const groupId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();
  const activeId = new mongoose.Types.ObjectId();
  const deletedId = new mongoose.Types.ObjectId();

  const orig = {
    MessageFind: Message.find,
    MessageCount: Message.countDocuments,
    StudentFind: Student.find,
    TeacherFind: Teacher.find,
    UserFind: User.find,
  };

  let capturedFilter = null;
  try {
    Message.find = (filter) => {
      capturedFilter = filter;
      return leanQuery([
        {
          _id: activeId,
          groupId,
          senderId: { _id: studentId, name: 'Meera', role: 'STUDENT' },
          senderName: 'Meera',
          text: 'Missed msg',
          type: 'TEXT',
          isDeleted: false,
          seenBy: [],
          readBy: [],
          createdAt: new Date('2026-11-28T10:05:00.000Z'),
          updatedAt: new Date('2026-11-28T10:05:00.000Z'),
        },
        {
          _id: deletedId,
          groupId,
          senderId: studentId,
          senderName: 'Meera',
          text: '',
          type: 'TEXT',
          isDeleted: true,
          seenBy: [],
          readBy: [],
          createdAt: new Date('2026-11-28T10:02:00.000Z'),
          updatedAt: new Date('2026-11-28T10:06:00.000Z'),
        },
      ]);
    };
    Message.countDocuments = async () => 2;
    Student.find = () => leanQuery([]);
    Teacher.find = () => leanQuery([]);
    User.find = () => leanQuery([]);

    // Invalid cursor returns 400
    const resBad = createMockRes();
    await chatController.getMessages(
      { params: { groupId: groupId.toString() }, query: { after: 'not-a-date' }, user: { userId: studentId.toString() } },
      resBad,
      (e) => {
        throw e;
      }
    );
    assert.equal(resBad.statusCode, 400);

    // Valid after cursor returns active messages + deletedIds + serverTimestamp
    const resOk = createMockRes();
    await chatController.getMessages(
      {
        params: { groupId: groupId.toString() },
        query: { after: '2026-11-28T10:00:00.000Z' },
        user: { userId: studentId.toString() },
      },
      resOk,
      (e) => {
        throw e;
      }
    );
    assert.equal(resOk.statusCode, 200);
    assert.equal(resOk.body.data.delta, true);
    assert.equal(resOk.body.data.messages.length, 1);
    assert.equal(resOk.body.data.messages[0]._id.toString(), activeId.toString());
    assert.deepEqual(resOk.body.data.deletedIds, [deletedId.toString()]);
    assert.ok(resOk.body.data.serverTimestamp);
    assert.ok(capturedFilter.$or, 'Expected updatedAt/createdAt $gt cursor filter');
  } finally {
    Message.find = orig.MessageFind;
    Message.countDocuments = orig.MessageCount;
    Student.find = orig.StudentFind;
    Teacher.find = orig.TeacherFind;
    User.find = orig.UserFind;
  }
});

test('4. syncController persists ordered batch ops, classifies permanent vs transient errors, and guards deltas by membership', async () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const groupId = new mongoose.Types.ObjectId().toString();
  const forbiddenGroupId = new mongoose.Types.ObjectId().toString();
  const msgId = new mongoose.Types.ObjectId().toString();

  const orig = {
    createMessageWithStatus: chatService.createMessageWithStatus,
    toggleReaction: chatService.toggleReaction,
    votePoll: chatService.votePoll,
    markGroupMessagesAsRead: chatService.markGroupMessagesAsRead,
    fetchHistory: chatService.fetchHistory,
    GroupFindById: Group.findById,
  };

  try {
    // 1. Missing auth -> 401
    const resUnauth = createMockRes();
    await syncController.processSyncBatch({ body: { items: [] } }, resUnauth);
    assert.equal(resUnauth.statusCode, 401);

    // 2. Real batch execution: 1 SEND_MESSAGE success + 1 TOGGLE_REACTION permanent failure + 1 transient failure
    let sendCall = 0;
    chatService.createMessageWithStatus = async (gid, payload, actor) => {
      sendCall++;
      assert.equal(actor.userId, userId);
      assert.equal(payload.clientTempId, 'temp_sync_1');
      return {
        message: { _id: msgId, groupId: gid, text: payload.text, clientTempId: 'temp_sync_1' },
        deduplicated: false,
      };
    };
    chatService.toggleReaction = async () => {
      throw new Error('Message not found.');
    };
    chatService.votePoll = async () => {
      throw new Error('MongoNetworkTimeoutError');
    };
    chatService.markGroupMessagesAsRead = async () => ({ markedCount: 4 });
    chatService.fetchHistory = async (gid) => ({
      messages: [{ _id: msgId, groupId: gid, text: 'Delta msg' }],
      deletedIds: [],
      serverTimestamp: '2026-11-28T12:00:00.000Z',
      pagination: { hasMore: false },
    });
    Group.findById = (gid) =>
      leanQuery(
        gid.toString() === groupId
          ? { _id: groupId, studentIds: [userId], teacherIds: [] }
          : { _id: forbiddenGroupId, studentIds: [], teacherIds: [] }
      );

    const resBatch = createMockRes();
    await syncController.processSyncBatch(
      {
        user: { userId, role: 'STUDENT', name: 'Riya' },
        body: {
          items: [
            {
              opId: 'op_1',
              type: 'SEND_MESSAGE',
              groupId,
              clientTempId: 'temp_sync_1',
              payload: { text: 'Queued offline note' },
            },
            {
              opId: 'op_2',
              type: 'TOGGLE_REACTION',
              groupId,
              messageId: msgId,
              payload: { emoji: '👍' },
            },
            {
              opId: 'op_3',
              type: 'VOTE_POLL',
              groupId,
              messageId: msgId,
              payload: { optionIndex: 1 },
            },
            {
              opId: 'op_4',
              type: 'MARK_READ',
              groupId,
            },
          ],
          deltas: {
            [groupId]: '2026-11-28T11:00:00.000Z',
            [forbiddenGroupId]: '2026-11-28T11:00:00.000Z',
          },
        },
      },
      resBatch
    );

    assert.equal(resBatch.statusCode, 200);
    assert.equal(sendCall, 1);
    assert.equal(resBatch.body.data.syncedCount, 2);
    assert.equal(resBatch.body.data.failedCount, 2);

    const r1 = resBatch.body.data.results.find((r) => r.opId === 'op_1');
    const r2 = resBatch.body.data.results.find((r) => r.opId === 'op_2');
    const r3 = resBatch.body.data.results.find((r) => r.opId === 'op_3');
    const r4 = resBatch.body.data.results.find((r) => r.opId === 'op_4');

    assert.equal(r1.status, 'SYNCED');
    assert.equal(r1.serverId, msgId);
    assert.equal(r2.status, 'FAILED');
    assert.equal(r2.retryable, false);
    assert.equal(r3.status, 'FAILED');
    assert.equal(r3.retryable, true);
    assert.equal(r4.status, 'SYNCED');

    // Authorized batch returned delta updates; unauthorized batch was excluded
    assert.ok(resBatch.body.data.deltaUpdates[groupId]);
    assert.equal(resBatch.body.data.deltaUpdates[forbiddenGroupId], undefined);

    // 3. Direct pullDeltas rejects non-member with 403
    const resDeltaForbidden = createMockRes();
    await syncController.pullDeltas(
      {
        user: { userId, role: 'STUDENT', name: 'Riya' },
        query: { groupId: forbiddenGroupId, after: '2026-11-28T11:00:00.000Z' },
      },
      resDeltaForbidden,
      (e) => {
        throw e;
      }
    );
    assert.equal(resDeltaForbidden.statusCode, 403);
  } finally {
    chatService.createMessageWithStatus = orig.createMessageWithStatus;
    chatService.toggleReaction = orig.toggleReaction;
    chatService.votePoll = orig.votePoll;
    chatService.markGroupMessagesAsRead = orig.markGroupMessagesAsRead;
    chatService.fetchHistory = orig.fetchHistory;
    Group.findById = orig.GroupFindById;
  }
});
