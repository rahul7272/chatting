const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Teacher = require('../src/models/Teacher');
const Group = require('../src/models/Group');
const Student = require('../src/models/Student');
const Attendance = require('../src/models/Attendance');
const ClassSessionTopic = require('../src/models/ClassSessionTopic');
const TeacherRating = require('../src/models/TeacherRating');
const TeacherSessionLog = require('../src/models/TeacherSessionLog');
const Message = require('../src/models/Message');
const reportController = require('../src/controllers/report.controller');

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
  populate() { return this; },
  select() { return this; },
  sort() { return this; },
  limit() { return this; },
  lean() { return Promise.resolve(val); },
  then(resolve, reject) { return Promise.resolve(val).then(resolve, reject); },
});

function stubMethod(obj, method, fn) {
  const original = obj[method];
  obj[method] = fn;
  return () => {
    obj[method] = original;
  };
}

test('Phase 18: Teacher Reports return complete separate batch metrics and student rating attribution', async () => {
  const restorers = [];
  try {
    const tId = new mongoose.Types.ObjectId();
    const gMorningId = new mongoose.Types.ObjectId();
    const gEveningId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();
    const s3 = new mongoose.Types.ObjectId();

    restorers.push(
      stubMethod(Teacher, 'find', () =>
        leanQuery([
          {
            _id: tId,
            name: 'Dr. Sunita Rao',
            phoneNumber: '9740098765',
            averageRating: 4.5,
            totalRatings: 2,
            status: 'Active',
          },
        ])
      ),
      stubMethod(Group, 'find', () =>
        leanQuery([
          {
            _id: gMorningId,
            title: 'Keyboard Morning',
            code: 'KBD-M1',
            subject: 'Keyboard / Piano',
            teacherId: tId,
            teacherIds: [tId],
            studentIds: [s1, s2],
            schedule: { startTime: '09:00 AM', endTime: '10:00 AM' },
            resources: [
              { title: 'Chord Sheet', createdAt: new Date('2026-12-08T10:00:00Z'), addedBy: 'Dr. Sunita Rao' },
            ],
          },
          {
            _id: gEveningId,
            title: 'Piano Evening',
            code: 'PNO-E2',
            subject: 'Keyboard / Piano',
            teacherId: tId,
            teacherIds: [tId],
            studentIds: [s3],
            schedule: { startTime: '07:00 PM', endTime: '08:00 PM' },
            resources: [],
          },
        ])
      ),
      stubMethod(Student, 'find', () =>
        leanQuery([
          { _id: s1, name: 'Tripti Kumari', phoneNumber: '9811111111', status: 'Active', isActive: true },
          { _id: s2, name: 'Auto market', phoneNumber: '9822222222', status: 'Left', isActive: false },
          { _id: s3, name: 'Kabir Verma', phoneNumber: '9833333333', status: 'Active', isActive: true },
        ])
      ),
      stubMethod(Attendance, 'find', () =>
        leanQuery([
          { groupId: gMorningId, studentId: s1, teacherId: tId, classDate: new Date('2026-12-08T00:00:00Z'), status: 'PRESENT' },
          { groupId: gMorningId, studentId: s2, teacherId: tId, classDate: new Date('2026-12-08T00:00:00Z'), status: 'ABSENT' },
          { groupId: gEveningId, studentId: s3, teacherId: tId, classDate: new Date('2026-12-09T00:00:00Z'), status: 'PRESENT' },
        ])
      ),
      stubMethod(TeacherSessionLog, 'find', () =>
        leanQuery([
          {
            _id: new mongoose.Types.ObjectId(),
            groupId: gMorningId,
            teacherId: tId,
            sessionDateKey: '2026-12-08',
            status: 'CONDUCTED',
            lateJoin: true,
            lateMinutes: 10,
            notesSent: true,
          },
          {
            _id: new mongoose.Types.ObjectId(),
            groupId: gEveningId,
            teacherId: tId,
            sessionDateKey: '2026-12-10',
            status: 'CANCELLED',
          },
        ])
      ),
      stubMethod(ClassSessionTopic, 'find', () =>
        leanQuery([
          { groupId: gMorningId, teacherId: tId, classDateKey: '2026-12-08', topic: 'C Major Arpeggios' },
        ])
      ),
      stubMethod(TeacherRating, 'find', () =>
        leanQuery([
          {
            _id: new mongoose.Types.ObjectId(),
            groupId: gMorningId,
            teacherId: tId,
            studentId: s1,
            studentName: 'Tripti Kumari',
            sessionDateKey: '2026-12-08',
            rating: 5,
            comment: 'Very clear explanation!',
            classTopic: 'C Major Arpeggios',
          },
          {
            _id: new mongoose.Types.ObjectId(),
            groupId: gEveningId,
            teacherId: tId,
            studentId: s3,
            studentName: 'Kabir Verma',
            sessionDateKey: '2026-11-28', // Earlier period (outside weekly window 2026-12-07..13)
            rating: 4,
            comment: 'Good pacing',
            classTopic: 'Minor Scales',
          },
        ])
      ),
      stubMethod(Message, 'find', () => leanQuery([]))
    );

    const res = createMockRes();
    await reportController.getTeacherReports(
      { query: { period: 'weekly', date: '2026-12-12' } },
      res,
      (err) => assert.fail(err)
    );

    assert.equal(res.statusCode, 200);
    const data = res.body.data;
    assert.equal(data.teachers.length, 1);
    assert.equal(data.batchReports.length, 2);
    assert.equal(data.studentRatings.length, 2);

    const tRow = data.teachers[0];
    assert.equal(tRow.periodRatingsCount, 1);
    assert.equal(tRow.periodAverageRating, 5);
    assert.equal(tRow.overallAverageRating, 4.5);
    assert.equal(tRow.ratings.length, 1);
    assert.equal(tRow.allRatings.length, 2);

    const morningBatch = tRow.batches.find((b) => b.title === 'Keyboard Morning');
    const eveningBatch = tRow.batches.find((b) => b.title === 'Piano Evening');
    assert.ok(morningBatch && eveningBatch);

    // Separate per-batch completeness
    assert.equal(morningBatch.conductedClasses, 1);
    assert.equal(morningBatch.notesSentCount, 1);
    assert.equal(morningBatch.lateJoinCount, 1);
    assert.equal(morningBatch.avgLateMinutes, 10);
    assert.equal(morningBatch.totalStudents, 2);
    assert.equal(morningBatch.leftStudents, 1);
    assert.equal(morningBatch.dropRatioPct, 50);
    assert.equal(morningBatch.presentRatioPct, 50);
    assert.equal(morningBatch.periodAverageRating, 5);
    assert.equal(morningBatch.ratings[0].studentName, 'Tripti Kumari');
    assert.equal(morningBatch.ratings[0].studentPhone, '9811111111');

    assert.equal(eveningBatch.conductedClasses, 1);
    assert.equal(eveningBatch.cancelledClasses, 1);
    assert.equal(eveningBatch.dropRatioPct, 0);
    assert.equal(eveningBatch.periodRatingsCount, 0);
    assert.equal(eveningBatch.allTimeAverageRating, 4);
    assert.equal(eveningBatch.allRatings[0].studentName, 'Kabir Verma');
    assert.equal(eveningBatch.allRatings[0].inSelectedPeriod, false);

    // Student attribution flat list
    const tRating = data.studentRatings.find((r) => r.studentName === 'Tripti Kumari');
    assert.equal(tRating.inSelectedPeriod, true);
    assert.equal(tRating.batchTitle, 'Keyboard Morning');
    assert.equal(tRating.rating, 5);
  } finally {
    restorers.reverse().forEach((r) => r());
  }
});
