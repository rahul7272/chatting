const bcrypt = require('bcryptjs');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const jwtHelper = require('../utils/jwtHelper');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const User = require('../models/User');
const Course = require('../models/Course');
const env = require('../config/env');
const { verifyGoogleOrFirebaseToken } = require('../config/firebase');
const { broadcast } = require('../config/socket');
const logger = require('../utils/logger');
const otpService = require('../services/otp.service');
const authService = require('../services/auth.service');
const fcmService = require('../services/fcm.service');
const {
  findAccountById,
  findAccountByEmail,
  findAccountByPhone,
  findAccountByIdentifier,
  maskEmailAddress,
  normalizeCanonicalPhone,
  buildPhoneQuery,
  buildEmailQuery,
  isAccountActive,
} = require('../utils/userLocator');

const DEFAULT_FALLBACK_COURSES = [
  { name: 'Harmonium', category: 'Instrument', icon: '🎹', code: 'HARM-01' },
  { name: 'Keyboard / Piano', category: 'Instrument', icon: '🎹', code: 'KEYB-01' },
  { name: 'Classical Vocal', category: 'Vocal', icon: '🎤', code: 'VOC-01' },
  { name: 'Light Music / Singing', category: 'Vocal', icon: '🎶', code: 'VOC-02' },
  { name: 'Tabla', category: 'Instrument', icon: '🪘', code: 'TABL-01' },
  { name: 'Guitar', category: 'Instrument', icon: '🎸', code: 'GUIT-01' },
  { name: 'Flute', category: 'Instrument', icon: '🎵', code: 'FLUT-01' },
  { name: 'Violin', category: 'Instrument', icon: '🎻', code: 'VIOL-01' },
  { name: 'Sitar', category: 'Instrument', icon: '🪕', code: 'SITR-01' },
];

const sanitizeAuthUser = (accountDoc) => {
  if (!accountDoc) return null;
  const plain =
    typeof accountDoc.toObject === 'function' ? accountDoc.toObject() : { ...accountDoc };
  const hasPassword = Boolean(plain.passwordHash || plain.passwordUpdatedAt);
  delete plain.passwordHash;
  return {
    ...plain,
    hasPassword,
  };
};

const parseDobAndAge = (rawDob) => {
  const clean = String(rawDob || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!match) {
    const err = new Error('Please enter a valid Date of Birth in YYYY-MM-DD format.');
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    const err = new Error('Invalid calendar date selected for Date of Birth.');
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }

  const now = new Date();
  if (dt.getTime() > now.getTime()) {
    const err = new Error('Date of Birth cannot be in the future.');
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }

  let age = now.getUTCFullYear() - year;
  const mDiff = now.getUTCMonth() + 1 - month;
  if (mDiff < 0 || (mDiff === 0 && now.getUTCDate() < day)) {
    age -= 1;
  }

  if (age < 3 || age > 110) {
    const err = new Error('Please enter a valid Date of Birth (age must be between 3 and 110 years).');
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }

  return { dob: clean, age };
};

const validatePasswordInput = (rawPassword, label = 'Password') => {
  const pwd = typeof rawPassword === 'string' ? rawPassword : '';
  if (pwd.length < 8 || pwd.trim().length < 8) {
    const err = new Error(`${label} must be at least 8 characters long.`);
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }
  if (pwd.length > 128) {
    const err = new Error(`${label} must be 128 characters or fewer.`);
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }
  return pwd;
};

const resolveAvailableCourse = async (preferredCourseInput) => {
  const cleanCourse = String(preferredCourseInput || '').trim();
  if (!cleanCourse) {
    const err = new Error('Please select a course you want to learn.');
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }

  const totalCount = await Course.countDocuments();
  if (totalCount === 0) {
    await Course.insertMany(DEFAULT_FALLBACK_COURSES).catch(() => {});
  }

  const activeCourses = await Course.find({ isActive: true }).select('name').lean();
  const matched = activeCourses.find(
    (c) => String(c.name || '').trim().toLowerCase() === cleanCourse.toLowerCase()
  );

  if (!matched) {
    const err = new Error(
      `Course "${cleanCourse}" is not currently available for enrollment. Please select a course from the list.`
    );
    err.statusCode = statusCodes.BAD_REQUEST;
    throw err;
  }

  return String(matched.name).trim();
};

const checkStudentRegistrationConflicts = async ({ cleanPhone, cleanEmail }) => {
  const existingByPhone = await findAccountByPhone(cleanPhone, 'STUDENT');
  if (existingByPhone && existingByPhone.account) {
    return {
      status: statusCodes.CONFLICT,
      message: 'A student account already exists with this mobile number. Please sign in or reset your password.',
    };
  }

  const existingByEmail = await findAccountByEmail(cleanEmail, 'STUDENT');
  if (existingByEmail && existingByEmail.account) {
    return {
      status: statusCodes.CONFLICT,
      message: 'A student account already exists with this email address. Please sign in or use Forgot Password.',
    };
  }

  const phoneQuery = buildPhoneQuery(cleanPhone, true);
  if (phoneQuery) {
    const legacyPhoneMatch = await User.findOne({ role: 'STUDENT', ...phoneQuery }).lean();
    if (legacyPhoneMatch) {
      return {
        status: statusCodes.CONFLICT,
        message: 'An account already exists with this mobile number. Please sign in or reset your password.',
      };
    }
  }

  const emailQuery = buildEmailQuery(cleanEmail, true);
  if (emailQuery) {
    const legacyEmailMatch = await User.findOne({ role: 'STUDENT', ...emailQuery }).lean();
    if (legacyEmailMatch) {
      return {
        status: statusCodes.CONFLICT,
        message: 'An account already exists with this email address. Please sign in or use Forgot Password.',
      };
    }
  }

  return null;
};

const ALLOWED_LOGIN_ROLES = new Set(['STUDENT', 'TEACHER']);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const checkTeacherRegistrationConflicts = async ({ cleanPhone, cleanEmail }) => {
  const existingByPhone = await findAccountByPhone(cleanPhone, 'TEACHER');
  if (existingByPhone && existingByPhone.account) {
    if (existingByPhone.account.approvalStatus === 'PENDING') {
      return {
        status: statusCodes.CONFLICT,
        message: 'A faculty registration with this mobile number is already pending academy administrator approval.',
      };
    }
    if (existingByPhone.account.status === 'Active' && existingByPhone.account.isActive !== false) {
      return {
        status: statusCodes.CONFLICT,
        message: 'A faculty account already exists for this mobile number. Please switch to Sign In.',
      };
    }
    return {
      status: statusCodes.FORBIDDEN,
      message: 'A faculty profile with this mobile number is currently inactive or closed. Please contact your academy administrator.',
    };
  }

  if (cleanEmail) {
    const existingByEmail = await findAccountByEmail(cleanEmail, 'TEACHER');
    if (existingByEmail && existingByEmail.account) {
      if (existingByEmail.account.approvalStatus === 'PENDING') {
        return {
          status: statusCodes.CONFLICT,
          message: 'A faculty registration with this email is already pending academy administrator approval.',
        };
      }
      if (existingByEmail.account.status === 'Active' && existingByEmail.account.isActive !== false) {
        return {
          status: statusCodes.CONFLICT,
          message: 'A faculty account already exists for this email address. Please switch to Sign In.',
        };
      }
      return {
        status: statusCodes.FORBIDDEN,
        message: 'A faculty profile with this email address is currently inactive or closed. Please contact your academy administrator.',
      };
    }
  }

  return null;
};

const parseLoginRole = (role) => {
  const normalized = (role || 'STUDENT').toString().trim().toUpperCase();
  return ALLOWED_LOGIN_ROLES.has(normalized) ? normalized : null;
};

// Request OTP
const requestOtp = async (req, res, next) => {
  try {
    const { phoneNumber, role, delivery } = req.body;
    if (!phoneNumber || !String(phoneNumber).trim()) {
      return errorResponse(res, 'Phone number is required.', statusCodes.BAD_REQUEST);
    }

    const targetRole = parseLoginRole(role);
    if (!targetRole) {
      return errorResponse(res, 'Invalid login role. Must be STUDENT or TEACHER.', statusCodes.BAD_REQUEST);
    }

    const cleanPhone = String(phoneNumber).trim();
    const canonicalPhone = normalizeCanonicalPhone(cleanPhone);
    if (!canonicalPhone || canonicalPhone.length < 10) {
      return errorResponse(res, 'Please enter a valid 10-digit mobile number.', statusCodes.BAD_REQUEST);
    }

    const existingInfo = await findAccountByPhone(cleanPhone, targetRole);

    if (targetRole === 'TEACHER') {
      if (!existingInfo || !existingInfo.account) {
        return errorResponse(
          res,
          'Access restricted: No teacher profile found for this phone number. Please contact your academy administrator to register your teacher account first.',
          statusCodes.NOT_FOUND
        );
      }
      const activeCheck = isAccountActive(existingInfo.account);
      if (!activeCheck.active) {
        return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
      }
    } else {
      if (existingInfo && existingInfo.account) {
        const activeCheck = isAccountActive(existingInfo.account);
        if (!activeCheck.active) {
          return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
        }
      } else if (!env.auth.allowStudentSelfSignup) {
        return errorResponse(
          res,
          'No student profile found for this mobile number. Please contact your academy administrator to enroll first.',
          statusCodes.FORBIDDEN
        );
      }
    }

    // If client will complete Firebase Phone Auth SDK verification directly, return pre-check metadata cleanly
    if (delivery === 'firebase') {
      return successResponse(
        res,
        {
          phoneNumber: cleanPhone,
          normalizedPhone: canonicalPhone,
          sent: true,
          delivery: 'firebase',
          accountExists: Boolean(existingInfo),
          requiresProfileCompletion: !existingInfo,
        },
        'Phone verification authorized. Complete SMS verification via Firebase.'
      );
    }

    const dispatch = await otpService.createAndDispatchOtp({
      phoneNumber: cleanPhone,
      role: targetRole,
    });

    return successResponse(
      res,
      {
        phoneNumber: cleanPhone,
        normalizedPhone: dispatch.normalizedPhone,
        sent: true,
        expiresInSeconds: dispatch.expiresInSeconds,
        resendCooldownSeconds: dispatch.resendCooldownSeconds,
        accountExists: Boolean(existingInfo),
      },
      'OTP dispatched successfully.'
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Verify OTP (supports Firebase Phone Auth idToken or hashed OtpSession code)
const verifyOtp = async (req, res, next) => {
  try {
    const { phoneNumber, otp, firebaseIdToken, name, role } = req.body;
    if (!phoneNumber || (!otp && !firebaseIdToken)) {
      return errorResponse(res, 'Phone number and verification code/token are required.', statusCodes.BAD_REQUEST);
    }

    const targetRole = parseLoginRole(role);
    if (!targetRole) {
      return errorResponse(res, 'Invalid login role. Must be STUDENT or TEACHER.', statusCodes.BAD_REQUEST);
    }

    const cleanPhone = String(phoneNumber).trim();

    await otpService.verifyOtpChallenge({
      phoneNumber: cleanPhone,
      role: targetRole,
      otp,
      firebaseIdToken,
    });

    let accountInfo = await findAccountByPhone(cleanPhone, targetRole);
    let user;
    let isNewUser = false;
    let requiresProfileCompletion = false;

    if (targetRole === 'TEACHER') {
      if (!accountInfo || !accountInfo.account) {
        return errorResponse(
          res,
          'Access restricted: No teacher profile found for this phone number. Please contact your academy administrator to register your teacher account.',
          statusCodes.FORBIDDEN
        );
      }
      const activeCheck = isAccountActive(accountInfo.account);
      if (!activeCheck.active) {
        return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
      }
      user = accountInfo.account;
      user.lastSeenAt = new Date();
      await user.save().catch(() => {});
    } else {
      if (!accountInfo || !accountInfo.account) {
        if (!env.auth.allowStudentSelfSignup) {
          return errorResponse(
            res,
            'No student account found for this phone number. Please contact your academy administrator to enroll first.',
            statusCodes.FORBIDDEN
          );
        }

        const cleanName = typeof name === 'string' ? name.trim() : '';
        requiresProfileCompletion = !cleanName;
        isNewUser = true;

        user = await Student.create({
          name: cleanName || 'Academy Student',
          phoneNumber: cleanPhone,
          normalizedPhone: normalizeCanonicalPhone(cleanPhone),
          instruments: [],
          studentLevel: 'Beginner',
          enrolledCreditBalance: 0,
          status: 'Active',
          isActive: true,
        });
        accountInfo = { account: user, type: 'STUDENT' };
      } else {
        const activeCheck = isAccountActive(accountInfo.account);
        if (!activeCheck.active) {
          return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
        }
        user = accountInfo.account;
        user.lastSeenAt = new Date();
        await user.save().catch(() => {});
      }
    }

    const tokens = authService.issueSessionTokens(user, targetRole);

    return successResponse(
      res,
      {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: sanitizeAuthUser(user),
        role: tokens.role,
        isNewUser,
        requiresProfileCompletion,
      },
      'Authentication successful.'
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Google OAuth Login (strictly verifies Firebase idToken when provided or required)
const googleAuth = async (req, res, next) => {
  try {
    const { email, name, avatarUrl, role, idToken } = req.body;
    const targetRole = parseLoginRole(role);
    if (!targetRole) {
      return errorResponse(res, 'Invalid login role. Must be STUDENT or TEACHER.', statusCodes.BAD_REQUEST);
    }

    let cleanEmail = (email || '').toString().toLowerCase().trim();
    let resolvedName = typeof name === 'string' ? name.trim() : '';
    let resolvedAvatar = typeof avatarUrl === 'string' ? avatarUrl.trim() : '';

    if (idToken) {
      let decoded;
      try {
        decoded = await verifyGoogleOrFirebaseToken(idToken);
      } catch (tokenErr) {
        let tokenAud = '';
        let tokenIss = '';
        try {
          const payloadPart = String(idToken).split('.')[1];
          if (payloadPart) {
            const claims = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
            tokenAud = String(claims?.aud || '');
            tokenIss = String(claims?.iss || '');
          }
        } catch (_) {}
        logger.warn('[GoogleAuth] ID token verification failed', {
          reason: tokenErr?.message || 'unknown_error',
          code: tokenErr?.code || tokenErr?.name || 'TOKEN_VERIFY_ERROR',
          tokenAud,
          tokenIss,
          role: targetRole,
        });
        return errorResponse(
          res,
          'Invalid or expired Google authentication token. Please sign in again.',
          statusCodes.UNAUTHORIZED
        );
      }

      if (decoded.email_verified === false) {
        return errorResponse(res, 'Your Google email address is not verified.', statusCodes.UNAUTHORIZED);
      }
      if (!decoded.email) {
        return errorResponse(res, 'Verified email claim missing from Google token.', statusCodes.UNAUTHORIZED);
      }

      cleanEmail = decoded.email.toLowerCase().trim();
      if (!resolvedName && decoded.name) {
        resolvedName = String(decoded.name).trim();
      }
      if (!resolvedAvatar && decoded.picture) {
        resolvedAvatar = String(decoded.picture).trim();
      }
    } else if (env.auth.requireGoogleIdToken) {
      return errorResponse(res, 'Google authentication ID token is required.', statusCodes.BAD_REQUEST);
    }

    if (!cleanEmail) {
      return errorResponse(res, 'Valid verified email is required for Google Sign-In.', statusCodes.BAD_REQUEST);
    }

    let accountInfo = await findAccountByEmail(cleanEmail, targetRole);
    let user;
    let isNewUser = false;
    let requiresProfileCompletion = false;

    if (targetRole === 'TEACHER') {
      if (!accountInfo || !accountInfo.account) {
        return errorResponse(
          res,
          `Access restricted: No teacher profile found for "${cleanEmail}". Please contact your academy administrator to register your teacher account first.`,
          statusCodes.FORBIDDEN
        );
      }
      const activeCheck = isAccountActive(accountInfo.account);
      if (!activeCheck.active) {
        return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
      }
      user = accountInfo.account;
      user.lastSeenAt = new Date();
      if (resolvedAvatar && !user.avatarUrl && !user.avatar) {
        user.avatarUrl = resolvedAvatar;
        user.avatar = resolvedAvatar;
      }
      await user.save().catch(() => {});
    } else {
      if (!accountInfo || !accountInfo.account) {
        if (!env.auth.allowStudentSelfSignup) {
          return errorResponse(
            res,
            `No student account found for "${cleanEmail}". Please contact your academy administrator to enroll first.`,
            statusCodes.FORBIDDEN
          );
        }

        isNewUser = true;
        requiresProfileCompletion = !resolvedName;
        user = await Student.create({
          name: resolvedName || 'Academy Student',
          email: cleanEmail,
          avatarUrl: resolvedAvatar || null,
          avatar: resolvedAvatar || null,
          instruments: [],
          studentLevel: 'Beginner',
          enrolledCreditBalance: 0,
          status: 'Active',
          isActive: true,
        });
        accountInfo = { account: user, type: 'STUDENT' };
      } else {
        const activeCheck = isAccountActive(accountInfo.account);
        if (!activeCheck.active) {
          return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
        }
        user = accountInfo.account;
        user.lastSeenAt = new Date();
        if (resolvedAvatar && !user.avatarUrl && !user.avatar) {
          user.avatarUrl = resolvedAvatar;
          user.avatar = resolvedAvatar;
        }
        await user.save().catch(() => {});
      }
    }

    const tokens = authService.issueSessionTokens(user, targetRole);

    return successResponse(
      res,
      {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: sanitizeAuthUser(user),
        role: tokens.role,
        isNewUser,
        requiresProfileCompletion,
      },
      'Google sign-in successful.'
    );
  } catch (err) {
    next(err);
  }
};

// Get current authenticated user profile
const getMe = async (req, res, next) => {
  try {
    if (req.user?.userId === 'dev_admin_id') {
      if (env.isProduction || (!req.user.isDevAdmin && !req.user.isApiAdmin)) {
        return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
      }
      const devInfo = await findAccountById('dev_admin_id', { includeDevAdmin: true });
      return successResponse(res, { user: devInfo.account, role: 'ADMIN' });
    }

    const resolved = await authService.resolveActiveAccountById(req.user?.userId);
    if (resolved.error) {
      return errorResponse(res, resolved.error, resolved.statusCode);
    }

    return successResponse(res, {
      user: sanitizeAuthUser(resolved.accountInfo.account),
      role: resolved.accountInfo.account.role || resolved.accountInfo.type,
    });
  } catch (err) {
    next(err);
  }
};

// Refresh session token (validates account still exists & is active + enforces role match)
const refreshToken = async (req, res, next) => {
  try {
    const incomingRefreshToken = req.body.refreshToken || req.body.token;
    if (!incomingRefreshToken) {
      return errorResponse(res, 'Refresh token is required.', statusCodes.BAD_REQUEST);
    }

    let decoded;
    try {
      decoded = jwtHelper.verifyRefreshToken(incomingRefreshToken);
    } catch (err) {
      return errorResponse(res, 'Invalid or expired refresh token. Please log in again.', statusCodes.UNAUTHORIZED);
    }

    if (!decoded || !decoded.userId || (decoded.userId === 'dev_admin_id' && env.isProduction)) {
      return errorResponse(res, 'Invalid refresh token payload.', statusCodes.UNAUTHORIZED);
    }

    const resolved = await authService.resolveActiveAccountById(decoded.userId);
    if (resolved.error) {
      return errorResponse(res, resolved.error, resolved.statusCode);
    }

    const { accountInfo } = resolved;
    const actualRole = (accountInfo.account.role || accountInfo.type || '').toUpperCase();
    if (decoded.role && actualRole && decoded.role.toUpperCase() !== actualRole) {
      return errorResponse(res, 'Session role mismatch. Please log in again.', statusCodes.FORBIDDEN);
    }

    if (typeof accountInfo.account.save === 'function') {
      accountInfo.account.lastSeenAt = new Date();
      await accountInfo.account.save().catch(() => {});
    }

    const tokens = authService.issueSessionTokens(accountInfo.account, actualRole);

    return successResponse(
      res,
      {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: sanitizeAuthUser(accountInfo.account),
        role: tokens.role,
      },
      'Session token refreshed successfully.'
    );
  } catch (err) {
    next(err);
  }
};

// Clean sign-out: removes device FCM push token so notifications stop for the previous account
const logout = async (req, res, next) => {
  try {
    const fcmToken = req.body?.fcmToken;
    const userId = req.user?.userId;

    if (fcmToken && userId && userId !== 'dev_admin_id') {
      await fcmService.unregisterToken(userId, fcmToken);
    }

    return successResponse(res, { loggedOut: true }, 'Signed out successfully.');
  } catch (err) {
    next(err);
  }
};

// Request OTP for Teacher Self-Registration (requires OTP verification before Pending Admin Approval)
const requestTeacherRegistrationOtp = async (req, res, next) => {
  try {
    const { phoneNumber, email, delivery } = req.body || {};
    if (!phoneNumber || !String(phoneNumber).trim()) {
      return errorResponse(res, 'Mobile number is required.', statusCodes.BAD_REQUEST);
    }

    const cleanPhone = String(phoneNumber).trim();
    const canonicalPhone = normalizeCanonicalPhone(cleanPhone);
    if (!canonicalPhone || canonicalPhone.length < 10) {
      return errorResponse(res, 'Please enter a valid 10-digit mobile number.', statusCodes.BAD_REQUEST);
    }

    const cleanEmail = email ? String(email).toLowerCase().trim() : '';
    if (cleanEmail && !EMAIL_PATTERN.test(cleanEmail)) {
      return errorResponse(res, 'Please enter a valid email address.', statusCodes.BAD_REQUEST);
    }

    const conflict = await checkTeacherRegistrationConflicts({ cleanPhone, cleanEmail });
    if (conflict) {
      return errorResponse(res, conflict.message, conflict.status);
    }

    if (delivery === 'firebase') {
      return successResponse(
        res,
        {
          phoneNumber: cleanPhone,
          normalizedPhone: canonicalPhone,
          sent: true,
          delivery: 'firebase',
        },
        'Phone verification authorized. Complete SMS verification via Firebase.'
      );
    }

    const dispatch = await otpService.createAndDispatchOtp({
      phoneNumber: cleanPhone,
      role: 'TEACHER_REGISTER',
    });

    return successResponse(
      res,
      {
        phoneNumber: cleanPhone,
        normalizedPhone: dispatch.normalizedPhone,
        sent: true,
        expiresInSeconds: dispatch.expiresInSeconds,
        resendCooldownSeconds: dispatch.resendCooldownSeconds,
      },
      'Verification code sent for faculty registration.'
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Complete Teacher Registration after OTP verification (Pending Admin Approval)
const registerTeacher = async (req, res, next) => {
  try {
    const {
      name,
      phoneNumber,
      email,
      otp,
      firebaseIdToken,
      instruments,
      qualification,
      experienceYears,
      city,
      state,
      bio,
    } = req.body || {};

    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2) {
      return errorResponse(res, 'Teacher full name (at least 2 characters) is required.', statusCodes.BAD_REQUEST);
    }

    const cleanPhone = phoneNumber ? String(phoneNumber).trim() : '';
    const canonicalPhone = normalizeCanonicalPhone(cleanPhone);
    if (!canonicalPhone || canonicalPhone.length < 10) {
      return errorResponse(res, 'Please enter a valid 10-digit mobile number.', statusCodes.BAD_REQUEST);
    }

    const cleanEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
    if (!cleanEmail || !EMAIL_PATTERN.test(cleanEmail)) {
      return errorResponse(res, 'A valid email address is required.', statusCodes.BAD_REQUEST);
    }

    if (!otp && !firebaseIdToken) {
      return errorResponse(res, 'Phone verification code is required.', statusCodes.BAD_REQUEST);
    }

    await otpService.verifyOtpChallenge({
      phoneNumber: cleanPhone,
      role: 'TEACHER_REGISTER',
      otp,
      firebaseIdToken,
    });

    const conflict = await checkTeacherRegistrationConflicts({ cleanPhone, cleanEmail });
    if (conflict) {
      return errorResponse(res, conflict.message, conflict.status);
    }

    const parsedInstruments = Array.isArray(instruments)
      ? instruments.map((item) => String(item).trim()).filter(Boolean)
      : typeof instruments === 'string'
        ? instruments.split(',').map((s) => s.trim()).filter(Boolean)
        : [];

    const expNumber = Number(experienceYears);
    const sanitizedExperience = Number.isFinite(expNumber) && expNumber >= 0 ? Math.min(expNumber, 70) : 0;

    let teacher;
    try {
      teacher = await Teacher.create({
        name: cleanName,
        phoneNumber: canonicalPhone.length === 10 ? `+91 ${canonicalPhone}` : cleanPhone,
        normalizedPhone: canonicalPhone,
        email: cleanEmail,
        instruments: parsedInstruments,
        qualification: typeof qualification === 'string' ? qualification.trim() : '',
        experienceYears: sanitizedExperience,
        city: typeof city === 'string' ? city.trim() : '',
        state: typeof state === 'string' ? state.trim() : '',
        bio: typeof bio === 'string' ? bio.trim() : '',
        status: 'Inactive',
        isActive: false,
        approvalStatus: 'PENDING',
        registrationSource: 'SELF_SIGNUP',
      });
    } catch (createErr) {
      if (createErr && createErr.code === 11000) {
        return errorResponse(
          res,
          'A faculty profile or application with this phone number or email already exists.',
          statusCodes.CONFLICT
        );
      }
      throw createErr;
    }

    return successResponse(
      res,
      {
        teacher: {
          _id: teacher._id,
          id: teacher._id,
          name: teacher.name,
          phoneNumber: teacher.phoneNumber,
          email: teacher.email,
          instruments: teacher.instruments,
          qualification: teacher.qualification,
          experienceYears: teacher.experienceYears,
          city: teacher.city,
          state: teacher.state,
          status: teacher.status,
          approvalStatus: teacher.approvalStatus,
        },
        approvalPending: true,
      },
      'Faculty registration submitted. Pending academy administrator approval.',
      statusCodes.CREATED
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Step 1 of Self-Service Student Registration: validate fields & email OTP to verify inbox
const requestStudentRegisterEmailOtp = async (req, res, next) => {
  try {
    if (!env.auth.allowStudentSelfSignup) {
      return errorResponse(
        res,
        'Self-service student registration is disabled. Please contact your academy administrator.',
        statusCodes.FORBIDDEN
      );
    }

    const { name, phoneNumber, email, dob, preferredCourse } = req.body || {};

    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2) {
      return errorResponse(res, 'Full name (at least 2 characters) is required.', statusCodes.BAD_REQUEST);
    }

    const cleanPhone = String(phoneNumber || '').trim();
    const canonicalPhone = normalizeCanonicalPhone(cleanPhone);
    if (!canonicalPhone || canonicalPhone.length < 10) {
      return errorResponse(res, 'Please enter a valid 10-digit mobile number.', statusCodes.BAD_REQUEST);
    }

    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !EMAIL_PATTERN.test(cleanEmail)) {
      return errorResponse(res, 'Please enter a valid email address.', statusCodes.BAD_REQUEST);
    }

    const parsedDob = parseDobAndAge(dob);
    const resolvedCourse = await resolveAvailableCourse(preferredCourse);

    const conflict = await checkStudentRegistrationConflicts({ cleanPhone, cleanEmail });
    if (conflict) {
      return errorResponse(res, conflict.message, conflict.status);
    }

    const dispatch = await otpService.issueAndSendEmailOtp({
      email: cleanEmail,
      purpose: 'EMAIL_REGISTER',
      role: 'STUDENT',
      recipientName: cleanName,
    });

    return successResponse(
      res,
      {
        email: cleanEmail,
        emailMasked: maskEmailAddress(cleanEmail),
        sent: true,
        preferredCourse: resolvedCourse,
        dob: parsedDob.dob,
        expiresInSeconds: dispatch.expiresInSeconds,
        resendCooldownSeconds: dispatch.resendCooldownSeconds,
      },
      `Verification code sent to ${cleanEmail}.`
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Step 2 of Self-Service Student Registration: verify email OTP, hash password, create Student
const registerStudent = async (req, res, next) => {
  try {
    if (!env.auth.allowStudentSelfSignup) {
      return errorResponse(
        res,
        'Self-service student registration is disabled. Please contact your academy administrator.',
        statusCodes.FORBIDDEN
      );
    }

    const { name, phoneNumber, email, dob, preferredCourse, password, otp } = req.body || {};

    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2) {
      return errorResponse(res, 'Full name (at least 2 characters) is required.', statusCodes.BAD_REQUEST);
    }

    const cleanPhone = String(phoneNumber || '').trim();
    const canonicalPhone = normalizeCanonicalPhone(cleanPhone);
    if (!canonicalPhone || canonicalPhone.length < 10) {
      return errorResponse(res, 'Please enter a valid 10-digit mobile number.', statusCodes.BAD_REQUEST);
    }

    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !EMAIL_PATTERN.test(cleanEmail)) {
      return errorResponse(res, 'Please enter a valid email address.', statusCodes.BAD_REQUEST);
    }

    const parsedDob = parseDobAndAge(dob);
    const resolvedCourse = await resolveAvailableCourse(preferredCourse);
    const validPassword = validatePasswordInput(password, 'Password');

    const conflict = await checkStudentRegistrationConflicts({ cleanPhone, cleanEmail });
    if (conflict) {
      return errorResponse(res, conflict.message, conflict.status);
    }

    await otpService.verifyEmailOtpChallenge({
      email: cleanEmail,
      purpose: 'EMAIL_REGISTER',
      role: 'STUDENT',
      otp,
    });

    const passwordHash = await bcrypt.hash(validPassword, 10);

    let student;
    try {
      student = await Student.create({
        name: cleanName,
        phoneNumber: canonicalPhone.length === 10 ? `+91 ${canonicalPhone}` : cleanPhone,
        normalizedPhone: canonicalPhone,
        email: cleanEmail,
        dob: parsedDob.dob,
        age: parsedDob.age,
        preferredCourse: resolvedCourse,
        // Keep instruments empty until admin admits/enrolls the student so classification places them in New Registrations
        instruments: [],
        studentLevel: 'Beginner',
        enrolledCreditBalance: 0,
        emailVerified: true,
        passwordHash,
        passwordUpdatedAt: new Date(),
        status: 'Active',
        isActive: true,
      });
    } catch (createErr) {
      if (createErr && createErr.code === 11000) {
        return errorResponse(
          res,
          'An account with this mobile number or email already exists. Please sign in instead.',
          statusCodes.CONFLICT
        );
      }
      throw createErr;
    }

    try {
      broadcast('members_updated', {
        source: 'student_register',
        studentId: String(student._id),
      });
    } catch (_) {}

    const tokens = authService.issueSessionTokens(student, 'STUDENT');

    return successResponse(
      res,
      {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: sanitizeAuthUser(student),
        role: tokens.role,
        isNewUser: true,
        requiresProfileCompletion: false,
      },
      'Account created and verified successfully.',
      statusCodes.CREATED
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Request Email OTP for Login using Phone OR Email (sends OTP to account's registered email)
const requestEmailLoginOtp = async (req, res, next) => {
  try {
    const { identifier, role } = req.body || {};
    const cleanIdentifier = String(identifier || '').trim();
    if (!cleanIdentifier) {
      return errorResponse(res, 'Please enter your mobile number or email address.', statusCodes.BAD_REQUEST);
    }

    const targetRole = parseLoginRole(role);
    if (!targetRole) {
      return errorResponse(res, 'Invalid login role. Must be STUDENT or TEACHER.', statusCodes.BAD_REQUEST);
    }

    const accountInfo = await findAccountByIdentifier(cleanIdentifier, targetRole);
    if (!accountInfo || !accountInfo.account) {
      return errorResponse(
        res,
        targetRole === 'TEACHER'
          ? 'No faculty account matches this phone number or email. Please contact your academy administrator.'
          : 'No student account matches this phone number or email. Please check your details or create a new account.',
        statusCodes.NOT_FOUND
      );
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    const accountEmail = String(accountInfo.account.email || '').trim().toLowerCase();
    if (!accountEmail || !EMAIL_PATTERN.test(accountEmail)) {
      return errorResponse(
        res,
        'No registered email address was found for this account. Please sign in with Mobile OTP or contact your academy administrator.',
        statusCodes.BAD_REQUEST
      );
    }

    const dispatch = await otpService.issueAndSendEmailOtp({
      email: accountEmail,
      purpose: 'EMAIL_LOGIN',
      role: targetRole,
      recipientName: accountInfo.account.name || 'Learner',
      accountId: accountInfo.account._id,
    });

    return successResponse(
      res,
      {
        identifier: cleanIdentifier,
        destinationMasked: maskEmailAddress(accountEmail),
        sent: true,
        expiresInSeconds: dispatch.expiresInSeconds,
        resendCooldownSeconds: dispatch.resendCooldownSeconds,
      },
      `Verification code sent to ${maskEmailAddress(accountEmail)}.`
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Verify Email OTP Login (using Phone OR Email + 6-digit OTP)
const verifyEmailLoginOtp = async (req, res, next) => {
  try {
    const { identifier, otp, role } = req.body || {};
    const cleanIdentifier = String(identifier || '').trim();
    if (!cleanIdentifier || !otp) {
      return errorResponse(res, 'Phone or email and verification code are required.', statusCodes.BAD_REQUEST);
    }

    const targetRole = parseLoginRole(role);
    if (!targetRole) {
      return errorResponse(res, 'Invalid login role. Must be STUDENT or TEACHER.', statusCodes.BAD_REQUEST);
    }

    const accountInfo = await findAccountByIdentifier(cleanIdentifier, targetRole);
    if (!accountInfo || !accountInfo.account) {
      return errorResponse(res, 'Account not found for the supplied phone or email.', statusCodes.NOT_FOUND);
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    const accountEmail = String(accountInfo.account.email || '').trim().toLowerCase();
    if (!accountEmail || !EMAIL_PATTERN.test(accountEmail)) {
      return errorResponse(
        res,
        'No registered email address found on this account.',
        statusCodes.BAD_REQUEST
      );
    }

    await otpService.verifyEmailOtpChallenge({
      email: accountEmail,
      purpose: 'EMAIL_LOGIN',
      role: targetRole,
      otp,
    });

    const user = accountInfo.account;
    user.emailVerified = true;
    user.lastSeenAt = new Date();
    await user.save().catch(() => {});

    const tokens = authService.issueSessionTokens(user, targetRole);

    return successResponse(
      res,
      {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: sanitizeAuthUser(user),
        role: tokens.role,
        isNewUser: false,
        requiresProfileCompletion: false,
      },
      'Signed in successfully.'
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Login with Phone OR Email + Password
const loginWithPassword = async (req, res, next) => {
  try {
    const { identifier, password, role } = req.body || {};
    const cleanIdentifier = String(identifier || '').trim();
    const rawPassword = typeof password === 'string' ? password : '';

    if (!cleanIdentifier || !rawPassword) {
      return errorResponse(res, 'Phone or email and password are required.', statusCodes.BAD_REQUEST);
    }

    const targetRole = parseLoginRole(role);
    if (!targetRole) {
      return errorResponse(res, 'Invalid login role. Must be STUDENT or TEACHER.', statusCodes.BAD_REQUEST);
    }

    const accountInfo = await findAccountByIdentifier(cleanIdentifier, targetRole, {
      select: '+passwordHash',
    });

    if (!accountInfo || !accountInfo.account) {
      return errorResponse(
        res,
        'Invalid credentials. Please check your phone number / email and password.',
        statusCodes.UNAUTHORIZED
      );
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    const user = accountInfo.account;
    if (!user.passwordHash) {
      return errorResponse(
        res,
        'No password has been set on this account yet. Sign in with Email OTP or tap "Forgot Password" to create one.',
        statusCodes.BAD_REQUEST
      );
    }

    const isMatch = await bcrypt.compare(rawPassword, user.passwordHash);
    if (!isMatch) {
      return errorResponse(
        res,
        'Incorrect password. Please try again or use Forgot Password.',
        statusCodes.UNAUTHORIZED
      );
    }

    user.lastSeenAt = new Date();
    await user.save().catch(() => {});

    const tokens = authService.issueSessionTokens(user, targetRole);

    return successResponse(
      res,
      {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: sanitizeAuthUser(user),
        role: tokens.role,
        isNewUser: false,
        requiresProfileCompletion: false,
      },
      'Signed in successfully.'
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Step 1 of Forgot Password: Request OTP sent to registered Email using Phone OR Email
const requestForgotPasswordOtp = async (req, res, next) => {
  try {
    const { identifier, role } = req.body || {};
    const cleanIdentifier = String(identifier || '').trim();
    if (!cleanIdentifier) {
      return errorResponse(res, 'Please enter your registered mobile number or email address.', statusCodes.BAD_REQUEST);
    }

    const targetRole = parseLoginRole(role);
    if (!targetRole) {
      return errorResponse(res, 'Invalid role. Must be STUDENT or TEACHER.', statusCodes.BAD_REQUEST);
    }

    const accountInfo = await findAccountByIdentifier(cleanIdentifier, targetRole);
    if (!accountInfo || !accountInfo.account) {
      return errorResponse(
        res,
        'No account found matching this mobile number or email address.',
        statusCodes.NOT_FOUND
      );
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    const accountEmail = String(accountInfo.account.email || '').trim().toLowerCase();
    if (!accountEmail || !EMAIL_PATTERN.test(accountEmail)) {
      return errorResponse(
        res,
        'No registered email address is linked to this account. Please contact your academy administrator for password assistance.',
        statusCodes.BAD_REQUEST
      );
    }

    const dispatch = await otpService.issueAndSendEmailOtp({
      email: accountEmail,
      purpose: 'PASSWORD_RESET',
      role: targetRole,
      recipientName: accountInfo.account.name || 'Learner',
      accountId: accountInfo.account._id,
    });

    return successResponse(
      res,
      {
        identifier: cleanIdentifier,
        destinationMasked: maskEmailAddress(accountEmail),
        sent: true,
        expiresInSeconds: dispatch.expiresInSeconds,
        resendCooldownSeconds: dispatch.resendCooldownSeconds,
      },
      `Password reset OTP sent to ${maskEmailAddress(accountEmail)}.`
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

// Step 2 of Forgot Password: Verify Email OTP and save new password
const resetPasswordWithOtp = async (req, res, next) => {
  try {
    const { identifier, otp, newPassword, role } = req.body || {};
    const cleanIdentifier = String(identifier || '').trim();
    if (!cleanIdentifier || !otp || !newPassword) {
      return errorResponse(
        res,
        'Phone or email, verification OTP, and new password are required.',
        statusCodes.BAD_REQUEST
      );
    }

    const targetRole = parseLoginRole(role);
    if (!targetRole) {
      return errorResponse(res, 'Invalid role. Must be STUDENT or TEACHER.', statusCodes.BAD_REQUEST);
    }

    const validPassword = validatePasswordInput(newPassword, 'New password');

    const accountInfo = await findAccountByIdentifier(cleanIdentifier, targetRole);
    if (!accountInfo || !accountInfo.account) {
      return errorResponse(
        res,
        'No account found matching this mobile number or email address.',
        statusCodes.NOT_FOUND
      );
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
    }

    const accountEmail = String(accountInfo.account.email || '').trim().toLowerCase();
    if (!accountEmail || !EMAIL_PATTERN.test(accountEmail)) {
      return errorResponse(
        res,
        'No registered email address is linked to this account.',
        statusCodes.BAD_REQUEST
      );
    }

    await otpService.verifyEmailOtpChallenge({
      email: accountEmail,
      purpose: 'PASSWORD_RESET',
      role: targetRole,
      otp,
    });

    const passwordHash = await bcrypt.hash(validPassword, 10);
    const now = new Date();

    const user = accountInfo.account;
    user.passwordHash = passwordHash;
    user.passwordUpdatedAt = now;
    user.emailVerified = true;
    await user.save();

    if (targetRole === 'STUDENT') {
      await User.updateOne(
        { _id: user._id, role: 'STUDENT' },
        { $set: { passwordHash, passwordUpdatedAt: now, emailVerified: true } }
      ).catch(() => {});
    }

    return successResponse(
      res,
      { reset: true },
      'Password updated successfully. Please sign in with your new password.'
    );
  } catch (err) {
    if (err.statusCode) {
      return errorResponse(res, err.message, err.statusCode);
    }
    next(err);
  }
};

module.exports = {
  requestOtp,
  verifyOtp,
  googleAuth,
  requestTeacherRegistrationOtp,
  registerTeacher,
  requestStudentRegisterEmailOtp,
  registerStudent,
  requestEmailLoginOtp,
  verifyEmailLoginOtp,
  loginWithPassword,
  requestForgotPasswordOtp,
  resetPasswordWithOtp,
  getMe,
  refreshToken,
  logout,
};
