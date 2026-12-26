const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const Teacher = require('../models/Teacher');
const payoutService = require('../services/payout.service');
const { deleteAccountWithCleanup } = require('../services/accountDeletion.service');
const { normalizeCanonicalPhone } = require('../utils/userLocator');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');

const sanitizeTeacherRecord = (doc) => {
  if (!doc) return doc;
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const hasPassword = Boolean(plain.passwordHash || plain.passwordUpdatedAt);
  delete plain.passwordHash;
  return {
    ...plain,
    hasPassword,
  };
};

const hashValidatedTeacherPassword = async (rawPassword) => {
  const pwd = typeof rawPassword === 'string' ? rawPassword : '';
  if (pwd.length < 8 || pwd.trim().length < 8) {
    const err = new Error('Teacher login password must be at least 8 characters long.');
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }
  if (pwd.length > 128) {
    const err = new Error('Teacher login password must be 128 characters or fewer.');
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }
  return bcrypt.hash(pwd, 10);
};

const SEED_TEACHERS = [
  {
    name: 'Pt. Rajendra Sharma',
    avatarUrl: 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=150&auto=format&fit=crop&q=80',
    phoneNumber: '+91 98290 12345',
    alternativePhoneNumber: '+91 98290 12346',
    email: 'rajendra.sharma@academy.com',
    alternativeEmail: 'pt.rajendra@gmail.com',
    instruments: ['Harmonium', 'Classical Vocal', 'Light Music / Singing'],
    qualification: 'M.Mus Vocal (Gandharva Mahavidyalaya)',
    experienceYears: 15,
    city: 'Jaipur',
    state: 'Rajasthan',
    hourlyOrClassRate: 700,
    commissionPercentage: 0,
    payoutType: 'CLASS_RATE',
    status: 'Active',
    isActive: true,
    bio: 'Senior Classical Vocal and Harmonium Guru with over 15 years of stage performance and teaching experience.',
    notes: 'Available for morning and evening batches.',
  },
  {
    name: 'Ustad Tariq Hussain',
    avatarUrl: 'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=150&auto=format&fit=crop&q=80',
    phoneNumber: '+91 98110 54321',
    alternativePhoneNumber: '',
    email: 'tariq.hussain@academy.com',
    alternativeEmail: 'tariq.tabla@gmail.com',
    instruments: ['Tabla'],
    qualification: 'Master of Performing Arts (Tabla)',
    experienceYears: 12,
    city: 'Delhi',
    state: 'Delhi',
    hourlyOrClassRate: 650,
    commissionPercentage: 0,
    payoutType: 'CLASS_RATE',
    status: 'Active',
    isActive: true,
    bio: 'Renowned Tabla exponent specializing in Delhi and Punjab gharana compositions, teentaal and accompaniment.',
    notes: 'Available on weekdays.',
  },
  {
    name: 'Dr. Sunita Rao',
    avatarUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80',
    phoneNumber: '+91 97400 98765',
    alternativePhoneNumber: '',
    email: 'sunita.rao@academy.com',
    alternativeEmail: 'dr.sunita@gmail.com',
    instruments: ['Keyboard / Piano', 'Guitar'],
    qualification: 'Trinity College Grade 8 Certified',
    experienceYears: 9,
    city: 'Bengaluru',
    state: 'Karnataka',
    hourlyOrClassRate: 0,
    commissionPercentage: 50,
    payoutType: 'COMMISSION',
    status: 'Active',
    isActive: true,
    bio: 'Certified Piano and Western Vocal teacher mentoring beginner to advanced diploma students.',
    notes: 'Handles weekend batches.',
  },
];

// List Teachers with search, status filter, and pagination
const listTeachers = async (req, res, next) => {
  try {
    const { search, status, instrument, activeOnly, page = 1, limit = 100 } = req.query;

    // Auto-seed if empty
    const count = await Teacher.countDocuments();
    if (count === 0) {
      await Teacher.insertMany(SEED_TEACHERS);
    }

    const filter = {};

    if (activeOnly === 'true') {
      filter.status = 'Active';
    } else if (status && status !== 'ALL') {
      filter.status = status;
    }

    if (instrument && instrument !== 'ALL') {
      filter.instruments = instrument;
    }

    if (search && search.trim()) {
      const q = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(q, 'i');
      filter.$or = [
        { name: regex },
        { email: regex },
        { alternativeEmail: regex },
        { phoneNumber: regex },
        { alternativePhoneNumber: regex },
        { instruments: regex },
        { qualification: regex },
        { city: regex },
        { state: regex },
      ];
    }

    const callerRole = (req.user?.role || '').toUpperCase();
    const isAdmin = ['ADMIN', 'MANAGER'].includes(callerRole);
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
    const skip = (safePage - 1) * safeLimit;

    let query = Teacher.find(filter).sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean();
    if (!isAdmin) {
      query = query.select('-hourlyOrClassRate -commissionPercentage -notes -alternativePhoneNumber -alternativeEmail -bankDetails');
    }

    const [teachers, total] = await Promise.all([
      query,
      Teacher.countDocuments(filter),
    ]);

    let sanitizedTeachers = teachers.map((t) => sanitizeTeacherRecord(t));
    if (!isAdmin) {
      sanitizedTeachers = sanitizedTeachers.map((obj) => {
        delete obj.hourlyOrClassRate;
        delete obj.commissionPercentage;
        delete obj.payoutType;
        delete obj.notes;
        delete obj.alternativePhoneNumber;
        delete obj.alternativeEmail;
        delete obj.bankDetails;
        delete obj.hasPassword;
        return obj;
      });
    }

    return successResponse(res, {
      teachers: sanitizedTeachers,
      total,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (err) {
    next(err);
  }
};

// Get single teacher by ID
const getTeacherById = async (req, res, next) => {
  try {
    const callerRole = (req.user?.role || '').toUpperCase();
    const isAdmin = ['ADMIN', 'MANAGER'].includes(callerRole);

    let query = Teacher.findById(req.params.id).lean();
    if (!isAdmin) {
      query = query.select('-hourlyOrClassRate -commissionPercentage -notes -alternativePhoneNumber -alternativeEmail -bankDetails');
    }
    const teacher = await query;
    if (!teacher) {
      return errorResponse(res, 'Teacher not found.', statusCodes.NOT_FOUND);
    }

    let sanitizedTeacher = sanitizeTeacherRecord(teacher);
    if (!isAdmin) {
      const obj = { ...sanitizedTeacher };
      delete obj.hourlyOrClassRate;
      delete obj.commissionPercentage;
      delete obj.payoutType;
      delete obj.notes;
      delete obj.alternativePhoneNumber;
      delete obj.alternativeEmail;
      delete obj.bankDetails;
      delete obj.hasPassword;
      sanitizedTeacher = obj;
    }

    return successResponse(res, { teacher: sanitizedTeacher });
  } catch (err) {
    next(err);
  }
};

// Create new Teacher with details and picture
const createTeacher = async (req, res, next) => {
  try {
    const {
      name,
      avatarUrl,
      phoneNumber,
      alternativePhoneNumber,
      email,
      alternativeEmail,
      instruments,
      experienceYears,
      qualification,
      bio,
      city,
      state,
      hourlyOrClassRate,
      commissionPercentage,
      payoutType = 'COMMISSION',
      status = 'Active',
      assignedBatches,
      notes,
      joiningDate,
      password,
    } = req.body;

    if (!name || !name.trim()) {
      return errorResponse(res, 'Teacher Full Name is required.', statusCodes.BAD_REQUEST);
    }

    let passwordHash = null;
    let passwordUpdatedAt = null;
    if (typeof password === 'string' && password.length > 0) {
      passwordHash = await hashValidatedTeacherPassword(password);
      passwordUpdatedAt = new Date();
    }

    const parsedInstruments = Array.isArray(instruments)
      ? instruments
      : instruments
      ? instruments.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

    const parsedBatches = Array.isArray(assignedBatches)
      ? assignedBatches
      : assignedBatches
      ? assignedBatches.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

    const isTeacherActive = status === 'Active';
    const activePayoutType = payoutType === 'CLASS_RATE' ? 'CLASS_RATE' : 'COMMISSION';
    const finalCommission =
      activePayoutType === 'COMMISSION'
        ? payoutService.hasExplicitNumber(commissionPercentage)
          ? Math.max(0, Number(commissionPercentage))
          : 50
        : 0;
    const finalClassRate =
      activePayoutType === 'CLASS_RATE'
        ? payoutService.hasExplicitNumber(hourlyOrClassRate)
          ? Math.max(0, Number(hourlyOrClassRate))
          : 500
        : 0;

    let teacher;
    try {
      teacher = await Teacher.create({
        name: name.trim(),
        avatarUrl: avatarUrl ? avatarUrl.trim() : '',
        phoneNumber: phoneNumber && phoneNumber.trim() ? phoneNumber.trim() : undefined,
        alternativePhoneNumber: alternativePhoneNumber && alternativePhoneNumber.trim() ? alternativePhoneNumber.trim() : null,
        email: email && email.trim() ? email.toLowerCase().trim() : undefined,
        alternativeEmail: alternativeEmail ? alternativeEmail.toLowerCase().trim() : '',
        instruments: parsedInstruments,
        experienceYears: Number(experienceYears) || 0,
        qualification: qualification ? qualification.trim() : '',
        bio: bio ? bio.trim() : '',
        city: city ? city.trim() : '',
        state: state ? state.trim() : '',
        hourlyOrClassRate: finalClassRate,
        commissionPercentage: finalCommission,
        payoutType: activePayoutType,
        status: status === 'Left' ? 'Left' : status === 'Inactive' ? 'Inactive' : 'Active',
        isActive: isTeacherActive,
        assignedBatches: parsedBatches,
        joiningDate: joiningDate ? new Date(joiningDate) : Date.now(),
        passwordHash,
        passwordUpdatedAt,
        emailVerified: Boolean(email && email.trim()),
        notes: notes ? notes.trim() : '',
      });
    } catch (createErr) {
      if (createErr && createErr.code === 11000) {
        return errorResponse(
          res,
          'A teacher account with this mobile number or email already exists.',
          statusCodes.CONFLICT
        );
      }
      throw createErr;
    }

    return successResponse(
      res,
      { teacher: sanitizeTeacherRecord(teacher) },
      'Teacher created successfully.',
      statusCodes.CREATED
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Update Teacher
const updateTeacher = async (req, res, next) => {
  try {
    const updateData = { ...req.body };
    delete updateData.recalculatePendingPayouts;
    delete updateData.passwordHash;
    delete updateData.passwordUpdatedAt;
    const incomingPassword = typeof updateData.password === 'string' ? updateData.password : '';
    delete updateData.password;

    if (incomingPassword.length > 0) {
      updateData.passwordHash = await hashValidatedTeacherPassword(incomingPassword);
      updateData.passwordUpdatedAt = new Date();
    }

    if (updateData.name) {
      updateData.name = updateData.name.trim();
    }

    if (typeof updateData.instruments === 'string') {
      updateData.instruments = updateData.instruments.split(',').map((s) => s.trim()).filter(Boolean);
    }

    if (typeof updateData.assignedBatches === 'string') {
      updateData.assignedBatches = updateData.assignedBatches.split(',').map((s) => s.trim()).filter(Boolean);
    }

    if (updateData.experienceYears !== undefined) {
      updateData.experienceYears = Number(updateData.experienceYears) || 0;
    }

    if (updateData.payoutType !== undefined) {
      updateData.payoutType = updateData.payoutType === 'CLASS_RATE' ? 'CLASS_RATE' : 'COMMISSION';
      if (updateData.payoutType === 'COMMISSION') {
        updateData.commissionPercentage = payoutService.hasExplicitNumber(updateData.commissionPercentage)
          ? Math.max(0, Number(updateData.commissionPercentage))
          : 50;
        updateData.hourlyOrClassRate = 0;
      } else {
        updateData.hourlyOrClassRate = payoutService.hasExplicitNumber(updateData.hourlyOrClassRate)
          ? Math.max(0, Number(updateData.hourlyOrClassRate))
          : 500;
        updateData.commissionPercentage = 0;
      }
    } else {
      // If payoutType not explicitly passed in updateData, enforce mutual exclusivity based on existing document
      if (updateData.hourlyOrClassRate !== undefined || updateData.commissionPercentage !== undefined) {
        const existingTeacher = await Teacher.findById(req.params.id);
        const effectiveType = existingTeacher?.payoutType || 'COMMISSION';
        if (effectiveType === 'COMMISSION') {
          if (updateData.commissionPercentage !== undefined) {
            updateData.commissionPercentage = payoutService.hasExplicitNumber(updateData.commissionPercentage)
              ? Math.max(0, Number(updateData.commissionPercentage))
              : 50;
          }
          updateData.hourlyOrClassRate = 0;
        } else {
          if (updateData.hourlyOrClassRate !== undefined) {
            updateData.hourlyOrClassRate = payoutService.hasExplicitNumber(updateData.hourlyOrClassRate)
              ? Math.max(0, Number(updateData.hourlyOrClassRate))
              : 500;
          }
          updateData.commissionPercentage = 0;
        }
      }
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

    if (updateData.status !== undefined) {
      updateData.status = updateData.status === 'Left' ? 'Left' : updateData.status === 'Inactive' ? 'Inactive' : 'Active';
      updateData.isActive = updateData.status === 'Active';
      if (updateData.status === 'Active' && updateData.approvalStatus === undefined) {
        updateData.approvalStatus = 'APPROVED';
      }
    } else if (updateData.approvalStatus !== undefined) {
      if (updateData.approvalStatus === 'APPROVED') {
        updateData.status = 'Active';
        updateData.isActive = true;
      } else if (updateData.approvalStatus === 'REJECTED') {
        updateData.status = 'Inactive';
        updateData.isActive = false;
      }
    } else if (updateData.isActive !== undefined) {
      updateData.status = updateData.isActive ? 'Active' : 'Left';
    }

    if (updateData.joiningDate !== undefined) {
      if (!updateData.joiningDate) {
        delete updateData.joiningDate;
      } else {
        updateData.joiningDate = new Date(updateData.joiningDate);
      }
    }

    const updated = await Teacher.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
      runValidators: true,
    });

    if (!updated) {
      return errorResponse(res, 'Teacher not found.', statusCodes.NOT_FOUND);
    }

    const hasCompChange = ['payoutType', 'commissionPercentage', 'hourlyOrClassRate'].some(
      (field) => req.body[field] !== undefined
    );
    const recalc = hasCompChange
      ? await payoutService.recalculatePendingForTeacher(req.params.id)
      : { updatedCount: 0 };
    const recalculatedPendingCount = recalc.updatedCount || 0;

    return successResponse(
      res,
      { teacher: sanitizeTeacherRecord(updated), recalculatedPendingCount },
      recalculatedPendingCount > 0
        ? `Teacher updated & ${recalculatedPendingCount} pending payout entry(s) recalculated.`
        : 'Teacher updated successfully.'
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Delete Teacher (with cascading group/auth cleanup)
const deleteTeacher = async (req, res, next) => {
  try {
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) {
      return errorResponse(res, 'Teacher not found.', statusCodes.NOT_FOUND);
    }
    const result = await deleteAccountWithCleanup({
      accountInfo: { account: teacher, Model: Teacher, type: 'TEACHER' },
      actorId: req.user?.userId || 'ADMIN',
      action: 'ADMIN_TEACHER_DELETED',
      req,
    });
    return successResponse(res, result, 'Teacher deleted successfully.');
  } catch (err) {
    next(err);
  }
};

// Upload teacher avatar / profile picture
const uploadTeacherAvatar = async (req, res, next) => {
  try {
    const { fileData, fileName = `teacher_${Date.now()}.jpg`, fileType = 'image/jpeg' } = req.body;
    if (!fileData) {
      return errorResponse(res, 'No image file data provided.', statusCodes.BAD_REQUEST);
    }

    const baseName = path.basename(String(fileName));
    const ext = path.extname(baseName).replace('.', '').toLowerCase() || 'jpg';
    if (!['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
      return errorResponse(res, 'Only JPG, PNG, WEBP, or GIF images are allowed for avatars.', statusCodes.BAD_REQUEST);
    }

    const cleanBase64 = String(fileData).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    if (buffer.length > 15 * 1024 * 1024) {
      return errorResponse(res, 'Avatar image must be 15 MB or smaller.', statusCodes.BAD_REQUEST);
    }
    const safeName = `${Date.now()}_${baseName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const uploadsDir = path.join(__dirname, '../../uploads');
    const imagesDir = path.join(uploadsDir, 'images');

    if (!fs.existsSync(imagesDir)) {
      fs.mkdirSync(imagesDir, { recursive: true });
    }

    const filePath = path.join(imagesDir, safeName);
    fs.writeFileSync(filePath, buffer);

    const host = process.env.SERVER_HOST || req.get('host') || 'localhost:5000';
    const protocol = req.protocol || 'http';
    const fileUrl = `${protocol}://${host}/uploads/images/${safeName}`;

    // If teacher ID is specified in params, automatically update that teacher's profile
    if (req.params.id) {
      const teacher = await Teacher.findByIdAndUpdate(
        req.params.id,
        { avatarUrl: fileUrl },
        { new: true }
      );
      if (!teacher) {
        return errorResponse(res, 'Teacher not found.', statusCodes.NOT_FOUND);
      }
      return successResponse(
        res,
        { url: fileUrl, teacher },
        'Teacher avatar uploaded and profile updated successfully.',
        statusCodes.OK
      );
    }

    return successResponse(
      res,
      {
        url: fileUrl,
        category: 'images',
        fileName: safeName,
        fileSize: `${(buffer.length / 1024).toFixed(1)} KB`,
        fileType,
      },
      'Teacher profile photo uploaded successfully.',
      statusCodes.CREATED
    );
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listTeachers,
  getTeacherById,
  createTeacher,
  updateTeacher,
  deleteTeacher,
  uploadTeacherAvatar,
};
