import { VoiceRoom } from './voice.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const screen = $('screen');
const trialLimit = 15 * 60;
const frames = [
  '/assets/images/hero.jpg',
  '/assets/images/cinema.jpg',
  '/assets/images/comic.jpg',
  '/assets/images/mask.jpg',
];
const modeNames = { 1: 'تک‌نفره', 2: 'دونفره', 4: 'چهارنفره' };

function storageGet(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* Storage can be disabled. */ }
}

const query = new URLSearchParams(location.search);
const requestedMode = Number(query.get('mode'));
const savedMode = Number(storageGet('doom-mode', '1'));
const state = {
  user: null,
  selectedMode: [1, 2, 4].includes(requestedMode)
    ? requestedMode
    : [1, 2, 4].includes(savedMode) ? savedMode : 1,
  isTrial: false,
  trial: null,
  trialExpiresAt: 0,
  trialNotified: false,
  trialTimer: null,
  room: null,
  socket: null,
  isHost: false,
  chatOpen: false,
  voice: null,
  micStream: null,
  config: { demoMode: false, turn: null },
  pendingRoomCode: query.get('room') || null,
  frameIndex: 0,
  subtitleSize: 100,
  subtitleLanguage: 'fa',
  toastTimer: null,
  adTimer: null,
  watchedSeconds: 0,
  nextAdAt: query.has('adTest') ? 5 : 1800,
  lastTick: 0,
  applyingRemote: false,
  pendingPlayback: null,
};

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  let data = {};
  try { data = await response.json(); } catch { /* Empty responses are valid for logout. */ }
  if (!response.ok) {
    const error = new Error(data.error || 'ارتباط با سرور برقرار نشد.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function icons() {
  window.lucide?.createIcons();
}

function setIcon(id, icon) {
  const element = $(id);
  if (!element) return;
  const current = element.querySelector('i[data-lucide], svg');
  if (current) current.outerHTML = `<i data-lucide="${icon}"></i>`;
  else element.insertAdjacentHTML('afterbegin', `<i data-lucide="${icon}"></i>`);
  icons();
}

function notify(text) {
  const toast = $('toast');
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute(
    'content', theme === 'dark' ? '#0b0e0c' : '#f2f1e8',
  );
  storageSet('doom-theme', theme);
  setIcon('themeButton', theme === 'dark' ? 'sun' : 'moon');
}

function updateAuthUI() {
  const label = $('authButton').querySelector('span');
  if (label) label.textContent = state.user ? state.user.username : 'ورود';
  $('authButton').dataset.page = state.user ? 'watch' : 'login';
  $('logoutButton').hidden = !state.user;
}

function showPage(page) {
  if (page === 'watch' && !state.user && !state.isTrial) page = 'login';
  if (page !== 'watch' && state.room) leaveRoom();
  for (const name of ['home', 'login', 'watch']) {
    $(`${name}Page`).hidden = name !== page;
  }
  document.querySelectorAll('nav a').forEach((link) => {
    link.classList.toggle('active', link.dataset.page === page && !link.dataset.scroll);
  });
  if (page !== 'watch') {
    video.pause();
    stopMicrophone();
    clearAdvertisement();
    clearTimeout(state.trialTimer);
    state.trialTimer = null;
    state.isTrial = false;
    state.trial = null;
    state.trialExpiresAt = 0;
  }
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function nextFrame() {
  state.frameIndex = (state.frameIndex + 1) % frames.length;
  $('heroArt').src = frames[state.frameIndex];
  $('frameButton').textContent = `FRAME 0${state.frameIndex + 1} / 04`;
}

function formatTime(seconds) {
  seconds = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remaining = seconds % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours ? `${pad(hours)}:${pad(minutes)}:${pad(remaining)}` : `${pad(minutes)}:${pad(remaining)}`;
}

function duration() {
  if (!Number.isFinite(video.duration)) return 0;
  return state.isTrial ? Math.min(video.duration, trialLimit) : video.duration;
}

function resetPlayer() {
  video.pause();
  clearTimeout(state.adTimer);
  clearTimeout(state.trialTimer);
  state.adTimer = null;
  state.trialTimer = null;
  state.watchedSeconds = 0;
  state.lastTick = 0;
  state.nextAdAt = query.has('adTest') ? 5 : 1800;
  state.trialNotified = false;
  state.pendingPlayback = null;
  screen.classList.remove('open');
  $('startFilm').hidden = false;
  $('playerError').hidden = true;
  $('ad').hidden = true;
  $('progress').value = 0;
  $('progress').max = 100;
  $('timeDisplay').textContent = '00:00 / 00:00';
  $('quality').textContent = 'HD';
  setIcon('playToggle', 'play');
}

function configureWatchUI() {
  const mode = state.selectedMode;
  const chatAllowed = !state.isTrial && mode > 1 && Boolean(state.room);
  $('watchMode').textContent = state.isTrial
    ? 'تست رایگان ۱۵ دقیقه‌ای'
    : `سالن ${modeNames[mode]}`;
  $('watchSubtitle').textContent = state.isTrial
    ? 'برای بررسی کیفیت تصویر و صدا'
    : mode === 1
      ? 'تماشای خصوصی؛ چت در این حالت غیرفعال است'
      : mode === 2
        ? 'دو نفر در این سالن؛ چت متنی فعال است'
        : 'چهار نفر در این سالن؛ چت و صدا فعال است';
  $('watchStatus').textContent = state.isTrial ? 'پیش‌نمایش رایگان' : 'اتصال به سالن';
  $('inviteButton').hidden = state.isTrial || mode === 1 || !state.room?.code;
  $('microphone').hidden = state.isTrial || mode !== 4;
  $('settingsDescription').textContent = state.isTrial
    ? 'تماشای رایگان برای بررسی کیفیت'
    : mode === 4
      ? 'چت متنی و صدای گروهی فعال است'
      : 'تنظیمات اختصاصی پخش فیلم';
  state.chatOpen = chatAllowed;
  setChat(chatAllowed);
}

async function openWatch(trial) {
  if (!trial && !state.user) {
    showPage('login');
    notify('برای ورود به سالن ابتدا وارد حساب خود شوید.');
    return;
  }
  if (state.room) leaveRoom();
  state.isTrial = trial;
  state.trial = null;
  resetPlayer();

  if (!trial) {
    await joinAndWatch(state.pendingRoomCode);
    return;
  }

  try {
    const trialData = await api('/api/trial', { method: 'POST' });
    state.trial = trialData;
    state.trialExpiresAt = trialData.expiresAt;
    video.src = trialData.url;
    configureWatchUI();
    showPage('watch');
    video.load();
    state.trialTimer = setTimeout(() => {
      if (!state.isTrial) return;
      video.pause();
      notify('زمان تست رایگان به پایان رسید. برای خرید به تلگرام مراجعه کنید.');
    }, Math.max(0, trialData.expiresAt - Date.now()));
  } catch (error) {
    state.isTrial = false;
    state.trialExpiresAt = 0;
    notify(error.message);
  }
}

async function joinAndWatch(code = null) {
  if (!state.user) {
    showPage('login');
    return;
  }
  if (state.room) leaveRoom();
  state.isTrial = false;
  state.trial = null;
  resetPlayer();
  try {
    const room = await api('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ mode: state.selectedMode, code }),
    });
    state.room = room;
    state.selectedMode = room.mode;
    storageSet('doom-mode', String(room.mode));
    state.pendingRoomCode = null;
    video.src = '/api/media/movie';
    configureWatchUI();
    setupSocket(room);
    showPage('watch');
    video.load();
  } catch (error) {
    notify(error.message);
    if (error.status === 401) {
      state.user = null;
      updateAuthUI();
      showPage('login');
    }
  }
}

function setupSocket(room) {
  if (typeof io === 'undefined') {
    notify('اتصال بلادرنگ در دسترس نیست؛ صفحه را دوباره بارگذاری کنید.');
    return;
  }
  const socket = io({ withCredentials: true });
  state.socket = socket;

  socket.on('connect', () => {
    socket.emit('room:join', { roomId: room.roomId }, (response) => {
      if (!response?.ok) notify(response?.error || 'ورود به اتاق ممکن نشد.');
      else $('watchStatus').textContent = 'هم‌زمان با دوستان';
    });
  });

  socket.on('room:state', (data) => {
    state.room = { ...state.room, ...data };
    state.isHost = data.isHost;
    renderMessages(data.messages || []);
    renderMembers(data.members || []);
    applyPlayback(data.playback);
    configureWatchUI();
    if (data.isHost && !video.paused) emitPlayback();
    if (state.selectedMode === 4) ensureVoice();
  });

  socket.on('room:members', (data) => {
    if (!state.room) return;
    state.room.members = data.members || [];
    state.room.hostUserId = data.hostUserId;
    renderMembers(data.members || []);
  });

  socket.on('chat:message', (message) => appendMessage(message));
  socket.on('playback:state', applyPlayback);
  socket.on('room:replaced', () => notify('اتاق در تب دیگری باز شد.'));
  socket.on('connect_error', (error) => {
    if (error.message === 'Unauthorized') {
      notify('نشست شما منقضی شده است؛ دوباره وارد شوید.');
    } else {
      notify('اتصال بلادرنگ برقرار نشد؛ تلاش برای اتصال مجدد.');
    }
  });
  socket.on('disconnect', () => {
    if (state.room) $('watchStatus').textContent = 'در حال اتصال مجدد';
  });
}

function leaveRoom() {
  if (state.socket) {
    try { state.socket.emit('room:leave'); } catch { /* Socket may already be closed. */ }
    state.socket.disconnect();
    state.socket = null;
  }
  state.voice?.destroy();
  state.voice = null;
  state.micStream = null;
  state.room = null;
  state.isHost = false;
  state.chatOpen = false;
  $('messages').replaceChildren();
  $('chatPanel').hidden = true;
  $('watchLayout').classList.add('no-chat');
  $('showChat').hidden = true;
  $('microphone').hidden = true;
  $('inviteButton').hidden = true;
  setIcon('microphone', 'mic-off');
}

function setChat(open) {
  const allowed = !state.isTrial && state.selectedMode > 1 && Boolean(state.room);
  if (!allowed) open = false;
  state.chatOpen = open;
  $('chatPanel').hidden = !open;
  $('watchLayout').classList.toggle('no-chat', !open);
  $('showChat').hidden = open || !allowed;
  if (open) $('messages').scrollTop = $('messages').scrollHeight;
}

function renderMembers(members) {
  if (!state.room) return;
  state.room.members = members;
  $('chatPresence').textContent = `${members.length} نفر در سالن`;
  const me = members.find((member) => member.userId === state.user?.id);
  state.isHost = Boolean(me?.isHost);
  state.voice?.updateMembers(members);
}

function appendMessage(message, system = false) {
  const wrapper = document.createElement('div');
  wrapper.className = `message${system ? ' system' : ''}`;
  if (!system) {
    const username = document.createElement('strong');
    username.className = 'accent';
    username.textContent = message.username;
    wrapper.append(username);
  }
  const content = document.createElement('p');
  content.textContent = message.body;
  wrapper.append(content);
  $('messages').append(wrapper);
  $('messages').scrollTop = $('messages').scrollHeight;
}

function renderMessages(messages) {
  $('messages').replaceChildren();
  if (!messages.length) {
    appendMessage({ body: 'به سالن Doom Watch خوش آمدید.' }, true);
    return;
  }
  messages.forEach((message) => appendMessage(message));
}

function applyPlayback(playback) {
  if (!playback || state.isTrial || state.isHost) return;
  if (video.readyState === 0) {
    state.pendingPlayback = playback;
    return;
  }
  state.applyingRemote = true;
  const target = Math.max(0, Number(playback.currentTime) || 0);
  try {
    if (Math.abs(video.currentTime - target) > 1.5) {
      video.currentTime = Math.min(target, Number.isFinite(video.duration) ? video.duration : target);
    }
    if (playback.paused) video.pause();
    else video.play().catch(() => { /* A later user gesture can resume playback. */ });
  } catch { /* Metadata may not be ready yet. */ }
  setTimeout(() => { state.applyingRemote = false; }, 700);
}

function emitPlayback() {
  if (!state.socket || !state.room || state.isTrial || !state.isHost || state.applyingRemote) return;
  state.socket.emit('playback:update', {
    currentTime: video.currentTime || 0,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
    paused: video.paused,
  });
}

async function togglePlay() {
  if (state.isTrial && (video.currentTime >= trialLimit || Date.now() >= state.trialExpiresAt)) {
    notify('زمان تست رایگان به پایان رسیده است.');
    return;
  }
  if (!video.paused) {
    video.pause();
    return;
  }
  if (duration() && video.currentTime >= duration()) video.currentTime = 0;
  try {
    await video.play();
  } catch {
    notify('ویدیو در دسترس نیست. فایل و مسیر آن را بررسی کنید.');
  }
}

function clearAdvertisement() {
  clearTimeout(state.adTimer);
  state.adTimer = null;
  $('ad').hidden = true;
}

function showAdvertisement() {
  const ad = $('ad');
  ad.hidden = false;
  ad.style.animation = 'none';
  void ad.offsetWidth;
  ad.style.animation = '';
  clearTimeout(state.adTimer);
  state.adTimer = setTimeout(() => { ad.hidden = true; }, 6500);
}

function changeSubtitle(value) {
  const track = $('faTrack').track;
  if (track) track.mode = value === 'fa' ? 'showing' : 'disabled';
  state.subtitleLanguage = value;
  $('subtitleLanguage').value = value;
}

function resizeSubtitle(step) {
  state.subtitleSize = Math.max(60, Math.min(180, state.subtitleSize + step));
  video.style.setProperty('--subtitle-size', `${state.subtitleSize}%`);
  $('subtitleSize').textContent = `${state.subtitleSize}%`;
}

function stopMicrophone() {
  state.voice?.disable();
  state.micStream = null;
  setIcon('microphone', 'mic-off');
}

function ensureVoice() {
  if (state.isTrial || state.selectedMode !== 4 || !state.socket) return null;
  if (!state.voice) state.voice = new VoiceRoom(state.socket, { onStatus: notify });
  state.voice.setTurnConfig(state.config.turn);
  if (state.room?.members) state.voice.updateMembers(state.room.members);
  return state.voice;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    notify('لینک دعوت کپی شد.');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    if (copied) notify('لینک دعوت کپی شد.');
    else window.prompt('لینک دعوت', text);
  }
}

function inviteFriends() {
  if (!state.room?.code) return;
  const url = new URL(location.href);
  url.search = '';
  url.searchParams.set('room', state.room.code);
  url.searchParams.set('mode', String(state.selectedMode));
  copyText(url.toString());
}

function bindEvents() {
  document.querySelectorAll('[data-page]').forEach((element) => {
    element.addEventListener('click', (event) => {
      event.preventDefault();
      const page = element.dataset.page;
      if (page === 'watch') {
        if (state.user) joinAndWatch(state.pendingRoomCode);
        else showPage('login');
        return;
      }
      showPage(page);
      if (element.dataset.scroll) {
        setTimeout(() => $(element.dataset.scroll)?.scrollIntoView({ behavior: 'smooth' }), 50);
      }
    });
  });

  $('themeButton').onclick = () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  };
  $('showPassword').onclick = () => {
    const input = $('password');
    input.type = input.type === 'password' ? 'text' : 'password';
    setIcon('showPassword', input.type === 'password' ? 'eye' : 'eye-off');
  };
  $('frameButton').onclick = nextFrame;
  $('heroTrailer').onclick = () => openWatch(true);
  $('previewTrailer').onclick = () => openWatch(true);
  $('trailerPlay').onclick = () => openWatch(true);
  $('enterRoom').onclick = () => {
    if (state.user) joinAndWatch(state.pendingRoomCode);
    else {
      showPage('login');
      notify('برای ورود به سالن، نام کاربری و رمز تلگرام را وارد کنید.');
    }
  };
  $('backHome').onclick = () => showPage('home');
  $('inviteButton').onclick = inviteFriends;
  $('showChat').onclick = () => setChat(true);
  $('closeChat').onclick = () => setChat(false);
  $('startFilm').onclick = togglePlay;
  $('playToggle').onclick = togglePlay;
  $('muteToggle').onclick = () => {
    video.muted = !video.muted;
    setIcon('muteToggle', video.muted ? 'volume-x' : 'volume-2');
  };
  $('fullscreen').onclick = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if ($('player').requestFullscreen) await $('player').requestFullscreen();
      else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      else notify('مرورگر از تمام‌صفحه پشتیبانی نمی‌کند.');
    } catch { notify('امکان ورود به حالت تمام‌صفحه وجود ندارد.'); }
  };
  $('subtitleLanguage').onchange = (event) => changeSubtitle(event.target.value);
  $('subtitleToggle').onclick = () => changeSubtitle(state.subtitleLanguage === 'fa' ? 'off' : 'fa');
  document.querySelectorAll('[data-subtitle-step]').forEach((button) => {
    button.onclick = () => resizeSubtitle(Number(button.dataset.subtitleStep));
  });
  document.querySelectorAll('.mode').forEach((button) => {
    button.onclick = () => {
      document.querySelectorAll('.mode').forEach((item) => {
        item.classList.remove('selected');
        item.setAttribute('aria-pressed', 'false');
      });
      button.classList.add('selected');
      button.setAttribute('aria-pressed', 'true');
      state.selectedMode = Number(button.dataset.mode);
      storageSet('doom-mode', String(state.selectedMode));
    };
  });
  document.querySelectorAll('.coming-card').forEach((card) => {
    card.addEventListener('click', () => notify(card.dataset.coming));
  });

  $('loginForm').onsubmit = async (event) => {
    event.preventDefault();
    const button = $('loginSubmit');
    const errorBox = $('loginError');
    errorBox.hidden = true;
    button.disabled = true;
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: $('username').value, password: $('password').value }),
      });
      state.user = data.user;
      updateAuthUI();
      $('password').value = '';
      const code = state.pendingRoomCode;
      state.pendingRoomCode = null;
      await joinAndWatch(code);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
    } finally {
      button.disabled = false;
    }
  };

  $('logoutButton').onclick = async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* Clear local state anyway. */ }
    state.user = null;
    leaveRoom();
    updateAuthUI();
    showPage('home');
    notify('از حساب خارج شدید.');
  };

  $('chatForm').onsubmit = (event) => {
    event.preventDefault();
    if (state.isTrial || state.selectedMode === 1 || !state.socket) return;
    const input = $('chatInput');
    const body = input.value.trim();
    if (!body) return;
    state.socket.emit('chat:send', { body }, (response) => {
      if (!response?.ok) {
        notify(response?.error || 'پیام ارسال نشد.');
        return;
      }
      input.value = '';
    });
  };

  $('microphone').onclick = async () => {
    if (state.isTrial || state.selectedMode !== 4) return;
    if (state.micStream) {
      stopMicrophone();
      notify('میکروفون خاموش شد.');
      return;
    }
    try {
      const voice = ensureVoice();
      if (!voice) throw new Error('ابتدا به اتاق چهارنفره متصل شوید.');
      state.micStream = await voice.enable();
      setIcon('microphone', 'mic');
      notify('میکروفون فعال شد؛ صدا مستقیم بین اعضای سالن رد و بدل می‌شود.');
    } catch (error) {
      notify(error.message || 'دسترسی به میکروفون ممکن نیست. مجوز مرورگر و HTTPS را بررسی کنید.');
    }
  };

  $('progress').oninput = (event) => {
    if (!duration()) return;
    video.currentTime = Math.min(Number(event.target.value), duration());
    state.lastTick = performance.now();
    emitPlayback();
  };

  video.addEventListener('playing', () => {
    screen.classList.add('open');
    $('startFilm').hidden = true;
    $('playerError').hidden = true;
    setIcon('playToggle', 'pause');
    state.lastTick = performance.now();
    emitPlayback();
  });
  video.addEventListener('pause', () => {
    setIcon('playToggle', 'play');
    state.lastTick = 0;
    emitPlayback();
  });
  video.addEventListener('waiting', () => { state.lastTick = 0; });
  video.addEventListener('ended', () => {
    screen.classList.remove('open');
    $('startFilm').hidden = false;
    setIcon('playToggle', 'play');
    emitPlayback();
  });
  video.addEventListener('loadedmetadata', () => {
    $('quality').textContent = video.videoHeight ? `${video.videoHeight}p` : 'HD';
    $('quality').title = `${video.videoWidth} × ${video.videoHeight}`;
    $('timeDisplay').textContent = `00:00 / ${formatTime(duration())}`;
    $('progress').max = duration() || 1;
    changeSubtitle(state.subtitleLanguage);
    if (state.pendingPlayback) {
      const playback = state.pendingPlayback;
      state.pendingPlayback = null;
      applyPlayback(playback);
    }
  });
  video.addEventListener('timeupdate', () => {
    const total = duration();
    if (!total) return;
    if (state.isTrial && (video.currentTime >= trialLimit || Date.now() >= state.trialExpiresAt)) {
      video.pause();
      if (!state.trialNotified) {
        state.trialNotified = true;
        notify('۱۵ دقیقه تست رایگان تمام شد. برای خرید به تلگرام مراجعه کنید.');
      }
      return;
    }
    $('progress').value = Math.min(video.currentTime, total);
    $('timeDisplay').textContent = `${formatTime(video.currentTime)} / ${formatTime(total)}`;
    if (!video.paused && !video.seeking && video.readyState >= 3) {
      const now = performance.now();
      if (state.lastTick && now - state.lastTick < 3000) {
        state.watchedSeconds += (now - state.lastTick) / 1000;
      }
      state.lastTick = now;
      if (state.watchedSeconds >= state.nextAdAt) {
        showAdvertisement();
        state.nextAdAt += 1800;
      }
    }
  });
  video.addEventListener('error', () => {
    if (!video.getAttribute('src')) return;
    $('playerError').textContent = 'ویدئو بارگذاری نشد. اتصال یا فایل ویدئویی را بررسی کنید.';
    $('playerError').hidden = false;
    $('startFilm').hidden = false;
  });

  document.addEventListener('keydown', (event) => {
    if ($('watchPage').hidden) return;
    if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(event.target.tagName)) return;
    if (event.code === 'Space') { event.preventDefault(); togglePlay(); }
    if (event.code === 'ArrowRight' && duration()) video.currentTime = Math.min(duration(), video.currentTime + 10);
    if (event.code === 'ArrowLeft') video.currentTime = Math.max(0, video.currentTime - 10);
    if (event.key.toLowerCase() === 'f') $('fullscreen').click();
    if (event.key.toLowerCase() === 'm') $('muteToggle').click();
  });
  window.addEventListener('pagehide', () => {
    state.voice?.destroy();
    state.socket?.disconnect();
  });
}

async function init() {
  applyTheme(storageGet('doom-theme', 'dark'));
  document.querySelectorAll('.mode').forEach((button) => {
    const selected = Number(button.dataset.mode) === state.selectedMode;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  bindEvents();
  updateAuthUI();
  icons();

  try {
    const data = await api('/api/auth/me');
    state.user = data.user;
    updateAuthUI();
  } catch { /* The home page remains usable without a session. */ }
  try {
    state.config = await api('/api/config');
    $('demoHint').hidden = !state.config.demoMode;
  } catch { /* Optional demo/TURN configuration. */ }

  if (state.pendingRoomCode) {
    if (state.user) await joinAndWatch(state.pendingRoomCode);
    else {
      showPage('login');
      notify('برای ورود به اتاق دعوت‌شده، اطلاعات حساب تلگرام را وارد کنید.');
    }
  } else {
    showPage('home');
  }
}

init();
