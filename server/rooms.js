import crypto from 'node:crypto';
import { getMessages, saveMessage } from './db.js';

const rooms = new Map();
const userRooms = new Map();
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const normalizeMode = (mode) => {
  const value = Number(mode);
  return [1, 2, 4].includes(value) ? value : null;
};

const normalizeCode = (code) =>
  String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

const userRoomKey = (userId, mode) => `${userId}:${mode}`;

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () =>
      CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)],
    ).join('');
  } while (rooms.has(code));
  return code;
}

function makeRoom(mode, user, code = null) {
  const id = code || `solo:${user.id}`;
  const room = {
    id,
    code,
    mode,
    capacity: mode,
    access: new Set([user.id]),
    members: new Map(),
    hostUserId: null,
    playback: {
      currentTime: 0,
      duration: 0,
      paused: true,
      updatedAt: Date.now(),
    },
  };
  rooms.set(id, room);
  userRooms.set(userRoomKey(user.id, mode), id);
  return room;
}

function roomResult(room) {
  return {
    roomId: room.id,
    code: room.code,
    mode: room.mode,
    capacity: room.capacity,
  };
}

export function joinRoom({ user, mode: requestedMode, code: requestedCode }) {
  const mode = normalizeMode(requestedMode);
  if (!mode) {
    const error = new Error('حالت تماشا معتبر نیست.');
    error.status = 400;
    throw error;
  }

  const code = normalizeCode(requestedCode);
  if (code) {
    const room = rooms.get(code);
    if (!room) {
      const error = new Error('اتاق پیدا نشد. لینک دعوت را بررسی کنید.');
      error.status = 404;
      throw error;
    }
    if (room.mode !== mode) {
      const error = new Error('حالت اتاق با لینک دعوت هماهنگ نیست.');
      error.status = 409;
      throw error;
    }
    if (!room.access.has(user.id)) {
      if (room.access.size >= room.capacity) {
        const error = new Error('ظرفیت این اتاق تکمیل است.');
        error.status = 409;
        throw error;
      }
      room.access.add(user.id);
    }
    userRooms.set(userRoomKey(user.id, mode), room.id);
    return roomResult(room);
  }

  if (mode === 1) {
    const id = `solo:${user.id}`;
    let room = rooms.get(id);
    if (!room) room = makeRoom(1, user);
    room.access.add(user.id);
    userRooms.set(userRoomKey(user.id, 1), id);
    return roomResult(room);
  }

  const key = userRoomKey(user.id, mode);
  let room = rooms.get(userRooms.get(key));
  if (!room || !room.access.has(user.id)) {
    room = makeRoom(mode, user, makeCode());
  }
  return roomResult(room);
}

function playbackSnapshot(room) {
  const playback = room.playback;
  const elapsed = playback.paused
    ? 0
    : Math.max(0, (Date.now() - playback.updatedAt) / 1000);
  const currentTime = playback.duration
    ? Math.min(playback.duration, playback.currentTime + elapsed)
    : playback.currentTime + elapsed;
  return { ...playback, currentTime };
}

function membersSnapshot(room) {
  return [...room.members.values()].map((member) => ({
    socketId: member.socketId,
    userId: member.userId,
    username: member.username,
    isHost: member.userId === room.hostUserId,
  }));
}

function stateSnapshot(room, userId) {
  return {
    ...roomResult(room),
    members: membersSnapshot(room),
    hostUserId: room.hostUserId,
    isHost: room.hostUserId === userId,
    playback: playbackSnapshot(room),
    messages: getMessages(room.id),
  };
}

function reply(callback, value) {
  if (typeof callback === 'function') callback(value);
}

function leaveCurrentRoom(io, socket) {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  socket.data.roomId = null;
  socket.leave(roomId);
  if (!room) return;

  const member = room.members.get(socket.id);
  room.members.delete(socket.id);

  const stillConnected = [...room.members.values()].some(
    (item) => item.userId === socket.data.user.id,
  );
  if (!stillConnected) room.access.delete(socket.data.user.id);

  if (room.hostUserId === socket.data.user.id) {
    const nextHost = [...room.members.values()][0];
    room.hostUserId = nextHost ? nextHost.userId : null;
  }

  if (room.members.size === 0 && room.mode === 1) {
    rooms.delete(room.id);
    userRooms.delete(userRoomKey(socket.data.user.id, 1));
    return;
  }

  io.to(room.id).emit('room:members', {
    members: membersSnapshot(room),
    hostUserId: room.hostUserId,
  });
}

export function registerRoomSocketHandlers(io) {
  io.on('connection', (socket) => {
    socket.on('room:join', (payload = {}, callback) => {
      const room = rooms.get(payload.roomId);
      const user = socket.data.user;
      if (!room || !room.access.has(user.id)) {
        reply(callback, { ok: false, error: 'دسترسی به این اتاق وجود ندارد.' });
        return;
      }

      if (socket.data.roomId && socket.data.roomId !== room.id) {
        leaveCurrentRoom(io, socket);
      }

      const existing = [...room.members.values()].find(
        (member) => member.userId === user.id && member.socketId !== socket.id,
      );
      if (existing) {
        room.members.delete(existing.socketId);
        const oldSocket = io.sockets.sockets.get(existing.socketId);
        if (oldSocket) {
          oldSocket.data.roomId = null;
          oldSocket.leave(room.id);
          oldSocket.emit('room:replaced');
        }
      }

      if (room.members.size >= room.capacity) {
        reply(callback, { ok: false, error: 'ظرفیت این اتاق تکمیل است.' });
        return;
      }

      room.members.set(socket.id, {
        socketId: socket.id,
        userId: user.id,
        username: user.username,
        joinedAt: Date.now(),
      });
      if (!room.hostUserId || ![...room.members.values()].some(
        (member) => member.userId === room.hostUserId,
      )) {
        room.hostUserId = user.id;
      }

      socket.data.roomId = room.id;
      socket.join(room.id);
      socket.emit('room:state', stateSnapshot(room, user.id));
      io.to(room.id).emit('room:members', {
        members: membersSnapshot(room),
        hostUserId: room.hostUserId,
      });
      reply(callback, { ok: true });
    });

    socket.on('room:leave', (callback) => {
      leaveCurrentRoom(io, socket);
      reply(callback, { ok: true });
    });

    socket.on('chat:send', (payload = {}, callback) => {
      const room = rooms.get(socket.data.roomId);
      if (!room || room.mode === 1 || !room.members.has(socket.id)) {
        reply(callback, { ok: false, error: 'چت در این حالت فعال نیست.' });
        return;
      }
      const body = String(payload.body || '').trim().slice(0, 500);
      if (!body) {
        reply(callback, { ok: false, error: 'پیام خالی است.' });
        return;
      }
      const message = saveMessage(room.id, socket.data.user.username, body);
      io.to(room.id).emit('chat:message', message);
      reply(callback, { ok: true, message });
    });

    socket.on('playback:update', (payload = {}, callback) => {
      const room = rooms.get(socket.data.roomId);
      if (!room || room.hostUserId !== socket.data.user.id) {
        reply(callback, { ok: false, error: 'فقط میزبان می‌تواند پخش را هماهنگ کند.' });
        return;
      }
      const currentTime = Math.max(0, Number(payload.currentTime) || 0);
      const duration = Math.max(0, Number(payload.duration) || 0);
      room.playback = {
        currentTime,
        duration,
        paused: Boolean(payload.paused),
        updatedAt: Date.now(),
      };
      socket.to(room.id).emit('playback:state', room.playback);
      reply(callback, { ok: true });
    });

    socket.on('voice:signal', (payload = {}) => {
      const room = rooms.get(socket.data.roomId);
      if (!room || room.mode !== 4 || !room.members.has(socket.id)) return;
      const target = room.members.get(payload.to);
      if (!target || !payload.data || typeof payload.data !== 'object') return;
      io.to(payload.to).emit('voice:signal', {
        from: socket.id,
        data: payload.data,
      });
    });

    socket.on('disconnect', () => leaveCurrentRoom(io, socket));
  });
}

export { rooms };
