const mongoose = require('mongoose');
const Group = require('../models/Group');
const chatService = require('../services/chat.service');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const logger = require('../utils/logger');

const PERMANENT_ERROR_PATTERNS = [
  'not found',
  'disabled',
  'no longer a member',
  'closed',
  'invalid',
  'permission',
  'only edit your own',
  'local device paths',
  'required',
  'empty',
  'unsupported sync action',
];

const isPermanentSyncError = (err) => {
  const msg = (err?.message || '').toLowerCase();
  return PERMANENT_ERROR_PATTERNS.some((p) => msg.includes(p));
};

const normalizeActionType = (rawType = '') => {
  const t = String(rawType).trim().toUpperCase();
  if (['SEND_MESSAGE', 'MESSAGE', 'TEXT', 'IMAGE', 'VIDEO', 'VOICE', 'AUDIO', 'DOCUMENT', 'FILE', 'POLL', 'LOCATION'].includes(t)) {
    return 'SEND_MESSAGE';
  }
  if (['TOGGLE_REACTION', 'REACTION', 'REACT'].includes(t)) {
    return 'TOGGLE_REACTION';
  }
  if (['VOTE_POLL', 'POLL_VOTE'].includes(t)) {
    return 'VOTE_POLL';
  }
  if (['MARK_READ', 'READ_RECEIPT', 'MESSAGE_READ'].includes(t)) {
    return 'MARK_READ';
  }
  if (['EDIT_MESSAGE', 'EDIT'].includes(t)) {
    return 'EDIT_MESSAGE';
  }
  if (['DELETE_MESSAGE', 'DELETE'].includes(t)) {
    return 'DELETE_MESSAGE';
  }
  return t;
};

/**
 * POST /api/v1/sync
 * Processes offline-queued chat mutations in client order and returns per-item outcomes + optional delta pulls.
 */
const processSyncBatch = async (req, res) => {
  try {
    const userId = req.user?.userId && req.user.userId !== 'dev_admin_id'
      ? req.user.userId
      : (req.user?.isDevAdmin || req.user?.isApiAdmin ? req.body?.userId || req.user.userId : null);

    if (!userId) {
      return errorResponse(res, 'Authentication required for synchronization.', statusCodes.UNAUTHORIZED);
    }

    const { items = [], deltas = {}, clientTimestamp } = req.body || {};

    if (!Array.isArray(items)) {
      return errorResponse(res, '"items" must be an array of queued operations.', statusCodes.BAD_REQUEST);
    }
    if (items.length > 100) {
      return errorResponse(res, 'Maximum 100 sync operations allowed per batch.', statusCodes.BAD_REQUEST);
    }

    const actorContext = {
      userId,
      name: req.user?.name || '',
      avatarUrl: req.user?.avatarUrl || '',
      role: (req.user?.role || 'STUDENT').toUpperCase(),
      allowAdminFallback: Boolean(req.user?.isDevAdmin || req.user?.isApiAdmin),
    };

    const syncedItems = [];
    const failedItems = [];
    const results = [];

    for (let i = 0; i < items.length; i++) {
      const rawItem = items[i] || {};
      const payload = rawItem.payload && typeof rawItem.payload === 'object' ? rawItem.payload : rawItem;
      const opId = rawItem.opId || rawItem.id || `op_${i}`;
      const clientTempId = rawItem.clientTempId || payload.clientTempId || payload.tempId || rawItem.id || null;
      const rawType = rawItem.opType || rawItem.action || rawItem.type || 'SEND_MESSAGE';
      const actionType = normalizeActionType(rawType);
      const groupId = rawItem.groupId || payload.groupId;
      const messageId = rawItem.messageId || payload.messageId;

      try {
        let outcome = null;

        if (actionType === 'SEND_MESSAGE') {
          if (!groupId) {
            throw new Error('groupId is required to send message.');
          }
          const msgBody = {
            ...payload,
            type: payload.type || (['IMAGE', 'VIDEO', 'VOICE', 'AUDIO', 'DOCUMENT', 'FILE', 'POLL', 'LOCATION'].includes(String(rawType).toUpperCase()) ? rawType : 'TEXT'),
            clientTempId: clientTempId ? String(clientTempId) : undefined,
          };
          const created = await chatService.createMessageWithStatus(groupId, msgBody, actorContext);
          outcome = {
            opId,
            clientTempId,
            type: actionType,
            status: 'SYNCED',
            deduplicated: Boolean(created.deduplicated),
            serverId: created.message?._id?.toString() || '',
            message: created.message,
            syncedAt: new Date().toISOString(),
          };
        } else if (actionType === 'TOGGLE_REACTION') {
          if (!messageId || !payload.emoji) {
            throw new Error('messageId and emoji are required for reaction.');
          }
          const updated = await chatService.toggleReaction(messageId, payload.emoji, actorContext);
          outcome = {
            opId,
            clientTempId,
            type: actionType,
            status: 'SYNCED',
            serverId: updated._id?.toString() || messageId,
            message: updated,
            syncedAt: new Date().toISOString(),
          };
        } else if (actionType === 'VOTE_POLL') {
          if (!messageId || payload.optionIndex === undefined) {
            throw new Error('messageId and optionIndex are required to vote on poll.');
          }
          const updated = await chatService.votePoll(messageId, payload.optionIndex, actorContext);
          outcome = {
            opId,
            clientTempId,
            type: actionType,
            status: 'SYNCED',
            serverId: updated._id?.toString() || messageId,
            message: updated,
            syncedAt: new Date().toISOString(),
          };
        } else if (actionType === 'MARK_READ') {
          if (messageId) {
            const readRes = await chatService.markMessageAsRead(messageId, actorContext);
            outcome = {
              opId,
              clientTempId,
              type: actionType,
              status: 'SYNCED',
              serverId: messageId,
              readResult: readRes,
              syncedAt: new Date().toISOString(),
            };
          } else if (groupId) {
            const readRes = await chatService.markGroupMessagesAsRead(groupId, actorContext);
            outcome = {
              opId,
              clientTempId,
              type: actionType,
              status: 'SYNCED',
              serverId: groupId,
              readResult: readRes,
              syncedAt: new Date().toISOString(),
            };
          } else {
            throw new Error('groupId or messageId is required to mark read.');
          }
        } else if (actionType === 'EDIT_MESSAGE') {
          if (!messageId || !payload.text) {
            throw new Error('messageId and text are required to edit message.');
          }
          const updated = await chatService.editMessage(messageId, payload.text, actorContext);
          outcome = {
            opId,
            clientTempId,
            type: actionType,
            status: 'SYNCED',
            serverId: updated._id?.toString() || messageId,
            message: updated,
            syncedAt: new Date().toISOString(),
          };
        } else if (actionType === 'DELETE_MESSAGE') {
          if (!messageId) {
            throw new Error('messageId is required to delete message.');
          }
          const forEveryone = payload.forEveryone !== false;
          const delRes = await chatService.deleteMessage(messageId, actorContext, forEveryone);
          outcome = {
            opId,
            clientTempId,
            type: actionType,
            status: 'SYNCED',
            serverId: messageId,
            deleteResult: delRes,
            syncedAt: new Date().toISOString(),
          };
        } else {
          throw new Error(`Unsupported sync action "${rawType}".`);
        }

        syncedItems.push(outcome);
        results.push(outcome);
      } catch (itemErr) {
        const retryable = !isPermanentSyncError(itemErr);
        const failOutcome = {
          opId,
          clientTempId,
          type: actionType,
          status: 'FAILED',
          retryable,
          error: itemErr.message || 'Sync operation failed.',
        };
        failedItems.push(failOutcome);
        results.push(failOutcome);
        logger.warn(`[Sync Batch Item Failed] op=${opId} type=${actionType} retryable=${retryable}: ${itemErr.message}`);
      }
    }

    // Optional delta updates pull in the same round-trip (bounded parallel batches of 8)
    const deltaUpdates = {};
    if (deltas && typeof deltas === 'object' && !Array.isArray(deltas)) {
      const entries = Object.entries(deltas)
        .filter(([gid, afterCursor]) => gid && mongoose.Types.ObjectId.isValid(gid) && afterCursor)
        .slice(0, 50);

      const BATCH_SIZE = 8;
      for (let i = 0; i < entries.length; i += BATCH_SIZE) {
        const slice = entries.slice(i, i + BATCH_SIZE);
        await Promise.all(
          slice.map(async ([gid, afterCursor]) => {
            try {
              const group = await Group.findById(gid)
                .select('teacherId teacherIds teacherName studentIds members')
                .lean();
              if (!group) return;
              if (!chatService.isUserMemberOfGroup(group, userId, actorContext.role, actorContext.name)) {
                return;
              }
              const deltaRes = await chatService.fetchHistory(gid, {
                after: afterCursor,
                limit: 100,
                userId,
              });
              deltaUpdates[gid] = {
                messages: deltaRes.messages,
                deletedIds: deltaRes.deletedIds || [],
                hasMore: deltaRes.pagination?.hasMore || false,
                serverTimestamp: deltaRes.serverTimestamp,
              };
            } catch (deltaErr) {
              logger.warn(`[Sync Delta Pull Warning] group=${gid}: ${deltaErr.message}`);
            }
          })
        );
      }
    }

    return successResponse(
      res,
      {
        syncedCount: syncedItems.length,
        failedCount: failedItems.length,
        syncedItems,
        failedItems,
        results,
        deltaUpdates,
        serverTimestamp: new Date().toISOString(),
        clientTimestamp: clientTimestamp || null,
      },
      'Synchronization completed.'
    );
  } catch (err) {
    logger.error(`[Sync Controller Error]: ${err.message}`);
    return errorResponse(res, `Failed to process batch sync: ${err.message}`, statusCodes.INTERNAL_SERVER_ERROR);
  }
};

/**
 * GET /api/v1/sync/deltas?groupId=<id>&after=<iso> (or comma-separated groupIds + after)
 */
const pullDeltas = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return errorResponse(res, 'Authentication required.', statusCodes.UNAUTHORIZED);
    }

    const { groupId, after } = req.query;
    if (!groupId || !after) {
      return errorResponse(res, 'groupId and after cursor timestamp are required.', statusCodes.BAD_REQUEST);
    }

    const group = await Group.findById(groupId).select('teacherId teacherIds teacherName studentIds members').lean();
    if (!group) {
      return errorResponse(res, 'Group not found.', statusCodes.NOT_FOUND);
    }
    if (!chatService.isUserMemberOfGroup(group, userId, req.user?.role, req.user?.name)) {
      return errorResponse(res, 'You do not have access to this batch.', statusCodes.FORBIDDEN);
    }

    const deltaRes = await chatService.fetchHistory(groupId, {
      after,
      limit: req.query.limit || 200,
      userId,
    });

    return successResponse(res, {
      groupId,
      messages: deltaRes.messages,
      deletedIds: deltaRes.deletedIds || [],
      hasMore: deltaRes.pagination?.hasMore || false,
      serverTimestamp: deltaRes.serverTimestamp,
    });
  } catch (err) {
    if (err.message && err.message.includes('Invalid "after"')) {
      return errorResponse(res, err.message, statusCodes.BAD_REQUEST);
    }
    next(err);
  }
};

module.exports = {
  processSyncBatch,
  pullDeltas,
};
