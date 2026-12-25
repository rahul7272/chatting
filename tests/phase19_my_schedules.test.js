const test = require('node:test');
const assert = require('node:assert/strict');
const { buildMyScheduleOverview } = require('../src/utils/myScheduleBuilder');

function makeBatch({
  id,
  title,
  code,
  subject = 'Hindustani Vocal',
  daysOfWeek = [],
  dayNames = [],
  startTime = '05:00 PM',
  endTime = '06:00 PM',
  scheduleDays = '',
  scheduleTime = '',
  teacherName = 'Pt. Ravi Kumar',
  studentCount = 10,
}) {
  return {
    _id: id,
    title,
    code,
    subject,
    level: 'Intermediate',
    teacherId: { _id: 'tch_1', name: teacherName },
    teacherIds: [{ _id: 'tch_1', name: teacherName }],
    teacherName,
    studentIds: Array.from({ length: studentCount }, (_, i) => `stu_${i + 1}`),
    meetUrl: `https://meet.google.com/${code.toLowerCase()}`,
    scheduleDays,
    scheduleTime,
    schedule: {
      daysOfWeek,
      dayNames,
      startTime,
      endTime,
      timezone: 'Asia/Kolkata',
    },
  };
}

test('Teacher with 5 batches: identifies exact batches scheduled today vs upcoming days in IST', () => {
  // Monday 2026-12-21 at 17:30 IST (= 12:00 UTC), dayIndex = 1 (Monday)
  const now = new Date('2026-12-21T12:00:00.000Z');

  const batches = [
    // 1. Monday + Wednesday morning: ALREADY COMPLETED today (10:00 AM - 11:00 AM IST)
    makeBatch({
      id: 'b1',
      title: 'Batch 1 - Morning Raga',
      code: 'MR-101',
      daysOfWeek: [1, 3],
      dayNames: ['Monday', 'Wednesday'],
      startTime: '10:00 AM',
      endTime: '11:00 AM',
    }),
    // 2. Monday + Friday evening: CURRENTLY LIVE (05:00 PM - 06:00 PM IST at 5:30 PM IST)
    makeBatch({
      id: 'b2',
      title: 'Batch 2 - Evening Riyaz',
      code: 'ER-102',
      daysOfWeek: [1, 5],
      dayNames: ['Monday', 'Friday'],
      startTime: '05:00 PM',
      endTime: '06:00 PM',
    }),
    // 3. Monday night: UPCOMING LATER TODAY (08:00 PM - 09:00 PM IST)
    makeBatch({
      id: 'b3',
      title: 'Batch 3 - Tabla Taal',
      code: 'TT-103',
      daysOfWeek: [1, 4],
      dayNames: ['Monday', 'Thursday'],
      startTime: '08:00 PM',
      endTime: '09:00 PM',
    }),
    // 4. Tuesday + Thursday only: NOT TODAY (starts Tomorrow)
    makeBatch({
      id: 'b4',
      title: 'Batch 4 - Sitar Beginners',
      code: 'SB-104',
      daysOfWeek: [2, 4],
      dayNames: ['Tuesday', 'Thursday'],
      startTime: '06:00 PM',
      endTime: '07:00 PM',
    }),
    // 5. Weekend only (Saturday + Sunday): NOT TODAY (starts Saturday)
    makeBatch({
      id: 'b5',
      title: 'Batch 5 - Weekend Harmonium',
      code: 'WH-105',
      daysOfWeek: [6, 0],
      dayNames: ['Saturday', 'Sunday'],
      startTime: '11:00 AM',
      endTime: '12:30 PM',
    }),
  ];

  const result = buildMyScheduleOverview({
    groups: batches,
    now,
    days: 7,
    timeZone: 'Asia/Kolkata',
    attendanceRecords: [
      { groupId: 'b1', studentId: 'stu_1', status: 'PRESENT' },
      { groupId: 'b1', studentId: 'stu_2', status: 'ABSENT' },
    ],
    sessionTopics: [{ groupId: 'b1', topic: 'Raag Yaman Alap & Bandish' }],
    userId: 'tch_1',
    role: 'TEACHER',
  });

  assert.equal(result.dateKey, '2026-12-21');
  assert.equal(result.dayName, 'Mon');
  assert.equal(result.summary.totalBatches, 5);
  assert.equal(result.summary.todayCount, 3);
  assert.equal(result.summary.liveNowCount, 1);
  assert.equal(result.summary.upcomingTodayCount, 1);
  assert.equal(result.summary.completedTodayCount, 1);
  assert.equal(result.summary.batchesWithNoClassToday, 2);

  // Today list chronological: b1 (COMPLETED), b2 (LIVE), b3 (UPCOMING)
  assert.deepEqual(
    result.today.map((s) => ({ id: s.groupId, status: s.status })),
    [
      { id: 'b1', status: 'COMPLETED' },
      { id: 'b2', status: 'LIVE' },
      { id: 'b3', status: 'UPCOMING' },
    ]
  );

  // Attendance and topic attached to b1
  assert.equal(result.today[0].attendanceLogged, true);
  assert.equal(result.today[0].attendanceSummary.present, 1);
  assert.equal(result.today[0].attendanceSummary.absent, 1);
  assert.equal(result.today[0].todayTopic, 'Raag Yaman Alap & Bandish');

  // Next session prioritizes currently LIVE session
  assert.equal(result.summary.nextSession.groupId, 'b2');
  assert.equal(result.summary.nextSession.status, 'LIVE');

  // Tomorrow (Tuesday 2026-12-22) has only Batch 4
  assert.ok(result.upcomingDays.length >= 1);
  const tomorrow = result.upcomingDays[0];
  assert.equal(tomorrow.dateKey, '2026-12-22');
  assert.equal(tomorrow.dayLabel, 'Tomorrow');
  assert.equal(tomorrow.sessions.length, 1);
  assert.equal(tomorrow.sessions[0].groupId, 'b4');

  // All 5 batches appear in allBatchesTimetable with accurate hasClassToday flags
  assert.equal(result.allBatchesTimetable.length, 5);
  const todayIds = result.allBatchesTimetable.filter((b) => b.hasClassToday).map((b) => b.groupId);
  const notTodayIds = result.allBatchesTimetable.filter((b) => !b.hasClassToday).map((b) => b.groupId);
  assert.deepEqual(todayIds, ['b1', 'b2', 'b3']);
  assert.deepEqual(notTodayIds.sort(), ['b4', 'b5']);
});

test('Student view resolves personal attendance status and legacy scheduleDays/scheduleTime strings', () => {
  // Tuesday 2026-12-22 at 09:00 IST (= 03:30 UTC)
  const now = new Date('2026-12-22T03:30:00.000Z');
  const legacyBatch = {
    _id: 'b_legacy',
    title: 'Flute Foundation',
    code: 'FF-201',
    subject: 'Flute',
    teacherName: 'Ustad Hariprasad',
    studentIds: ['stu_99'],
    meetUrl: 'https://meet.google.com/abc-defg-hij',
    scheduleDays: 'Tue, Thu',
    scheduleTime: '06:30 PM - 07:30 PM',
    schedule: {},
  };

  const result = buildMyScheduleOverview({
    groups: [legacyBatch],
    now,
    days: 7,
    timeZone: 'Asia/Kolkata',
    attendanceRecords: [{ groupId: 'b_legacy', studentId: 'stu_99', status: 'PRESENT' }],
    userId: 'stu_99',
    role: 'STUDENT',
  });

  assert.equal(result.today.length, 1);
  assert.equal(result.today[0].status, 'UPCOMING');
  assert.equal(result.today[0].myAttendanceStatus, 'PRESENT');
  assert.equal(result.today[0].scheduleDays, 'Tue, Thu');
  assert.equal(result.today[0].startTime, '06:30 PM');
  assert.equal(result.today[0].endTime, '07:30 PM');
});

test('Batches with no scheduled days never falsely appear as Today or Upcoming classes', () => {
  const now = new Date('2026-12-21T12:00:00.000Z');
  const unscheduledBatch = makeBatch({
    id: 'b_unsched',
    title: 'Pending Timing Batch',
    code: 'PT-01',
    daysOfWeek: [],
    dayNames: [],
  });

  const result = buildMyScheduleOverview({
    groups: [unscheduledBatch],
    now,
    days: 7,
  });

  assert.equal(result.today.length, 0);
  assert.equal(result.upcoming.length, 0);
  assert.equal(result.allBatchesTimetable.length, 1);
  assert.equal(result.allBatchesTimetable[0].hasSchedule, false);
  assert.equal(result.allBatchesTimetable[0].hasClassToday, false);
  assert.equal(result.allBatchesTimetable[0].nextClassLabel, 'Schedule not set');
});
