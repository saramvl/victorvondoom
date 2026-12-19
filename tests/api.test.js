import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io as connectClient } from 'socket.io-client';

let server;
let io;
let closeDatabase;
let base;
let tempDirectory;

before(async () => {
  tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'doom-watch-test-'));
  process.env.DATA_DIR = tempDirectory;
  process.env.TRIAL_SECRET = 'test-only-trial-secret-with-enough-entropy';
  process.env.NODE_ENV = 'test';

  const serverModule = await import('../server/index.js');
  const databaseModule = await import('../server/db.js');
  server = serverModule.server;
  io = serverModule.io;
  closeDatabase = databaseModule.closeDatabase;
  await databaseModule.createUser('demo', 'Doom123!');
  await databaseModule.createUser('friend', 'Friend123!');

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (io) await new Promise((resolve) => io.close(resolve));
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  closeDatabase?.();
  if (tempDirectory) fs.rmSync(tempDirectory, { recursive: true, force: true });
});

async function request(pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, options);
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* HTML and media responses. */ }
  return { response, data, text };
}

async function login(username, password) {
  const { response, data } = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200, JSON.stringify(data));
  return response.headers.get('set-cookie').split(';')[0];
}

function nextEvent(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 3000);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function connected(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Socket connection timed out')), 3000);
    socket.once('connect', () => { clearTimeout(timer); resolve(); });
    socket.once('connect_error', (error) => { clearTimeout(timer); reject(error); });
  });
}

function joinSocket(socket, roomId) {
  return new Promise((resolve) => socket.emit('room:join', { roomId }, resolve));
}

test(' homepage and health are available', async () => {
  const health = await request('/api/health');
  assert.equal(health.response.status, 200);
  assert.equal(health.data.ok, true);
  const home = await request('/');
  assert.equal(home.response.status, 200);
  assert.match(home.text, /Doom Watch/);
});

test('authentication, protected media, rooms, chat and signalling work', async (t) => {
  const wrongLogin = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'demo', password: 'wrong-password' }),
  });
  assert.equal(wrongLogin.response.status, 401);

  const demoCookie = await login('demo', 'Doom123!');
  const friendCookie = await login('friend', 'Friend123!');
  const me = await request('/api/auth/me', { headers: { cookie: demoCookie } });
  assert.equal(me.data.user.username, 'demo');

  const trial = await request('/api/trial', { method: 'POST' });
  assert.equal(trial.response.status, 200);
  assert.ok(trial.data.expiresAt > Date.now());
  const trailer = await request(`/api/media/trailer?token=${encodeURIComponent(trial.data.token)}`, {
    headers: { range: 'bytes=0-99' },
  });
  assert.equal(trailer.response.status, 206);
  assert.match(trailer.response.headers.get('content-range'), /^bytes 0-99\//);
  const suffix = await request(`/api/media/trailer?token=${encodeURIComponent(trial.data.token)}`, {
    headers: { range: 'bytes=-100' },
  });
  assert.equal(suffix.response.status, 206);
  const invalidTrial = await request('/api/media/trailer?token=invalid');
  assert.equal(invalidTrial.response.status, 401);

  const anonymousMovie = await request('/api/media/movie');
  assert.equal(anonymousMovie.response.status, 401);
  const movie = await request('/api/media/movie', {
    headers: { cookie: demoCookie, range: 'bytes=0-99' },
  });
  assert.equal(movie.response.status, 206);
  const directVideo = await request('/assets/videos/movie.mp4');
  assert.equal(directVideo.response.status, 404);

  const roomResponse = await request('/api/rooms/join', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: demoCookie },
    body: JSON.stringify({ mode: 4 }),
  });
  assert.equal(roomResponse.response.status, 200);
  const room = roomResponse.data;
  assert.equal(room.capacity, 4);
  const invited = await request('/api/rooms/join', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: friendCookie },
    body: JSON.stringify({ mode: 4, code: room.code }),
  });
  assert.equal(invited.data.roomId, room.roomId);

  const a = connectClient(base, {
    extraHeaders: { cookie: demoCookie },
    transports: ['websocket'],
    reconnection: false,
  });
  const b = connectClient(base, {
    extraHeaders: { cookie: friendCookie },
    transports: ['websocket'],
    reconnection: false,
  });
  t.after(() => { a.disconnect(); b.disconnect(); });
  await Promise.all([connected(a), connected(b)]);
  const aState = nextEvent(a, 'room:state');
  const bState = nextEvent(b, 'room:state');
  assert.deepEqual(await joinSocket(a, room.roomId), { ok: true });
  assert.deepEqual(await joinSocket(b, room.roomId), { ok: true });
  await Promise.all([aState, bState]);

  const incomingMessage = nextEvent(b, 'chat:message');
  const chatAck = await new Promise((resolve) => a.emit('chat:send', { body: 'سلام به سالن' }, resolve));
  assert.equal(chatAck.ok, true);
  assert.equal((await incomingMessage).body, 'سلام به سالن');

  const playback = nextEvent(b, 'playback:state');
  a.emit('playback:update', { currentTime: 12, duration: 36, paused: false });
  assert.equal((await playback).currentTime, 12);

  const signal = nextEvent(b, 'voice:signal');
  a.emit('voice:signal', { to: b.id, data: { description: { type: 'offer', sdp: 'test' } } });
  const relayed = await signal;
  assert.equal(relayed.from, a.id);
  assert.equal(relayed.data.description.sdp, 'test');
});
