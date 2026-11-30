const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');
const mongoose = require('mongoose');
const { WebSocket } = require('ws');

const Student = require('../src/models/Student');
const Teacher = require('../src/models/Teacher');
const Admin = require('../src/models/Admin');
const User = require('../src/models/User');
const Message = require('../src/models/Message');
const chatService = require('../src/services/chat.service');
const chatController = require('../src/controllers/chat.controller');
const { initSocket } = require('../src/config/socket');
const { findAccountById } = require('../src/utils/userLocator');
const { resolveRateLimitKey } = require('../src/middleware/rate_limit.middleware');
const jwtHelper = require('../src/utils/jwtHelper');

const makeChainableQuery = (doc, tracker) => ({
  select(fields) {
    if (tracker) tracker.selected = fields;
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
    if (tracker) tracker.leaned = true;
    return Promise.resolve(doc);
  },
  then(resolve, reject) {
    return Promise.resolve(doc).then(resolve, reject);
  },
});

test('1. userLocator.findAccountById uses roleHint + light select/lean to run 1 query instead of 4', async () => {
  const userId = new mongoose.Types.ObjectId();
  const orig = {
    StudentFindById: Student.findById,
    TeacherFindById: Teacher.findById,
    AdminFindById: Admin.findById,
    UserFindById: User.findById,
  };

  let studentCalls = 0;
  let teacherCalls = 0;
  let adminCalls = 0;
  let userCalls = 0;
  const studentTracker = {};

  try {
    Student.findById = () => {
      studentCalls++;
      return makeChainableQuery(
        { _id: userId, name: 'Aarav', role: 'STUDENT', status: 'Active', isActive: true },
        studentTracker
      );
    };
    Teacher.findById = () => {
      teacherCalls++;
      return makeChainableQuery(null);
    };
    Admin.findById = () => {
      adminCalls++;
      return makeChainableQuery(null);
    };
    User.findById = () => {
      userCalls++;
      return makeChainableQuery(null);
    };

    const res = await findAccountById(userId.toString(), {
      includeDevAdmin: false,
      roleHint: 'STUDENT',
      lean: true,
    });

    assert.ok(res);
    assert.equal(res.type, 'STUDENT');
    assert.equal(studentCalls, 1);
    assert.equal(teacherCalls, 0);
    assert.equal(adminCalls, 0);
    assert.equal(userCalls, 0);
    assert.equal(studentTracker.leaned, true);
    assert.ok(studentTracker.selected.includes('status'));
  } finally {
    Student.findById = orig.StudentFindById;
    Teacher.findById = orig.TeacherFindById;
    Admin.findById = orig.AdminFindById;
    User.findById = orig.UserFindById;
  }
});

test('2. markGroupMessagesAsRead sends group_updated ONLY to reader user, never globally to other batches', async () => {
  const readerId = new mongoose.Types.ObjectId().toString();
  const bystanderId = new mongoose.Types.ObjectId().toString();
  const groupIdA = new mongoose.Types.ObjectId().toString();
  const groupIdB = new mongoose.Types.ObjectId().toString();
  const msgId = new mongoose.Types.ObjectId();

  const httpServer = http.createServer();
  const io = initSocket(httpServer);

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;

  const readerToken = jwtHelper.generateAccessToken({ userId: readerId, role: 'STUDENT' });
  const bystanderToken = jwtHelper.generateAccessToken({ userId: bystanderId, role: 'STUDENT' });

  const readerEvents = [];
  const bystanderEvents = [];

  const connectClient = (token, groupToJoin, eventSink) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString());
        eventSink.push(parsed);
        if (parsed.event === 'connected') {
          ws.send(JSON.stringify({ action: 'join', groupId: groupToJoin }));
        } else if (parsed.event === 'joined') {
          resolve(ws);
        }
      });
      ws.on('error', reject);
    });

  const orig = {
    MessageFind: Message.find,
    MessageUpdateMany: Message.updateMany,
  };

  let wsReader = null;
  let wsBystander = null;
  try {
    wsReader = await connectClient(readerToken, groupIdA, readerEvents);
    wsBystander = await connectClient(bystanderToken, groupIdB, bystanderEvents);

    Message.find = () => makeChainableQuery([{ _id: msgId }]);
    Message.updateMany = async () => ({ modifiedCount: 1 });

    await chatService.markGroupMessagesAsRead(groupIdA, {
      userId: readerId,
      name: 'Reader Student',
      role: 'STUDENT',
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.ok(
      readerEvents.some((e) => e.event === 'group_updated' && e.data?.groupId === groupIdA && e.data?.unreadCount === 0),
      'Reader should receive targeted group_updated unreadCount=0'
    );
    assert.equal(
      bystanderEvents.some((e) => e.event === 'group_updated' || e.event === 'message_read_update'),
      false,
      'Bystander in another batch must NOT receive global group_updated or message_read_update'
    );
  } finally {
    Message.find = orig.MessageFind;
    Message.updateMany = orig.MessageUpdateMany;
    if (wsReader) wsReader.close();
    if (wsBystander) wsBystander.close();
    if (io) io.close();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('3. fetchHistory delta mode uses .lean() without running duplicate countDocuments scan', async () => {
  const groupId = new mongoose.Types.ObjectId().toString();
  const orig = {
    MessageFind: Message.find,
    MessageCount: Message.countDocuments,
  };

  let countCalled = 0;
  const tracker = {};
  try {
    Message.find = () => makeChainableQuery([], tracker);
    Message.countDocuments = async () => {
      countCalled++;
      return 0;
    };

    const res = await chatService.fetchHistory(groupId, {
      after: '2026-11-29T10:00:00.000Z',
      limit: 50,
    });

    assert.equal(tracker.leaned, true);
    assert.equal(countCalled, 0);
    assert.equal(res.delta, true);
  } finally {
    Message.find = orig.MessageFind;
    Message.countDocuments = orig.MessageCount;
  }
});

test('4. resolveRateLimitKey isolates authenticated users behind a shared academy Wi-Fi IP', () => {
  const t1 = jwtHelper.generateAccessToken({ userId: 'student_1', role: 'STUDENT' });
  const t2 = jwtHelper.generateAccessToken({ userId: 'student_2', role: 'STUDENT' });

  const key1 = resolveRateLimitKey({ ip: '203.0.113.10', headers: { authorization: `Bearer ${t1}` } });
  const key2 = resolveRateLimitKey({ ip: '203.0.113.10', headers: { authorization: `Bearer ${t2}` } });
  const anonKey = resolveRateLimitKey({ ip: '203.0.113.10', headers: {} });

  assert.equal(key1, 'user:student_1');
  assert.equal(key2, 'user:student_2');
  assert.equal(anonKey, '203.0.113.10');
});

test('5. uploadStream handles empty streams cleanly via finish event without hanging', async () => {
  const req = new EventEmitter();
  req.headers = { 'x-file-name': 'tiny.txt', 'x-file-type': 'text/plain', 'x-forwarded-proto': 'http' };
  req.get = () => '127.0.0.1:5000';
  req.pause = () => {};
  req.resume = () => {};
  req.isPaused = () => false;

  const res = new EventEmitter();
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res.body = null;
  res.status = function (code) {
    this.statusCode = code;
    return this;
  };
  res.json = function (payload) {
    this.body = payload;
    this.writableEnded = true;
    return this;
  };

  let nextErr = null;
  chatController.uploadStream(req, res, (e) => {
    nextErr = e;
  });

  req.emit('end');
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(nextErr, null);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
});
