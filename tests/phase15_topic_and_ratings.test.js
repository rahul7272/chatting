const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Attendance = require('../src/models/Attendance');
const ClassSessionTopic = require('../src/models/ClassSessionTopic');
const TeacherRating = require('../src/models/TeacherRating');
const Group = require('../src/models/Group');
const Student = require('../src/models/Student');
const Teacher = require('../src/models/Teacher');
const User = require('../src/models/User');
const Message = require('../src/models/Message');
const AuditLog = require('../src/models/AuditLog');
const attendanceController = require('../src/controllers/attendance.controller');
const ratingController = require('../src/controllers/rating.controller');
const {
  resolveSessionWindowForDate,
  computeEndedClassOccurrence,
} = require('../src/utils/classScheduleTime');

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
  populate() {
    return this;
  },
  select() {
    return this;
  },
  sort() {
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

function stubMethod(obj, method, fn) {
  const original = obj[method];
  obj[method] = fn;
  return () => {
    obj[method] = original;
  };
}

test('Item 51: updateSessionTopic validates teacher ownership, saves ClassSessionTopic, propagates to Attendance, and posts Batch Chat message only when requested', async () => {
  const restorers = [];
  try {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const otherTeacherId = new mongoose.Types.ObjectId().toString();
    const groupId = new mongoose.Types.ObjectId().toString();
    const todayStr = new Date().toISOString().split('T')[0];

    let savedTopicPayload = null;
    let updatedAttendanceTopics = null;
    const chatMessagesCreated = [];

    restorers.push(
      stubMethod(Group, 'findById', async () => ({
        _id: groupId,
        title: 'Hindustani Vocal Batch',
        teacherId,
        teacherIds: [teacherId],
        teacherName: 'Pandit Joshi',
      }))
    );
    restorers.push(
      stubMethod(ClassSessionTopic, 'findOneAndUpdate', async (_q, update) => {
        savedTopicPayload = update.$set;
        return { _id: new mongoose.Types.ObjectId(), ...update.$set };
      })
    );
    restorers.push(
      stubMethod(Attendance, 'updateMany', async (_q, update) => {
        updatedAttendanceTopics = update.$set;
        return { modifiedCount: 2 };
      })
    );
    restorers.push(
      stubMethod(Message, 'create', async (doc) => {
        chatMessagesCreated.push(doc);
        return { _id: new mongoose.Types.ObjectId(), ...doc };
      })
    );
    restorers.push(stubMethod(AuditLog, 'create', async () => ({ _id: new mongoose.Types.ObjectId() })));

    // 1. Unassigned teacher blocked
    const forbiddenRes = createMockRes();
    await attendanceController.updateSessionTopic(
      {
        user: { userId: otherTeacherId, role: 'TEACHER', name: 'Other' },
        body: { groupId, classDate: todayStr, topic: 'Unauthorized' },
        ip: '127.0.0.1',
        get: () => 'node-test',
      },
      forbiddenRes,
      (err) => assert.fail(err)
    );
    assert.equal(forbiddenRes.statusCode, 403);

    // 2. Assigned teacher saves topic without sharing to chat
    const resNoShare = createMockRes();
    await attendanceController.updateSessionTopic(
      {
        user: { userId: teacherId, role: 'TEACHER', name: 'Pandit Joshi' },
        body: {
          groupId,
          classDate: todayStr,
          topic: 'Raag Yaman Aroha-Avroha & Bandish',
          shareToChat: false,
        },
        ip: '127.0.0.1',
        get: () => 'node-test',
      },
      resNoShare,
      (err) => assert.fail(err)
    );
    assert.equal(resNoShare.statusCode, 200);
    assert.equal(resNoShare.body.data.topic, 'Raag Yaman Aroha-Avroha & Bandish');
    assert.equal(resNoShare.body.data.sharedToChat, false);
    assert.equal(savedTopicPayload.topic, 'Raag Yaman Aroha-Avroha & Bandish');
    assert.equal(updatedAttendanceTopics.topic, 'Raag Yaman Aroha-Avroha & Bandish');
    assert.equal(chatMessagesCreated.length, 0);

    // 3. Assigned teacher saves with shareToChat=true -> posts batch chat message
    const resShared = createMockRes();
    await attendanceController.updateSessionTopic(
      {
        user: { userId: teacherId, role: 'TEACHER', name: 'Pandit Joshi' },
        body: {
          groupId,
          classDate: todayStr,
          topic: 'Raag Yaman Alaap + Teen Taal',
          shareToChat: true,
        },
        ip: '127.0.0.1',
        get: () => 'node-test',
      },
      resShared,
      (err) => assert.fail(err)
    );
    assert.equal(resShared.statusCode, 200);
    assert.equal(resShared.body.data.sharedToChat, true);
    assert.equal(chatMessagesCreated.length, 1);
    assert.match(chatMessagesCreated[0].text, /Raag Yaman Alaap \+ Teen Taal/);
    assert.equal(chatMessagesCreated[0].metadata.isSyllabusUpdate, true);
  } finally {
    restorers.reverse().forEach((r) => r());
  }
});

test('Item 51: getMyAttendance and getTeacherHistory attach session topics and session rating metrics', async () => {
  const restorers = [];
  try {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();
    const groupId = new mongoose.Types.ObjectId().toString();
    const todayStr = new Date().toISOString().split('T')[0];
    const todayDate = new Date(`${todayStr}T00:00:00.000Z`);

    restorers.push(stubMethod(Student, 'findById', () => leanQuery({ _id: studentId, name: 'Aarav' })));
    restorers.push(stubMethod(Student, 'findOne', () => leanQuery(null)));
    restorers.push(stubMethod(User, 'findById', () => leanQuery(null)));
    restorers.push(stubMethod(Teacher, 'findById', () => leanQuery({ _id: teacherId, name: 'Ustad Khan' })));
    restorers.push(
      stubMethod(Attendance, 'find', () =>
        leanQuery([
          {
            _id: new mongoose.Types.ObjectId(),
            groupId: {
              _id: groupId,
              title: 'Tabla Evening',
              subject: 'Tabla',
              studentIds: [studentId],
            },
            studentId: { _id: studentId, name: 'Aarav' },
            teacherId,
            classDate: todayDate,
            status: 'PRESENT',
            topic: '',
          },
        ])
      )
    );
    restorers.push(
      stubMethod(ClassSessionTopic, 'find', () =>
        leanQuery([
          {
            groupId,
            classDateKey: todayStr,
            topic: 'Teentaal Kayda Practice',
          },
        ])
      )
    );
    restorers.push(
      stubMethod(Group, 'find', () =>
        leanQuery([
          {
            _id: groupId,
            title: 'Tabla Evening',
            teacherId,
            teacherIds: [teacherId],
          },
        ])
      )
    );
    restorers.push(
      stubMethod(TeacherRating, 'find', () =>
        leanQuery([
          { groupId, sessionDateKey: todayStr, rating: 5 },
          { groupId, sessionDateKey: todayStr, rating: 4 },
        ])
      )
    );

    const myRes = createMockRes();
    await attendanceController.getMyAttendance(
      { user: { userId: studentId, role: 'STUDENT' } },
      myRes,
      (err) => assert.fail(err)
    );
    assert.equal(myRes.statusCode, 200);
    assert.equal(myRes.body.data.records[0].topic, 'Teentaal Kayda Practice');

    const histRes = createMockRes();
    await attendanceController.getTeacherHistory(
      { user: { userId: teacherId, role: 'TEACHER' } },
      histRes,
      (err) => assert.fail(err)
    );
    assert.equal(histRes.statusCode, 200);
    assert.equal(histRes.body.data.sessions.length, 1);
    assert.equal(histRes.body.data.sessions[0].topic, 'Teentaal Kayda Practice');
    assert.equal(histRes.body.data.sessions[0].ratingCount, 2);
    assert.equal(histRes.body.data.sessions[0].averageRating, 4.5);
  } finally {
    restorers.reverse().forEach((r) => r());
  }
});

test('Item 52: submitRating enforces enrollment, integer 1-5 validation, ended session, recalculates teacher average and breakdown', async () => {
  const restorers = [];
  try {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();
    const outsiderId = new mongoose.Types.ObjectId().toString();
    const groupId = new mongoose.Types.ObjectId().toString();
    const todayStr = new Date().toISOString().split('T')[0];

    let persistedTeacherSummary = null;
    const savedRatings = [];

    restorers.push(
      stubMethod(Group, 'findById', () =>
        leanQuery({
          _id: groupId,
          title: 'Sitar Intermediate',
          subject: 'Sitar',
          teacherId,
          teacherIds: [teacherId],
          teacherName: 'Guru Sharma',
          studentIds: [studentId],
          schedule: {
            timezone: 'Asia/Kolkata',
            daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
            startTime: '00:01',
            endTime: '00:05',
          },
        })
      )
    );
    restorers.push(
      stubMethod(Student, 'findById', async (id) =>
        id.toString() === studentId ? { _id: studentId, name: 'Riya Verma' } : null
      )
    );
    restorers.push(stubMethod(User, 'findById', async () => null));
    restorers.push(
      stubMethod(Teacher, 'findById', async () => ({ _id: teacherId, name: 'Guru Sharma' }))
    );
    restorers.push(
      stubMethod(Attendance, 'findOne', () => leanQuery({ _id: new mongoose.Types.ObjectId() }))
    );
    restorers.push(
      stubMethod(ClassSessionTopic, 'findOne', () =>
        leanQuery({ topic: 'Raag Bhopali Gat' })
      )
    );
    restorers.push(
      stubMethod(TeacherRating, 'findOneAndUpdate', async (_q, update) => {
        const doc = { _id: new mongoose.Types.ObjectId(), ...update.$set };
        savedRatings.push(doc);
        return doc;
      })
    );
    restorers.push(
      stubMethod(TeacherRating, 'find', () =>
        leanQuery([
          { rating: 5 },
          { rating: 4 },
        ])
      )
    );
    restorers.push(
      stubMethod(Teacher, 'findByIdAndUpdate', async (_id, update) => {
        persistedTeacherSummary = update.$set;
        return {};
      })
    );

    // 1. Out-of-range rating rejected
    const invalidRes = createMockRes();
    await ratingController.submitRating(
      { user: { userId: studentId }, body: { groupId, rating: 6 } },
      invalidRes,
      (err) => assert.fail(err)
    );
    assert.equal(invalidRes.statusCode, 400);

    // 2. Non-enrolled student blocked
    const unEnrolledRes = createMockRes();
    await ratingController.submitRating(
      { user: { userId: outsiderId }, body: { groupId, rating: 5 } },
      unEnrolledRes,
      (err) => assert.fail(err)
    );
    assert.equal(unEnrolledRes.statusCode, 403);

    // 3. Enrolled student submits 5-star rating with comment
    const okRes = createMockRes();
    await ratingController.submitRating(
      {
        user: { userId: studentId, name: 'Riya Verma' },
        body: {
          groupId,
          rating: 5,
          comment: 'Very clear explanation!',
          sessionDateKey: todayStr,
        },
      },
      okRes,
      (err) => assert.fail(err)
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(savedRatings[0].rating, 5);
    assert.equal(savedRatings[0].classTopic, 'Raag Bhopali Gat');
    assert.equal(okRes.body.data.teacherSummary.averageRating, 4.5);
    assert.equal(okRes.body.data.teacherSummary.totalRatings, 2);
    assert.equal(persistedTeacherSummary.averageRating, 4.5);
    assert.equal(persistedTeacherSummary.ratingBreakdown[5], 1);
    assert.equal(persistedTeacherSummary.ratingBreakdown[4], 1);
  } finally {
    restorers.reverse().forEach((r) => r());
  }
});

test('Item 52: getPendingRatings filters already-rated sessions and getMyTeacherRatings returns breakdown & student reviews', async () => {
  const restorers = [];
  try {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();
    const ratedGroupId = new mongoose.Types.ObjectId().toString();
    const pendingGroupId = new mongoose.Types.ObjectId().toString();
    const todayStr = new Date().toISOString().split('T')[0];

    restorers.push(stubMethod(Student, 'findById', async () => ({ _id: studentId, name: 'Student A' })));
    restorers.push(stubMethod(User, 'findById', async () => null));
    restorers.push(stubMethod(Teacher, 'findById', async () => ({ _id: teacherId, name: 'Ustad Khan' })));
    restorers.push(
      stubMethod(Group, 'find', () =>
        leanQuery([
          {
            _id: ratedGroupId,
            title: 'Rated Batch',
            teacherId,
            teacherName: 'Ustad Khan',
            schedule: { timezone: 'UTC', daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startTime: '00:01', endTime: '00:02' },
          },
          {
            _id: pendingGroupId,
            title: 'Pending Batch',
            teacherId,
            teacherName: 'Ustad Khan',
            schedule: { timezone: 'UTC', daysOfWeek: [0, 1, 2, 3, 4, 5, 6], startTime: '00:01', endTime: '00:02' },
          },
        ])
      )
    );
    restorers.push(stubMethod(Attendance, 'find', () => leanQuery([])));
    restorers.push(
      stubMethod(ClassSessionTopic, 'find', () =>
        leanQuery([{ groupId: pendingGroupId, classDateKey: todayStr, topic: 'Vocal Breathing' }])
      )
    );

    restorers.push(
      stubMethod(TeacherRating, 'find', (query) => {
        if (query && query.teacherId) {
          return leanQuery([
            {
              _id: new mongoose.Types.ObjectId(),
              groupId: ratedGroupId,
              batchTitle: 'Rated Batch',
              sessionDateKey: todayStr,
              rating: 5,
              comment: 'Great!',
              classTopic: 'Raag Bhairav',
              studentName: 'Student A',
            },
          ]);
        }
        return leanQuery([{ groupId: ratedGroupId, sessionDateKey: todayStr }]);
      })
    );

    const pendingRes = createMockRes();
    await ratingController.getPendingRatings(
      { user: { userId: studentId, role: 'STUDENT' } },
      pendingRes,
      (err) => assert.fail(err)
    );
    assert.equal(pendingRes.statusCode, 200);
    const pendingList = pendingRes.body.data.pendingRatings;
    assert.ok(pendingList.some((p) => p.groupId === pendingGroupId && p.classTopic === 'Vocal Breathing'));
    assert.ok(!pendingList.some((p) => p.groupId === ratedGroupId && p.sessionDateKey === todayStr));

    const teacherRes = createMockRes();
    await ratingController.getMyTeacherRatings(
      { user: { userId: teacherId, role: 'TEACHER' }, query: {} },
      teacherRes,
      (err) => assert.fail(err)
    );
    assert.equal(teacherRes.statusCode, 200);
    assert.equal(teacherRes.body.data.averageRating, 5);
    assert.equal(teacherRes.body.data.totalRatings, 1);
    assert.equal(teacherRes.body.data.reviews[0].studentName, 'Student A');
    assert.equal(teacherRes.body.data.reviews[0].classTopic, 'Raag Bhairav');

    // Privacy check for random caller on GET /teacher/:id
    const otherStudentRes = createMockRes();
    await ratingController.getTeacherRatingsById(
      {
        params: { teacherId },
        query: {},
        user: { userId: studentId, role: 'STUDENT' },
      },
      otherStudentRes,
      (err) => assert.fail(err)
    );
    assert.equal(otherStudentRes.statusCode, 200);
    assert.equal(otherStudentRes.body.data.reviews, undefined);
    assert.equal(otherStudentRes.body.data.averageRating, 5);
  } finally {
    restorers.reverse().forEach((r) => r());
  }
});

test('Item 52 scheduler helper: computeEndedClassOccurrence matches 0-15 min after class end on scheduled days only', () => {
  const tz = 'Asia/Kolkata';
  // 2026-04-06 is Monday (weekdayIndex 1)
  const scheduledGroup = {
    schedule: {
      daysOfWeek: [1],
      startTime: '17:00',
      endTime: '18:00',
      timezone: tz,
    },
  };

  // 18:05 IST = 12:35 UTC on 2026-04-06 -> 5 min after end -> triggers
  const justEnded = new Date('2026-04-06T12:35:00.000Z');
  const win = resolveSessionWindowForDate(scheduledGroup, '2026-04-06', tz);
  assert.ok(win);
  assert.equal(win.isScheduledDay, true);

  const occ = computeEndedClassOccurrence(scheduledGroup, justEnded);
  assert.ok(occ);
  assert.equal(occ.occurrenceDateKey, '2026-04-06');

  // 17:50 IST = 12:20 UTC -> before end -> null
  assert.equal(
    computeEndedClassOccurrence(scheduledGroup, new Date('2026-04-06T12:20:00.000Z')),
    null
  );

  // Tuesday 2026-04-07 at 18:05 IST -> unscheduled day -> null
  assert.equal(
    computeEndedClassOccurrence(scheduledGroup, new Date('2026-04-07T12:35:00.000Z')),
    null
  );
});
