const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Message = require('../src/models/Message');
const Group = require('../src/models/Group');
const Student = require('../src/models/Student');
const Teacher = require('../src/models/Teacher');
const User = require('../src/models/User');
const Admin = require('../src/models/Admin');
const chatService = require('../src/services/chat.service');
const fcmService = require('../src/services/fcm.service');

const leanQuery = (val, onPopulate = null) => ({
  select() {
    return this;
  },
  populate(field) {
    if (typeof onPopulate === 'function') onPopulate(field);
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

test('1. ChatService._enrichMessages preserves real Student, Teacher & Admin ObjectId senderId instead of user_<Name>', async () => {
  const stuId = new mongoose.Types.ObjectId();
  const teachId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const deletedId = new mongoose.Types.ObjectId();
  const grpId = new mongoose.Types.ObjectId();

  const origStuFind = Student.find;
  const origTeachFind = Teacher.find;
  const origUserFind = User.find;
  const origAdminFind = Admin.find;

  try {
    Student.find = () =>
      leanQuery([
        {
          _id: stuId,
          name: 'RAHUL VERMA',
          avatarUrl: '/uploads/rahul.png',
          role: 'STUDENT',
        },
      ]);
    Teacher.find = () =>
      leanQuery([
        {
          _id: teachId,
          name: 'Tripti Mam',
          avatarUrl: '/uploads/tripti.png',
          role: 'TEACHER',
        },
      ]);
    User.find = () => leanQuery([]);
    Admin.find = () =>
      leanQuery([
        {
          _id: adminId,
          name: 'Academy Admin',
          avatarUrl: '/uploads/admin.png',
          role: 'ADMIN',
        },
      ]);

    const enriched = await chatService._enrichMessages([
      {
        _id: new mongoose.Types.ObjectId(),
        groupId: grpId,
        senderId: stuId,
        senderName: 'RAHUL VERMA',
        text: 'Own message from student',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        groupId: grpId,
        senderId: teachId,
        senderName: 'Tripti Mam',
        text: 'Message from teacher',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        groupId: grpId,
        senderId: adminId,
        senderName: 'Academy Admin',
        text: 'Message from admin',
      },
      {
        _id: new mongoose.Types.ObjectId(),
        groupId: grpId,
        senderId: deletedId,
        senderName: 'Former Member',
        text: 'Message from removed user still keeps real ObjectId',
      },
    ]);

    assert.equal(enriched.length, 4);
    assert.equal(enriched[0].senderId._id, stuId.toString());
    assert.equal(enriched[0].senderId.role, 'STUDENT');
    assert.equal(enriched[0].senderAvatar, '/uploads/rahul.png');

    assert.equal(enriched[1].senderId._id, teachId.toString());
    assert.equal(enriched[1].senderId.role, 'TEACHER');

    assert.equal(enriched[2].senderId._id, adminId.toString());
    assert.equal(enriched[2].senderId.role, 'ADMIN');

    assert.equal(enriched[3].senderId._id, deletedId.toString());
    assert.ok(!enriched[0].senderId._id.startsWith('user_'));
    assert.ok(!enriched[3].senderId._id.startsWith('user_'));
  } finally {
    Student.find = origStuFind;
    Teacher.find = origTeachFind;
    User.find = origUserFind;
    Admin.find = origAdminFind;
  }
});

test('2. fetchHistory & createMessageWithStatus do not invoke Mongoose ref:User populate on senderId', async () => {
  const stuId = new mongoose.Types.ObjectId();
  const grpId = new mongoose.Types.ObjectId();
  const msgId = new mongoose.Types.ObjectId();
  const populateFields = [];

  const origMsgFind = Message.find;
  const origMsgCount = Message.countDocuments;
  const origMsgFindById = Message.findById;
  const origMsgCreate = Message.create;
  const origGroupFindById = Group.findById;
  const origStuFindById = Student.findById;
  const origStuFind = Student.find;
  const origTeachFind = Teacher.find;
  const origUserFind = User.find;
  const origAdminFind = Admin.find;
  const origSendChatFcm = fcmService.sendChatMessageNotification;

  try {
    Message.find = () =>
      leanQuery(
        [
          {
            _id: msgId,
            groupId: grpId,
            senderId: stuId,
            senderName: 'RAHUL VERMA',
            type: 'TEXT',
            text: 'History item',
            createdAt: new Date(),
          },
        ],
        (field) => populateFields.push(field)
      );
    Message.countDocuments = async () => 1;
    Message.findById = () =>
      leanQuery(
        {
          _id: msgId,
          groupId: grpId,
          senderId: stuId,
          senderName: 'RAHUL VERMA',
          type: 'TEXT',
          text: 'Created item',
          createdAt: new Date(),
        },
        (field) => populateFields.push(field)
      );
    Message.create = async (doc) => ({ _id: msgId, ...doc });
    Group.findById = () =>
      leanQuery({
        _id: grpId,
        title: 'Normal Batch - A',
        studentIds: [stuId],
        teacherIds: [],
        chatSettings: { chatEnabled: true },
      });
    Student.findById = () => leanQuery({ _id: stuId, name: 'RAHUL VERMA', role: 'STUDENT' });
    Student.find = () => leanQuery([{ _id: stuId, name: 'RAHUL VERMA', role: 'STUDENT' }]);
    Teacher.find = () => leanQuery([]);
    User.find = () => leanQuery([]);
    Admin.find = () => leanQuery([]);
    fcmService.sendChatMessageNotification = async () => {};

    const history = await chatService.fetchHistory(grpId.toString(), { page: 1, limit: 20 });
    assert.equal(history.messages[0].senderId._id, stuId.toString());

    const created = await chatService.createMessageWithStatus(
      grpId.toString(),
      { text: 'Created item', type: 'TEXT' },
      { userId: stuId.toString(), role: 'STUDENT', name: 'RAHUL VERMA' }
    );
    assert.equal(created.message.senderId._id, stuId.toString());
    assert.ok(!populateFields.includes('senderId'), `Expected no .populate("senderId"), got ${populateFields}`);
  } finally {
    Message.find = origMsgFind;
    Message.countDocuments = origMsgCount;
    Message.findById = origMsgFindById;
    Message.create = origMsgCreate;
    Group.findById = origGroupFindById;
    Student.findById = origStuFindById;
    Student.find = origStuFind;
    Teacher.find = origTeachFind;
    User.find = origUserFind;
    Admin.find = origAdminFind;
    fcmService.sendChatMessageNotification = origSendChatFcm;
  }
});

test('3. FCM chat push sets clickAction, dedup tag, and excludes @mention recipients from duplicate batch push', async () => {
  const senderId = new mongoose.Types.ObjectId();
  const mentionedStuId = new mongoose.Types.ObjectId();
  const otherStuId = new mongoose.Types.ObjectId();
  const grpId = new mongoose.Types.ObjectId();
  const msgId = new mongoose.Types.ObjectId();

  const origStuFind = Student.find;
  const origTeachFind = Teacher.find;
  const origUserFind = User.find;
  const origGroupFind = Group.find;
  const origIsReady = fcmService._isMessagingReady;
  const origMulticast = fcmService._sendMulticastDetailed;

  const multicastCalls = [];
  const tokenMentioned = 'tok_mentioned_student_123456';
  const tokenOther = 'tok_other_student_789012';

  try {
    fcmService._isMessagingReady = () => true;
    fcmService._sendMulticastDetailed = async (tokens, payload) => {
      multicastCalls.push({ tokens, payload });
      return { totalSent: tokens.length, mismatchCount: 0 };
    };

    Group.find = () =>
      leanQuery([
        {
          _id: grpId,
          studentIds: [senderId, mentionedStuId, otherStuId],
          teacherIds: [],
          members: [],
        },
      ]);

    Student.find = (query) => {
      // Targeted mention lookup
      if (query?._id?.$in && query._id.$in.some((id) => id.toString() === mentionedStuId.toString())) {
        return leanQuery([{ _id: mentionedStuId, fcmTokens: [tokenMentioned] }]);
      }
      // General dispatchNotification query checks $nin exclusion for [senderId, mentionedStuId]
      const ninList = (query?._id?.$nin || []).map((id) => id.toString());
      assert.ok(ninList.includes(senderId.toString()), 'Expected senderId excluded from batch push');
      assert.ok(ninList.includes(mentionedStuId.toString()), 'Expected mentioned user excluded from batch push');
      return leanQuery([{ _id: otherStuId, fcmTokens: [tokenOther] }]);
    };
    Teacher.find = () => leanQuery([]);
    User.find = () => leanQuery([]);

    await fcmService.sendChatMessageNotification({
      senderId,
      group: { _id: grpId, title: 'Vocal Batch A' },
      message: {
        _id: msgId,
        groupId: grpId,
        senderId,
        senderName: 'Tripti',
        type: 'TEXT',
        text: 'Hello @Aarav please join',
        mentions: [{ userId: mentionedStuId.toString(), name: 'Aarav' }],
      },
    });

    assert.equal(multicastCalls.length, 2);

    const mentionCall = multicastCalls[0];
    assert.deepEqual(mentionCall.tokens, [tokenMentioned]);
    assert.equal(mentionCall.payload.data.type, 'CHAT_MENTION');
    assert.equal(mentionCall.payload.data.messageId, msgId.toString());
    assert.equal(mentionCall.payload.android.notification.clickAction, 'FLUTTER_NOTIFICATION_CLICK');
    assert.equal(mentionCall.payload.android.notification.tag, `chat_msg_${msgId.toString()}`);

    const batchCall = multicastCalls[1];
    assert.deepEqual(batchCall.tokens, [tokenOther]);
    assert.equal(batchCall.payload.data.type, 'CHAT_MESSAGE');
    assert.equal(batchCall.payload.data.messageId, msgId.toString());
    assert.equal(batchCall.payload.android.notification.clickAction, 'FLUTTER_NOTIFICATION_CLICK');
    assert.equal(batchCall.payload.android.notification.tag, `chat_msg_${msgId.toString()}`);
  } finally {
    Student.find = origStuFind;
    Teacher.find = origTeachFind;
    User.find = origUserFind;
    Group.find = origGroupFind;
    fcmService._isMessagingReady = origIsReady;
    fcmService._sendMulticastDetailed = origMulticast;
  }
});
