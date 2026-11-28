const mongoose = require('mongoose');
const env = require('../config/env');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Group = require('../models/Group');
const Attendance = require('../models/Attendance');
const TeacherLedger = require('../models/TeacherLedger');
const RenewalTask = require('../models/RenewalTask');

async function audit() {
  await mongoose.connect(env.mongoUri);
  const totalStudents = await Student.countDocuments();
  const activeStudents = await Student.countDocuments({ status: { $ne: 'INACTIVE' } });
  const lowCredits = await Student.countDocuments({
    $or: [{ enrolledCreditBalance: { $lte: 1 } }, { remainingCredits: { $lte: 1 } }]
  });
  
  const totalTeachers = await Teacher.countDocuments();
  const activeTeachers = await Teacher.countDocuments({ status: { $ne: 'INACTIVE' } });
  
  const totalGroups = await Group.countDocuments();
  const activeGroups = await Group.countDocuments({ isActive: { $ne: false } });
  
  const attStats = await Attendance.aggregate([
    { $group: { _id: '$status', count: { $sum: 1 } } }
  ]);
  
  const ledgerStats = await TeacherLedger.aggregate([
    { $group: { _id: '$status', total: { $sum: '$calculatedAmount' }, count: { $sum: 1 } } }
  ]);

  const renewalCount = await RenewalTask.countDocuments({ status: 'PENDING' });

  console.log('AUDIT RESULT:', JSON.stringify({
    students: { total: totalStudents, active: activeStudents, lowCredits },
    teachers: { total: totalTeachers, active: activeTeachers },
    groups: { total: totalGroups, active: activeGroups },
    attendance: attStats,
    ledgers: ledgerStats,
    renewals: renewalCount
  }, null, 2));

  await mongoose.disconnect();
}

audit();
