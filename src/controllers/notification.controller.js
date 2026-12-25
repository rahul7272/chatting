const mongoose = require('mongoose');
const Notification = require('../models/Notification');
const NotificationSettings = require('../models/NotificationSettings');
const AlertDispatchLog = require('../models/AlertDispatchLog');
const Group = require('../models/Group');
const Message = require('../models/Message');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const User = require('../models/User');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const { broadcast, broadcastToUsers } = require('../config/socket');
const socketEvents = require('../constants/socketEvents');
const fcmService = require('../services/fcm.service');
const { isFirebaseServiceAccountConfigured, getFirebaseStatus } = require('../config/firebase');
const {
  parseTimeToMinutes,
  resolveValidTimeZone,
  getZonedDateParts,
  getBatchDayIndices,
  computeEndedClassOccurrence,
  computeNextClassOccurrence,
} = require('../utils/classScheduleTime');

/**
 * Send an Announcement / Notification
 * Can target: ALL, STUDENTS, TEACHERS, or specific BATCH_GROUPS
 */
const sendNotification = async (req, res, next) => {
  try {
    const {
      title,
      message,
      type = 'ANNOUNCEMENT',
      priority = 'STANDARD',
      targetAudience = 'ALL',
      targetGroupIds = [],
      targetUserIds = [],
      actionUrl = '',
      meetUrl = '',
    } = req.body;

    if (!title || !title.trim() || !message || !message.trim()) {
      return errorResponse(res, 'Title and message are required.', statusCodes.BAD_REQUEST);
    }

    const senderName = req.user?.name || 'Academy Administrator';

    // Validate and fetch target groups / users
    let resolvedGroupTitles = [];
    let resolvedPrimaryGroup = null;
    let validGroupIds = [];
    let validUserIds = Array.isArray(targetUserIds)
      ? targetUserIds.map((id) => id.toString().trim()).filter((id) => mongoose.Types.ObjectId.isValid(id))
      : [];
    let resolvedUserNames = [];
    let recipientCount = 0;

    if (targetAudience === 'BATCH_GROUPS' && Array.isArray(targetGroupIds) && targetGroupIds.length > 0) {
      validGroupIds = targetGroupIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
      const groups = await Group.find({ _id: { $in: validGroupIds } }).lean();
      resolvedGroupTitles = groups.map((g) => g.title);
      if (groups.length === 1) {
        resolvedPrimaryGroup = groups[0];
      }

      // Calculate total unique recipients
      const memberSet = new Set();
      groups.forEach((g) => {
        (g.studentIds || []).forEach((s) => memberSet.add(s.toString()));
        (g.teacherIds || []).forEach((t) => memberSet.add(t.toString()));
        (g.members || []).forEach((m) => memberSet.add((m.userId || m._id || m).toString()));
      });
      recipientCount = memberSet.size;
    } else if (targetAudience === 'STUDENTS') {
      if (validUserIds.length > 0) {
        const selectedStudents = await Student.find({ _id: { $in: validUserIds } }).select('name').lean();
        resolvedUserNames = selectedStudents.map((s) => s.name);
        recipientCount = validUserIds.length;
      } else {
        recipientCount = await Student.countDocuments({ isActive: { $ne: false }, status: { $ne: 'Left' } });
      }
    } else if (targetAudience === 'TEACHERS') {
      if (validUserIds.length > 0) {
        const selectedTeachers = await Teacher.find({ _id: { $in: validUserIds } }).select('name').lean();
        resolvedUserNames = selectedTeachers.map((t) => t.name);
        recipientCount = validUserIds.length;
      } else {
        recipientCount = await Teacher.countDocuments({ isActive: { $ne: false }, status: { $ne: 'Left' } });
      }
    } else {
      const [sCount, tCount] = await Promise.all([
        Student.countDocuments({ isActive: { $ne: false }, status: { $ne: 'Left' } }),
        Teacher.countDocuments({ isActive: { $ne: false }, status: { $ne: 'Left' } }),
      ]);
      recipientCount = sCount + tCount;
    }

    const primaryGroupAvatar =
      (resolvedPrimaryGroup?.avatar || resolvedPrimaryGroup?.profilePic || '').toString().trim();

    // Create Notification document
    const notification = await Notification.create({
      title: title.trim(),
      message: message.trim(),
      type,
      priority,
      targetAudience,
      targetGroupIds: validGroupIds,
      targetGroupTitles: resolvedGroupTitles,
      targetUserIds: validUserIds,
      targetUserNames: resolvedUserNames,
      ...(resolvedPrimaryGroup
        ? {
            classId: resolvedPrimaryGroup._id,
            classTitle: resolvedPrimaryGroup.title,
            classAvatar: primaryGroupAvatar,
          }
        : {}),
      actionUrl: actionUrl.trim(),
      meetUrl: meetUrl.trim(),
      sentBy: senderName,
      sentAt: new Date(),
      recipientsCount: recipientCount,
      metadata: {
        platformNote: 'Native Android/iOS Heads-up & Push Dispatch with sound/vibration headers',
        ...(primaryGroupAvatar ? { groupAvatar: primaryGroupAvatar } : {}),
      },
    });

    // If target is specific batch groups, inject announcement into each group and post a system message in chat
    if (validGroupIds.length > 0) {
      for (const gId of validGroupIds) {
        try {
          await Group.findByIdAndUpdate(gId, {
            $push: {
              announcements: {
                $each: [
                  {
                    title: title.trim(),
                    message: message.trim(),
                    target: 'ALL',
                    sentAt: new Date(),
                    sentBy: senderName,
                  },
                ],
                $position: 0,
              },
              activityLogs: {
                $each: [
                  {
                    action: 'Batch Notification Sent',
                    actorName: senderName,
                    details: `Notice: "${title.trim()}". Priority: ${priority}`,
                    timestamp: new Date(),
                  },
                ],
                $position: 0,
              },
            },
          });

          // Post a system chat message so members inside chat also see the notice
          const systemMsg = await Message.create({
            groupId: gId,
            senderName: senderName,
            text: `📢 [${priority === 'HIGH' ? 'URGENT NOTICE' : 'ANNOUNCEMENT'}]: ${title.trim()}\n${message.trim()}${meetUrl ? `\n🔗 Class Link: ${meetUrl}` : ''}`,
            type: 'SYSTEM',
            metadata: {
              notificationId: notification._id,
              isAnnouncement: true,
              priority,
              title: title.trim(),
              messageBody: message.trim(),
              meetUrl: meetUrl || '',
              actionUrl: actionUrl || meetUrl,
            },
          });

          broadcast(socketEvents.NEW_MESSAGE, systemMsg, gId.toString());
          broadcast(socketEvents.GROUP_UPDATED, { groupId: gId }, gId.toString());
        } catch (groupErr) {
          console.warn('[Error pushing announcement to group]:', groupErr.message);
        }
      }
    }

    // Universal Real-Time Broadcast across Native WebSocket and Socket.IO
    try {
      if (validUserIds.length > 0) {
        broadcastToUsers('new_notification', notification, validUserIds);
      } else if (validGroupIds.length > 0) {
        validGroupIds.forEach((gid) => {
          broadcast('new_notification', notification, gid.toString());
        });
      } else {
        broadcast('new_notification', notification);
      }
    } catch (e) {
      console.warn('[Broadcast Error in sendNotification]:', e.message);
    }

    // Native Mobile Push Dispatch (FCM)
    fcmService.dispatchNotification(notification).catch((fcmErr) => {
      console.warn('[FCM Background Dispatch Warning]:', fcmErr.message);
    });

    return successResponse(
      res,
      { notification },
      `Notification broadcast successfully to ${recipientCount} recipients.`,
      statusCodes.CREATED
    );
  } catch (err) {
    next(err);
  }
};

/**
 * Get all notifications (Admin view)
 */
const getNotifications = async (req, res, next) => {
  try {
    const { page = 1, limit = 50, search = '', type = '' } = req.query;
    const query = {};

    if (type) {
      query.type = type;
    }

    if (search) {
      query.$or = [
        { title: { $regex: search, $options: 'i' } },
        { message: { $regex: search, $options: 'i' } },
        { sentBy: { $regex: search, $options: 'i' } },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [notifications, total] = await Promise.all([
      Notification.find(query).sort({ sentAt: -1 }).skip(skip).limit(Number(limit)).lean(),
      Notification.countDocuments(query),
    ]);

    return successResponse(res, {
      notifications,
      total,
      page: Number(page),
      totalPages: Math.ceil(total / Number(limit)),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get notifications for the logged in user (Students / Teachers)
 */
const getMyNotifications = async (req, res, next) => {
  try {
    const userId = req.user?.userId || req.query.userId;
    const userRole = (req.user?.role || req.query.role || 'STUDENT').toUpperCase();

    // Find groups user is part of
    let userGroupIds = [];
    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      const groups = await Group.find({
        $or: [
          { studentIds: userId },
          { teacherId: userId },
          { teacherIds: userId },
          { 'members.userId': userId },
        ],
      })
        .select('_id')
        .lean();
      userGroupIds = groups.map((g) => g._id);
    }

    // Build audience filter
    const audienceFilters = [{ targetAudience: 'ALL' }];
    const userIdStr = userId ? userId.toString() : null;
    if (userRole === 'STUDENT') {
      audienceFilters.push({
        targetAudience: 'STUDENTS',
        $or: [
          { targetUserIds: { $size: 0 } },
          { targetUserIds: { $exists: false } },
          ...(userIdStr ? [{ targetUserIds: userIdStr }] : []),
        ],
      });
    } else if (userRole === 'TEACHER') {
      audienceFilters.push({
        targetAudience: 'TEACHERS',
        $or: [
          { targetUserIds: { $size: 0 } },
          { targetUserIds: { $exists: false } },
          ...(userIdStr ? [{ targetUserIds: userIdStr }] : []),
        ],
      });
    }

    if (userIdStr) {
      audienceFilters.push({ targetAudience: 'INDIVIDUAL', targetUserIds: userIdStr });
    }

    if (userGroupIds.length > 0) {
      audienceFilters.push({
        targetAudience: 'BATCH_GROUPS',
        targetGroupIds: { $in: userGroupIds },
      });
    }

    const notifications = await Notification.find({ $or: audienceFilters })
      .sort({ sentAt: -1 })
      .limit(60)
      .lean();

    return successResponse(res, { notifications });
  } catch (err) {
    next(err);
  }
};

/**
 * Mark a notification as read (with safe ObjectId validation)
 */
const markAsRead = async (req, res, next) => {
  try {
    const { id } = req.params;
    const isAdminSession = Boolean(req.user?.isDevAdmin || req.user?.isApiAdmin);
    const userId = isAdminSession
      ? (req.body?.userId || req.user?.userId)
      : req.user?.userId;

    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }

    if (!id) {
      return errorResponse(res, 'Notification ID is required.', statusCodes.BAD_REQUEST);
    }

    // If ID is not a MongoDB ObjectId (e.g. static/local dummy notice), acknowledge gracefully
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return successResponse(res, { id, status: 'acknowledged' }, 'Notification acknowledged.');
    }

    const updated = await Notification.findByIdAndUpdate(
      id,
      { $addToSet: { readBy: userId.toString() } },
      { new: true }
    );

    if (!updated) {
      return successResponse(res, { id, status: 'acknowledged' }, 'Notification acknowledged.');
    }

    return successResponse(res, { notification: updated }, 'Notification marked as read.');
  } catch (err) {
    next(err);
  }
};

/**
 * Delete a notification (with safe ObjectId validation)
 */
const deleteNotification = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return errorResponse(res, 'Invalid notification ID.', statusCodes.BAD_REQUEST);
    }
    const deleted = await Notification.findByIdAndDelete(id);
    if (!deleted) {
      return errorResponse(res, 'Notification not found.', statusCodes.NOT_FOUND);
    }
    return successResponse(res, { id }, 'Notification deleted successfully.');
  } catch (err) {
    next(err);
  }
};

/**
 * Seed realistic dummy notices into MongoDB
 */
const seedDummyNotifications = async (req, res, next) => {
  try {
    const activeBatches = await Group.find({ status: { $ne: 'Archived' } }).limit(4).lean();
    const batch1 = activeBatches[0];
    const batch2 = activeBatches[1];

    const dummyNotices = [
      {
        title: '⚡ Important: Annual Examination Schedule',
        message: 'The annual academy assessments will commence from next Monday. Please download your hall tickets and verify assigned batch slots.',
        type: 'ANNOUNCEMENT',
        priority: 'HIGH',
        targetAudience: 'STUDENTS',
        targetGroupIds: [],
        targetGroupTitles: [],
        sentBy: 'Academic Dean Office',
        sentAt: new Date(Date.now() - 1000 * 60 * 30), // 30 mins ago
        recipientsCount: 248,
        readBy: [],
        metadata: { category: 'EXAMS' },
      },
      {
        title: '🔔 Class Reminder: Daily Vocal Riyaaz session in 15 mins',
        message: batch1
          ? `Your live music session for ${batch1.title} is starting in 15 minutes. Ensure your instrument or Tanpura is tuned.`
          : 'Your daily morning vocal riyaaz session begins in 15 minutes. Please tune your Tanpura instruments and join the Meet room.',
        type: 'CLASS_REMINDER_15M',
        priority: 'STANDARD',
        targetAudience: batch1 ? 'BATCH_GROUPS' : 'STUDENTS',
        targetGroupIds: batch1 ? [batch1._id] : [],
        targetGroupTitles: batch1 ? [batch1.title] : [],
        classId: batch1 ? batch1._id : null,
        classTitle: batch1 ? batch1.title : 'Classical Vocal (Advanced)',
        meetUrl: batch1?.meetLink || 'https://meet.google.com/live-vocal-class',
        actionUrl: batch1?.meetLink || 'https://meet.google.com/live-vocal-class',
        sentBy: 'Automated Class Dispatcher',
        sentAt: new Date(Date.now() - 1000 * 60 * 15), // 15 mins ago
        recipientsCount: batch1?.studentIds?.length || 18,
        readBy: [],
        metadata: { alertWindow: 'T-15m' },
      },
      {
        title: '⚡ Urgent Class Alert: Live Session starts in 5 minutes!',
        message: batch2
          ? `High-priority class alert for ${batch2.title}. The maestro has joined the room. Tap "Join Now" to enter the classroom.`
          : 'High-priority class alert: Hindustani Classical Advanced session starts in 5 minutes. Tap "Join Now" to enter.',
        type: 'CLASS_ALERT_5M',
        priority: 'HIGH',
        targetAudience: batch2 ? 'BATCH_GROUPS' : 'STUDENTS',
        targetGroupIds: batch2 ? [batch2._id] : [],
        targetGroupTitles: batch2 ? [batch2.title] : [],
        classId: batch2 ? batch2._id : null,
        classTitle: batch2 ? batch2.title : 'Hindustani Classical Advanced',
        meetUrl: batch2?.meetLink || 'https://meet.google.com/live-advanced-class',
        actionUrl: batch2?.meetLink || 'https://meet.google.com/live-advanced-class',
        sentBy: 'Automated Class Dispatcher',
        sentAt: new Date(Date.now() - 1000 * 60 * 5), // 5 mins ago
        recipientsCount: batch2?.studentIds?.length || 24,
        readBy: [],
        metadata: { alertWindow: 'T-5m', highPriorityNotification: true },
      },
      {
        title: '📋 Teacher Notice: Monthly Student Attendance & Practice Review',
        message: 'All teachers are requested to verify student riyaaz attendance and submit credit endorsements for the upcoming evaluation week.',
        type: 'ANNOUNCEMENT',
        priority: 'STANDARD',
        targetAudience: 'TEACHERS',
        targetGroupIds: [],
        targetGroupTitles: [],
        sentBy: 'Head of Academics',
        sentAt: new Date(Date.now() - 1000 * 60 * 60 * 4), // 4 hours ago
        recipientsCount: 42,
        readBy: [],
        metadata: { category: 'TEACHER' },
      },
      {
        title: '🎉 Annual Academy Cultural Festival 2026',
        message: 'We are thrilled to announce Annual Academy Cultural Festival 2026! Masterclass recitals by guest speakers and solo student performances scheduled for this weekend. Entry passes available at the academic desk.',
        type: 'ANNOUNCEMENT',
        priority: 'STANDARD',
        targetAudience: 'ALL',
        targetGroupIds: [],
        targetGroupTitles: [],
        actionUrl: '/groups',
        sentBy: 'Academy Administrator',
        sentAt: new Date(Date.now() - 1000 * 60 * 60 * 24), // 1 day ago
        recipientsCount: 290,
        readBy: [],
        metadata: { category: 'GENERAL' },
      },
    ];

    const inserted = await Notification.insertMany(dummyNotices);

    if (res) {
      return successResponse(
        res,
        { notifications: inserted, count: inserted.length },
        `Successfully seeded ${inserted.length} realistic dummy notices.`,
        statusCodes.CREATED
      );
    }
    return inserted;
  } catch (err) {
    if (next) return next(err);
    console.error('[Error seeding dummy notifications]:', err.message);
  }
};

const _resolveGroupRecipientBreakdown = (group) => {
  const studentSet = new Set((group?.studentIds || []).filter(Boolean).map(String));
  const teacherSet = new Set((group?.teacherIds || []).filter(Boolean).map(String));
  if (group?.teacherId) teacherSet.add(group.teacherId.toString());
  const allSet = new Set([...studentSet, ...teacherSet]);
  return {
    studentCount: studentSet.size,
    teacherCount: teacherSet.size,
    recipientsCount: allSet.size,
  };
};

const ALERT_WINDOW_SPECS = {
  'T-15M': {
    callType: 'CLASS_CALL_15M',
    standardType: 'CLASS_REMINDER_15M',
    priority: 'HIGH',
    titleKey: 't15Title',
    messageKey: 't15Message',
    label: '15 Min Before Call Alert',
    defaultCallTitle: (g) => `📞 Class Call Alert: ${g.title} starts in 15 mins`,
    defaultStdTitle: (g) => `🔔 Class Reminder: ${g.title} begins in 15 minutes`,
    defaultMessage: (g, meetLink) =>
      `Get your instruments ready. ${g.title} class starts in 15 minutes (${g.schedule?.startTime || 'soon'}).${meetLink ? ' Tap Join Class to enter.' : ''}`,
  },
  'T-0M': {
    callType: 'CLASS_CALL_START',
    standardType: 'CLASS_CALL_START',
    priority: 'URGENT',
    titleKey: 't0Title',
    messageKey: 't0Message',
    label: 'Class Start Call Alert',
    defaultCallTitle: (g) => `📞 Live Class Starting Now: ${g.title}`,
    defaultStdTitle: (g) => `📞 Class Starting Now: ${g.title}`,
    defaultMessage: (g, meetLink) =>
      `Your live class for ${g.title} is starting now! Tap Join Now to enter the session.${meetLink ? '' : ' Open batch chat for updates.'}`,
  },
  'T-5M': {
    callType: 'CLASS_ALERT_5M',
    standardType: 'CLASS_ALERT_5M',
    priority: 'HIGH',
    titleKey: 't5Title',
    messageKey: 't5Message',
    label: '5 Min Legacy Alert',
    defaultCallTitle: (g) => `⚡ Urgent Class Alert: ${g.title} starts in 5 minutes!`,
    defaultStdTitle: (g) => `⚡ Urgent Class Alert: ${g.title} starts in 5 minutes!`,
    defaultMessage: (g) =>
      `Your live music session for ${g.title} starts in 5 minutes. Tap "Join Now" to enter the classroom.`,
  },
  CLASS_END: {
    callType: 'CLASS_ENDED_RATING',
    standardType: 'CLASS_ENDED_RATING',
    priority: 'STANDARD',
    titleKey: 'classEndTitle',
    messageKey: 'classEndMessage',
    label: 'Post-Class Rating Prompt',
    defaultCallTitle: (g) => `⭐ Live Class Ended: Rate ${g.title}`,
    defaultStdTitle: (g) => `⭐ How was today's class? Rate ${g.teacherName || g.title}`,
    defaultMessage: (g) =>
      `Your live class for ${g.title} has finished. Tap to rate your teacher (1–5 stars) and share quick feedback!`,
  },
};

const _resolveGroupAvatar = (group) => (group?.avatar || group?.profilePic || '').toString().trim();

const _buildClassAlertPayload = ({
  group,
  windowKey,
  useCallAlert = true,
  timeoutSeconds = 45,
  customTitle = '',
  customMessage = '',
  isTest = false,
}) => {
  const meetLink = group.meetUrl || group.meetLink || group.googleMeet?.meetUrl || '';
  const groupAvatar = _resolveGroupAvatar(group);
  const templates = group.alertTemplates || {};

  if (windowKey === 'CUSTOM') {
    const title = (customTitle && customTitle.trim()) || `📢 Class Notice: ${group.title}`;
    const message = (customMessage && customMessage.trim()) || `Please check the latest update for ${group.title}.`;
    return {
      title,
      message,
      type: 'ANNOUNCEMENT',
      priority: 'STANDARD',
      meetLink,
      actionUrl: meetLink || `/groups/${group._id}`,
      classAvatar: groupAvatar,
      metadata: {
        isTest: false,
        alertWindow: 'Custom',
        callAlert: false,
        ringtoneAlert: false,
        ...(groupAvatar ? { groupAvatar } : {}),
      },
    };
  }

  const spec = ALERT_WINDOW_SPECS[windowKey] || ALERT_WINDOW_SPECS['T-0M'];
  const savedTitle = (templates[spec.titleKey] || '').trim();
  const savedMsg = (templates[spec.messageKey] || '').trim();

  const title =
    (customTitle && customTitle.trim()) ||
    savedTitle ||
    (useCallAlert ? spec.defaultCallTitle(group) : spec.defaultStdTitle(group));
  const message =
    (customMessage && customMessage.trim()) ||
    savedMsg ||
    spec.defaultMessage(group, meetLink);

  return {
    title,
    message,
    type: useCallAlert ? spec.callType : spec.standardType,
    priority: spec.priority,
    meetLink,
    actionUrl: meetLink || `/groups/${group._id}`,
    classAvatar: groupAvatar,
    metadata: {
      isTest,
      alertWindow: windowKey,
      highPriorityNotification: true,
      callAlert: Boolean(useCallAlert),
      ringtoneAlert: Boolean(useCallAlert),
      timeoutSeconds,
      ...(groupAvatar ? { groupAvatar } : {}),
    },
  };
};

/**
 * Trigger Class Alerts (T-15m & Class Start T-0m Call Alerts, plus optional legacy T-5m)
 * Automatically called every 60s; protected by AlertDispatchLog unique constraint & ON/OFF switches.
 */
const triggerClassAlerts = async (req, res, next) => {
  try {
    const settings = await NotificationSettings.getSingleton();
    const forceBypassMaster = Boolean(req?.body?.bypassMasterToggle);

    if (!settings.classAlertsEnabled && !forceBypassMaster) {
      if (res) {
        return successResponse(
          res,
          { dispatchedAlerts: [], count: 0, pausedByMasterSwitch: true },
          'Automated class alerts are currently turned OFF in Admin Panel.'
        );
      }
      return { dispatchedAlerts: [], count: 0, pausedByMasterSwitch: true };
    }

    const now = req?.body?.mockNow ? new Date(req.body.mockNow) : new Date();
    const ignoreDayCheck = Boolean(req?.body?.ignoreDayCheck);
    const requestedTestType = req?.body?.testType;

    const activeGroups = await Group.find({
      status: 'Active',
      isActive: true,
    }).lean();

    const dispatchedAlerts = [];
    const skippedAlreadySent = [];

    for (const group of activeGroups) {
      const batchAlertSettings = group.alertSettings || {};
      if (batchAlertSettings.enabled === false) continue;

      const schedule = group.schedule || {};
      const startTimeStr = schedule.startTime || '';
      const classMinutes = parseTimeToMinutes(startTimeStr);
      if (classMinutes === null && !requestedTestType) continue;

      const tz = resolveValidTimeZone(schedule.timezone || settings.defaultTimezone);
      const zonedNow = getZonedDateParts(now, tz);
      const dayIndices = getBatchDayIndices(schedule);
      const meetsToday = dayIndices.includes(zonedNow.dayIndex);

      if (!meetsToday && !ignoreDayCheck) continue;

      let diffMinutes = classMinutes !== null ? classMinutes - zonedNow.totalMinutes : 15;
      if (diffMinutes < -720) diffMinutes += 1440;
      const t15Allowed = settings.t15CallAlertEnabled !== false && batchAlertSettings.t15Enabled !== false;
      const t0Allowed = settings.classStartCallAlertEnabled !== false && batchAlertSettings.onStartEnabled !== false;
      const t5Allowed = settings.legacyT5AlertEnabled === true && batchAlertSettings.t5Enabled === true;

      const matchedWindows = [];
      if ((t15Allowed && diffMinutes >= 14 && diffMinutes <= 16) || requestedTestType === 'T-15') {
        matchedWindows.push('T-15M');
      }
      if ((t0Allowed && diffMinutes >= -1 && diffMinutes <= 1) || requestedTestType === 'T-0') {
        matchedWindows.push('T-0M');
      }
      if ((t5Allowed && diffMinutes >= 4 && diffMinutes <= 6) || requestedTestType === 'T-5') {
        matchedWindows.push('T-5M');
      }
      if (
        (settings.classAlertsEnabled && computeEndedClassOccurrence(group, now, tz)) ||
        requestedTestType === 'CLASS_END'
      ) {
        matchedWindows.push('CLASS_END');
      }

      if (matchedWindows.length === 0) continue;

      const { recipientsCount } = _resolveGroupRecipientBreakdown(group);
      const useCallAlertForSchedule =
        settings.callAlertSoundEnabled !== false && batchAlertSettings.callAlertMode !== false;

      for (const windowKey of matchedWindows) {
        const useCallAlert = windowKey === 'CLASS_END' ? false : useCallAlertForSchedule;
        // Atomic deduplication: reserve unique { groupId, occurrenceDateKey, alertWindow } slot
        const claimedSlot = await AlertDispatchLog.claimDispatchSlot({
          groupId: group._id,
          occurrenceDateKey: zonedNow.dateKey,
          alertWindow: windowKey,
          scheduledStartTime: startTimeStr,
          timezone: tz,
        });

        if (!claimedSlot) {
          skippedAlreadySent.push({ groupId: group._id, alertWindow: windowKey });
          continue;
        }

        try {
          const payload = _buildClassAlertPayload({
            group,
            windowKey,
            useCallAlert,
            timeoutSeconds: settings.callAlertTimeoutSeconds || 45,
          });

          const notification = await Notification.create({
            title: payload.title,
            message: payload.message,
            type: payload.type,
            priority: payload.priority,
            targetAudience: 'BATCH_GROUPS',
            targetGroupIds: [group._id],
            targetGroupTitles: [group.title],
            classId: group._id,
            classTitle: group.title,
            classAvatar: payload.classAvatar || '',
            meetUrl: payload.meetLink,
            actionUrl: payload.actionUrl,
            sentBy: 'Automated Class Dispatcher',
            sentAt: now,
            recipientsCount,
            metadata: {
              ...payload.metadata,
              occurrenceDateKey: zonedNow.dateKey,
              timezone: tz,
            },
          });

          if (claimedSlot._id) {
            await AlertDispatchLog.findByIdAndUpdate(claimedSlot._id, {
              $set: {
                status: 'SENT',
                notificationId: notification._id,
                recipientsCount,
                dispatchedAt: now,
              },
            }).catch(() => {});
          }

          // Room-scoped real-time broadcast over WebSockets
          try {
            broadcast('new_notification', notification, group._id.toString());
            if (windowKey === 'T-0M') {
              broadcast(
                'class_started',
                {
                  groupId: group._id,
                  title: group.title,
                  meetUrl: payload.meetLink,
                  alertType: payload.type,
                },
                group._id.toString()
              );
            } else if (windowKey === 'CLASS_END') {
              broadcast(
                'class_ended',
                {
                  groupId: group._id,
                  batchTitle: group.title,
                  teacherId: group.teacherId || null,
                  teacherName: group.teacherName || 'Teacher',
                  sessionDateKey: zonedNow.dateKey,
                  alertType: payload.type,
                },
                group._id.toString()
              );
            }
          } catch (e) {
            console.warn('[Broadcast Error]:', e.message);
          }

          // Native Mobile Push Dispatch (FCM)
          fcmService.dispatchNotification(notification).catch((fcmErr) => {
            console.warn('[FCM Class Alert Dispatch Warning]:', fcmErr.message);
          });

          dispatchedAlerts.push({
            groupId: group._id,
            batchTitle: group.title,
            alertWindow: windowKey,
            alertType: payload.type,
            priority: payload.priority,
            occurrenceDateKey: zonedNow.dateKey,
          });
        } catch (sendErr) {
          if (claimedSlot._id) {
            await AlertDispatchLog.findByIdAndUpdate(claimedSlot._id, {
              $set: { status: 'FAILED' },
            }).catch(() => {});
          }
          throw sendErr;
        }
      }
    }

    const resultPayload = {
      dispatchedAlerts,
      count: dispatchedAlerts.length,
      skippedAlreadySentCount: skippedAlreadySent.length,
    };

    if (res) {
      return successResponse(
        res,
        resultPayload,
        `Checked ${activeGroups.length} active batches. Dispatched ${dispatchedAlerts.length} alert(s), skipped ${skippedAlreadySent.length} already-sent window(s).`
      );
    }
    return resultPayload;
  } catch (err) {
    if (next) return next(err);
    console.error('[Error in triggerClassAlerts]:', err.message);
  }
};

/**
 * Test Fire a T-15m Call Alert, Class Start (T-0m) Call Alert, T-5m, or Custom message on demand
 */
const triggerTestAlert = async (req, res, next) => {
  try {
    const { groupId } = req.params;
    const { alertType = 'T-0', customTitle, customMessage, postToChat = false } = req.body;

    const group = await Group.findById(groupId).lean();
    if (!group) {
      return errorResponse(res, 'Batch group not found.', statusCodes.NOT_FOUND);
    }

    const normalizedType = String(alertType || 'T-0').toUpperCase();
    const windowKey =
      normalizedType === 'CUSTOM'
        ? 'CUSTOM'
        : normalizedType === 'T-15' || normalizedType === 'T-15M'
          ? 'T-15M'
          : normalizedType === 'T-5' || normalizedType === 'T-5M'
            ? 'T-5M'
            : 'T-0M';

    const settings = await NotificationSettings.getSingleton();
    const useCallAlert =
      windowKey !== 'CUSTOM' &&
      settings.callAlertSoundEnabled !== false &&
      group.alertSettings?.callAlertMode !== false;

    const payload = _buildClassAlertPayload({
      group,
      windowKey,
      useCallAlert,
      timeoutSeconds: settings.callAlertTimeoutSeconds || 45,
      customTitle,
      customMessage,
      isTest: windowKey !== 'CUSTOM',
    });

    const senderName = req.user?.name || 'Admin Console';
    const { recipientsCount } = _resolveGroupRecipientBreakdown(group);

    const notification = await Notification.create({
      title: payload.title,
      message: payload.message,
      type: payload.type,
      priority: payload.priority,
      targetAudience: 'BATCH_GROUPS',
      targetGroupIds: [group._id],
      targetGroupTitles: [group.title],
      classId: group._id,
      classTitle: group.title,
      classAvatar: payload.classAvatar || '',
      meetUrl: payload.meetLink,
      actionUrl: payload.actionUrl,
      sentBy: senderName,
      sentAt: new Date(),
      recipientsCount,
      metadata: payload.metadata,
    });

    // Optionally also push system notice card into batch chat
    if (postToChat) {
      try {
        const systemMsg = await Message.create({
          groupId: group._id,
          senderName,
          text: `📢 [${payload.priority === 'HIGH' || payload.priority === 'URGENT' ? 'URGENT NOTICE' : 'ANNOUNCEMENT'}]: ${payload.title}\n${payload.message}${payload.meetLink ? `\n🔗 Class Link: ${payload.meetLink}` : ''}`,
          type: 'SYSTEM',
          metadata: {
            notificationId: notification._id,
            isAnnouncement: true,
            priority: payload.priority,
            title: payload.title,
            messageBody: payload.message,
            meetUrl: payload.meetLink,
            actionUrl: payload.meetLink,
          },
        });
        broadcast(socketEvents.NEW_MESSAGE, systemMsg, group._id.toString());
      } catch (chatErr) {
        console.warn('[Alert Chat Broadcast Warning]:', chatErr.message);
      }
    }

    // Single room-scoped WebSocket broadcast (prevents double delivery)
    try {
      broadcast('new_notification', notification, group._id.toString());
      if (windowKey === 'T-0M') {
        broadcast(
          'class_started',
          {
            groupId: group._id,
            title: group.title,
            meetUrl: payload.meetLink,
            alertType: payload.type,
          },
          group._id.toString()
        );
      }
    } catch (e) {
      console.warn('[Broadcast Error in triggerTestAlert]:', e.message);
    }

    // Native Mobile Push Dispatch (FCM)
    fcmService.dispatchNotification(notification).catch((fcmErr) => {
      console.warn('[FCM Test Alert Dispatch Warning]:', fcmErr.message);
    });

    const labelMap = {
      CUSTOM: `Custom notice dispatched to ${group.title}.`,
      'T-15M': `15-min Call Alert dispatched to ${group.title}.`,
      'T-0M': `Class-Start Call Alert dispatched to ${group.title}.`,
      'T-5M': `T-5 Minute Alert dispatched to ${group.title}.`,
    };

    return successResponse(
      res,
      {
        notification,
        fcmConfigured: isFirebaseServiceAccountConfigured(),
        firebaseStatus: getFirebaseStatus(),
      },
      labelMap[windowKey] || `Alert dispatched to ${group.title}.`
    );
  } catch (err) {
    next(err);
  }
};

/**
 * Update custom editable T-15m, Class-Start T-0m & T-5m alert messages (and optional alertSettings) for a batch
 * PUT /api/v1/notifications/batch-alerts/:groupId
 */
const updateBatchAlertTemplates = async (req, res, next) => {
  try {
    const { groupId } = req.params;
    if (!groupId || !mongoose.Types.ObjectId.isValid(groupId)) {
      return errorResponse(res, 'Invalid batch ID.', statusCodes.BAD_REQUEST);
    }

    const {
      t15Title = '',
      t15Message = '',
      t0Title = '',
      t0Message = '',
      t5Title = '',
      t5Message = '',
      alertSettings,
    } = req.body;

    const updateDoc = {
      alertTemplates: {
        t15Title: String(t15Title).trim(),
        t15Message: String(t15Message).trim(),
        t0Title: String(t0Title).trim(),
        t0Message: String(t0Message).trim(),
        t5Title: String(t5Title).trim(),
        t5Message: String(t5Message).trim(),
      },
    };

    if (alertSettings && typeof alertSettings === 'object') {
      if (typeof alertSettings.enabled === 'boolean') updateDoc['alertSettings.enabled'] = alertSettings.enabled;
      if (typeof alertSettings.t15Enabled === 'boolean') updateDoc['alertSettings.t15Enabled'] = alertSettings.t15Enabled;
      if (typeof alertSettings.onStartEnabled === 'boolean') updateDoc['alertSettings.onStartEnabled'] = alertSettings.onStartEnabled;
      if (typeof alertSettings.t5Enabled === 'boolean') updateDoc['alertSettings.t5Enabled'] = alertSettings.t5Enabled;
      if (typeof alertSettings.callAlertMode === 'boolean') updateDoc['alertSettings.callAlertMode'] = alertSettings.callAlertMode;
    }

    const updated = await Group.findByIdAndUpdate(
      groupId,
      { $set: updateDoc },
      { new: true }
    )
      .select('title code alertTemplates alertSettings')
      .lean();

    if (!updated) {
      return errorResponse(res, 'Batch group not found.', statusCodes.NOT_FOUND);
    }

    return successResponse(
      res,
      { batch: updated },
      `Alert message templates updated for ${updated.title}.`
    );
  } catch (err) {
    next(err);
  }
};

/**
 * Instant ON / OFF toggle for a batch's automated alerts
 * PATCH /api/v1/notifications/batch-alerts/:groupId/toggle
 */
const toggleBatchAlerts = async (req, res, next) => {
  try {
    const { groupId } = req.params;
    if (!groupId || !mongoose.Types.ObjectId.isValid(groupId)) {
      return errorResponse(res, 'Invalid batch ID.', statusCodes.BAD_REQUEST);
    }

    const allowedKeys = ['enabled', 't15Enabled', 'onStartEnabled', 't5Enabled', 'callAlertMode'];
    const setFields = {};
    for (const key of allowedKeys) {
      if (typeof req.body?.[key] === 'boolean') {
        setFields[`alertSettings.${key}`] = req.body[key];
      }
    }

    if (Object.keys(setFields).length === 0) {
      return errorResponse(res, 'Provide at least one boolean alert setting to update.', statusCodes.BAD_REQUEST);
    }

    const updated = await Group.findByIdAndUpdate(
      groupId,
      { $set: setFields },
      { new: true }
    )
      .select('title code alertSettings alertTemplates')
      .lean();

    if (!updated) {
      return errorResponse(res, 'Batch group not found.', statusCodes.NOT_FOUND);
    }

    return successResponse(
      res,
      { batch: updated },
      `Updated alert switches for ${updated.title}.`
    );
  } catch (err) {
    next(err);
  }
};

/**
 * Get global automated notification ON/OFF settings
 * GET /api/v1/notifications/settings
 */
const getNotificationSettings = async (req, res, next) => {
  try {
    const settings = await NotificationSettings.getSingleton();
    return successResponse(res, { settings, firebaseStatus: getFirebaseStatus() });
  } catch (err) {
    next(err);
  }
};

/**
 * Update global automated notification ON/OFF settings
 * PUT /api/v1/notifications/settings
 */
const updateNotificationSettings = async (req, res, next) => {
  try {
    const allowedBooleans = [
      'classAlertsEnabled',
      't15CallAlertEnabled',
      'classStartCallAlertEnabled',
      'legacyT5AlertEnabled',
      'callAlertSoundEnabled',
    ];

    const setFields = {
      updatedBy: req.user?.name || 'Admin Console',
    };
    for (const key of allowedBooleans) {
      if (typeof req.body?.[key] === 'boolean') {
        setFields[key] = req.body[key];
      }
    }
    if (typeof req.body?.callAlertTimeoutSeconds === 'number') {
      const clamped = Math.min(120, Math.max(15, Math.round(req.body.callAlertTimeoutSeconds)));
      setFields.callAlertTimeoutSeconds = clamped;
    }
    if (typeof req.body?.defaultTimezone === 'string' && req.body.defaultTimezone.trim()) {
      setFields.defaultTimezone = resolveValidTimeZone(req.body.defaultTimezone);
    }

    const settings = await NotificationSettings.findOneAndUpdate(
      { key: 'global' },
      { $set: setFields, $setOnInsert: { key: 'global' } },
      { new: true, upsert: true }
    ).lean();

    return successResponse(
      res,
      { settings },
      `Automated class alerts ${settings.classAlertsEnabled ? 'turned ON' : 'turned OFF'}.`
    );
  } catch (err) {
    next(err);
  }
};

/**
 * Lightweight online verification used by closed-app local exact alarms
 * before ringing so Admin ON/OFF toggles are respected in real time.
 * GET /api/v1/notifications/check-slot?groupId=...&window=T-15M|T-0M
 */
const checkAlertSlotStatus = async (req, res, next) => {
  try {
    const { groupId, window: alertWindow = 'T-0M' } = req.query;
    const settings = await NotificationSettings.getSingleton();

    const globalEnabled = Boolean(settings.classAlertsEnabled);
    const normWindow = String(alertWindow).toUpperCase();
    const globalWindowEnabled =
      normWindow === 'T-15M'
        ? settings.t15CallAlertEnabled !== false
        : normWindow === 'T-5M'
          ? settings.legacyT5AlertEnabled === true
          : settings.classStartCallAlertEnabled !== false;

    let batchEnabled = true;
    let batchWindowEnabled = true;
    let batchActive = true;

    if (groupId && mongoose.Types.ObjectId.isValid(groupId)) {
      const group = await Group.findById(groupId)
        .select('status isActive alertSettings')
        .lean();
      if (!group || group.status !== 'Active' || group.isActive === false) {
        batchActive = false;
      } else {
        const cfg = group.alertSettings || {};
        batchEnabled = cfg.enabled !== false;
        batchWindowEnabled =
          normWindow === 'T-15M'
            ? cfg.t15Enabled !== false
            : normWindow === 'T-5M'
              ? cfg.t5Enabled === true
              : cfg.onStartEnabled !== false;
      }
    }

    const windowEnabled = globalWindowEnabled && batchWindowEnabled;
    const allowed = Boolean(globalEnabled && batchActive && batchEnabled && windowEnabled);

    return successResponse(res, {
      allowed,
      globalEnabled,
      batchActive,
      batchEnabled,
      windowEnabled,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Upcoming notification queue & details across all active batches
 * GET /api/v1/notifications/upcoming
 */
const getUpcomingNotifications = async (req, res, next) => {
  try {
    const now = new Date();
    const settings = await NotificationSettings.getSingleton();
    const groups = await Group.find({ status: 'Active', isActive: true })
      .select('title code status schedule meetUrl meetLink googleMeet alertTemplates alertSettings studentIds teacherIds teacherId')
      .lean();

    const batchOccurrences = groups
      .map((g) => ({
        group: g,
        occurrence: computeNextClassOccurrence(g, now, settings.defaultTimezone),
      }))
      .filter((entry) => entry.occurrence !== null);

    const groupIds = batchOccurrences.map((e) => e.group._id);
    const dateKeys = [...new Set(batchOccurrences.map((e) => e.occurrence.occurrenceDateKey))];

    const dispatchLogs =
      groupIds.length > 0 && dateKeys.length > 0
        ? await AlertDispatchLog.find({
            groupId: { $in: groupIds },
            occurrenceDateKey: { $in: dateKeys },
          }).lean()
        : [];

    const logIndex = new Map();
    dispatchLogs.forEach((l) => {
      logIndex.set(`${l.groupId.toString()}_${l.occurrenceDateKey}_${l.alertWindow}`, l);
    });

    const activeWindows = ['T-15M', 'T-0M'];
    if (settings.legacyT5AlertEnabled) {
      activeWindows.push('T-5M');
    }

    const upcoming = [];
    let scheduledAlertsCount = 0;
    let sentTodayCount = 0;
    let pausedCount = 0;

    for (const { group, occurrence } of batchOccurrences) {
      const gid = group._id.toString();
      const batchAlertSettings = group.alertSettings || {};
      const batchEnabled = batchAlertSettings.enabled !== false;
      const useCallAlert =
        settings.callAlertSoundEnabled !== false && batchAlertSettings.callAlertMode !== false;
      const { studentCount, teacherCount, recipientsCount } = _resolveGroupRecipientBreakdown(group);
      const meetUrl = group.meetUrl || group.meetLink || group.googleMeet?.meetUrl || '';

      for (const windowKey of activeWindows) {
        const fireDate =
          windowKey === 'T-15M'
            ? occurrence.t15FireAt
            : windowKey === 'T-0M'
              ? occurrence.t0FireAt
              : occurrence.t5FireAt;

        const windowEnabled =
          windowKey === 'T-15M'
            ? settings.t15CallAlertEnabled !== false && batchAlertSettings.t15Enabled !== false
            : windowKey === 'T-0M'
              ? settings.classStartCallAlertEnabled !== false && batchAlertSettings.onStartEnabled !== false
              : settings.legacyT5AlertEnabled === true && batchAlertSettings.t5Enabled === true;

        const logEntry = logIndex.get(`${gid}_${occurrence.occurrenceDateKey}_${windowKey}`);

        let status = 'SCHEDULED';
        if (logEntry?.status === 'SENT') {
          status = 'SENT';
          if (occurrence.isToday) sentTodayCount += 1;
        } else if (logEntry?.status === 'FAILED') {
          status = 'FAILED';
        } else if (!settings.classAlertsEnabled) {
          status = 'PAUSED_GLOBAL';
          pausedCount += 1;
        } else if (!batchEnabled) {
          status = 'DISABLED_BATCH';
          pausedCount += 1;
        } else if (!windowEnabled) {
          status = 'WINDOW_OFF';
          pausedCount += 1;
        } else if (fireDate.getTime() < now.getTime() - 2 * 60 * 1000) {
          status = 'MISSED';
        } else {
          scheduledAlertsCount += 1;
        }

        const preview = _buildClassAlertPayload({
          group,
          windowKey,
          useCallAlert,
          timeoutSeconds: settings.callAlertTimeoutSeconds || 45,
        });

        upcoming.push({
          id: `${gid}_${occurrence.occurrenceDateKey}_${windowKey}`,
          groupId: gid,
          batchTitle: group.title,
          batchCode: group.code || '',
          timezone: occurrence.timezone,
          occurrenceDateKey: occurrence.occurrenceDateKey,
          isToday: occurrence.isToday,
          dayName: occurrence.dayName,
          scheduledStartTime: occurrence.startTime,
          alertWindow: windowKey,
          alertTypeLabel: ALERT_WINDOW_SPECS[windowKey].label,
          notificationType: preview.type,
          isCallAlert: Boolean(preview.metadata.callAlert),
          fireAtIso: fireDate.toISOString(),
          classStartAtIso: occurrence.classStartAt.toISOString(),
          msUntilFire: fireDate.getTime() - now.getTime(),
          status,
          dispatchedAtIso: logEntry?.dispatchedAt ? new Date(logEntry.dispatchedAt).toISOString() : null,
          recipientsCount,
          studentCount,
          teacherCount,
          meetUrl,
          hasMeetUrl: Boolean(meetUrl && meetUrl.trim().length > 0),
          previewTitle: preview.title,
          previewMessage: preview.message,
          batchEnabled,
          windowEnabled,
          globalEnabled: Boolean(settings.classAlertsEnabled),
        });
      }
    }

    upcoming.sort((a, b) => new Date(a.fireAtIso).getTime() - new Date(b.fireAtIso).getTime());

    const firebaseStatus = getFirebaseStatus();
    return successResponse(res, {
      serverTimeIso: now.toISOString(),
      fcmConfigured: isFirebaseServiceAccountConfigured(),
      firebaseStatus,
      settings,
      summary: {
        totalBatches: groups.length,
        scheduledBatches: batchOccurrences.length,
        upcomingTodayCount: batchOccurrences.filter((e) => e.occurrence.isToday).length,
        scheduledAlertsCount,
        sentTodayCount,
        pausedCount,
        globalEnabled: Boolean(settings.classAlertsEnabled),
      },
      upcoming,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Register mobile device FCM token for push notifications
 */
const registerDeviceToken = async (req, res, next) => {
  try {
    const { token, role } = req.body;
    const isAdminBridge = Boolean(req.user?.isDevAdmin || req.user?.isApiAdmin);
    const userId = isAdminBridge ? (req.body.userId || req.user?.userId) : req.user?.userId;

    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }
    if (!token) {
      return errorResponse(res, 'FCM device token is required.', statusCodes.BAD_REQUEST);
    }

    await fcmService.registerToken(userId, role || req.user?.role, token);
    return successResponse(res, { status: 'registered' }, 'FCM device token registered successfully.');
  } catch (err) {
    next(err);
  }
};

/**
 * Get active batches helper for the Notification Composer dropdown
 */
const getBatchesForNotifications = async (req, res, next) => {
  try {
    const groups = await Group.find({ status: { $ne: 'Archived' } })
      .select('title code status schedule meetUrl meetLink googleMeet alertTemplates alertSettings studentIds teacherIds teacherId')
      .lean();

    const formatted = groups.map((g) => {
      const { studentCount, teacherCount, recipientsCount } = _resolveGroupRecipientBreakdown(g);
      return {
        id: g._id,
        _id: g._id,
        title: g.title,
        code: g.code,
        status: g.status,
        schedule: g.schedule,
        meetUrl: g.meetUrl || g.meetLink || g.googleMeet?.meetUrl || '',
        alertTemplates: g.alertTemplates || {},
        alertSettings: {
          enabled: g.alertSettings?.enabled !== false,
          t15Enabled: g.alertSettings?.t15Enabled !== false,
          onStartEnabled: g.alertSettings?.onStartEnabled !== false,
          t5Enabled: g.alertSettings?.t5Enabled === true,
          callAlertMode: g.alertSettings?.callAlertMode !== false,
        },
        studentCount,
        teacherCount,
        recipientsCount,
      };
    });

    return successResponse(res, { batches: formatted });
  } catch (err) {
    next(err);
  }
};

/**
 * Get active students, teachers, and batches with total counts for composer drawer
 * GET /api/v1/notifications/audience-directory
 */
const getAudienceDirectory = async (req, res, next) => {
  try {
    const [students, teachers, groups] = await Promise.all([
      Student.find({ isActive: { $ne: false }, status: { $ne: 'Left' } })
        .select('name phoneNumber email enrollmentNo batchName instruments studentLevel status')
        .sort({ name: 1 })
        .lean(),
      Teacher.find({ isActive: { $ne: false }, status: { $ne: 'Left' } })
        .select('name phoneNumber email instruments qualification assignedBatches status')
        .sort({ name: 1 })
        .lean(),
      Group.find({ status: { $ne: 'Archived' } })
        .select('title code status schedule meetUrl meetLink googleMeet studentIds teacherIds')
        .sort({ title: 1 })
        .lean(),
    ]);

    const batches = groups.map((g) => ({
      id: g._id,
      _id: g._id,
      title: g.title,
      code: g.code,
      status: g.status,
      schedule: g.schedule,
      meetUrl: g.meetUrl || g.meetLink || g.googleMeet?.meetUrl || '',
      studentCount: g.studentIds?.length || 0,
      teacherCount: g.teacherIds?.length || 0,
    }));

    return successResponse(res, {
      totalStudents: students.length,
      totalTeachers: teachers.length,
      totalBatches: batches.length,
      students,
      teachers,
      batches,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Direct push endpoint for testing FCM
 * POST /api/v1/notifications/send-single
 */
const sendSinglePush = async (req, res, next) => {
  try {
    const { token, userId, title = 'Academy Alert', body = 'Push notification test from backend', data = {} } = req.body;
    const result = await fcmService.sendSinglePush({ token, userId, title, body, data });
    const message = result.mismatchCount > 0
      ? 'FCM SenderId mismatch: backend key project differs from mobile app project.'
      : result.simulated
        ? (result.totalTokens === 0 ? 'No registered device tokens found.' : 'FCM credentials not configured on server.')
        : 'Push notification dispatched via FCM.';
    return successResponse(res, result, message);
  } catch (err) {
    next(err);
  }
};

/**
 * Bulk delete multiple notifications by IDs
 * DELETE /api/v1/notifications/bulk-delete
 * Body: { ids: string[] }  — OR empty body / { all: true } to delete ALL
 */
const bulkDeleteNotifications = async (req, res, next) => {
  try {
    const { ids, all } = req.body;

    if (all === true) {
      // Delete every notification in the collection
      const result = await Notification.deleteMany({});
      return successResponse(res, { deletedCount: result.deletedCount }, `All ${result.deletedCount} notifications deleted.`);
    }

    if (!Array.isArray(ids) || ids.length === 0) {
      return errorResponse(res, 'Provide an array of notification IDs or set all:true.', statusCodes.BAD_REQUEST);
    }

    const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
    const result = await Notification.deleteMany({ _id: { $in: validIds } });
    return successResponse(res, { deletedCount: result.deletedCount }, `${result.deletedCount} notification(s) deleted.`);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  sendNotification,
  getNotifications,
  getMyNotifications,
  markAsRead,
  deleteNotification,
  bulkDeleteNotifications,
  triggerClassAlerts,
  triggerTestAlert,
  updateBatchAlertTemplates,
  toggleBatchAlerts,
  getNotificationSettings,
  updateNotificationSettings,
  getUpcomingNotifications,
  checkAlertSlotStatus,
  getBatchesForNotifications,
  getAudienceDirectory,
  seedDummyNotifications,
  registerDeviceToken,
  sendSinglePush,
};
