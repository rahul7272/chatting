const crypto = require('crypto');
const mongoose = require('mongoose');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Admin = require('../models/Admin');
const User = require('../models/User');
const Group = require('../models/Group');
const Course = require('../models/Course');
const Credit = require('../models/Credit');
const Progress = require('../models/Progress');
const Certificate = require('../models/Certificate');
const RenewalTask = require('../models/RenewalTask');
const { findAccountById, normalizeCanonicalPhone, isAccountActive } = require('../utils/userLocator');
const {
  DEFAULT_ADMISSION_WINDOW_DAYS,
  VALID_CATEGORIES,
  buildStudentManagementDataset,
  queryCategoryRows,
} = require('../utils/studentClassification');
const payoutService = require('../services/payout.service');
const {
  DEFAULT_FREQUENCY_RATE,
  extractFrequencyInput,
  parseFrequencyRate,
  parseStudentFee,
} = require('../utils/studentBilling');
const {
  clampNonNegativeCredits,
  parseNonNegativeCreditsInput,
} = require('../utils/creditHelpers');
const { successResponse, errorResponse } = require('../utils/response');
const { deleteAccountWithCleanup } = require('../services/accountDeletion.service');
const statusCodes = require('../constants/statusCodes');
const { ROLES } = require('../constants/roles');
const env = require('../config/env');

const escapeRegex = (val) => String(val || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// List users from their respective collections (students, teachers, admins)
const listUsers = async (req, res, next) => {
  try {
    const { role, search, level, studentLevel, page = 1, limit = 50 } = req.query;
    const filter = {};

    const lvl = level || studentLevel;
    if (lvl && lvl !== 'ALL') {
      filter.studentLevel = lvl;
    }

    if (search && search.trim()) {
      const q = escapeRegex(search.trim());
      const regex = new RegExp(q, 'i');
      filter.$or = [
        { name: regex },
        { email: regex },
        { alternativeEmail: regex },
        { phoneNumber: regex },
        { alternativePhoneNumber: regex },
        { city: regex },
        { state: regex },
        { instruments: regex },
        { teacherName: regex },
        { batchName: regex },
        { enrollmentNo: regex },
      ];
    }

    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const skip = (safePage - 1) * safeLimit;

    let users = [];
    let total = 0;

    const targetRole = (role || 'STUDENT').toUpperCase();

    if (targetRole === 'STUDENT') {
      [users, total] = await Promise.all([
        Student.find(filter).sort({ createdAt: -1 }).skip(skip).limit(safeLimit),
        Student.countDocuments(filter),
      ]);
    } else if (targetRole === 'TEACHER') {
      [users, total] = await Promise.all([
        Teacher.find(filter).sort({ createdAt: -1 }).skip(skip).limit(safeLimit),
        Teacher.countDocuments(filter),
      ]);
    } else if (targetRole === 'ADMIN' || targetRole === 'MANAGER') {
      const adminFilter = { ...filter, role: targetRole };
      [users, total] = await Promise.all([
        Admin.find(adminFilter).sort({ createdAt: -1 }).skip(skip).limit(safeLimit),
        Admin.countDocuments(adminFilter),
      ]);
    } else {
      // ALL: Query all 3 collections and slice merged sort cleanly
      const fetchCap = skip + safeLimit;
      const [students, teachers, admins, countS, countT, countA] = await Promise.all([
        Student.find(filter).sort({ createdAt: -1 }).limit(fetchCap),
        Teacher.find(filter).sort({ createdAt: -1 }).limit(fetchCap),
        Admin.find(filter).sort({ createdAt: -1 }).limit(fetchCap),
        Student.countDocuments(filter),
        Teacher.countDocuments(filter),
        Admin.countDocuments(filter),
      ]);

      users = [...admins, ...teachers, ...students]
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(skip, skip + safeLimit);
      total = countS + countT + countA;
    }

    return successResponse(res, {
      users,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        pages: Math.ceil(total / safeLimit),
      },
    });
  } catch (err) {
    next(err);
  }
};

const parseOptionalDateInput = (raw) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { provided: false, valid: true, value: null };
  }
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) {
    return { provided: true, valid: false, value: null };
  }
  return { provided: true, valid: true, value: d };
};

const parseValidGroupObjectIds = (raw) => {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
    ? raw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const seen = new Set();
  const objIds = [];
  for (const id of arr) {
    const s = String(id || '').trim();
    if (!s || seen.has(s) || !mongoose.Types.ObjectId.isValid(s)) continue;
    seen.add(s);
    objIds.push(new mongoose.Types.ObjectId(s));
  }
  return objIds;
};

const broadcastStudentUpdate = (studentId, groupIds = []) => {
  try {
    const { broadcast } = require('../config/socket');
    broadcast('members_updated', {
      studentId: String(studentId),
      ...(groupIds.length > 0 ? { groupIds: groupIds.map(String) } : {}),
    });
    if (groupIds.length > 0) {
      broadcast('group_updated', {
        studentId: String(studentId),
        groupIds: groupIds.map(String),
      });
    }
  } catch (_) {
    // WebSocket broadcast is best-effort
  }
};

const recordInitialCreditGrant = async ({ studentId, delta, resultingBalance, actorId, note }) => {
  const numDelta = Number(delta);
  if (!Number.isFinite(numDelta) || numDelta <= 0) return null;
  let validActorId = null;
  if (actorId && mongoose.Types.ObjectId.isValid(actorId)) {
    validActorId = new mongoose.Types.ObjectId(actorId);
  }
  return Credit.create({
    studentId,
    delta: numDelta,
    resultingBalance: Number.isFinite(Number(resultingBalance)) ? Number(resultingBalance) : numDelta,
    reason: 'INITIAL_GRANT',
    adjustedBy: validActorId,
    notes: note || 'Initial admission credit allocation',
  });
};

const resolveDuplicateConflictMessage = (err) => {
  if (!err || (err.code !== 11000 && err.code !== 11001)) return null;
  const key = Object.keys(err.keyPattern || {})[0] || 'contact';
  if (key === 'email') return 'Email ID is already registered to another account.';
  if (key === 'phoneNumber' || key === 'normalizedPhone') {
    return 'Mobile number is already registered to another account.';
  }
  if (key === 'enrollmentNo') return 'Enrollment No. already exists.';
  return 'A record with these unique details already exists.';
};

const findExistingStudentConflict = async ({ phoneNumber, email }) => {
  const orConds = [];
  const canon = normalizeCanonicalPhone(phoneNumber);
  if (canon) {
    orConds.push({ normalizedPhone: canon }, { phoneNumber: phoneNumber.trim() });
  } else if (phoneNumber && phoneNumber.trim()) {
    orConds.push({ phoneNumber: phoneNumber.trim() });
  }
  if (email && email.trim()) {
    orConds.push({ email: email.toLowerCase().trim() });
  }
  if (orConds.length === 0) return null;

  const existing = await Student.findOne({ $or: orConds })
    .select('_id name phoneNumber email enrollmentNo instruments enrolledCreditBalance')
    .lean();
  if (!existing) return null;

  const fieldLabel =
    email && existing.email && existing.email.toLowerCase() === email.toLowerCase().trim()
      ? 'email address'
      : 'mobile number';

  return { existing, fieldLabel };
};

// Get single user by ID across collections (self, Admin/Manager, or Teacher only)
const getUserById = async (req, res, next) => {
  try {
    const callerRole = (req.user?.role || '').toUpperCase();
    const isPrivileged = ['ADMIN', 'MANAGER', 'TEACHER'].includes(callerRole) || req.user?.isDevAdmin || req.user?.isApiAdmin;
    const isSelf = req.user?.userId && req.user.userId.toString() === String(req.params.id);
    if (!isPrivileged && !isSelf) {
      return errorResponse(res, 'Access denied: cannot view another user profile.', statusCodes.FORBIDDEN);
    }

    const accountInfo = await findAccountById(req.params.id);
    if (!accountInfo) {
      return errorResponse(res, 'Account not found.', statusCodes.NOT_FOUND);
    }
    return successResponse(res, { user: accountInfo.account, role: accountInfo.type });
  } catch (err) {
    next(err);
  }
};

// Create new record in appropriate collection (students, teachers, admins)
const createUser = async (req, res, next) => {
  try {
    const {
      name,
      phoneNumber,
      alternativePhoneNumber,
      email,
      dob,
      age,
      city,
      state,
      instruments,
      studentLevel,
      role = 'STUDENT',
      enrolledCreditBalance = 0,
      hourlyOrClassRate = 500,
      commissionPercentage = 50,
      qualification,
      experienceYears,
      guardianName,
      address,
      notes,
    } = req.body;

    if (!name) {
      return errorResponse(res, 'Full Name is required.', statusCodes.BAD_REQUEST);
    }

    const assignedRole = (role || 'STUDENT').toUpperCase();
    let newUser;

    const parsedInstruments = Array.isArray(instruments)
      ? instruments
      : instruments
      ? instruments.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

    if (assignedRole === 'TEACHER') {
      // Save in 'teachers' collection
      newUser = await Teacher.create({
        name: name.trim(),
        phoneNumber: phoneNumber ? phoneNumber.trim() : undefined,
        alternativePhoneNumber: alternativePhoneNumber ? alternativePhoneNumber.trim() : null,
        email: email ? email.toLowerCase().trim() : undefined,
        city: city ? city.trim() : '',
        state: state ? state.trim() : '',
        instruments: parsedInstruments,
        qualification: qualification ? qualification.trim() : '',
        experienceYears: Number(experienceYears) || 0,
        hourlyOrClassRate: Number(hourlyOrClassRate) || 500,
        commissionPercentage: Number(commissionPercentage) || 50,
        role: 'TEACHER',
        notes: notes ? notes.trim() : '',
      });
    } else if (assignedRole === 'ADMIN' || assignedRole === 'MANAGER') {
      // Save in 'admins' collection
      newUser = await Admin.create({
        name: name.trim(),
        email: email ? email.toLowerCase().trim() : `${name.toLowerCase().replace(/\s+/g, '')}@academy.com`,
        phoneNumber: phoneNumber ? phoneNumber.trim() : undefined,
        role: assignedRole,
        department: 'Operations',
        notes: notes ? notes.trim() : '',
      });
    } else {
      // Default: Save in 'students' collection
      const {
        mode = 'ADMISSION',
        alternativeEmail,
        status = 'Active',
        teacherName,
        teachers = [],
        fee,
        batchName,
        gst = 'NO',
        enrollmentNo,
        admissionDate,
        groupIds = [],
      } = req.body;

      const normalizedMode = String(mode || 'ADMISSION').toUpperCase() === 'REGISTRATION_ONLY'
        ? 'REGISTRATION_ONLY'
        : 'ADMISSION';

      if (
        normalizedMode === 'REGISTRATION_ONLY' &&
        (!phoneNumber || !String(phoneNumber).trim()) &&
        (!email || !String(email).trim())
      ) {
        return errorResponse(
          res,
          'Please provide at least a Phone Number or Email Address to register a student.',
          statusCodes.BAD_REQUEST
        );
      }

      const admDateParsed = parseOptionalDateInput(admissionDate);
      if (admDateParsed.provided && !admDateParsed.valid) {
        return errorResponse(res, 'Invalid Admission / Join Date.', statusCodes.BAD_REQUEST);
      }

      const conflict = await findExistingStudentConflict({ phoneNumber, email });
      if (conflict) {
        return errorResponse(
          res,
          `A student with this ${conflict.fieldLabel} already exists (${conflict.existing.name}). Open them in All Students or use "Admit Existing Registration" to complete their admission.`,
          statusCodes.CONFLICT
        );
      }

      let calculatedAge = age !== undefined && age !== null && age !== '' ? Number(age) : null;
      if (!calculatedAge && dob) {
        const birthDate = new Date(dob);
        if (!isNaN(birthDate.getTime())) {
          const today = new Date();
          let a = today.getFullYear() - birthDate.getFullYear();
          const m = today.getMonth() - birthDate.getMonth();
          if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) a--;
          if (a >= 0 && a < 120) calculatedAge = a;
        }
      }

      const isStudentActive = status !== 'Left';

      if (normalizedMode === 'REGISTRATION_ONLY') {
        newUser = await Student.create({
          name: name.trim(),
          phoneNumber: phoneNumber && phoneNumber.trim() ? phoneNumber.trim() : undefined,
          alternativePhoneNumber:
            alternativePhoneNumber && alternativePhoneNumber.trim()
              ? alternativePhoneNumber.trim()
              : null,
          email: email && email.trim() ? email.toLowerCase().trim() : undefined,
          alternativeEmail: alternativeEmail ? alternativeEmail.toLowerCase().trim() : '',
          dob: dob || null,
          age: calculatedAge,
          city: city ? city.trim() : '',
          state: state ? state.trim() : '',
          status: isStudentActive ? 'Active' : 'Left',
          isActive: isStudentActive,
          enrollmentNo: '',
          instruments: [],
          fee: 0,
          enrolledCreditBalance: 0,
          admissionDate: admDateParsed.value || new Date(),
          guardianName: guardianName ? guardianName.trim() : '',
          address: address ? address.trim() : '',
          avatarUrl: req.body.avatarUrl || req.body.avatar || null,
          avatar: req.body.avatarUrl || req.body.avatar || null,
          role: 'STUDENT',
          notes: notes ? notes.trim() : '',
        });

        broadcastStudentUpdate(newUser._id);

        return successResponse(
          res,
          { user: newUser, mode: normalizedMode },
          'Student account registered successfully. Student appears under New Registrations.',
          statusCodes.CREATED
        );
      }

      // ADMISSION mode (Full Intake)
      const freqParsed = parseFrequencyRate(extractFrequencyInput(req.body), DEFAULT_FREQUENCY_RATE);
      if (freqParsed.provided && !freqParsed.valid) {
        return errorResponse(res, 'Frequency Rate must be at least 1 class per cycle.', statusCodes.BAD_REQUEST);
      }

      const feeParsed = parseStudentFee(fee);
      if (feeParsed.provided && !feeParsed.valid) {
        return errorResponse(res, 'Course fee cannot be negative.', statusCodes.BAD_REQUEST);
      }

      const validGroupIds = parseValidGroupObjectIds(groupIds);
      const selectedGroups =
        validGroupIds.length > 0
          ? await Group.find({ _id: { $in: validGroupIds } }).select('_id title code subject').lean()
          : [];

      const inferredInstruments =
        parsedInstruments.length > 0
          ? parsedInstruments
          : Array.from(
              new Set(selectedGroups.map((g) => (g.subject || '').trim()).filter(Boolean))
            );

      const resolvedBatchName =
        batchName && batchName.trim()
          ? batchName.trim()
          : selectedGroups.map((g) => g.title).filter(Boolean).join(', ');

      const cleanEnrollmentNo =
        enrollmentNo && enrollmentNo.trim()
          ? enrollmentNo.trim().toUpperCase()
          : `ENR-${Date.now().toString().slice(-6)}`;

      const parsedTeachers = Array.isArray(teachers)
        ? teachers
        : teachers
        ? teachers.split(',').map((t) => t.trim()).filter(Boolean)
        : teacherName
        ? [teacherName.trim()]
        : [];

      const resolvedTeacherName =
        parsedTeachers.length > 0
          ? parsedTeachers.join(', ')
          : teacherName
          ? teacherName.trim()
          : '';

      const creditsParsed = parseNonNegativeCreditsInput(enrolledCreditBalance, 0);
      if (!creditsParsed.valid) {
        return errorResponse(res, 'Class credit balance cannot be negative.', statusCodes.BAD_REQUEST);
      }
      const initialCredits = creditsParsed.value;

      newUser = await Student.create({
        name: name.trim(),
        phoneNumber: phoneNumber && phoneNumber.trim() ? phoneNumber.trim() : undefined,
        alternativePhoneNumber:
          alternativePhoneNumber && alternativePhoneNumber.trim()
            ? alternativePhoneNumber.trim()
            : null,
        email: email && email.trim() ? email.toLowerCase().trim() : undefined,
        alternativeEmail: alternativeEmail ? alternativeEmail.toLowerCase().trim() : '',
        dob: dob || null,
        age: calculatedAge,
        city: city ? city.trim() : '',
        state: state ? state.trim() : '',
        status: isStudentActive ? 'Active' : 'Left',
        isActive: isStudentActive,
        admissionDate: admDateParsed.value || new Date(),
        teacherName: resolvedTeacherName,
        teachers: parsedTeachers,
        ...(feeParsed.provided ? { fee: feeParsed.value } : {}),
        frequencyRate: freqParsed.value,
        packageClasses: freqParsed.value,
        batchName: resolvedBatchName,
        gst: gst === 'YES' ? 'YES' : 'NO',
        enrollmentNo: cleanEnrollmentNo,
        instruments: inferredInstruments,
        studentLevel: studentLevel || 'Beginner',
        enrolledCreditBalance: initialCredits,
        guardianName: guardianName ? guardianName.trim() : '',
        address: address ? address.trim() : '',
        avatarUrl: req.body.avatarUrl || req.body.avatar || null,
        avatar: req.body.avatarUrl || req.body.avatar || null,
        role: 'STUDENT',
        notes: notes ? notes.trim() : '',
      });

      if (selectedGroups.length > 0) {
        const grpIdsToUpdate = selectedGroups.map((g) => g._id);
        await Group.updateMany(
          { _id: { $in: grpIdsToUpdate } },
          { $addToSet: { studentIds: newUser._id } }
        );
      }

      if (initialCredits > 0) {
        await recordInitialCreditGrant({
          studentId: newUser._id,
          delta: initialCredits,
          resultingBalance: initialCredits,
          actorId: req.user?.userId,
          note: `Initial admission credit allocation (${cleanEnrollmentNo})`,
        });
      }

      broadcastStudentUpdate(
        newUser._id,
        selectedGroups.map((g) => g._id)
      );

      return successResponse(
        res,
        {
          user: newUser,
          mode: normalizedMode,
          linkedBatches: selectedGroups,
        },
        'Student admitted successfully.',
        statusCodes.CREATED
      );
    }

    return successResponse(
      res,
      { user: newUser },
      `${assignedRole.toLowerCase()} record created successfully in dedicated collection.`,
      statusCodes.CREATED
    );
  } catch (err) {
    const dupMsg = resolveDuplicateConflictMessage(err);
    if (dupMsg) {
      return errorResponse(res, dupMsg, statusCodes.CONFLICT);
    }
    next(err);
  }
};

// Update user in their respective collection (Admin Edit Details)
const updateUser = async (req, res, next) => {
  try {
    const accountInfo = await findAccountById(req.params.id);
    if (!accountInfo) {
      return errorResponse(res, 'Account not found.', statusCodes.NOT_FOUND);
    }

    const { Model } = accountInfo;
    const updateData = { ...req.body };
    delete updateData.recalculatePendingPayouts;

    if (typeof updateData.instruments === 'string') {
      updateData.instruments = updateData.instruments.split(',').map((s) => s.trim()).filter(Boolean);
    }

    if (updateData.teachers !== undefined) {
      const parsedTeachers = Array.isArray(updateData.teachers)
        ? updateData.teachers
        : typeof updateData.teachers === 'string'
        ? updateData.teachers.split(',').map((t) => t.trim()).filter(Boolean)
        : [];
      updateData.teachers = parsedTeachers;
      if (parsedTeachers.length > 0) {
        updateData.teacherName = parsedTeachers.join(', ');
      }
    } else if (updateData.teacherName && (!updateData.teachers || updateData.teachers.length === 0)) {
      updateData.teachers = updateData.teacherName.split(',').map((t) => t.trim()).filter(Boolean);
    }

    if (updateData.dob && (updateData.age === undefined || updateData.age === null || updateData.age === '')) {
      const birthDate = new Date(updateData.dob);
      if (!isNaN(birthDate.getTime())) {
        const today = new Date();
        let a = today.getFullYear() - birthDate.getFullYear();
        const m = today.getMonth() - birthDate.getMonth();
        if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) a--;
        if (a >= 0 && a < 120) updateData.age = a;
      }
    } else if (updateData.age !== undefined && updateData.age !== null && updateData.age !== '') {
      updateData.age = Number(updateData.age);
    }

    if (updateData.phoneNumber !== undefined) {
      if (!updateData.phoneNumber || !updateData.phoneNumber.trim()) {
        delete updateData.phoneNumber;
      } else {
        updateData.phoneNumber = updateData.phoneNumber.trim();
        updateData.normalizedPhone = normalizeCanonicalPhone(updateData.phoneNumber);
      }
    }

    if (updateData.email !== undefined) {
      if (!updateData.email || !updateData.email.trim()) {
        delete updateData.email;
      } else {
        updateData.email = updateData.email.toLowerCase().trim();
      }
    }

    if (updateData.alternativeEmail !== undefined) {
      updateData.alternativeEmail = updateData.alternativeEmail ? updateData.alternativeEmail.toLowerCase().trim() : '';
    }

    if (updateData.alternativePhoneNumber !== undefined) {
      updateData.alternativePhoneNumber = updateData.alternativePhoneNumber ? updateData.alternativePhoneNumber.trim() : null;
    }

    if (updateData.enrolledCreditBalance !== undefined) {
      const creditsParsed = parseNonNegativeCreditsInput(updateData.enrolledCreditBalance, 0);
      if (!creditsParsed.valid) {
        return errorResponse(res, 'Class credit balance cannot be negative.', statusCodes.BAD_REQUEST);
      }
      updateData.enrolledCreditBalance = creditsParsed.provided ? creditsParsed.value : 0;
    }

    if (updateData.fee !== undefined) {
      const feeParsed = parseStudentFee(updateData.fee);
      if (!feeParsed.valid) {
        return errorResponse(res, 'Course fee cannot be negative.', statusCodes.BAD_REQUEST);
      }
      if (feeParsed.provided) {
        updateData.fee = feeParsed.value;
      } else {
        delete updateData.fee;
      }
    }

    const rawFreqInput = extractFrequencyInput(updateData);
    delete updateData.classesPerCycle;
    if (rawFreqInput !== undefined) {
      const freqParsed = parseFrequencyRate(rawFreqInput);
      if (!freqParsed.valid) {
        return errorResponse(res, 'Frequency Rate must be at least 1 class per cycle.', statusCodes.BAD_REQUEST);
      }
      if (freqParsed.provided) {
        updateData.frequencyRate = freqParsed.value;
        updateData.packageClasses = freqParsed.value;
      } else {
        delete updateData.frequencyRate;
        delete updateData.packageClasses;
      }
    }

    if (updateData.status !== undefined) {
      updateData.status = updateData.status === 'Left' ? 'Left' : 'Active';
      updateData.isActive = updateData.status === 'Active';
    } else if (updateData.isActive !== undefined) {
      updateData.status = updateData.isActive ? 'Active' : 'Left';
    }

    if (updateData.enrollmentNo && typeof updateData.enrollmentNo === 'string') {
      updateData.enrollmentNo = updateData.enrollmentNo.trim().toUpperCase();
    }

    if (updateData.gst !== undefined) {
      updateData.gst = updateData.gst === 'YES' ? 'YES' : 'NO';
    }

    if (updateData.avatarUrl !== undefined || updateData.avatar !== undefined) {
      const av = updateData.avatarUrl !== undefined ? updateData.avatarUrl : updateData.avatar;
      updateData.avatarUrl = av || null;
      updateData.avatar = av || null;
    }

    const rawJoinInput = updateData.admissionDate;
    if (rawJoinInput !== undefined) {
      const parsedAdm = parseOptionalDateInput(rawJoinInput);
      if (parsedAdm.provided && !parsedAdm.valid) {
        return errorResponse(res, 'Invalid Admission / Join Date.', statusCodes.BAD_REQUEST);
      }
      if (parsedAdm.provided) {
        updateData.admissionDate = parsedAdm.value;
      } else {
        delete updateData.admissionDate;
      }
    }

    const rawGroupIds = updateData.groupIds;
    delete updateData.groupIds;

    const updated = await Model.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
      runValidators: true,
    });

    if (accountInfo.type === 'STUDENT' && updated && rawGroupIds !== undefined) {
      const validGrpIds = parseValidGroupObjectIds(rawGroupIds);
      if (validGrpIds.length > 0) {
        await Group.updateMany(
          { _id: { $in: validGrpIds } },
          { $addToSet: { studentIds: updated._id } }
        );
      }
    }

    let recalculatedPendingCount = 0;
    if (accountInfo.type === 'STUDENT' && updated) {
      const recalc = await payoutService.recalculatePendingForStudent(req.params.id);
      recalculatedPendingCount = recalc.updatedCount || 0;
      broadcastStudentUpdate(updated._id);
    }

    return successResponse(
      res,
      { user: updated, recalculatedPendingCount },
      recalculatedPendingCount > 0
        ? `Details updated & ${recalculatedPendingCount} pending payout entry(s) recalculated.`
        : 'Details updated successfully.'
    );
  } catch (err) {
    const dupMsg = resolveDuplicateConflictMessage(err);
    if (dupMsg) {
      return errorResponse(res, dupMsg, statusCodes.CONFLICT);
    }
    next(err);
  }
};

// Delete user from their respective collection (with cascading cleanup)
const deleteUser = async (req, res, next) => {
  try {
    const accountInfo = await findAccountById(req.params.id, { includeDevAdmin: false });
    if (!accountInfo) {
      return errorResponse(res, 'Account not found.', statusCodes.NOT_FOUND);
    }

    const result = await deleteAccountWithCleanup({
      accountInfo,
      actorId: req.user?.userId || 'ADMIN',
      action: 'ADMIN_ACCOUNT_DELETED',
      req,
    });

    return successResponse(res, result, 'Account deleted successfully.');
  } catch (err) {
    next(err);
  }
};

// Self-service authenticated account deletion (required for Google Play compliance)
const deleteMyAccount = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId || userId === 'dev_admin_id' || String(userId).includes('dev_admin')) {
      return errorResponse(
        res,
        'Self-service account deletion is only available for Student and Faculty mobile accounts.',
        statusCodes.BAD_REQUEST
      );
    }

    const accountInfo = await findAccountById(userId, {
      includeDevAdmin: false,
      roleHint: req.user?.role,
    });
    if (!accountInfo || !accountInfo.account) {
      return errorResponse(res, 'Authenticated account not found.', statusCodes.NOT_FOUND);
    }

    const upperType = (accountInfo.type || '').toUpperCase();
    if (upperType === 'ADMIN' || upperType === 'MANAGER') {
      return errorResponse(
        res,
        'Administrator accounts cannot be self-deleted from mobile.',
        statusCodes.FORBIDDEN
      );
    }

    const result = await deleteAccountWithCleanup({
      accountInfo,
      actorId: userId,
      action: 'SELF_ACCOUNT_DELETED',
      req,
    });

    return successResponse(
      res,
      result,
      'Your account and personal data have been permanently deleted.'
    );
  } catch (err) {
    next(err);
  }
};

// Get profile of authenticated user
const getMyProfile = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }

    if (userId === 'dev_admin_id' || String(userId).includes('dev_admin')) {
      if (env.isProduction || (!req.user?.isDevAdmin && !req.user?.isApiAdmin)) {
        return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
      }
      const admin = await Admin.findOne();
      return successResponse(res, {
        user: admin || {
          _id: 'dev_admin_id',
          id: 'dev_admin_id',
          name: 'Academy Admin',
          email: 'admin@academy.com',
          role: 'ADMIN',
        },
        role: admin?.role || 'ADMIN',
      });
    }

    const accountInfo = await findAccountById(userId, { includeDevAdmin: false });
    if (!accountInfo || !accountInfo.account) {
      return errorResponse(res, 'Authenticated account not found.', statusCodes.NOT_FOUND);
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    return successResponse(res, {
      user: accountInfo.account,
      role: accountInfo.account.role || accountInfo.type,
    });
  } catch (err) {
    next(err);
  }
};

// Update profile (Name, Avatar, Phone, etc.) of authenticated user
const updateProfile = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }

    const {
      name,
      avatarUrl,
      avatar,
      profilePic,
      phoneNumber,
      alternativePhoneNumber,
      email,
      alternativeEmail,
      dob,
      age,
      city,
      state,
      guardianName,
      address,
      notes,
      instruments,
      studentLevel,
    } = req.body;

    const resolvedAvatar = avatarUrl !== undefined ? avatarUrl : (avatar !== undefined ? avatar : profilePic);

    const accountInfo = await findAccountById(userId, { includeDevAdmin: !env.isProduction });
    if (!accountInfo || !accountInfo.account || typeof accountInfo.account.save !== 'function') {
      return errorResponse(res, 'Authenticated account not found.', statusCodes.NOT_FOUND);
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    const { account } = accountInfo;
    const roleUpper = (req.user.role || '').toUpperCase();
    const isStudent = accountInfo.type === 'STUDENT' || roleUpper === ROLES.STUDENT;
    const isTeacher = accountInfo.type === 'TEACHER' || roleUpper === ROLES.TEACHER;

    if (name && String(name).trim()) account.name = String(name).trim();
    if (resolvedAvatar !== undefined) {
      const cleanAvatar = String(resolvedAvatar || '').trim();
      account.avatarUrl = cleanAvatar || null;
      account.avatar = cleanAvatar || null;
    }

    if (isTeacher) {
      // Teachers can self-edit only name, avatar, alternate mobile number, and location (city/state)
      const submittedPhone = phoneNumber !== undefined ? String(phoneNumber || '').trim() : undefined;
      const existingPhone = String(account.phoneNumber || '').trim();
      const phoneChanged = submittedPhone !== undefined && (
        normalizeCanonicalPhone(submittedPhone) !== (account.normalizedPhone || normalizeCanonicalPhone(existingPhone)) ||
        (!normalizeCanonicalPhone(submittedPhone) && submittedPhone !== existingPhone)
      );
      const emailChanged =
        email !== undefined &&
        String(email || '').toLowerCase().trim() !== String(account.email || '').toLowerCase().trim();
      const altEmailChanged =
        alternativeEmail !== undefined &&
        String(alternativeEmail || '').toLowerCase().trim() !== String(account.alternativeEmail || '').toLowerCase().trim();
      const qualChanged =
        req.body.qualification !== undefined &&
        String(req.body.qualification || '').trim() !== String(account.qualification || '').trim();
      const expChanged =
        req.body.experienceYears !== undefined &&
        req.body.experienceYears !== '' &&
        Number(req.body.experienceYears) !== Number(account.experienceYears ?? 0);
      const bioChanged =
        (req.body.bio !== undefined &&
          String(req.body.bio || '').trim() !== String(account.bio || account.notes || '').trim()) ||
        (notes !== undefined &&
          String(notes || '').trim() !== String(account.notes || account.bio || '').trim());
      const dobChanged =
        dob !== undefined &&
        String(dob || '').trim() !== String(account.dob || '').trim();
      const addressChanged =
        address !== undefined &&
        String(address || '').trim() !== String(account.address || '').trim();
      const submittedInstruments = instruments === undefined
        ? null
        : (Array.isArray(instruments)
            ? instruments
            : String(instruments || '').split(',').map((s) => s.trim()).filter(Boolean));
      const existingInstruments = Array.isArray(account.instruments) ? account.instruments : [];
      const instrumentsChanged =
        submittedInstruments !== null &&
        JSON.stringify(submittedInstruments) !== JSON.stringify(existingInstruments);

      if (
        phoneChanged ||
        emailChanged ||
        altEmailChanged ||
        qualChanged ||
        expChanged ||
        bioChanged ||
        dobChanged ||
        addressChanged ||
        instrumentsChanged
      ) {
        return errorResponse(
          res,
          'Teachers can only edit name, alternate mobile number, and location. Other profile details are managed by Admin.',
          statusCodes.FORBIDDEN
        );
      }

      if (alternativePhoneNumber !== undefined) {
        account.alternativePhoneNumber = alternativePhoneNumber ? alternativePhoneNumber.trim() : null;
      }
      if (city !== undefined) account.city = city.trim();
      if (state !== undefined) account.state = state.trim();
    } else {
      // Issue 43: Students cannot update registered Mobile Number or Email ID directly (Admin/Backend only)
      if (isStudent) {
        if (phoneNumber !== undefined) {
          const submittedPhone = String(phoneNumber || '').trim();
          const existingPhone = String(account.phoneNumber || '').trim();
          const submittedCanonical = normalizeCanonicalPhone(submittedPhone);
          const existingCanonical = account.normalizedPhone || normalizeCanonicalPhone(existingPhone);
          const phoneChanged =
            submittedCanonical !== existingCanonical ||
            (!submittedCanonical && submittedPhone !== existingPhone);
          if (phoneChanged) {
            return errorResponse(
              res,
              'Registered mobile number cannot be edited by students. Please contact Academy Admin.',
              statusCodes.FORBIDDEN
            );
          }
        }

        if (email !== undefined) {
          const submittedEmail = String(email || '').toLowerCase().trim();
          const existingEmail = String(account.email || '').toLowerCase().trim();
          if (submittedEmail !== existingEmail) {
            return errorResponse(
              res,
              'Registered email ID cannot be edited by students. Please contact Academy Admin.',
              statusCodes.FORBIDDEN
            );
          }
        }
      } else {
        if (phoneNumber !== undefined) {
          account.phoneNumber = phoneNumber ? phoneNumber.trim() : undefined;
          account.normalizedPhone = phoneNumber ? normalizeCanonicalPhone(phoneNumber) : undefined;
        }
        if (email && email.trim()) {
          account.email = email.toLowerCase().trim();
        }
      }
      if (alternativePhoneNumber !== undefined) {
        account.alternativePhoneNumber = alternativePhoneNumber ? alternativePhoneNumber.trim() : null;
      }
      if (alternativeEmail !== undefined) {
        account.alternativeEmail = alternativeEmail ? alternativeEmail.toLowerCase().trim() : '';
      }
      if (dob !== undefined) {
        account.dob = dob ? dob.trim() : null;
        if (dob && (age === undefined || age === null || age === '')) {
          const birthDate = new Date(dob);
          if (!isNaN(birthDate.getTime())) {
            const today = new Date();
            let a = today.getFullYear() - birthDate.getFullYear();
            const m = today.getMonth() - birthDate.getMonth();
            if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) a--;
            if (a >= 0 && a < 120) account.age = a;
          }
        }
      }
      if (age !== undefined && age !== null && age !== '') {
        account.age = Number(age);
      }
      if (city !== undefined) account.city = city.trim();
      if (state !== undefined) account.state = state.trim();
      if (guardianName !== undefined) account.guardianName = guardianName.trim();
      if (address !== undefined) account.address = address.trim();
      if (notes !== undefined) account.notes = notes.trim();
      if (req.body.bio !== undefined) {
        account.bio = req.body.bio.trim();
        account.notes = req.body.bio.trim();
      }
      if (req.body.qualification !== undefined) {
        account.qualification = req.body.qualification ? String(req.body.qualification).trim() : '';
      }
      if (req.body.experienceYears !== undefined && req.body.experienceYears !== '') {
        account.experienceYears = Number(req.body.experienceYears);
      }
      if (studentLevel) account.studentLevel = studentLevel;
      if (instruments) {
        account.instruments = Array.isArray(instruments)
          ? instruments
          : instruments.split(',').map((s) => s.trim()).filter(Boolean);
      }
    }

    await account.save();

    const User = require('../models/User');
    await User.findByIdAndUpdate(account._id, {
      ...(name ? { name: String(name).trim() } : {}),
      ...(resolvedAvatar !== undefined
        ? { avatarUrl: String(resolvedAvatar || '').trim() || null }
        : {}),
    }).catch(() => {});

    return successResponse(res, { user: account }, 'Profile updated successfully.');
  } catch (err) {
    if (err && (err.code === 11000 || err.code === 11001)) {
      return errorResponse(
        res,
        'This mobile number or email ID is already in use by another account.',
        statusCodes.CONFLICT
      );
    }
    next(err);
  }
};

// Issue 44: Retrieve persisted per-user Chat Tab Labels / Lists and group assignments
const getMyChatLabels = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }

    const accountInfo = await findAccountById(userId, { includeDevAdmin: !env.isProduction });
    if (!accountInfo || !accountInfo.account) {
      return errorResponse(res, 'Authenticated account not found.', statusCodes.NOT_FOUND);
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    const labels = Array.isArray(accountInfo.account.chatLabels)
      ? accountInfo.account.chatLabels
      : [];
    const assignments =
      accountInfo.account.chatLabelAssignments &&
      typeof accountInfo.account.chatLabelAssignments === 'object'
        ? accountInfo.account.chatLabelAssignments
        : {};

    return successResponse(res, { labels, assignments });
  } catch (err) {
    next(err);
  }
};

// Issue 44: Persist per-user Chat Tab Labels / Lists and group assignments
const updateMyChatLabels = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }

    const accountInfo = await findAccountById(userId, { includeDevAdmin: !env.isProduction });
    if (!accountInfo || !accountInfo.account) {
      return errorResponse(res, 'Authenticated account not found.', statusCodes.NOT_FOUND);
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    const rawLabels = Array.isArray(req.body?.labels) ? req.body.labels : [];
    const rawAssignments =
      req.body?.assignments &&
      typeof req.body.assignments === 'object' &&
      !Array.isArray(req.body.assignments)
        ? req.body.assignments
        : {};

    const cleanLabels = [];
    const validLabelIds = new Set();
    for (const item of rawLabels) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || '').trim();
      const name = String(item.name || '').trim();
      if (!id || !name || validLabelIds.has(id)) continue;
      validLabelIds.add(id);
      cleanLabels.push({
        id: id.slice(0, 80),
        name: name.slice(0, 60),
        colorValue: Number.isFinite(Number(item.colorValue))
          ? Number(item.colorValue)
          : 0xFF2563EB,
        iconKey: String(item.iconKey || 'label').trim().slice(0, 32) || 'label',
        iconCode: Number.isFinite(Number(item.iconCode)) ? Number(item.iconCode) : 0,
      });
    }

    const cleanAssignments = {};
    for (const [groupId, labelList] of Object.entries(rawAssignments)) {
      const gid = String(groupId || '').trim();
      if (!gid || !Array.isArray(labelList)) continue;
      const filtered = [...new Set(labelList.map((l) => String(l || '').trim()))].filter(
        (lid) => lid && validLabelIds.has(lid)
      );
      if (filtered.length > 0) {
        cleanAssignments[gid] = filtered;
      }
    }

    const { account } = accountInfo;
    if (typeof account.save !== 'function') {
      return successResponse(
        res,
        { labels: cleanLabels, assignments: cleanAssignments },
        'Chat labels updated.'
      );
    }

    account.chatLabels = cleanLabels;
    account.chatLabelAssignments = cleanAssignments;
    if (typeof account.markModified === 'function') {
      account.markModified('chatLabels');
      account.markModified('chatLabelAssignments');
    }
    await account.save();

    return successResponse(
      res,
      { labels: cleanLabels, assignments: cleanAssignments },
      'Chat labels saved successfully.'
    );
  } catch (err) {
    next(err);
  }
};

const loadStudentManagementContext = async ({ admissionWindowDays = DEFAULT_ADMISSION_WINDOW_DAYS } = {}) => {
  const [
    students,
    legacyUsers,
    groups,
    credits,
    progressRecords,
    certificates,
    renewalTasks,
    coursesCatalog,
  ] = await Promise.all([
    Student.find({})
      .select(
        'name phoneNumber normalizedPhone email alternativePhoneNumber alternativeEmail enrollmentNo admissionDate instruments preferredCourse emailVerified studentLevel fee frequencyRate packageClasses enrolledCreditBalance batchName status isActive avatarUrl avatar city state dob age assignedTeacherName assignedTeachers createdAt updatedAt'
      )
      .lean(),
    User.find({ role: 'STUDENT' })
      .select(
        'name phoneNumber normalizedPhone email role instruments preferredCourse dob emailVerified enrolledCreditBalance status isActive avatarUrl avatar city state createdAt updatedAt'
      )
      .lean(),
    Group.find({})
      .select('title code subject status isActive studentIds teacherName createdAt updatedAt')
      .lean(),
    Credit.find({})
      .select('studentId delta resultingBalance reason createdAt')
      .lean(),
    Progress.find({})
      .select('studentId groupId currentLevel overallPercentage milestones updatedAt')
      .lean(),
    Certificate.find({})
      .select('studentId groupId certificateNumber courseTitle issueDate pdfUrl issuedBy createdAt updatedAt')
      .lean(),
    RenewalTask.find({})
      .select('studentId status renewalBatchName updatedAt createdAt')
      .lean(),
    Course.find({})
      .select('name code category isActive sortOrder')
      .sort({ sortOrder: 1, name: 1 })
      .lean(),
  ]);

  const dataset = buildStudentManagementDataset({
    students,
    legacyUsers,
    groups,
    credits,
    progressRecords,
    certificates,
    renewalTasks,
    now: new Date(),
    admissionWindowDays,
  });

  const courseNameMap = new Map();
  const addCourseName = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!courseNameMap.has(key)) courseNameMap.set(key, clean);
  };

  for (const c of coursesCatalog) addCourseName(c.name);
  for (const g of groups) addCourseName(g.subject);
  for (const s of students) {
    if (Array.isArray(s.instruments)) s.instruments.forEach(addCourseName);
  }
  for (const cert of certificates) addCourseName(cert.courseTitle);

  const batches = groups
    .map((g) => ({
      _id: String(g._id),
      id: String(g._id),
      title: g.title || 'Untitled Batch',
      code: g.code || '',
      subject: g.subject || '',
      status: g.status || (g.isActive === false ? 'Inactive' : 'Active'),
      isActive: g.isActive !== false,
      teacherName: g.teacherName || '',
    }))
    .sort((a, b) => a.title.localeCompare(b.title));

  return {
    dataset,
    groups,
    filterOptions: {
      courses: Array.from(courseNameMap.values()).sort((a, b) => a.localeCompare(b)),
      batches,
    },
  };
};

/**
 * GET /api/v1/users/student-management/counts
 * Returns live DB counts for the 5 Student Management categories.
 */
const getStudentManagementCounts = async (req, res, next) => {
  try {
    const rawWindow = req.query.admissionWindowDays;
    let admissionWindowDays = DEFAULT_ADMISSION_WINDOW_DAYS;
    if (rawWindow !== undefined && rawWindow !== '') {
      const parsed = Number(rawWindow);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return errorResponse(res, 'admissionWindowDays must be a non-negative number.', statusCodes.BAD_REQUEST);
      }
      admissionWindowDays = parsed;
    }

    const { dataset } = await loadStudentManagementContext({ admissionWindowDays });
    return successResponse(
      res,
      {
        counts: dataset.counts,
        admissionWindowDays,
      },
      'Student management counts fetched successfully.'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/users/student-management/:category
 * Returns filtered, sorted, paginated rows for a specific Student Management category.
 */
const getStudentManagementList = async (req, res, next) => {
  try {
    const category = String(req.params.category || '').trim().toLowerCase();
    if (!VALID_CATEGORIES.includes(category)) {
      return errorResponse(
        res,
        `Invalid student management category '${category}'. Expected one of: ${VALID_CATEGORIES.join(', ')}.`,
        statusCodes.BAD_REQUEST
      );
    }

    const {
      search = '',
      course = 'ALL',
      batchId = 'ALL',
      status = 'ALL',
      paymentStatus = 'ALL',
      certificateStatus = 'ALL',
      fromDate = '',
      toDate = '',
      admissionWindowDays: rawWindow,
      sortBy = 'DATE_DESC',
      page = 1,
      limit = 20,
    } = req.query;

    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (fromDate && !datePattern.test(String(fromDate).trim())) {
      return errorResponse(res, 'fromDate must be formatted as YYYY-MM-DD.', statusCodes.BAD_REQUEST);
    }
    if (toDate && !datePattern.test(String(toDate).trim())) {
      return errorResponse(res, 'toDate must be formatted as YYYY-MM-DD.', statusCodes.BAD_REQUEST);
    }

    let admissionWindowDays = DEFAULT_ADMISSION_WINDOW_DAYS;
    if (rawWindow !== undefined && rawWindow !== '') {
      const parsed = Number(rawWindow);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return errorResponse(res, 'admissionWindowDays must be a non-negative number.', statusCodes.BAD_REQUEST);
      }
      admissionWindowDays = parsed;
    }

    const { dataset, groups, filterOptions } = await loadStudentManagementContext({ admissionWindowDays });
    const rows = dataset.categories[category] || [];

    const result = queryCategoryRows(rows, category, {
      search,
      course,
      batchId,
      status,
      paymentStatus,
      certificateStatus,
      fromDate: fromDate ? String(fromDate).trim() : '',
      toDate: toDate ? String(toDate).trim() : '',
      sortBy,
      page,
      limit,
    });

    // Attach student group summaries for View Details modal without duplicating large arrays globally
    const groupLookupByStudent = new Map();
    for (const grp of groups) {
      const ids = Array.isArray(grp.studentIds) ? grp.studentIds : [];
      const leanGrp = {
        _id: String(grp._id),
        title: grp.title || '',
        code: grp.code || '',
        subject: grp.subject || '',
        teacherName: grp.teacherName || '',
        status: grp.status || (grp.isActive === false ? 'Inactive' : 'Active'),
        isActive: grp.isActive !== false,
      };
      for (const mId of ids) {
        const key = String(mId);
        if (!groupLookupByStudent.has(key)) groupLookupByStudent.set(key, []);
        groupLookupByStudent.get(key).push(leanGrp);
      }
    }

    const enrichedItems = result.items.map((item) => ({
      ...item,
      enrolledGroups: groupLookupByStudent.get(String(item.studentId)) || [],
    }));

    return successResponse(
      res,
      {
        category,
        items: enrichedItems,
        pagination: result.pagination,
        counts: dataset.counts,
        filterOptions,
        admissionWindowDays,
      },
      'Student management category list fetched successfully.'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/users/student-management/mark-completed
 * Admin/Manager action to mark an enrollment's Progress at 100% and optionally issue a Certificate.
 */
const markStudentCourseCompleted = async (req, res, next) => {
  try {
    const {
      studentId,
      groupId,
      courseTitle,
      currentLevel,
      issueDate,
      pdfUrl,
      issueCertificate = true,
    } = req.body || {};

    if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) {
      return errorResponse(res, 'Valid studentId is required.', statusCodes.BAD_REQUEST);
    }

    const studentObjId = new mongoose.Types.ObjectId(studentId);
    const student =
      (await Student.findById(studentObjId).select('_id name studentLevel instruments').lean()) ||
      (await User.findOne({ _id: studentObjId, role: 'STUDENT' }).select('_id name instruments').lean());

    if (!student) {
      return errorResponse(res, 'Student not found.', statusCodes.NOT_FOUND);
    }

    let resolvedGroup = null;
    if (groupId) {
      if (!mongoose.Types.ObjectId.isValid(groupId)) {
        return errorResponse(res, 'Invalid groupId provided.', statusCodes.BAD_REQUEST);
      }
      resolvedGroup = await Group.findById(groupId).lean();
      if (!resolvedGroup) {
        return errorResponse(res, 'Selected batch/group not found.', statusCodes.NOT_FOUND);
      }
    } else {
      const memberGroups = await Group.find({ studentIds: studentObjId }).lean();
      if (courseTitle && memberGroups.length > 0) {
        const rx = new RegExp(`^${escapeRegex(String(courseTitle).trim())}$`, 'i');
        resolvedGroup = memberGroups.find((g) => rx.test(String(g.subject || g.title || '')));
      }
      if (!resolvedGroup && memberGroups.length === 1) {
        resolvedGroup = memberGroups[0];
      }
      if (!resolvedGroup) {
        return errorResponse(
          res,
          'Please select a Batch / Group to record course completion.',
          statusCodes.BAD_REQUEST
        );
      }
    }

    const progress = await Progress.findOneAndUpdate(
      { studentId: studentObjId, groupId: resolvedGroup._id },
      {
        $set: {
          currentLevel:
            (currentLevel && String(currentLevel).trim()) ||
            student.studentLevel ||
            'Completed',
          overallPercentage: 100,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    let certificate = null;
    if (issueCertificate !== false) {
      const resolvedCourseTitle =
        (courseTitle && String(courseTitle).trim()) ||
        resolvedGroup.subject ||
        resolvedGroup.title ||
        (Array.isArray(student.instruments) && student.instruments[0]) ||
        'Music Course';

      certificate = await Certificate.findOne({
        studentId: studentObjId,
        groupId: resolvedGroup._id,
      });

      let parsedIssueDate = new Date();
      if (issueDate) {
        const d = new Date(issueDate);
        if (Number.isNaN(d.getTime())) {
          return errorResponse(res, 'Invalid issueDate provided.', statusCodes.BAD_REQUEST);
        }
        parsedIssueDate = d;
      }

      if (!certificate) {
        let issuerId = null;
        if (req.user?.userId && mongoose.Types.ObjectId.isValid(req.user.userId)) {
          issuerId = new mongoose.Types.ObjectId(req.user.userId);
        } else {
          const fallbackAdmin = await Admin.findOne().select('_id').lean();
          issuerId = fallbackAdmin?._id || studentObjId;
        }

        const certNumber = `SSA-${parsedIssueDate.getFullYear()}-${crypto
          .randomBytes(3)
          .toString('hex')
          .toUpperCase()}`;

        certificate = await Certificate.create({
          studentId: studentObjId,
          groupId: resolvedGroup._id,
          certificateNumber: certNumber,
          courseTitle: resolvedCourseTitle,
          issueDate: parsedIssueDate,
          pdfUrl:
            (pdfUrl && String(pdfUrl).trim()) ||
            `internal://certificates/${certNumber}`,
          issuedBy: issuerId,
        });
      } else if (pdfUrl || courseTitle || issueDate) {
        if (pdfUrl && String(pdfUrl).trim()) certificate.pdfUrl = String(pdfUrl).trim();
        if (courseTitle && String(courseTitle).trim()) certificate.courseTitle = resolvedCourseTitle;
        if (issueDate) certificate.issueDate = parsedIssueDate;
        await certificate.save();
      }
    }

    try {
      const { broadcast } = require('../config/socket');
      broadcast('members_updated', {
        studentId: String(studentObjId),
        groupId: String(resolvedGroup._id),
      });
    } catch (_) {
      // Socket broadcast is best-effort
    }

    return successResponse(
      res,
      { progress, certificate },
      'Student course marked as completed.'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/users/student-management/admit/:id
 * Completes full academy admission for an existing self-registered or un-enrolled student,
 * linking courses, batches, initial credits (INITIAL_GRANT ledger), and admission date cleanly.
 */
const admitExistingStudent = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return errorResponse(res, 'Valid student ID is required.', statusCodes.BAD_REQUEST);
    }

    const accountInfo = await findAccountById(id, { roleHint: 'STUDENT' });
    if (!accountInfo || accountInfo.type !== 'STUDENT') {
      return errorResponse(res, 'Registered student account not found.', statusCodes.NOT_FOUND);
    }

    const existing = accountInfo.account;
    const body = req.body || {};

    const admDateParsed = parseOptionalDateInput(body.admissionDate);
    if (admDateParsed.provided && !admDateParsed.valid) {
      return errorResponse(res, 'Invalid Admission / Join Date.', statusCodes.BAD_REQUEST);
    }

    const freqParsed = parseFrequencyRate(
      extractFrequencyInput(body),
      Number(existing.frequencyRate || existing.packageClasses) || DEFAULT_FREQUENCY_RATE
    );
    if (freqParsed.provided && !freqParsed.valid) {
      return errorResponse(res, 'Frequency Rate must be at least 1 class per cycle.', statusCodes.BAD_REQUEST);
    }

    const feeParsed = parseStudentFee(body.fee);
    if (feeParsed.provided && !feeParsed.valid) {
      return errorResponse(res, 'Course fee cannot be negative.', statusCodes.BAD_REQUEST);
    }

    const validGroupIds = parseValidGroupObjectIds(body.groupIds);
    const selectedGroups =
      validGroupIds.length > 0
        ? await Group.find({ _id: { $in: validGroupIds } }).select('_id title code subject').lean()
        : [];

    const rawInstruments = Array.isArray(body.instruments)
      ? body.instruments
      : body.instruments
      ? String(body.instruments).split(',').map((s) => s.trim()).filter(Boolean)
      : existing.instruments || [];

    const resolvedInstruments =
      rawInstruments.length > 0
        ? rawInstruments
        : Array.from(new Set(selectedGroups.map((g) => (g.subject || '').trim()).filter(Boolean)));

    const parsedTeachers = Array.isArray(body.teachers)
      ? body.teachers
      : body.teachers
      ? String(body.teachers).split(',').map((t) => t.trim()).filter(Boolean)
      : body.teacherName
      ? String(body.teacherName).split(',').map((t) => t.trim()).filter(Boolean)
      : existing.teachers || [];

    const resolvedTeacherName =
      parsedTeachers.length > 0
        ? parsedTeachers.join(', ')
        : body.teacherName
        ? String(body.teacherName).trim()
        : existing.teacherName || '';

    const resolvedEnrollmentNo =
      body.enrollmentNo && String(body.enrollmentNo).trim()
        ? String(body.enrollmentNo).trim().toUpperCase()
        : existing.enrollmentNo && String(existing.enrollmentNo).trim()
        ? existing.enrollmentNo
        : `ENR-${Date.now().toString().slice(-6)}`;

    const resolvedBatchName =
      body.batchName && String(body.batchName).trim()
        ? String(body.batchName).trim()
        : selectedGroups.length > 0
        ? selectedGroups.map((g) => g.title).filter(Boolean).join(', ')
        : existing.batchName || '';

    const prevCredits = clampNonNegativeCredits(existing.enrolledCreditBalance, 0);
    const creditsParsed = parseNonNegativeCreditsInput(body.enrolledCreditBalance, prevCredits);
    if (!creditsParsed.valid) {
      return errorResponse(res, 'Class credit balance cannot be negative.', statusCodes.BAD_REQUEST);
    }
    const nextCredits = creditsParsed.provided ? creditsParsed.value : prevCredits;
    const creditDelta = nextCredits - prevCredits;

    const dobValue = body.dob !== undefined ? body.dob || null : existing.dob || null;
    let resolvedAge =
      body.age !== undefined && body.age !== null && body.age !== ''
        ? Number(body.age)
        : existing.age ?? null;
    if ((resolvedAge === null || resolvedAge === undefined) && dobValue) {
      const birthDate = new Date(dobValue);
      if (!isNaN(birthDate.getTime())) {
        const today = new Date();
        let a = today.getFullYear() - birthDate.getFullYear();
        const m = today.getMonth() - birthDate.getMonth();
        if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) a--;
        if (a >= 0 && a < 120) resolvedAge = a;
      }
    }

    const nextStatus = body.status === 'Left' ? 'Left' : 'Active';
    const nextPhone =
      body.phoneNumber !== undefined && String(body.phoneNumber).trim()
        ? String(body.phoneNumber).trim()
        : existing.phoneNumber;
    const nextEmail =
      body.email !== undefined && String(body.email).trim()
        ? String(body.email).toLowerCase().trim()
        : existing.email;

    const admissionPayload = {
      name: body.name && String(body.name).trim() ? String(body.name).trim() : existing.name,
      ...(nextPhone ? { phoneNumber: nextPhone, normalizedPhone: normalizeCanonicalPhone(nextPhone) } : {}),
      ...(nextEmail ? { email: nextEmail } : {}),
      alternativePhoneNumber:
        body.alternativePhoneNumber !== undefined
          ? body.alternativePhoneNumber
            ? String(body.alternativePhoneNumber).trim()
            : null
          : existing.alternativePhoneNumber || null,
      alternativeEmail:
        body.alternativeEmail !== undefined
          ? body.alternativeEmail
            ? String(body.alternativeEmail).toLowerCase().trim()
            : ''
          : existing.alternativeEmail || '',
      dob: dobValue,
      age: resolvedAge,
      city: body.city !== undefined ? String(body.city || '').trim() : existing.city || '',
      state: body.state !== undefined ? String(body.state || '').trim() : existing.state || '',
      status: nextStatus,
      isActive: nextStatus === 'Active',
      admissionDate: admDateParsed.value || new Date(),
      enrollmentNo: resolvedEnrollmentNo,
      instruments: resolvedInstruments,
      studentLevel: body.studentLevel || existing.studentLevel || 'Beginner',
      teachers: parsedTeachers,
      teacherName: resolvedTeacherName,
      batchName: resolvedBatchName,
      ...(feeParsed.provided ? { fee: feeParsed.value } : {}),
      frequencyRate: freqParsed.value,
      packageClasses: freqParsed.value,
      gst: body.gst !== undefined ? (body.gst === 'YES' ? 'YES' : 'NO') : existing.gst || 'NO',
      enrolledCreditBalance: nextCredits,
      guardianName:
        body.guardianName !== undefined
          ? String(body.guardianName || '').trim()
          : existing.guardianName || '',
      address:
        body.address !== undefined ? String(body.address || '').trim() : existing.address || '',
      avatarUrl:
        body.avatarUrl !== undefined
          ? body.avatarUrl || null
          : existing.avatarUrl || existing.avatar || null,
      avatar:
        body.avatarUrl !== undefined
          ? body.avatarUrl || null
          : existing.avatar || existing.avatarUrl || null,
      notes: body.notes !== undefined ? String(body.notes || '').trim() : existing.notes || '',
    };

    let admittedStudent;
    if (accountInfo.Model === Student) {
      admittedStudent = await Student.findByIdAndUpdate(existing._id, admissionPayload, {
        new: true,
        runValidators: true,
      });
    } else {
      // Promote legacy User(role=STUDENT) cleanly into Student collection preserving _id
      admittedStudent = await Student.findOneAndUpdate(
        { _id: existing._id },
        { $set: { ...admissionPayload, role: 'STUDENT' } },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
      );
      await User.findByIdAndUpdate(existing._id, {
        $set: {
          name: admissionPayload.name,
          instruments: resolvedInstruments,
          enrolledCreditBalance: nextCredits,
          isActive: nextStatus === 'Active',
        },
      });
    }

    if (selectedGroups.length > 0) {
      const grpIds = selectedGroups.map((g) => g._id);
      await Group.updateMany({ _id: { $in: grpIds } }, { $addToSet: { studentIds: admittedStudent._id } });
    }

    if (creditDelta > 0) {
      await recordInitialCreditGrant({
        studentId: admittedStudent._id,
        delta: creditDelta,
        resultingBalance: nextCredits,
        actorId: req.user?.userId,
        note: `Admission completed from New Registrations (${resolvedEnrollmentNo})`,
      });
    }

    broadcastStudentUpdate(
      admittedStudent._id,
      selectedGroups.map((g) => g._id)
    );

    return successResponse(
      res,
      { user: admittedStudent, linkedBatches: selectedGroups },
      `Admission completed for ${admittedStudent.name}.`
    );
  } catch (err) {
    const dupMsg = resolveDuplicateConflictMessage(err);
    if (dupMsg) {
      return errorResponse(res, dupMsg, statusCodes.CONFLICT);
    }
    next(err);
  }
};

const normalizeBulkDateValue = (raw) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { provided: false, valid: true, value: null };
  }
  const str = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const d = new Date(`${str}T00:00:00.000Z`);
    if (!Number.isNaN(d.getTime())) {
      return { provided: true, valid: true, value: d };
    }
  }
  const d = raw instanceof Date ? raw : new Date(str);
  if (Number.isNaN(d.getTime())) {
    return { provided: true, valid: false, value: null };
  }
  return { provided: true, valid: true, value: d };
};

/**
 * POST /api/v1/users/student-management/bulk-import
 * Imports short/basic student registration or admission rows parsed from CSV/Excel.
 * Keeps omitted fields blank (no pre-filled defaults for unused profile fields) and preserves custom dates.
 */
const bulkImportStudents = async (req, res, next) => {
  try {
    const {
      mode = 'REGISTRATION_ONLY',
      defaultDate,
      overrideRowDates = false,
      duplicateStrategy = 'PROMOTE_OR_UPDATE',
      rows = [],
    } = req.body || {};

    if (!Array.isArray(rows) || rows.length === 0) {
      return errorResponse(res, 'Please provide at least one student row to import.', statusCodes.BAD_REQUEST);
    }
    if (rows.length > 1000) {
      return errorResponse(res, 'Maximum 1000 rows per bulk import batch.', statusCodes.BAD_REQUEST);
    }

    const normalizedMode = String(mode || 'REGISTRATION_ONLY').toUpperCase() === 'ADMISSION'
      ? 'ADMISSION'
      : 'REGISTRATION_ONLY';
    const strategy = String(duplicateStrategy || 'PROMOTE_OR_UPDATE').toUpperCase() === 'SKIP'
      ? 'SKIP'
      : 'PROMOTE_OR_UPDATE';

    const parsedDefaultDate = normalizeBulkDateValue(defaultDate);
    if (parsedDefaultDate.provided && !parsedDefaultDate.valid) {
      return errorResponse(res, 'Invalid defaultDate provided.', statusCodes.BAD_REQUEST);
    }
    const fallbackDate = parsedDefaultDate.value || new Date();

    const [existingStudents, legacyUsers, allGroups] = await Promise.all([
      Student.find({})
        .select(
          '_id name phoneNumber normalizedPhone email enrollmentNo instruments enrolledCreditBalance fee status isActive batchName admissionDate createdAt'
        )
        .lean(),
      User.find({ role: 'STUDENT' })
        .select('_id name phoneNumber normalizedPhone email instruments enrolledCreditBalance isActive createdAt')
        .lean(),
      Group.find({}).select('_id title code subject studentIds').lean(),
    ]);

    const phoneToExisting = new Map();
    const emailToExisting = new Map();

    const registerExistingLookup = (doc, sourceModel) => {
      if (!doc) return;
      const canon = normalizeCanonicalPhone(doc.phoneNumber || doc.normalizedPhone);
      const emailLower = doc.email ? String(doc.email).toLowerCase().trim() : '';
      const entry = { doc, sourceModel };
      if (canon && !phoneToExisting.has(canon)) phoneToExisting.set(canon, entry);
      if (emailLower && !emailToExisting.has(emailLower)) emailToExisting.set(emailLower, entry);
    };

    for (const s of existingStudents) registerExistingLookup(s, 'Student');
    for (const u of legacyUsers) registerExistingLookup(u, 'User');

    const groupByKey = new Map();
    for (const g of allGroups) {
      if (g.title) groupByKey.set(String(g.title).trim().toLowerCase(), g);
      if (g.code) groupByKey.set(String(g.code).trim().toLowerCase(), g);
    }

    const seenInFilePhones = new Set();
    const seenInFileEmails = new Set();
    const groupStudentAdditions = new Map(); // groupId -> Set<studentId>
    const touchedStudentIds = [];

    const summary = {
      total: rows.length,
      created: 0,
      promotedOrUpdated: 0,
      skipped: 0,
      failed: 0,
    };
    const results = [];

    for (let i = 0; i < rows.length; i += 1) {
      const raw = rows[i] || {};
      const rowNumber = Number(raw.rowNumber) || i + 1;
      const cleanName = String(raw.name || '').trim();
      const rawPhone = raw.phoneNumber !== undefined && raw.phoneNumber !== null ? String(raw.phoneNumber).trim() : '';
      const rawEmail = raw.email !== undefined && raw.email !== null ? String(raw.email).toLowerCase().trim() : '';

      if (!cleanName) {
        summary.failed += 1;
        results.push({ rowNumber, name: '', phoneNumber: rawPhone, email: rawEmail, status: 'FAILED', message: 'Name is required.' });
        continue;
      }

      if (!rawPhone && !rawEmail) {
        summary.failed += 1;
        results.push({
          rowNumber,
          name: cleanName,
          phoneNumber: '',
          email: '',
          status: 'FAILED',
          message: 'Phone number or Email is required.',
        });
        continue;
      }

      const canonPhone = normalizeCanonicalPhone(rawPhone);
      const rowDateRaw = raw.date !== undefined ? raw.date : raw.admissionDate ?? raw.registrationDate;
      const parsedRowDate = normalizeBulkDateValue(rowDateRaw);
      if (!overrideRowDates && parsedRowDate.provided && !parsedRowDate.valid) {
        summary.failed += 1;
        results.push({
          rowNumber,
          name: cleanName,
          phoneNumber: rawPhone,
          email: rawEmail,
          status: 'FAILED',
          message: `Invalid date "${rowDateRaw}". Expected YYYY-MM-DD.`,
        });
        continue;
      }
      const effectiveDate = overrideRowDates
        ? fallbackDate
        : parsedRowDate.value || fallbackDate;

      if ((canonPhone && seenInFilePhones.has(canonPhone)) || (rawEmail && seenInFileEmails.has(rawEmail))) {
        summary.skipped += 1;
        results.push({
          rowNumber,
          name: cleanName,
          phoneNumber: rawPhone,
          email: rawEmail,
          status: 'SKIPPED',
          message: 'Duplicate phone/email inside uploaded file.',
        });
        continue;
      }
      if (canonPhone) seenInFilePhones.add(canonPhone);
      if (rawEmail) seenInFileEmails.add(rawEmail);

      // Parse short admission-specific optional fields strictly (never prefill missing details)
      const parsedCourseList = Array.isArray(raw.courses)
        ? raw.courses.map((c) => String(c || '').trim()).filter(Boolean)
        : raw.course
        ? String(raw.course)
            .split(',')
            .map((c) => c.trim())
            .filter(Boolean)
        : Array.isArray(raw.instruments)
        ? raw.instruments.map((c) => String(c || '').trim()).filter(Boolean)
        : [];

      const rawBatchLabel = String(raw.batch || raw.batchName || '').trim();
      let matchedGroup = null;
      if (rawBatchLabel) {
        matchedGroup = groupByKey.get(rawBatchLabel.toLowerCase()) || null;
      }

      const resolvedInstruments =
        parsedCourseList.length > 0
          ? parsedCourseList
          : matchedGroup && matchedGroup.subject
          ? [String(matchedGroup.subject).trim()]
          : [];

      let parsedFeeProvided = false;
      let parsedFeeValue = 0;
      if (raw.fee !== undefined && raw.fee !== null && String(raw.fee).trim() !== '') {
        const feeCheck = parseStudentFee(raw.fee);
        if (!feeCheck.valid) {
          summary.failed += 1;
          results.push({
            rowNumber,
            name: cleanName,
            phoneNumber: rawPhone,
            email: rawEmail,
            status: 'FAILED',
            message: 'Fee cannot be negative.',
          });
          continue;
        }
        parsedFeeProvided = true;
        parsedFeeValue = feeCheck.value;
      }

      let parsedCreditsProvided = false;
      let parsedCreditsValue = 0;
      if (raw.credits !== undefined && raw.credits !== null && String(raw.credits).trim() !== '') {
        const crNum = Number(raw.credits);
        if (!Number.isFinite(crNum) || crNum < 0) {
          summary.failed += 1;
          results.push({
            rowNumber,
            name: cleanName,
            phoneNumber: rawPhone,
            email: rawEmail,
            status: 'FAILED',
            message: 'Credits must be 0 or greater.',
          });
          continue;
        }
        parsedCreditsProvided = true;
        parsedCreditsValue = Math.round(crNum);
      }

      const matchedExisting =
        (canonPhone && phoneToExisting.get(canonPhone)) ||
        (rawEmail && emailToExisting.get(rawEmail)) ||
        null;

      try {
        if (matchedExisting) {
          if (strategy === 'SKIP') {
            summary.skipped += 1;
            results.push({
              rowNumber,
              name: cleanName,
              phoneNumber: rawPhone,
              email: rawEmail,
              status: 'SKIPPED',
              message: `Already exists (${matchedExisting.doc.name}).`,
            });
            continue;
          }

          const ex = matchedExisting.doc;

          if (normalizedMode === 'REGISTRATION_ONLY') {
            const regUpdate = {
              ...(cleanName && !ex.name ? { name: cleanName } : {}),
              ...(rawEmail && !ex.email ? { email: rawEmail } : {}),
              ...(rawPhone && !ex.phoneNumber
                ? { phoneNumber: rawPhone, normalizedPhone: canonPhone }
                : {}),
              admissionDate: effectiveDate,
            };
            if (matchedExisting.sourceModel === 'Student') {
              await Student.findByIdAndUpdate(ex._id, { $set: regUpdate });
            } else {
              await User.findByIdAndUpdate(ex._id, { $set: regUpdate });
            }
            touchedStudentIds.push(ex._id);
            summary.promotedOrUpdated += 1;
            results.push({
              rowNumber,
              studentId: String(ex._id),
              name: ex.name || cleanName,
              phoneNumber: rawPhone || ex.phoneNumber || '',
              email: rawEmail || ex.email || '',
              date: effectiveDate.toISOString().slice(0, 10),
              status: 'UPDATED',
              message: 'Updated existing registration date/contact.',
            });
            continue;
          }

          // ADMISSION mode promoting / updating existing account
          const existingInst = Array.isArray(ex.instruments) ? ex.instruments : [];
          const mergedInst = Array.from(new Set([...existingInst, ...resolvedInstruments]));
          const nextEnrNo =
            ex.enrollmentNo && String(ex.enrollmentNo).trim()
              ? ex.enrollmentNo
              : `ENR-${Date.now().toString().slice(-6)}-${String(i + 1).padStart(2, '0')}`;

          const prevCredits = clampNonNegativeCredits(ex.enrolledCreditBalance, 0);
          const nextCredits = parsedCreditsProvided
            ? prevCredits + parsedCreditsValue
            : prevCredits;

          const admUpdate = {
            name: ex.name || cleanName,
            ...(rawEmail && !ex.email ? { email: rawEmail } : {}),
            ...(rawPhone && !ex.phoneNumber
              ? { phoneNumber: rawPhone, normalizedPhone: canonPhone }
              : {}),
            enrollmentNo: nextEnrNo,
            admissionDate: effectiveDate,
            instruments: mergedInst,
            batchName: matchedGroup ? matchedGroup.title : rawBatchLabel || ex.batchName || '',
            ...(parsedFeeProvided ? { fee: parsedFeeValue } : {}),
            enrolledCreditBalance: nextCredits,
            status: 'Active',
            isActive: true,
          };

          let savedId = ex._id;
          if (matchedExisting.sourceModel === 'Student') {
            await Student.findByIdAndUpdate(ex._id, { $set: admUpdate });
          } else {
            await Student.findOneAndUpdate(
              { _id: ex._id },
              { $set: { ...admUpdate, role: 'STUDENT' } },
              { upsert: true, new: true, setDefaultsOnInsert: true }
            );
            await User.findByIdAndUpdate(ex._id, {
              $set: {
                instruments: mergedInst,
                enrolledCreditBalance: nextCredits,
                isActive: true,
              },
            });
          }

          if (matchedGroup) {
            const gKey = String(matchedGroup._id);
            if (!groupStudentAdditions.has(gKey)) groupStudentAdditions.set(gKey, new Set());
            groupStudentAdditions.get(gKey).add(String(savedId));
          }

          if (parsedCreditsValue > 0) {
            await recordInitialCreditGrant({
              studentId: savedId,
              delta: parsedCreditsValue,
              resultingBalance: nextCredits,
              actorId: req.user?.userId,
              note: `Bulk import admission (${nextEnrNo})`,
            });
          }

          touchedStudentIds.push(savedId);
          summary.promotedOrUpdated += 1;
          results.push({
            rowNumber,
            studentId: String(savedId),
            name: admUpdate.name,
            phoneNumber: rawPhone || ex.phoneNumber || '',
            email: rawEmail || ex.email || '',
            date: effectiveDate.toISOString().slice(0, 10),
            status: 'PROMOTED',
            message: 'Admitted & updated existing student.',
          });
          continue;
        }

        // Fresh create (REGISTRATION_ONLY vs short ADMISSION — zero unrequested pre-fills)
        if (normalizedMode === 'REGISTRATION_ONLY') {
          const created = await Student.create({
            name: cleanName,
            ...(rawPhone ? { phoneNumber: rawPhone } : {}),
            ...(rawEmail ? { email: rawEmail } : {}),
            enrollmentNo: '',
            instruments: [],
            fee: 0,
            enrolledCreditBalance: 0,
            status: 'Active',
            isActive: true,
            admissionDate: effectiveDate,
            createdAt: effectiveDate,
            role: 'STUDENT',
          });

          registerExistingLookup(created.toObject ? created.toObject() : created, 'Student');
          touchedStudentIds.push(created._id);
          summary.created += 1;
          results.push({
            rowNumber,
            studentId: String(created._id),
            name: created.name,
            phoneNumber: created.phoneNumber || '',
            email: created.email || '',
            date: effectiveDate.toISOString().slice(0, 10),
            status: 'CREATED',
            message: 'Registered under New Registrations.',
          });
        } else {
          const enrNo = `ENR-${Date.now().toString().slice(-6)}-${String(i + 1).padStart(2, '0')}`;
          const created = await Student.create({
            name: cleanName,
            ...(rawPhone ? { phoneNumber: rawPhone } : {}),
            ...(rawEmail ? { email: rawEmail } : {}),
            enrollmentNo: enrNo,
            instruments: resolvedInstruments,
            batchName: matchedGroup ? matchedGroup.title : rawBatchLabel,
            fee: parsedFeeProvided ? parsedFeeValue : 0,
            enrolledCreditBalance: parsedCreditsValue,
            status: 'Active',
            isActive: true,
            admissionDate: effectiveDate,
            createdAt: effectiveDate,
            role: 'STUDENT',
          });

          if (matchedGroup) {
            const gKey = String(matchedGroup._id);
            if (!groupStudentAdditions.has(gKey)) groupStudentAdditions.set(gKey, new Set());
            groupStudentAdditions.get(gKey).add(String(created._id));
          }

          if (parsedCreditsValue > 0) {
            await recordInitialCreditGrant({
              studentId: created._id,
              delta: parsedCreditsValue,
              resultingBalance: parsedCreditsValue,
              actorId: req.user?.userId,
              note: `Bulk admission credit grant (${enrNo})`,
            });
          }

          registerExistingLookup(created.toObject ? created.toObject() : created, 'Student');
          touchedStudentIds.push(created._id);
          summary.created += 1;
          results.push({
            rowNumber,
            studentId: String(created._id),
            name: created.name,
            phoneNumber: created.phoneNumber || '',
            email: created.email || '',
            date: effectiveDate.toISOString().slice(0, 10),
            status: 'CREATED',
            message: matchedGroup
              ? `Admitted & added to ${matchedGroup.title}.`
              : 'Admitted successfully.',
          });
        }
      } catch (rowErr) {
        const dupMsg = resolveDuplicateConflictMessage(rowErr);
        summary.failed += 1;
        results.push({
          rowNumber,
          name: cleanName,
          phoneNumber: rawPhone,
          email: rawEmail,
          status: 'FAILED',
          message: dupMsg || rowErr.message || 'Could not save row.',
        });
      }
    }

    // Batch update Group memberships once per group
    const updatedGroupIds = [];
    for (const [grpId, stuIdSet] of groupStudentAdditions.entries()) {
      const objIds = Array.from(stuIdSet)
        .filter((s) => mongoose.Types.ObjectId.isValid(s))
        .map((s) => new mongoose.Types.ObjectId(s));
      if (objIds.length > 0) {
        await Group.findByIdAndUpdate(grpId, {
          $addToSet: { studentIds: { $each: objIds } },
        });
        updatedGroupIds.push(grpId);
      }
    }

    if (touchedStudentIds.length > 0 || updatedGroupIds.length > 0) {
      broadcastStudentUpdate(touchedStudentIds[0] || 'bulk', updatedGroupIds);
    }

    return successResponse(
      res,
      { mode: normalizedMode, summary, results },
      `Bulk import completed: ${summary.created} created, ${summary.promotedOrUpdated} updated, ${summary.skipped} skipped, ${summary.failed} failed.`
    );
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listUsers,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
  deleteMyAccount,
  getMyProfile,
  updateProfile,
  getMyChatLabels,
  updateMyChatLabels,
  getStudentManagementCounts,
  getStudentManagementList,
  markStudentCourseCompleted,
  admitExistingStudent,
  bulkImportStudents,
};

