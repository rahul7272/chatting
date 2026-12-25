const { Server } = require('socket.io');
const { WebSocketServer, WebSocket } = require('ws');
const jwt = require('jsonwebtoken');
const jwtConfig = require('./jwt');
const env = require('./env');

let io = null;
let wss = null;

const initSocket = (httpServer) => {
  // 1. Socket.IO Server
  io = new Server(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
      credentials: true,
    },
    pingTimeout: 60000,
    pingInterval: 25000,
  });

  // 2. Native WebSocket Server for Flutter / Web clients (Path: /ws)
  wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', (ws, req) => {
    ws.rooms = new Set();
    ws.userId = null;
    ws.userRole = null;

    // Secure token extraction and verification
    try {
      const url = new URL(req.url, 'http://localhost');
      const token = url.searchParams.get('token') || (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
      if (token) {
        try {
          const decoded = jwt.verify(token, jwtConfig.secret);
          ws.userId = decoded.userId;
          ws.userRole = decoded.role;
        } catch (_) {}
      }

      const qGroupId = url.searchParams.get('groupId');
      ws.isAuthenticated = Boolean(ws.userId);
      const remoteAddr = String(req.socket?.remoteAddress || '');
      const isLoopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddr);
      const reqAdminKey = url.searchParams.get('adminKey') || req.headers['x-admin-key'] || '';
      const validAdminKey = Boolean(env.auth.adminApiKey && reqAdminKey === env.auth.adminApiKey);
      ws.isAdminClient =
        ['ADMIN', 'MANAGER'].includes((ws.userRole || '').toUpperCase()) ||
        validAdminKey ||
        (!env.isProduction && isLoopback);

      if (qGroupId && (ws.isAuthenticated || ws.isAdminClient)) {
        ws.rooms.add(qGroupId.toString());
        ws.groupId = qGroupId.toString();
      }
      ws.userName = url.searchParams.get('userName') || url.searchParams.get('name') || null;
    } catch (e) {
      ws.groupId = null;
    }

    console.log(`[WebSocket] Client connected via /ws. Auth=${ws.isAuthenticated}, Active rooms: [${Array.from(ws.rooms).join(', ')}], Total clients: ${wss.clients.size}`);

    ws.on('message', async (messageRaw) => {
      try {
        const payload = JSON.parse(messageRaw.toString());
        const chatService = require('../services/chat.service');
        const socketEvents = require('../constants/socketEvents');

        if (payload.action === 'join' && payload.groupId) {
          if (!ws.userId && !ws.isAdminClient) {
            ws.send(JSON.stringify({ event: 'error', message: 'Authentication required to join batch rooms.' }));
            return;
          }
          const gid = payload.groupId.toString();
          ws.rooms.add(gid);
          ws.groupId = gid;
          if (payload.userName && ws.isAuthenticated) ws.userName = payload.userName;
          console.log(`[WebSocket] Client joined room group:${gid}`);
          ws.send(JSON.stringify({ event: 'joined', groupId: gid }));
        } else if (payload.action === 'leave') {
          if (payload.groupId) {
            ws.rooms.delete(payload.groupId.toString());
            if (ws.groupId === payload.groupId.toString()) {
              ws.groupId = null;
            }
          } else {
            ws.rooms.clear();
            ws.groupId = null;
          }
        } else if (payload.action === 'ping') {
          ws.send(JSON.stringify({ event: 'pong' }));
        } else if (payload.action === 'send_message' && (payload.groupId || ws.groupId)) {
          if (!ws.userId) {
            ws.send(JSON.stringify({ event: 'error', message: 'Authentication required to send messages.' }));
            return;
          }
          const targetGid = payload.groupId || ws.groupId;
          const senderContext = {
            userId: ws.userId,
            name: ws.userName || payload.senderName || payload.name,
            avatarUrl: payload.avatarUrl || payload.senderAvatar,
            role: ws.userRole || 'STUDENT',
          };
          chatService.createMessage(targetGid, payload, senderContext).catch((err) => {
            console.warn('[WS send_message error]:', err.message);
          });
        } else if (payload.action === 'typing_start' && (payload.groupId || ws.groupId)) {
          if (!ws.userId) return;
          const targetGid = payload.groupId || ws.groupId;
          broadcast(
            socketEvents.USER_TYPING,
            {
              userId: ws.userId,
              userName: payload.userName || payload.name || ws.userName || 'Member',
              groupId: targetGid,
            },
            targetGid
          );
        } else if (payload.action === 'typing_stop' && (payload.groupId || ws.groupId)) {
          if (!ws.userId) return;
          const targetGid = payload.groupId || ws.groupId;
          broadcast(
            socketEvents.USER_STOP_TYPING,
            {
              userId: ws.userId,
              groupId: targetGid,
            },
            targetGid
          );
        } else if (payload.action === 'message_read' && payload.messageId) {
          if (!ws.userId) return;
          chatService.markMessageAsRead(payload.messageId, {
            userId: ws.userId,
            name: payload.name || ws.userName || 'Member',
            avatarUrl: payload.avatarUrl || '',
            role: (ws.userRole || 'STUDENT').toUpperCase(),
          }).catch((err) => {
            console.warn('[WS message_read error]:', err.message);
          });
        } else if (payload.action === 'reaction' && payload.messageId && payload.emoji) {
          if (!ws.userId) return;
          chatService.toggleReaction(payload.messageId, payload.emoji, {
            userId: ws.userId,
            name: payload.name || ws.userName || 'Member',
            role: ws.userRole || 'STUDENT',
          }).catch((err) => {
            console.warn('[WS reaction error]:', err.message);
          });
        } else if (payload.action === 'vote_poll' && payload.messageId && payload.optionIndex !== undefined) {
          if (!ws.userId) return;
          chatService.votePoll(payload.messageId, payload.optionIndex, {
            userId: ws.userId,
            name: payload.name || ws.userName || 'Member',
            avatarUrl: payload.avatarUrl || '',
            role: ws.userRole || 'STUDENT',
          }).catch((err) => {
            console.warn('[WS vote_poll error]:', err.message);
          });
        } else if (payload.action === 'pin_message' && payload.messageId) {
          if (!ws.userId) return;
          chatService.togglePin(payload.messageId, {
            userId: ws.userId,
            name: payload.name || ws.userName || 'Member',
            role: ws.userRole || 'STUDENT',
          }).catch((err) => {
            console.warn('[WS pin_message error]:', err.message);
          });
        }
      } catch (err) {
        // Ignore unparseable frames
      }
    });

    ws.on('close', () => {
      console.log(`[WebSocket] Client disconnected from /ws. Remaining: ${wss.clients.size}`);
    });

    ws.on('error', (err) => {
      console.warn('[WebSocket] Client error:', err.message);
    });

    // Send initial connection acknowledgement
    ws.send(JSON.stringify({
      event: 'connected',
      message: 'Real-time WebSocket connection established.',
      timestamp: new Date().toISOString(),
    }));
  });

  return io;
};

const getIO = () => {
  return io;
};

const getWSS = () => {
  return wss;
};

/**
 * Universal broadcast function delivering events to Socket.IO and Native WebSocket clients
 */
const broadcast = (event, data, targetGroupId = null) => {
  const jsonString = JSON.stringify({
    event,
    data,
    groupId: targetGroupId,
    timestamp: new Date().toISOString(),
  });

  // A. Broadcast via Socket.IO
  if (io) {
    try {
      if (targetGroupId) {
        io.to(`group:${targetGroupId}`).emit(event, data);
      } else {
        io.emit(event, { data, groupId: null });
      }
    } catch (e) {
      console.warn('[Socket.IO Broadcast Error]:', e.message);
    }
  }

  // B. Broadcast via Native WebSocket Server (/ws)
  if (wss && wss.clients) {
    const targetStr = targetGroupId ? targetGroupId.toString() : null;

    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        const hasRooms = client.rooms && client.rooms.size > 0;
        const inTargetRoom = targetStr && (client.isAuthenticated || client.isAdminClient) && client.rooms && client.rooms.has(targetStr);
        const matchesGroupId = targetStr && (client.isAuthenticated || client.isAdminClient) && client.groupId === targetStr;
        const isGlobalListener = client.isAdminClient && !hasRooms && !client.groupId;

        // Deliver if:
        // 1. targetGroupId is null (global academy event)
        // 2. client is listening globally (admin panel console)
        // 3. client has joined this specific target room
        if (!targetStr || isGlobalListener || inTargetRoom || matchesGroupId) {
          try {
            client.send(jsonString);
          } catch (e) {
            console.warn('[WS Send Error]:', e.message);
          }
        }
      }
    });
  }
};

/**
 * Deliver event strictly to specific userIds (matching ws.userId)
 */
const broadcastToUsers = (event, data, userIds = []) => {
  const idSet = new Set((userIds || []).map((id) => id.toString()));
  if (idSet.size === 0) return;

  const jsonString = JSON.stringify({
    event,
    data,
    targetUserIds: Array.from(idSet),
    timestamp: new Date().toISOString(),
  });

  if (wss && wss.clients) {
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN && client.userId && idSet.has(client.userId.toString())) {
        try {
          client.send(jsonString);
        } catch (e) {
          console.warn('[WS Targeted Send Error]:', e.message);
        }
      }
    });
  }
};

module.exports = { initSocket, getIO, getWSS, broadcast, broadcastToUsers };
