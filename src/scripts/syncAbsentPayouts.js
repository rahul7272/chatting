const mongoose = require('mongoose');
const env = require('../config/env');
const Attendance = require('../models/Attendance');
const TeacherLedger = require('../models/TeacherLedger');
const payoutService = require('../services/payout.service');

async function syncAbsentPayouts() {
  try {
    await mongoose.connect(env.mongoUri);
    console.log('Connected to MongoDB for absent payout sync...');

    const absentRecords = await Attendance.find({
      status: 'ABSENT',
      creditDeducted: true,
    }).lean();

    console.log(`Found ${absentRecords.length} unexcused ABSENT attendance records with creditDeducted.`);
    let created = 0;
    let existing = 0;

    for (const att of absentRecords) {
      const exists = await TeacherLedger.findOne({ attendanceId: att._id.toString() });
      if (exists) {
        existing++;
        if (!exists.attendanceStatus) {
          exists.attendanceStatus = 'ABSENT';
          await exists.save();
        }
      } else if (att.teacherId) {
        await payoutService.recordTeacherEarning({
          teacherId: att.teacherId,
          studentId: att.studentId,
          groupId: att.groupId,
          attendanceId: att._id,
          classDate: att.classDate,
          attendanceStatus: 'ABSENT',
        });
        await Attendance.updateOne({ _id: att._id }, { $set: { payoutCalculated: true } });
        created++;
      }
    }

    console.log(`Sync completed! Created: ${created}, Already existing: ${existing}`);
    await mongoose.disconnect();
  } catch (err) {
    console.error('Error during absent payout sync:', err);
    process.exit(1);
  }
}

syncAbsentPayouts();
