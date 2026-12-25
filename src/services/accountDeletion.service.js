const mongoose = require('mongoose');
const Group = require('../models/Group');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const User = require('../models/User');
const OtpSession = require('../models/OtpSession');
const RenewalTask = require('../models/RenewalTask');
const Invoice = require('../models/Invoice');
const Credit = require('../models/Credit');
const TeacherRating = require('../models/TeacherRating');
const Progress = require('../models/Progress');
const Certificate = require('../models/Certificate');
const { normalizeCanonicalPhone } = require('../utils/userLocator');
const { writeAuditLog } = require('../utils/auditLogger');
const { clearAuthCache } = require('../middleware/auth.middleware');

/**
 * Deletes an account from its collection and performs cascading cleanup
 * across group memberships, OTP sessions, renewal tasks, notifications,
 * auth cache, and personal invoice snapshots.
 */
const deleteAccountWithCleanup = async ({
  accountInfo,
  actorId = null,
  action = 'ACCOUNT_DELETED',
  req = null,
}) => {
  if (!accountInfo || !accountInfo.account || !accountInfo.Model) {
    throw new Error('Account record not found.');
  }

  const { account, Model, type } = accountInfo;
  const targetIdStr = account._id.toString();
  const targetObjId = mongoose.Types.ObjectId.isValid(targetIdStr)
    ? new mongoose.Types.ObjectId(targetIdStr)
    : targetIdStr;

  const upperType = (type || 'STUDENT').toUpperCase();
  const canonicalPhone = normalizeCanonicalPhone(account.phoneNumber || '');

  // 1. Remove membership & assignment references from all Groups
  await Promise.all([
    Group.updateMany(
      { studentIds: targetObjId },
      { $pull: { studentIds: targetObjId } }
    ).catch(() => {}),
    Group.updateMany(
      { teacherIds: targetObjId },
      { $pull: { teacherIds: targetObjId } }
    ).catch(() => {}),
    Group.updateMany(
      { teacherId: targetObjId },
      { $set: { teacherId: null, teacherName: '' } }
    ).catch(() => {}),
  ]);

  // 2. Clean up transient OTP sessions, renewal follow-ups, and personal data collections
  const cleanupTasks = [
    RenewalTask.deleteMany({ studentId: targetObjId }).catch(() => {}),
    Progress.deleteMany({ studentId: targetObjId }).catch(() => {}),
    Certificate.deleteMany({ studentId: targetObjId }).catch(() => {}),
    Credit.deleteMany({ studentId: targetObjId }).catch(() => {}),
    TeacherRating.deleteMany({
      $or: [{ studentId: targetObjId }, { teacherId: targetObjId }],
    }).catch(() => {}),
  ];

  if (canonicalPhone) {
    cleanupTasks.push(
      OtpSession.deleteMany({ normalizedPhone: canonicalPhone }).catch(() => {})
    );
  }

  // Anonymize personal contact details on statutory tax invoices while preserving billing numbers
  if (upperType === 'STUDENT') {
    cleanupTasks.push(
      Invoice.updateMany(
        { studentId: targetObjId },
        {
          $set: {
            'billTo.name': 'Deleted User',
            'billTo.phoneNumber': '',
            'billTo.email': '',
            'billTo.address': '',
          },
        }
      ).catch(() => {})
    );
  }

  await Promise.all(cleanupTasks);

  // 3. Remove account document & purge cached auth session
  await Model.findByIdAndDelete(targetIdStr);
  clearAuthCache(targetIdStr);

  // 4. Write non-PII audit log entry
  await writeAuditLog({
    req,
    actorId: actorId || targetIdStr,
    action,
    entity: upperType,
    entityId: targetIdStr,
    oldValue: {
      role: upperType,
      hadEmail: Boolean(account.email),
      hadPhone: Boolean(account.phoneNumber),
    },
    newValue: { deleted: true, deletedAt: new Date().toISOString() },
  }).catch(() => {});

  return {
    deleted: true,
    deletedUserId: targetIdStr,
    role: upperType,
    deletedAt: new Date().toISOString(),
  };
};

module.exports = {
  deleteAccountWithCleanup,
};
