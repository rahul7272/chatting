const { normalizeCanonicalPhone } = require('./userLocator');
const { clampNonNegativeCredits } = require('./creditHelpers');

const DEFAULT_ADMISSION_WINDOW_DAYS = 30;
const VALID_CATEGORIES = [
  'new-registrations',
  'new-admissions',
  'active',
  'inactive',
  'completed',
];

function toIdStr(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'object') {
    return (val._id || val.id || val).toString();
  }
  return String(val);
}

function normalizeCourseKey(name) {
  return String(name || '').trim().toLowerCase();
}

function computeProgressPercentage(progressDoc, certDoc) {
  if (certDoc) return 100;
  if (!progressDoc) return 0;
  const rawPct = Number(progressDoc.overallPercentage);
  if (Number.isFinite(rawPct) && rawPct > 0) {
    return Math.min(100, Math.max(0, Math.round(rawPct)));
  }
  const milestones = Array.isArray(progressDoc.milestones) ? progressDoc.milestones : [];
  if (milestones.length > 0) {
    const done = milestones.filter((m) => m && m.completed === true).length;
    return Math.round((done / milestones.length) * 100);
  }
  return 0;
}

function isProgressCompleted(progressDoc, certDoc) {
  if (certDoc) return true;
  if (!progressDoc) return false;
  if (Number(progressDoc.overallPercentage) >= 100) return true;
  const milestones = Array.isArray(progressDoc.milestones) ? progressDoc.milestones : [];
  if (milestones.length > 0 && milestones.every((m) => m && m.completed === true)) {
    return true;
  }
  return false;
}

function deriveCompletionDate(progressDoc, certDoc) {
  if (certDoc && (certDoc.issueDate || certDoc.createdAt)) {
    return new Date(certDoc.issueDate || certDoc.createdAt).toISOString();
  }
  if (progressDoc) {
    const milestones = Array.isArray(progressDoc.milestones) ? progressDoc.milestones : [];
    const completedDates = milestones
      .filter((m) => m && m.completed && m.completedAt)
      .map((m) => new Date(m.completedAt).getTime())
      .filter((t) => Number.isFinite(t));
    if (completedDates.length > 0) {
      return new Date(Math.max(...completedDates)).toISOString();
    }
    if (progressDoc.updatedAt) {
      return new Date(progressDoc.updatedAt).toISOString();
    }
  }
  return null;
}

function derivePaymentStatus({ student, creditRecords = [], renewalTask = null }) {
  const renewalStatus = renewalTask ? String(renewalTask.status || '').toUpperCase() : '';
  const balance = clampNonNegativeCredits(student.enrolledCreditBalance, 0);
  const fee = student.fee !== undefined && student.fee !== null ? Number(student.fee) : null;
  const hasCreditGrant = creditRecords.some((c) =>
    ['INITIAL_GRANT', 'TOPUP_RENEWAL', 'ADMIN_ADJUSTMENT'].includes(String(c.reason || '').toUpperCase())
  );

  if (fee === 0) {
    return { code: 'SCHOLARSHIP', label: 'Scholarship / Free' };
  }
  if (renewalStatus === 'DISCONTINUED') {
    return { code: 'DISCONTINUED', label: 'Discontinued' };
  }
  if (renewalStatus === 'PENDING' || renewalStatus === 'CONTACTED') {
    return { code: 'RENEWAL_PENDING', label: 'Renewal Pending' };
  }
  if (hasCreditGrant || (fee !== null && fee > 0 && balance > 0) || balance > 0) {
    return { code: 'PAID', label: 'Paid' };
  }
  if (balance <= 0) {
    return { code: 'UNPAID', label: 'Unpaid' };
  }
  return { code: 'PENDING', label: 'Pending' };
}

/**
 * Unifies students + legacy users(role=STUDENT) without duplicates, then builds
 * clean category datasets using actual DB relationships:
 *  - newRegistrations (account-level)
 *  - newAdmissions (student-level within admission window)
 *  - active (enrollment-level)
 *  - inactive (enrollment-level)
 *  - completed (enrollment-level)
 */
function buildStudentManagementDataset({
  students = [],
  legacyUsers = [],
  groups = [],
  credits = [],
  progressRecords = [],
  certificates = [],
  renewalTasks = [],
  now = new Date(),
  admissionWindowDays = DEFAULT_ADMISSION_WINDOW_DAYS,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const parsedWindowDays = Number(admissionWindowDays);
  const effectiveWindowDays =
    Number.isFinite(parsedWindowDays) && parsedWindowDays >= 0
      ? parsedWindowDays
      : DEFAULT_ADMISSION_WINDOW_DAYS;

  // 1. De-duplicate students + legacy users(STUDENT)
  const unifiedStudents = [];
  const seenIds = new Set();
  const seenPhones = new Set();
  const seenEmails = new Set();

  const registerStudentDoc = (doc, sourceCollection) => {
    const id = toIdStr(doc?._id || doc?.id);
    if (!id || seenIds.has(id)) return;
    const canonPhone = normalizeCanonicalPhone(doc.phoneNumber || doc.normalizedPhone || '');
    const cleanEmail = doc.email ? String(doc.email).toLowerCase().trim() : '';

    if (sourceCollection === 'users') {
      if (canonPhone && seenPhones.has(canonPhone)) return;
      if (cleanEmail && seenEmails.has(cleanEmail)) return;
    }

    seenIds.add(id);
    if (canonPhone) seenPhones.add(canonPhone);
    if (cleanEmail) seenEmails.add(cleanEmail);

    unifiedStudents.push({
      ...doc,
      _idStr: id,
      _sourceCollection: sourceCollection,
    });
  };

  for (const s of students) registerStudentDoc(s, 'students');
  for (const u of legacyUsers) {
    if (!u || String(u.role || 'STUDENT').toUpperCase() !== 'STUDENT') continue;
    registerStudentDoc(u, 'users');
  }

  // 2. Index relationships by studentId
  const groupsByStudentId = new Map();
  for (const grp of groups) {
    const gId = toIdStr(grp._id || grp.id);
    if (!gId) continue;
    const memberIds = Array.isArray(grp.studentIds) ? grp.studentIds : [];
    const seenMembersInGroup = new Set();
    for (const m of memberIds) {
      const sid = toIdStr(m);
      if (!sid || seenMembersInGroup.has(sid)) continue;
      seenMembersInGroup.add(sid);
      if (!groupsByStudentId.has(sid)) groupsByStudentId.set(sid, []);
      groupsByStudentId.get(sid).push(grp);
    }
  }

  const creditsByStudentId = new Map();
  for (const c of credits) {
    const sid = toIdStr(c.studentId);
    if (!sid) continue;
    if (!creditsByStudentId.has(sid)) creditsByStudentId.set(sid, []);
    creditsByStudentId.get(sid).push(c);
  }

  const progressByStudentId = new Map();
  for (const p of progressRecords) {
    const sid = toIdStr(p.studentId);
    if (!sid) continue;
    if (!progressByStudentId.has(sid)) progressByStudentId.set(sid, []);
    progressByStudentId.get(sid).push(p);
  }

  const certsByStudentId = new Map();
  for (const cert of certificates) {
    const sid = toIdStr(cert.studentId);
    if (!sid) continue;
    if (!certsByStudentId.has(sid)) certsByStudentId.set(sid, []);
    certsByStudentId.get(sid).push(cert);
  }

  const latestRenewalByStudentId = new Map();
  for (const task of renewalTasks) {
    const sid = toIdStr(task.studentId);
    if (!sid) continue;
    const prev = latestRenewalByStudentId.get(sid);
    const taskTime = new Date(task.updatedAt || task.createdAt || 0).getTime();
    const prevTime = prev ? new Date(prev.updatedAt || prev.createdAt || 0).getTime() : -1;
    if (!prev || taskTime >= prevTime) {
      latestRenewalByStudentId.set(sid, task);
    }
  }

  const groupByIdMap = new Map();
  for (const g of groups) {
    const gid = toIdStr(g._id || g.id);
    if (gid) groupByIdMap.set(gid, g);
  }

  // 3. Classify every student & every course enrollment
  const newRegistrations = [];
  const newAdmissions = [];
  const activeEnrollments = [];
  const inactiveEnrollments = [];
  const completedEnrollments = [];

  for (const stu of unifiedStudents) {
    const sid = stu._idStr;
    const memberGroups = groupsByStudentId.get(sid) || [];
    const stuInstruments = Array.isArray(stu.instruments)
      ? stu.instruments.map((i) => String(i || '').trim()).filter(Boolean)
      : [];
    const stuCredits = creditsByStudentId.get(sid) || [];
    const stuProgress = progressByStudentId.get(sid) || [];
    const stuCerts = certsByStudentId.get(sid) || [];
    const latestRenewal = latestRenewalByStudentId.get(sid) || null;
    const creditBalance = clampNonNegativeCredits(stu.enrolledCreditBalance, 0);
    const hasEnrollmentNo = Boolean(stu.enrollmentNo && String(stu.enrollmentNo).trim());

    const isNeverEnrolled =
      memberGroups.length === 0 &&
      stuInstruments.length === 0 &&
      !hasEnrollmentNo &&
      stuCredits.length === 0 &&
      stuProgress.length === 0 &&
      stuCerts.length === 0 &&
      creditBalance <= 0;

    const paymentInfo = derivePaymentStatus({
      student: stu,
      creditRecords: stuCredits,
      renewalTask: latestRenewal,
    });

    const isAccountLeft = stu.status === 'Left' || stu.isActive === false;
    const accountStatusLabel = isAccountLeft ? 'Inactive' : 'Active';

    const baseStudentInfo = {
      studentId: sid,
      enrollmentNo: stu.enrollmentNo || '',
      name: stu.name || 'Unnamed Student',
      email: stu.email || '',
      phoneNumber: stu.phoneNumber || '',
      dob: stu.dob || null,
      age: stu.age !== undefined && stu.age !== null ? stu.age : null,
      preferredCourse: stu.preferredCourse || '',
      emailVerified: Boolean(stu.emailVerified),
      avatarUrl: stu.avatarUrl || stu.avatar || null,
      studentLevel: stu.studentLevel || 'Beginner',
      enrolledCreditBalance: creditBalance,
      fee: stu.fee !== undefined && stu.fee !== null ? Number(stu.fee) : null,
      frequencyRate: Number(stu.frequencyRate || stu.packageClasses || 8),
      admissionDate: stu.admissionDate || stu.createdAt || null,
      registrationDate: stu.createdAt || stu.admissionDate || null,
      accountStatus: accountStatusLabel,
      status: stu.status || (stu.isActive === false ? 'Left' : 'Active'),
      isActive: !isAccountLeft,
      city: stu.city || '',
      state: stu.state || '',
      rawStudent: stu,
    };

    if (isNeverEnrolled) {
      newRegistrations.push({
        rowId: `reg:${sid}`,
        category: 'new-registrations',
        ...baseStudentInfo,
        courseName: '',
        courses: [],
        batchTitle: '',
        enrollmentStatus: accountStatusLabel,
      });
      continue;
    }

    // Build distinct course list across batches + instruments + certs
    const allCourseSet = new Set();
    for (const g of memberGroups) {
      if (g.subject && String(g.subject).trim()) allCourseSet.add(String(g.subject).trim());
    }
    for (const inst of stuInstruments) allCourseSet.add(inst);
    for (const cert of stuCerts) {
      if (cert.courseTitle && String(cert.courseTitle).trim()) {
        allCourseSet.add(String(cert.courseTitle).trim());
      }
    }
    const enrolledCourses = Array.from(allCourseSet);

    // B. New Admission Students (admitted within window; windowDays=0 means no cutoff)
    const admissionTs = stu.admissionDate
      ? new Date(stu.admissionDate).getTime()
      : stu.createdAt
      ? new Date(stu.createdAt).getTime()
      : 0;
    const withinWindow =
      effectiveWindowDays === 0 ||
      (Number.isFinite(admissionTs) &&
        admissionTs > 0 &&
        nowMs - admissionTs <= effectiveWindowDays * 24 * 60 * 60 * 1000);

    if (withinWindow) {
      newAdmissions.push({
        rowId: `adm:${sid}`,
        category: 'new-admissions',
        ...baseStudentInfo,
        courseName: enrolledCourses.join(', ') || 'Unassigned Course',
        courses: enrolledCourses,
        batchTitle:
          memberGroups.map((g) => g.title).filter(Boolean).join(', ') ||
          stu.batchName ||
          '',
        paymentStatus: paymentInfo.code,
        paymentStatusLabel: paymentInfo.label,
        enrollmentStatus: isAccountLeft ? 'Inactive' : 'Enrolled',
      });
    }

    // C / D / E: Build per-enrollment rows (by group + unmatched courses + standalone completions)
    const rawEnrollments = [];
    const coveredGroupIds = new Set();
    const coveredCourseKeys = new Set();

    for (const grp of memberGroups) {
      const gid = toIdStr(grp._id || grp.id);
      coveredGroupIds.add(gid);
      const cName = String(grp.subject || grp.title || 'Course').trim();
      coveredCourseKeys.add(normalizeCourseKey(cName));

      rawEnrollments.push({
        enrollmentKey: `${sid}:grp:${gid}`,
        groupId: gid,
        batchTitle: grp.title || '',
        batchCode: grp.code || '',
        courseName: cName,
        groupStatus: grp.status || (grp.isActive === false ? 'Inactive' : 'Active'),
        groupIsActive: grp.isActive !== false,
        groupUpdatedAt: grp.updatedAt || grp.createdAt || null,
        enrollmentDate: stu.admissionDate || grp.createdAt || stu.createdAt || null,
      });
    }

    // Historical Progress/Certificate entries where student is no longer in Group.studentIds
    for (const cert of stuCerts) {
      const gid = toIdStr(cert.groupId);
      if (gid && coveredGroupIds.has(gid)) continue;
      const grp = gid ? groupByIdMap.get(gid) : null;
      const cName = String(cert.courseTitle || grp?.subject || grp?.title || 'Course').trim();
      coveredCourseKeys.add(normalizeCourseKey(cName));
      if (gid) coveredGroupIds.add(gid);
      rawEnrollments.push({
        enrollmentKey: `${sid}:cert:${toIdStr(cert._id) || gid || normalizeCourseKey(cName)}`,
        groupId: gid || null,
        batchTitle: grp?.title || stu.batchName || '',
        batchCode: grp?.code || '',
        courseName: cName,
        groupStatus: grp?.status || 'Active',
        groupIsActive: grp ? grp.isActive !== false : true,
        groupUpdatedAt: cert.issueDate || cert.updatedAt || null,
        enrollmentDate: stu.admissionDate || stu.createdAt || null,
      });
    }

    for (const prog of stuProgress) {
      const gid = toIdStr(prog.groupId);
      if (gid && coveredGroupIds.has(gid)) continue;
      const grp = gid ? groupByIdMap.get(gid) : null;
      const cName = String(grp?.subject || grp?.title || stu.instruments?.[0] || 'Course').trim();
      coveredCourseKeys.add(normalizeCourseKey(cName));
      if (gid) coveredGroupIds.add(gid);
      rawEnrollments.push({
        enrollmentKey: `${sid}:prog:${gid || toIdStr(prog._id)}`,
        groupId: gid || null,
        batchTitle: grp?.title || stu.batchName || '',
        batchCode: grp?.code || '',
        courseName: cName,
        groupStatus: grp?.status || 'Active',
        groupIsActive: grp ? grp.isActive !== false : true,
        groupUpdatedAt: prog.updatedAt || null,
        enrollmentDate: stu.admissionDate || stu.createdAt || null,
      });
    }

    // Direct course enrollments from Student.instruments not covered by any batch/cert/prog above
    for (const inst of stuInstruments) {
      const key = normalizeCourseKey(inst);
      if (!key || coveredCourseKeys.has(key)) continue;
      coveredCourseKeys.add(key);
      rawEnrollments.push({
        enrollmentKey: `${sid}:course:${key}`,
        groupId: null,
        batchTitle: stu.batchName || '',
        batchCode: '',
        courseName: inst,
        groupStatus: 'Active',
        groupIsActive: true,
        groupUpdatedAt: stu.updatedAt || null,
        enrollmentDate: stu.admissionDate || stu.createdAt || null,
      });
    }

    // Fallback: student admitted with enrollmentNo/credits/fee but no specific instrument/batch yet
    if (rawEnrollments.length === 0) {
      rawEnrollments.push({
        enrollmentKey: `${sid}:general`,
        groupId: null,
        batchTitle: stu.batchName || 'General Admission',
        batchCode: '',
        courseName: stu.batchName || 'General Course',
        groupStatus: 'Active',
        groupIsActive: true,
        groupUpdatedAt: stu.updatedAt || null,
        enrollmentDate: stu.admissionDate || stu.createdAt || null,
      });
    }

    for (const enr of rawEnrollments) {
      const courseKey = normalizeCourseKey(enr.courseName);
      const prog =
        stuProgress.find((p) => enr.groupId && toIdStr(p.groupId) === enr.groupId) ||
        (!enr.groupId && stuProgress.length === 1 ? stuProgress[0] : null);
      const cert =
        stuCerts.find((c) => enr.groupId && toIdStr(c.groupId) === enr.groupId) ||
        stuCerts.find((c) => normalizeCourseKey(c.courseTitle) === courseKey) ||
        null;

      const completed = isProgressCompleted(prog, cert);
      const progressPct = computeProgressPercentage(prog, cert);

      if (completed) {
        completedEnrollments.push({
          rowId: `comp:${enr.enrollmentKey}`,
          category: 'completed',
          ...baseStudentInfo,
          groupId: enr.groupId,
          batchTitle: enr.batchTitle,
          batchCode: enr.batchCode,
          courseName: enr.courseName,
          courses: enrolledCourses,
          enrollmentDate: enr.enrollmentDate,
          completionDate: deriveCompletionDate(prog, cert),
          progressPercentage: 100,
          progressAvailable: true,
          certificateStatus: cert ? 'ISSUED' : 'PENDING_CERTIFICATE',
          certificateStatusLabel: cert ? 'Certificate Issued' : 'Completed • Cert Pending',
          certificateNumber: cert?.certificateNumber || '',
          certificateUrl: cert?.pdfUrl || '',
          enrollmentStatus: 'Completed',
        });
        continue;
      }

      const renewalStatus = latestRenewal ? String(latestRenewal.status || '').toUpperCase() : '';
      const groupInactive =
        enr.groupId &&
        (['Inactive', 'Paused', 'Archived'].includes(enr.groupStatus) || enr.groupIsActive === false);
      const renewalDiscontinued = renewalStatus === 'DISCONTINUED';

      if (isAccountLeft || groupInactive || renewalDiscontinued) {
        let inactiveReason = 'Deactivated by Admin';
        let inactiveStatusCode = 'INACTIVE';
        if (isAccountLeft) {
          inactiveReason = 'Student Marked Left';
          inactiveStatusCode = 'LEFT';
        } else if (groupInactive) {
          inactiveReason = `Batch ${enr.groupStatus || 'Inactive'}`;
          inactiveStatusCode = String(enr.groupStatus || 'INACTIVE').toUpperCase();
        } else if (renewalDiscontinued) {
          inactiveReason = 'Renewal Discontinued';
          inactiveStatusCode = 'DISCONTINUED';
        }

        inactiveEnrollments.push({
          rowId: `inact:${enr.enrollmentKey}`,
          category: 'inactive',
          ...baseStudentInfo,
          groupId: enr.groupId,
          batchTitle: enr.batchTitle,
          batchCode: enr.batchCode,
          courseName: enr.courseName,
          courses: enrolledCourses,
          enrollmentDate: enr.enrollmentDate,
          inactiveDate:
            (isAccountLeft ? stu.updatedAt : null) ||
            enr.groupUpdatedAt ||
            latestRenewal?.updatedAt ||
            stu.updatedAt ||
            null,
          inactiveReason,
          inactiveStatusCode,
          enrollmentStatus: inactiveStatusCode,
          progressPercentage: progressPct,
        });
        continue;
      }

      activeEnrollments.push({
        rowId: `act:${enr.enrollmentKey}`,
        category: 'active',
        ...baseStudentInfo,
        groupId: enr.groupId,
        batchTitle: enr.batchTitle,
        batchCode: enr.batchCode,
        courseName: enr.courseName,
        courses: enrolledCourses,
        enrollmentDate: enr.enrollmentDate,
        progressPercentage: progressPct,
        progressAvailable: Boolean(prog),
        currentLevel: prog?.currentLevel || stu.studentLevel || 'Beginner',
        paymentStatus: paymentInfo.code,
        paymentStatusLabel: paymentInfo.label,
        enrollmentStatus: 'Active',
      });
    }
  }

  return {
    categories: {
      'new-registrations': newRegistrations,
      'new-admissions': newAdmissions,
      active: activeEnrollments,
      inactive: inactiveEnrollments,
      completed: completedEnrollments,
    },
    counts: {
      newRegistrations: newRegistrations.length,
      newAdmissions: newAdmissions.length,
      active: activeEnrollments.length,
      inactive: inactiveEnrollments.length,
      completed: completedEnrollments.length,
      distinctActiveStudents: new Set(activeEnrollments.map((r) => r.studentId)).size,
      distinctInactiveStudents: new Set(inactiveEnrollments.map((r) => r.studentId)).size,
      distinctCompletedStudents: new Set(completedEnrollments.map((r) => r.studentId)).size,
    },
  };
}

function getDateValueForCategory(item, category) {
  switch (category) {
    case 'new-registrations':
      return item.registrationDate;
    case 'new-admissions':
      return item.admissionDate;
    case 'inactive':
      return item.inactiveDate || item.enrollmentDate;
    case 'completed':
      return item.completionDate || item.enrollmentDate;
    case 'active':
    default:
      return item.enrollmentDate || item.admissionDate;
  }
}

/**
 * Applies server-side search, course, batch, status, paymentStatus, date filters, sorting, and pagination.
 */
function queryCategoryRows(rows = [], category, params = {}) {
  const {
    search = '',
    course = 'ALL',
    batchId = 'ALL',
    status = 'ALL',
    paymentStatus = 'ALL',
    certificateStatus = 'ALL',
    fromDate = '',
    toDate = '',
    sortBy = 'DATE_DESC',
    page = 1,
    limit = 20,
  } = params;

  const q = String(search || '').trim().toLowerCase();
  const courseLower = course && course !== 'ALL' ? String(course).trim().toLowerCase() : '';
  const statusUpper = status && status !== 'ALL' ? String(status).trim().toUpperCase() : '';
  const paymentUpper = paymentStatus && paymentStatus !== 'ALL' ? String(paymentStatus).trim().toUpperCase() : '';
  const certUpper = certificateStatus && certificateStatus !== 'ALL' ? String(certificateStatus).trim().toUpperCase() : '';
  const fromTs = fromDate ? new Date(`${fromDate}T00:00:00.000Z`).getTime() : null;
  const toTs = toDate ? new Date(`${toDate}T23:59:59.999Z`).getTime() : null;

  const filtered = rows.filter((item) => {
    if (q) {
      const hay = [
        item.name,
        item.email,
        item.phoneNumber,
        item.enrollmentNo,
        item.studentId,
        item.courseName,
        item.preferredCourse,
        item.batchTitle,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    if (courseLower) {
      const matchesCourse =
        normalizeCourseKey(item.courseName) === courseLower ||
        (Array.isArray(item.courses) && item.courses.some((c) => normalizeCourseKey(c) === courseLower));
      if (!matchesCourse) return false;
    }

    if (batchId && batchId !== 'ALL') {
      if (String(item.groupId || '') !== String(batchId)) return false;
    }

    if (statusUpper) {
      const itemStatus = String(item.enrollmentStatus || item.accountStatus || item.inactiveStatusCode || '').toUpperCase();
      const itemCode = String(item.inactiveStatusCode || '').toUpperCase();
      if (itemStatus !== statusUpper && itemCode !== statusUpper) return false;
    }

    if (paymentUpper) {
      if (String(item.paymentStatus || '').toUpperCase() !== paymentUpper) return false;
    }

    if (certUpper) {
      if (String(item.certificateStatus || '').toUpperCase() !== certUpper) return false;
    }

    if (fromTs || toTs) {
      const rawDate = getDateValueForCategory(item, category);
      const itemTs = rawDate ? new Date(rawDate).getTime() : null;
      if (!itemTs || !Number.isFinite(itemTs)) return false;
      if (fromTs && itemTs < fromTs) return false;
      if (toTs && itemTs > toTs) return false;
    }

    return true;
  });

  // Sort
  filtered.sort((a, b) => {
    if (sortBy === 'NAME_ASC') {
      return String(a.name || '').localeCompare(String(b.name || ''));
    }
    if (sortBy === 'NAME_DESC') {
      return String(b.name || '').localeCompare(String(a.name || ''));
    }
    if (sortBy === 'PROGRESS_DESC') {
      return Number(b.progressPercentage || 0) - Number(a.progressPercentage || 0);
    }
    const ta = new Date(getDateValueForCategory(a, category) || 0).getTime() || 0;
    const tb = new Date(getDateValueForCategory(b, category) || 0).getTime() || 0;
    if (sortBy === 'DATE_ASC') return ta - tb;
    return tb - ta;
  });

  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.min(Math.max(parseInt(page, 10) || 1, 1), pages);
  const offset = (safePage - 1) * safeLimit;

  return {
    items: filtered.slice(offset, offset + safeLimit),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages,
    },
  };
}

module.exports = {
  DEFAULT_ADMISSION_WINDOW_DAYS,
  VALID_CATEGORIES,
  buildStudentManagementDataset,
  queryCategoryRows,
};
