import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import {
  closeDatabase,
  createSession,
  deleteSession,
  findUserByUsername,
  getSessionUser,
  publicUser,
  verifyPassword,
} from './db.js';
import { joinRoom, registerRoomSocketHandlers, rooms } from './rooms.js';

const rootDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDirectory = path.join(rootDirectory, 'doom-watch');
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const isProduction = process.env.NODE_ENV === 'production';
const trialSecret = process.env.TRIAL_SECRET || crypto.randomBytes(32).toString('hex');
const trialLifetime = 15 * 60 * 1000;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.set('trust proxy', 1);
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

function cookies(req) {
  return Object.fromEntries(
    String(req.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf('=');
        if (index < 0) return [part, ''];
        return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
      }),
  );
}

function requestUser(req) {
  return getSessionUser(cookies(req).dw_session);
}

function requireAuth(req, res, next) {
  const user = requestUser(req);
  if (!user) {
    res.status(401).json({ error: 'برای ورود به سالن ابتدا وارد حساب خود شوید.' });
    return;
  }
  req.user = user;
  next();
}

function setSessionCookie(req, res, token, expiresAt) {
  res.cookie('dw_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true' || req.secure,
    expires: new Date(expiresAt),
    path: '/',
  });
}

function clearSessionCookie(req, res) {
  res.clearCookie('dw_session', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true' || req.secure,
    path: '/',
  });
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'doom-watch' });
});

app.get('/api/config', (req, res) => {
  res.json({
    demoMode: process.env.DEMO_MODE === 'true' && !isProduction,
    turn: process.env.TURN_URL
      ? {
          urls: process.env.TURN_URL,
          username: process.env.TURN_USERNAME || '',
          credential: process.env.TURN_CREDENTIAL || '',
        }
      : null,
  });
});

app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username) || password.length < 6 || password.length > 128) {
    res.status(400).json({ error: 'نام کاربری یا رمز عبور نامعتبر است.' });
    return;
  }

  const user = findUserByUsername(username);
  if (!(await verifyPassword(user, password))) {
    res.status(401).json({ error: 'نام کاربری یا رمز عبور اشتباه است.' });
    return;
  }

  const session = createSession(user.id);
  setSessionCookie(req, res, session.token, session.expiresAt);
  res.json({ user: publicUser(user) });
});

app.get('/api/auth/me', (req, res) => {
  const user = requestUser(req);
  res.json({ user: user ? publicUser(user) : null });
});

app.post('/api/auth/logout', (req, res) => {
  deleteSession(cookies(req).dw_session);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/rooms/join', requireAuth, (req, res) => {
  try {
    const room = joinRoom({
      user: req.user,
      mode: req.body?.mode,
      code: req.body?.code,
    });
    res.json(room);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || 'اتاق ساخته نشد.' });
  }
});

function createTrialToken() {
  const payload = Buffer.from(
    JSON.stringify({ iat: Date.now(), exp: Date.now() + trialLifetime }),
  ).toString('base64url');
  const signature = crypto
    .createHmac('sha256', trialSecret)
    .update(payload)
    .digest('base64url');
  return `${payload}.${signature}`;
}

function validTrialToken(token) {
  if (!token) return false;
  const [payload, signature] = String(token).split('.');
  if (!payload || !signature) return false;
  const expected = crypto
    .createHmac('sha256', trialSecret)
    .update(payload)
    .digest('base64url');
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Number.isFinite(data.exp) && data.exp > Date.now();
  } catch {
    return false;
  }
}

app.post('/api/trial', (req, res) => {
  const token = createTrialToken();
  res.json({
    token,
    expiresAt: Date.now() + trialLifetime,
    url: `/api/media/trailer?token=${encodeURIComponent(token)}`,
  });
});

function sendMedia(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.status(404).json({ error: 'فایل ویدئویی پیدا نشد.' });
    return;
  }

  const headers = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
  };
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) {
      res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
      return;
    }
    let start;
    let end;
    if (!match[1]) {
      const suffixLength = Number(match[2]);
      start = Math.max(0, stat.size - suffixLength);
      end = stat.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    }
    if (start >= stat.size || end < start) {
      res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(filePath).pipe(res);
}

app.get('/api/media/:kind', (req, res) => {
  const kind = req.params.kind;
  if (kind === 'trailer') {
    const token = req.query.token || req.get('x-trial-token');
    if (!validTrialToken(token)) {
      res.status(401).json({ error: 'زمان تست رایگان معتبر نیست یا منقضی شده است.' });
      return;
    }
    sendMedia(req, res, path.resolve(process.env.TRAILER_PATH || path.join(publicDirectory, 'assets/videos/trailer.mp4')));
    return;
  }
  if (kind === 'movie') {
    if (!requestUser(req)) {
      res.status(401).json({ error: 'برای تماشای فیلم وارد حساب خود شوید.' });
      return;
    }
    sendMedia(req, res, path.resolve(process.env.MOVIE_PATH || path.join(publicDirectory, 'assets/videos/movie.mp4')));
    return;
  }
  res.status(404).json({ error: 'نوع ویدئو معتبر نیست.' });
});

// Videos are served only through the authenticated/range-aware API above.
app.use('/assets/videos', (req, res) => {
  res.status(404).json({ error: 'دسترسی مستقیم به ویدئو مجاز نیست.' });
});
app.use(express.static(publicDirectory, { index: false, maxAge: isProduction ? '1h' : 0 }));
app.use('/api', (req, res) => res.status(404).json({ error: 'مسیر API پیدا نشد.' }));
app.use((req, res, next) => {
  if (req.method === 'GET' && req.accepts('html')) {
    res.sendFile(path.join(publicDirectory, 'index.html'));
    return;
  }
  next();
});

io.use((socket, next) => {
  const user = requestUser(socket.request);
  if (!user) {
    next(new Error('Unauthorized'));
    return;
  }
  socket.data.user = user;
  next();
});
registerRoomSocketHandlers(io);

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  server.listen(port, host, () => {
    const address = server.address();
    console.log(`Doom Watch is listening on http://${host}:${address.port}`);
    if (!process.env.TRIAL_SECRET) {
      console.warn('TRIAL_SECRET is not set; trial links will expire when the server restarts.');
    }
  });

  const shutdown = () => {
    io.close();
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export { app, server, io, rooms, createTrialToken, validTrialToken };
