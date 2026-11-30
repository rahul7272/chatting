const { initFirebase, isFirebaseServiceAccountConfigured, getFirebaseStatus, admin } = require('../config/firebase');
const logger = require('../utils/logger');
const User = require('../models/User');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Admin = require('../models/Admin');
const Group = require('../models/Group');

class FcmService {
  _isMessagingReady() {
    initFirebase();
    return Boolean(
      isFirebaseServiceAccountConfigured() ||
        (admin.apps && admin.apps.length > 0 && admin.apps[0]?.options?.credential)
    );
  }
  /**
   * Prune dead or unregistered FCM tokens reported by Firebase responses
   */
  async _cleanupInvalidTokens(tokens = [], responses = []) {
    if (!Array.isArray(tokens) || !Array.isArray(responses) || responses.length === 0) {
      return { mismatchCount: 0, deadCount: 0 };
    }

    const deadTokens = [];
    let mismatchCount = 0;
    const isProjectAligned = !getFirebaseStatus().projectMismatch;
    responses.forEach((resp, idx) => {
      if (!resp || resp.success) return;
      const code = resp.error?.code || '';
      if (code === 'messaging/mismatched-credential') {
        mismatchCount += 1;
        // If backend and mobile project align, prune stale tokens left from an older Firebase project
        if (isProjectAligned && tokens[idx]) {
          deadTokens.push(tokens[idx]);
        }
      } else if (
        code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token'
      ) {
        if (tokens[idx]) deadTokens.push(tokens[idx]);
      }
    });

    if (mismatchCount > 0) {
      logger.warn(
        `[FCM Error] SenderId mismatch (messaging/mismatched-credential on ${mismatchCount} token(s)): Firebase service account project does not match the mobile app google-services.json / firebase_options.dart project.`
      );
    }

    if (deadTokens.length === 0) {
      return { mismatchCount, deadCount: 0 };
    }
    await Promise.all([
      User.updateMany({ fcmTokens: { $in: deadTokens } }, { $pull: { fcmTokens: { $in: deadTokens } } }).catch(() => {}),
      Student.updateMany({ fcmTokens: { $in: deadTokens } }, { $pull: { fcmTokens: { $in: deadTokens } } }).catch(() => {}),
      Teacher.updateMany({ fcmTokens: { $in: deadTokens } }, { $pull: { fcmTokens: { $in: deadTokens } } }).catch(() => {}),
      Admin.updateMany({ fcmTokens: { $in: deadTokens } }, { $pull: { fcmTokens: { $in: deadTokens } } }).catch(() => {}),
    ]);
    logger.info(`[FCM] Cleaned up ${deadTokens.length} stale registration token(s).`);
    return { mismatchCount, deadCount: deadTokens.length };
  }

  /**
   * Send multicast FCM message safely in chunks of 500 and prune dead tokens
   */
  async _sendMulticastDetailed(tokens, messagePayload) {
    const CHUNK_SIZE = 500;
    let totalSent = 0;
    let mismatchCount = 0;

    for (let i = 0; i < tokens.length; i += CHUNK_SIZE) {
      const chunk = tokens.slice(i, i + CHUNK_SIZE);
      try {
        const response = await admin.messaging().sendEachForMulticast({
          tokens: chunk,
          ...messagePayload,
        });
        totalSent += response.successCount || 0;
        const stats = await this._cleanupInvalidTokens(chunk, response.responses || []);
        mismatchCount += stats?.mismatchCount || 0;
      } catch (multicastErr) {
        logger.warn(`[FCM Multicast Warning]: ${multicastErr.message}`);
      }
    }

    return { totalSent, mismatchCount };
  }

  async _sendMulticastInChunks(tokens, messagePayload) {
    const { totalSent } = await this._sendMulticastDetailed(tokens, messagePayload);
    return totalSent;
  }

  /**
   * Dispatch a notification cleanly without dual Topic + Multicast overlaps
   */
  async dispatchNotification(notification) {
    try {
      const {
        title,
        message,
        type = 'ANNOUNCEMENT',
        priority = 'STANDARD',
        targetAudience = 'ALL',
        targetGroupIds = [],
        targetUserIds = [],
        meetUrl = '',
        actionUrl = '',
        _id,
        excludeUserId,
        excludeUserIds = [],
        groupId,
        groupTitle,
        groupAvatar,
        classId,
        classTitle,
        classAvatar,
        senderId,
        senderName,
        sentAt,
        metadata = {},
      } = notification;

      const isChatMessage = type === 'CHAT_MESSAGE';
      const isCallAlert =
        !isChatMessage &&
        (type === 'CLASS_CALL_15M' ||
          type === 'CLASS_CALL_START' ||
          metadata?.callAlert === true ||
          metadata?.ringtoneAlert === true);
      const isHighPriority =
        !isChatMessage &&
        (isCallAlert ||
          priority === 'HIGH' ||
          priority === 'URGENT' ||
          type === 'CLASS_ALERT_5M');

      const channelId = isCallAlert
        ? 'class_call_alerts_channel'
        : isHighPriority
          ? 'high_importance_channel'
          : isChatMessage
            ? 'chat_messages_channel'
            : 'announcements_channel';

      const resolvedGroupId = (groupId || classId || (Array.isArray(targetGroupIds) && targetGroupIds[0]) || '').toString();
      const resolvedClassTitle = (classTitle || groupTitle || '').toString();
      const resolvedClassAvatar = (
        classAvatar ||
        groupAvatar ||
        metadata?.groupAvatar ||
        metadata?.classAvatar ||
        ''
      )
        .toString()
        .trim();
      const resolvedNotificationId = (_id || metadata?.messageId || '').toString();
      const notificationTag = resolvedNotificationId
        ? `${isChatMessage ? 'chat_msg' : 'notif'}_${resolvedNotificationId}`
        : resolvedGroupId
          ? `${isChatMessage ? 'chat_group' : 'group_notif'}_${resolvedGroupId}`
          : '';

      const payloadData = {
        notificationId: resolvedNotificationId,
        ...(isChatMessage && resolvedNotificationId ? { messageId: resolvedNotificationId } : {}),
        type: type.toString(),
        priority: isChatMessage ? 'STANDARD' : priority.toString(),
        title: title.toString(),
        message: message.toString(),
        meetUrl: (meetUrl || '').toString(),
        actionUrl: (actionUrl || meetUrl || '').toString(),
        click_action: 'FLUTTER_NOTIFICATION_CLICK',
        isCallAlert: isCallAlert ? 'true' : 'false',
        alertWindow: (metadata?.alertWindow || '').toString(),
        occurrenceDateKey: (metadata?.occurrenceDateKey || '').toString(),
        timeoutSeconds: String(metadata?.timeoutSeconds || 45),
        sentAt: sentAt ? new Date(sentAt).toISOString() : new Date().toISOString(),
        ...(resolvedGroupId ? { groupId: resolvedGroupId, classId: resolvedGroupId } : {}),
        ...(resolvedClassTitle ? { groupTitle: resolvedClassTitle, classTitle: resolvedClassTitle } : {}),
        ...(resolvedClassAvatar ? { groupAvatar: resolvedClassAvatar, classAvatar: resolvedClassAvatar } : {}),
        ...(senderId ? { senderId: senderId.toString() } : {}),
        ...(senderName ? { senderName: senderName.toString() } : {}),
      };

      // For Call Alerts on Android, omit top-level `notification` block so FCM wakes
      // Flutter's background handler immediately instead of silently drawing a plain banner.
      const messagePayload = {
        ...(isCallAlert
          ? {}
          : {
              notification: {
                title: title.toString(),
                body: message.toString(),
              },
            }),
        data: payloadData,
        android: {
          priority: isHighPriority ? 'high' : 'normal',
          ...(isCallAlert ? { ttl: 180 * 1000 } : {}),
          ...(isCallAlert
            ? {}
            : {
                notification: {
                  channelId: channelId,
                  sound: 'default',
                  priority: isHighPriority ? 'max' : 'high',
                  visibility: 'public',
                  clickAction: 'FLUTTER_NOTIFICATION_CLICK',
                  ...(notificationTag ? { tag: notificationTag } : {}),
                  defaultVibrateTimings: true,
                  defaultSound: true,
                },
              }),
        },
        apns: {
          headers: {
            'apns-priority': '10',
          },
          payload: {
            aps: {
              alert: {
                title: title.toString(),
                body: message.toString(),
              },
              sound: 'default',
              badge: 1,
              contentAvailable: true,
              ...(isCallAlert ? { interruptionLevel: 'time-sensitive' } : {}),
            },
          },
        },
      };

      const hasSpecificUsers = Array.isArray(targetUserIds) && targetUserIds.length > 0;
      const excludedIds = [];
      if (excludeUserId) excludedIds.push(excludeUserId);
      if (Array.isArray(excludeUserIds)) {
        excludeUserIds.forEach((id) => {
          if (id) excludedIds.push(id);
        });
      }
      const uniqueExcludedIds = [...new Set(excludedIds.map((id) => id.toString()))];
      const excludeFilter =
        uniqueExcludedIds.length === 1
          ? { _id: { $ne: uniqueExcludedIds[0] } }
          : uniqueExcludedIds.length > 1
            ? { _id: { $nin: uniqueExcludedIds } }
            : {};
      let tokens = [];

      if (hasSpecificUsers) {
        const [students, teachers, users] = await Promise.all([
          Student.find({ _id: { $in: targetUserIds }, ...excludeFilter }).select('fcmTokens').lean(),
          Teacher.find({ _id: { $in: targetUserIds }, ...excludeFilter }).select('fcmTokens').lean(),
          User.find({ _id: { $in: targetUserIds }, ...excludeFilter }).select('fcmTokens').lean(),
        ]);
        students.forEach((s) => (s.fcmTokens || []).forEach((t) => t && tokens.push(t)));
        teachers.forEach((t) => (t.fcmTokens || []).forEach((tok) => tok && tokens.push(tok)));
        users.forEach((u) => (u.fcmTokens || []).forEach((tok) => tok && tokens.push(tok)));
      } else if (targetAudience === 'BATCH_GROUPS' && Array.isArray(targetGroupIds) && targetGroupIds.length > 0) {
        // Resolve enrolled student & teacher IDs directly from Group + Student.batchIds + Teacher.assignedBatchIds
        const targetGroups = await Group.find({ _id: { $in: targetGroupIds } })
          .select('studentIds teacherIds teacherId members')
          .lean();

        const groupMemberStudentIds = [];
        const groupMemberTeacherIds = [];
        targetGroups.forEach((g) => {
          (g.studentIds || []).forEach((id) => id && groupMemberStudentIds.push(id));
          (g.teacherIds || []).forEach((id) => id && groupMemberTeacherIds.push(id));
          if (g.teacherId) groupMemberTeacherIds.push(g.teacherId);
          (g.members || []).forEach((m) => {
            const memberId = m?.userId || m?._id || m?.id || m;
            if (memberId) {
              groupMemberStudentIds.push(memberId);
              groupMemberTeacherIds.push(memberId);
            }
          });
        });

        const studentQuery = {
          isActive: { $ne: false },
          status: { $ne: 'Left' },
          ...excludeFilter,
          $or: [
            { batchIds: { $in: targetGroupIds } },
            ...(groupMemberStudentIds.length > 0 ? [{ _id: { $in: groupMemberStudentIds } }] : []),
          ],
        };
        const teacherQuery = {
          isActive: { $ne: false },
          status: { $ne: 'Left' },
          ...excludeFilter,
          $or: [
            { assignedBatchIds: { $in: targetGroupIds } },
            ...(groupMemberTeacherIds.length > 0 ? [{ _id: { $in: groupMemberTeacherIds } }] : []),
          ],
        };

        const [students, teachers] = await Promise.all([
          Student.find(studentQuery).select('fcmTokens').lean(),
          Teacher.find(teacherQuery).select('fcmTokens').lean(),
        ]);
        students.forEach((s) => (s.fcmTokens || []).forEach((t) => t && tokens.push(t)));
        teachers.forEach((t) => (t.fcmTokens || []).forEach((tok) => tok && tokens.push(tok)));
      } else if (targetAudience === 'STUDENTS') {
        const students = await Student.find({ isActive: { $ne: false }, status: { $ne: 'Left' }, ...excludeFilter })
          .select('fcmTokens')
          .lean();
        students.forEach((s) => (s.fcmTokens || []).forEach((t) => t && tokens.push(t)));
      } else if (targetAudience === 'TEACHERS') {
        const teachers = await Teacher.find({ isActive: { $ne: false }, status: { $ne: 'Left' }, ...excludeFilter })
          .select('fcmTokens')
          .lean();
        teachers.forEach((t) => (t.fcmTokens || []).forEach((tok) => tok && tokens.push(tok)));
      } else {
        const [users, students, teachers] = await Promise.all([
          User.find({ isActive: { $ne: false }, ...excludeFilter }).select('fcmTokens').lean(),
          Student.find({ isActive: { $ne: false }, status: { $ne: 'Left' }, ...excludeFilter }).select('fcmTokens').lean(),
          Teacher.find({ isActive: { $ne: false }, status: { $ne: 'Left' }, ...excludeFilter }).select('fcmTokens').lean(),
        ]);
        users.forEach((u) => (u.fcmTokens || []).forEach((tok) => tok && tokens.push(tok)));
        students.forEach((s) => (s.fcmTokens || []).forEach((t) => t && tokens.push(t)));
        teachers.forEach((t) => (t.fcmTokens || []).forEach((tok) => tok && tokens.push(tok)));
      }

      // Deduplicate tokens
      tokens = [...new Set(tokens)].filter((t) => typeof t === 'string' && t.length > 10);

      // Deliver via deduplicated token multicast (never ALSO send topic push to avoid 2x duplicates)
      if (tokens.length > 0) {
        if (this._isMessagingReady()) {
          const sentCount = await this._sendMulticastInChunks(tokens, messagePayload);
          logger.info(`[FCM Multicast] Sent ${type} to ${sentCount} of ${tokens.length} device(s).`);
        } else {
          logger.warn(
            `[FCM Warning] Skipped push for ${type} (${tokens.length} registered device(s)): Firebase Service Account credentials missing on server.`
          );
        }
        return;
      }

      // Fallback ONLY when zero token registrations exist and audience is a broad topic (never for batch/user targets)
      if (!isChatMessage && !hasSpecificUsers && targetAudience !== 'BATCH_GROUPS' && !excludeUserId) {
        const fallbackTopic =
          targetAudience === 'STUDENTS'
            ? 'students'
            : targetAudience === 'TEACHERS'
              ? 'teachers'
              : 'all';
        try {
          if (this._isMessagingReady()) {
            await admin.messaging().send({
              ...messagePayload,
              topic: fallbackTopic,
            });
            logger.info(`[FCM] Fallback topic push dispatched to topic: ${fallbackTopic}`);
          } else {
            logger.warn(`[FCM Warning] Topic fallback skipped (no service account): ${fallbackTopic} - "${title}"`);
          }
        } catch (topicErr) {
          logger.warn(`[FCM Topic Warning] Could not send to topic ${fallbackTopic}: ${topicErr.message}`);
        }
      }
    } catch (err) {
      logger.error(`[FCM Dispatch Error]: ${err.message}`);
    }
  }

  /**
   * Save device token exclusively for the signed-in account and subscribe to default topics
   */
  async registerToken(userId, role, token) {
    if (!token || typeof token !== 'string') return;
    const cleanToken = token.trim();
    if (!cleanToken) return;
    initFirebase();

    try {
      if (userId) {
        // Ensure the physical device token is detached from any previous account on this device
        await Promise.all([
          User.updateMany({ _id: { $ne: userId }, fcmTokens: cleanToken }, { $pull: { fcmTokens: cleanToken } }).catch(() => {}),
          Student.updateMany({ _id: { $ne: userId }, fcmTokens: cleanToken }, { $pull: { fcmTokens: cleanToken } }).catch(() => {}),
          Teacher.updateMany({ _id: { $ne: userId }, fcmTokens: cleanToken }, { $pull: { fcmTokens: cleanToken } }).catch(() => {}),
          Admin.updateMany({ _id: { $ne: userId }, fcmTokens: cleanToken }, { $pull: { fcmTokens: cleanToken } }).catch(() => {}),
        ]);

        await Promise.all([
          User.findByIdAndUpdate(userId, { $addToSet: { fcmTokens: cleanToken } }).catch(() => {}),
          Student.findByIdAndUpdate(userId, { $addToSet: { fcmTokens: cleanToken } }).catch(() => {}),
          Teacher.findByIdAndUpdate(userId, { $addToSet: { fcmTokens: cleanToken } }).catch(() => {}),
          Admin.findByIdAndUpdate(userId, { $addToSet: { fcmTokens: cleanToken } }).catch(() => {}),
        ]);
      }

      // Subscribe token to role topics for fallback topic compatibility when messaging is configured
      if (this._isMessagingReady()) {
        await admin.messaging().subscribeToTopic([cleanToken], 'all').catch(() => {});
        const upperRole = (role || '').toUpperCase();
        if (upperRole === 'STUDENT') {
          await admin.messaging().subscribeToTopic([cleanToken], 'students').catch(() => {});
          await admin.messaging().unsubscribeFromTopic([cleanToken], 'teachers').catch(() => {});
        } else if (upperRole === 'TEACHER') {
          await admin.messaging().subscribeToTopic([cleanToken], 'teachers').catch(() => {});
          await admin.messaging().unsubscribeFromTopic([cleanToken], 'students').catch(() => {});
        }
        logger.info(`[FCM] Device token registered for user: ${userId || 'anonymous'}`);
      } else {
        logger.info(
          `[FCM] Device token saved for user: ${userId || 'anonymous'} (topic subscription skipped: service account not configured).`
        );
      }
    } catch (e) {
      logger.warn(`[FCM Token Registration Warning]: ${e.message}`);
    }
  }

  /**
   * Unregister a device FCM token during logout so notifications stop for that account
   */
  async unregisterToken(userId, token) {
    if (!token || typeof token !== 'string') return;
    try {
      const cleanToken = token.trim();
      if (!cleanToken) return;

      if (userId) {
        await Promise.all([
          User.findByIdAndUpdate(userId, { $pull: { fcmTokens: cleanToken } }).catch(() => {}),
          Student.findByIdAndUpdate(userId, { $pull: { fcmTokens: cleanToken } }).catch(() => {}),
          Teacher.findByIdAndUpdate(userId, { $pull: { fcmTokens: cleanToken } }).catch(() => {}),
          Admin.findByIdAndUpdate(userId, { $pull: { fcmTokens: cleanToken } }).catch(() => {}),
        ]);
      }

      if (this._isMessagingReady()) {
        await Promise.all([
          admin.messaging().unsubscribeFromTopic([cleanToken], 'students').catch(() => {}),
          admin.messaging().unsubscribeFromTopic([cleanToken], 'teachers').catch(() => {}),
        ]);
      }
      logger.info(`[FCM] Device token unregistered on sign-out for user: ${userId || 'unknown'}`);
    } catch (e) {
      logger.warn(`[FCM Token Unregister Warning]: ${e.message}`);
    }
  }

  /**
   * Send Chat Message Push Notification
   */
  async sendChatMessageNotification({ message, group, senderId }) {
    try {
      if (!message) return;
      const actualSenderId = senderId || message.senderId?._id || message.senderId;
      const senderName = message.senderName || message.senderId?.name || 'New Message';
      const groupId = group?._id || message.groupId;
      const groupTitle = group?.title || group?.name || '';

      let previewText = message.text || '';
      if (message.type === 'VOICE' || message.type === 'AUDIO') {
        const isDeviceAudio = message.metadata?.isVoiceNote === false;
        previewText = isDeviceAudio
          ? (message.text ? `🎵 Audio: ${message.text}` : '🎵 Audio file')
          : '🎤 Voice message';
      }
      else if (message.type === 'VIDEO') {
        previewText = message.text ? `🎥 Video: ${message.text}` : '🎥 Video';
      }
      else if (message.type === 'IMAGE') {
        const attachCount = Array.isArray(message.attachments) && message.attachments.length > 0 ? message.attachments.length : 1;
        const imgLabel = attachCount > 1 ? `📷 ${attachCount} Photos` : '📷 Photo';
        previewText = message.text ? `${imgLabel}: ${message.text}` : imgLabel;
      }
      else if (message.type === 'DOCUMENT') previewText = '📎 Document';
      else if (message.type === 'POLL') previewText = `📊 Poll: ${message.pollData?.question || 'New Poll'}`;

      const title = groupTitle ? `${senderName} (${groupTitle})` : senderName;
      const body = previewText || 'Sent an attachment';

      // Check for targeted User Mentions
      const rawMentions = Array.isArray(message.mentions) ? message.mentions : [];
      const isEveryoneMentioned = rawMentions.some((m) => m.userId === 'all' || m.name?.toLowerCase() === 'everyone');
      const specificMentionedUserIds = rawMentions
        .filter((m) => m && m.userId && m.userId !== 'all' && m.userId !== actualSenderId?.toString())
        .map((m) => m.userId.toString());

      if (isEveryoneMentioned) {
        // High priority broadcast to the entire batch
        const mentionPayload = {
          title: `📣 ${senderName} mentioned everyone in ${groupTitle || 'Batch'}`,
          message: body,
          type: 'CHAT_MESSAGE',
          priority: 'HIGH',
          targetAudience: 'BATCH_GROUPS',
          targetGroupIds: groupId ? [groupId] : [],
          actionUrl: `/chat/${groupId}`,
          _id: message._id,
          groupId: groupId ? groupId.toString() : '',
          groupTitle: groupTitle,
          senderId: actualSenderId ? actualSenderId.toString() : '',
          senderName: senderName,
          excludeUserId: actualSenderId ? actualSenderId.toString() : null,
        };
        await this.dispatchNotification(mentionPayload);
        return;
      }

      // If specific individuals are mentioned, send them dedicated high-priority heads-up notifications
      if (specificMentionedUserIds.length > 0) {
        try {
          const mentionedUsers = await Promise.all([
            Student.find({ _id: { $in: specificMentionedUserIds } }).select('fcmTokens').lean().catch(() => []),
            Teacher.find({ _id: { $in: specificMentionedUserIds } }).select('fcmTokens').lean().catch(() => []),
            User.find({ _id: { $in: specificMentionedUserIds } }).select('fcmTokens').lean().catch(() => []),
          ]);
          let mentionTokens = [];
          mentionedUsers.flat().forEach((u) => {
            (u.fcmTokens || []).forEach((t) => t && mentionTokens.push(t));
          });
          mentionTokens = [...new Set(mentionTokens)].filter((t) => typeof t === 'string' && t.length > 10);

          if (mentionTokens.length > 0 && this._isMessagingReady()) {
            const mentionTag = message._id ? `chat_msg_${message._id.toString()}` : undefined;
            const sentCount = await this._sendMulticastInChunks(mentionTokens, {
              notification: {
                title: `@${senderName} mentioned you in ${groupTitle || 'Batch'}`,
                body: body,
              },
              data: {
                click_action: 'FLUTTER_NOTIFICATION_CLICK',
                notificationId: (message._id || '').toString(),
                messageId: (message._id || '').toString(),
                groupId: groupId ? groupId.toString() : '',
                groupTitle: groupTitle,
                actionUrl: `/chat/${groupId}`,
                senderId: actualSenderId ? actualSenderId.toString() : '',
                senderName: senderName,
                type: 'CHAT_MENTION',
                priority: 'HIGH',
              },
              android: {
                priority: 'high',
                notification: {
                  channelId: 'high_importance_channel',
                  sound: 'default',
                  priority: 'max',
                  clickAction: 'FLUTTER_NOTIFICATION_CLICK',
                  ...(mentionTag ? { tag: mentionTag } : {}),
                },
              },
            });
            logger.info(`[FCM Mention Notification] Sent to ${sentCount} of ${mentionTokens.length} devices.`);
          }
        } catch (mentionPushErr) {
          logger.warn(`[FCM Mention Warning]: ${mentionPushErr.message}`);
        }
      }

      const payload = {
        title,
        message: body,
        type: 'CHAT_MESSAGE',
        priority: 'STANDARD',
        targetAudience: 'BATCH_GROUPS',
        targetGroupIds: groupId ? [groupId] : [],
        actionUrl: `/chat/${groupId}`,
        _id: message._id,
        groupId: groupId ? groupId.toString() : '',
        groupTitle: groupTitle,
        senderId: actualSenderId ? actualSenderId.toString() : '',
        senderName: senderName,
        excludeUserId: actualSenderId ? actualSenderId.toString() : null,
        excludeUserIds: [
          ...(actualSenderId ? [actualSenderId.toString()] : []),
          ...specificMentionedUserIds,
        ],
      };

      await this.dispatchNotification(payload);
    } catch (err) {
      logger.warn(`[FCM Chat Push Warning]: ${err.message}`);
    }
  }

  /**
   * Send Attendance Notification to student
   */
  async sendAttendanceNotification({ studentId, status, batchTitle, classDate }) {
    try {
      if (!studentId) return;
      const title = '📋 Attendance Updated';
      const body = `Your attendance has been marked as ${status} for ${batchTitle || 'your class'}.`;

      const student = (await Student.findById(studentId).select('fcmTokens').lean()) ||
        (await User.findById(studentId).select('fcmTokens').lean());

      const tokens = (student?.fcmTokens || []).filter((t) => typeof t === 'string' && t.length > 10);

      if (tokens.length > 0 && this._isMessagingReady()) {
        const sentCount = await this._sendMulticastInChunks(tokens, {
          notification: { title, body },
          data: {
            screen: 'attendance',
            studentId: studentId.toString(),
            status: status.toString(),
            click_action: 'FLUTTER_NOTIFICATION_CLICK',
          },
          android: {
            priority: 'high',
            notification: {
              channelId: 'announcements_channel',
              sound: 'default',
              clickAction: 'FLUTTER_NOTIFICATION_CLICK',
              tag: `attendance_${studentId.toString()}`,
            },
          },
          apns: {
            headers: {
              'apns-priority': '10',
            },
            payload: {
              aps: {
                alert: { title, body },
                sound: 'default',
                badge: 1,
                contentAvailable: true,
              },
            },
          },
        });
        logger.info(`[FCM Attendance Push] Sent to student ${studentId} (${sentCount} device(s)).`);
      } else {
        logger.info(`[FCM Attendance Simulated] Sent to student ${studentId}: "${title} - ${body}"`);
      }
    } catch (err) {
      logger.warn(`[FCM Attendance Push Warning]: ${err.message}`);
    }
  }

  /**
   * Direct push to single token or user
   */
  async sendSinglePush({ token, userId, title, body, data = {} }) {
    let tokens = [];
    if (token) tokens.push(token);
    if (userId) {
      const u = (await User.findById(userId).select('fcmTokens').lean()) ||
        (await Student.findById(userId).select('fcmTokens').lean()) ||
        (await Teacher.findById(userId).select('fcmTokens').lean());
      if (u && u.fcmTokens) tokens.push(...u.fcmTokens);
    }
    tokens = [...new Set(tokens)].filter((t) => typeof t === 'string' && t.length > 10);

    const messagePayload = {
      notification: { title, body },
      data: { ...data, click_action: 'FLUTTER_NOTIFICATION_CLICK' },
      android: {
        priority: 'high',
        notification: {
          channelId: 'high_importance_channel',
          sound: 'default',
          clickAction: 'FLUTTER_NOTIFICATION_CLICK',
        },
      },
      apns: {
        headers: {
          'apns-priority': '10',
        },
        payload: {
          aps: {
            alert: { title, body },
            sound: 'default',
            badge: 1,
            contentAvailable: true,
          },
        },
      },
    };

    const firebaseStatus = getFirebaseStatus();
    if (tokens.length > 0 && this._isMessagingReady()) {
      const { totalSent: sentCount, mismatchCount } = await this._sendMulticastDetailed(tokens, messagePayload);
      return {
        success: sentCount > 0,
        sentCount,
        mismatchCount,
        totalTokens: tokens.length,
        firebaseStatus,
      };
    } else {
      logger.info(`[FCM Single Push Simulated] "${title}": "${body}"`);
      return {
        success: false,
        simulated: true,
        fcmConfigured: firebaseStatus.fcmConfigured,
        mismatchCount: 0,
        totalTokens: tokens.length,
        firebaseStatus,
      };
    }
  }
}

module.exports = new FcmService();
