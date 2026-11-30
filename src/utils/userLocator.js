const mongoose = require('mongoose');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Admin = require('../models/Admin');
const User = require('../models/User');
const env = require('../config/env');

/**
 * Extracts canonical 10-digit (or full digit) phone key for consistent matching
 * across "+91 98290 12345", "09829012345", and "9829012345".
 */
const normalizeCanonicalPhone = (phoneNumber) => {
  if (!phoneNumber) return '';
  const digits = String(phoneNumber).replace(/\D/g, '');
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const phonesMatch = (phoneA, phoneB) => {
  const a = normalizeCanonicalPhone(phoneA);
  const b = normalizeCanonicalPhone(phoneB);
  return Boolean(a && b && a === b);
};

const buildPhoneCandidates = (phoneNumber) => {
  const cleanPhone = String(phoneNumber || '').trim();
  const digits = cleanPhone.replace(/\D/g, '');
  const set = new Set();
  if (cleanPhone) set.add(cleanPhone);
  if (digits) set.add(digits);

  if (digits.length >= 10) {
    const last10 = digits.slice(-10);
    const split5 = `${last10.slice(0, 5)} ${last10.slice(5)}`;
    set.add(last10);
    set.add(`0${last10}`);
    set.add(`91${last10}`);
    set.add(`+91${last10}`);
    set.add(`+91 ${last10}`);
    set.add(`+91-${last10}`);
    set.add(split5);
    set.add(`+91 ${split5}`);
  }
  return Array.from(set);
};

const buildAnchoredPhoneRegex = (last10) => {
  if (!last10 || last10.length < 10) return null;
  return new RegExp(`^\\s*(?:\\+?\\d{1,3}[\\s\\-()]*)?${last10.split('').join('[\\s\\-]*')}\\s*$`);
};

/**
 * Builds indexed-friendly phone matching query (primary phone first when field='phoneNumber').
 */
const buildPhoneQuery = (phoneNumber, includeAlternative = true) => {
  if (!phoneNumber) return null;
  const canonical = normalizeCanonicalPhone(phoneNumber);
  const candidates = buildPhoneCandidates(phoneNumber);
  const regex = canonical.length >= 10 ? buildAnchoredPhoneRegex(canonical) : null;

  const conditions = [];
  if (canonical) {
    conditions.push({ normalizedPhone: canonical });
  }
  if (candidates.length > 0) {
    conditions.push({ phoneNumber: { $in: candidates } });
  }
  if (regex) {
    conditions.push({ phoneNumber: regex });
  }

  if (includeAlternative) {
    if (candidates.length > 0) {
      conditions.push({ alternativePhoneNumber: { $in: candidates } });
    }
    if (regex) {
      conditions.push({ alternativePhoneNumber: regex });
    }
  }

  return conditions.length > 0 ? { $or: conditions } : null;
};

/**
 * Builds an email matching query checking primary and optional alternative email.
 */
const buildEmailQuery = (email, includeAlternative = true) => {
  if (!email) return null;
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return null;
  if (!includeAlternative) {
    return { email: cleanEmail };
  }
  return {
    $or: [{ email: cleanEmail }, { alternativeEmail: cleanEmail }],
  };
};

/**
 * Verifies that an account is permitted to authenticate/access the platform.
 */
const isAccountActive = (account) => {
  if (!account) {
    return { active: false, reason: 'Account does not exist.' };
  }
  if (account.approvalStatus === 'PENDING') {
    return {
      active: false,
      reason: 'Your faculty registration is pending academy administrator approval. You will be able to sign in once approved.',
    };
  }
  if (account.status === 'Left') {
    return {
      active: false,
      reason: 'Your account has been marked inactive/left. Please contact the academy administrator.',
    };
  }
  if (account.status === 'Inactive') {
    return {
      active: false,
      reason: 'Your account is currently inactive. Please contact the academy administrator.',
    };
  }
  if (account.isActive === false) {
    return {
      active: false,
      reason: 'Your account has been deactivated. Please contact the academy administrator.',
    };
  }
  return { active: true };
};

const findInCollectionPrioritizingPrimary = async (Model, primaryQuery, fallbackQuery) => {
  if (primaryQuery) {
    const primaryMatch = await Model.findOne(primaryQuery);
    if (primaryMatch) return primaryMatch;
  }
  if (fallbackQuery) {
    return await Model.findOne(fallbackQuery);
  }
  return null;
};

const AUTH_LIGHT_SELECT = 'name email role status isActive avatar avatarUrl';

const queryByIdWithOptions = (Model, id, options = {}) => {
  let q = Model.findById(id);
  if (options.select && typeof q?.select === 'function') {
    q = q.select(options.select);
  } else if (options.lean && typeof q?.select === 'function') {
    q = q.select(AUTH_LIGHT_SELECT);
  }
  if (options.lean && typeof q?.lean === 'function') {
    q = q.lean();
  }
  return q;
};

const findAccountById = async (id, options = {}) => {
  if (!id) return null;
  const includeDevAdmin =
    options.includeDevAdmin !== undefined ? Boolean(options.includeDevAdmin) : !env.isProduction;

  if (includeDevAdmin && (id === 'dev_admin_id' || String(id).toLowerCase().includes('dev_admin'))) {
    const admin = await Admin.findOne();
    if (admin) return { account: admin, type: admin.role || 'ADMIN', Model: Admin };
    return {
      account: {
        _id: 'dev_admin_id',
        id: 'dev_admin_id',
        name: 'Academy Admin',
        email: 'admin@academy.com',
        role: 'ADMIN',
        status: 'Active',
        isActive: true,
      },
      type: 'ADMIN',
      Model: Admin,
    };
  }

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return null;
  }

  const roleHint = (options.roleHint || '').toUpperCase();
  const candidates = [
    { type: 'STUDENT', Model: Student },
    { type: 'TEACHER', Model: Teacher },
    { type: 'ADMIN', Model: Admin },
    { type: 'LEGACY', Model: User },
  ];

  // Query the JWT-hinted collection first (1 indexed lookup instead of 4)
  let hintedType = null;
  if (roleHint === 'STUDENT') hintedType = 'STUDENT';
  else if (roleHint === 'TEACHER') hintedType = 'TEACHER';
  else if (roleHint === 'ADMIN' || roleHint === 'MANAGER') hintedType = 'ADMIN';

  if (hintedType) {
    const primary = candidates.find((c) => c.type === hintedType);
    const doc = await queryByIdWithOptions(primary.Model, id, options);
    if (doc) {
      return {
        account: doc,
        type: hintedType === 'ADMIN' ? doc.role || 'ADMIN' : hintedType,
        Model: primary.Model,
      };
    }
  }

  const remaining = candidates.filter((c) => c.type !== hintedType);
  const docs = await Promise.all(
    remaining.map((c) => queryByIdWithOptions(c.Model, id, options))
  );
  for (let i = 0; i < remaining.length; i++) {
    const doc = docs[i];
    if (doc) {
      const c = remaining[i];
      const resolvedType =
        c.type === 'ADMIN'
          ? doc.role || 'ADMIN'
          : c.type === 'LEGACY'
            ? doc.role || 'STUDENT'
            : c.type;
      return { account: doc, type: resolvedType, Model: c.Model };
    }
  }
  return null;
};

const findAccountByEmail = async (email, role = null) => {
  if (!email) return null;
  const primaryQuery = buildEmailQuery(email, false);
  const altQuery = buildEmailQuery(email, true);
  if (!primaryQuery) return null;

  const targetRole = role ? role.toUpperCase() : null;

  if (targetRole === 'TEACHER') {
    const teacher = await findInCollectionPrioritizingPrimary(Teacher, primaryQuery, altQuery);
    return teacher ? { account: teacher, type: 'TEACHER', Model: Teacher } : null;
  }

  if (targetRole === 'STUDENT') {
    const student = await findInCollectionPrioritizingPrimary(Student, primaryQuery, altQuery);
    return student ? { account: student, type: 'STUDENT', Model: Student } : null;
  }

  const [student, teacher, admin] = await Promise.all([
    findInCollectionPrioritizingPrimary(Student, primaryQuery, altQuery),
    findInCollectionPrioritizingPrimary(Teacher, primaryQuery, altQuery),
    Admin.findOne(primaryQuery),
  ]);
  if (student) return { account: student, type: 'STUDENT', Model: Student };
  if (teacher) return { account: teacher, type: 'TEACHER', Model: Teacher };
  if (admin) return { account: admin, type: admin.role || 'ADMIN', Model: Admin };
  return null;
};

const findAccountByPhone = async (phoneNumber, role = null) => {
  if (!phoneNumber) return null;
  const primaryQuery = buildPhoneQuery(phoneNumber, false);
  const altQuery = buildPhoneQuery(phoneNumber, true);
  if (!primaryQuery) return null;

  const targetRole = role ? role.toUpperCase() : null;

  if (targetRole === 'TEACHER') {
    const teacher = await findInCollectionPrioritizingPrimary(Teacher, primaryQuery, altQuery);
    return teacher ? { account: teacher, type: 'TEACHER', Model: Teacher } : null;
  }

  if (targetRole === 'STUDENT') {
    const student = await findInCollectionPrioritizingPrimary(Student, primaryQuery, altQuery);
    return student ? { account: student, type: 'STUDENT', Model: Student } : null;
  }

  const [student, teacher, admin] = await Promise.all([
    findInCollectionPrioritizingPrimary(Student, primaryQuery, altQuery),
    findInCollectionPrioritizingPrimary(Teacher, primaryQuery, altQuery),
    Admin.findOne(primaryQuery),
  ]);
  if (student) return { account: student, type: 'STUDENT', Model: Student };
  if (teacher) return { account: teacher, type: 'TEACHER', Model: Teacher };
  if (admin) return { account: admin, type: admin.role || 'ADMIN', Model: Admin };
  return null;
};

module.exports = {
  normalizeCanonicalPhone,
  phonesMatch,
  buildPhoneCandidates,
  findAccountById,
  findAccountByEmail,
  findAccountByPhone,
  buildPhoneQuery,
  buildEmailQuery,
  isAccountActive,
};
