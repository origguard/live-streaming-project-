#!/usr/bin/env node
/**
 * StreamKit Studio v3.0 (G0D-PRÆTOR Clean-Room Pro)
 * Interface complète de pilotage Live 24/7 pour VPS Hostinger KVM 2 (0 €/mois).
 * 100% natif Node.js ESM, zéro dépendance NPM.
 *
 * APIs :
 *  - Stream Keys Vault (chmod 600) : YouTube, Facebook (RTMPS 7h50), Twitch, Kick, Custom RTMP
 *  - Bibliothèque vidéo + Upload streaming + Import URL (anti-SSRF) + Playlist ordonnée (Sequential/Shuffle)
 *  - Stream Builder : 16:9 / 9:16, destinations multiples, horaires, bitrate/FPS/audio, Overlays (Logo + Bandeau)
 *  - Exécution pipeline réel (normalize.sh -> make-playlist.sh -> loop.ts) + Console SSE temps réel
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.STUDIO_PORT || 4174);
const HOST = process.env.STUDIO_HOST || '127.0.0.1';
const STUDIO_TOKEN = process.env.STUDIO_TOKEN || '';

const IS_VPS = process.platform === 'linux' && fs.existsSync('/var/lib/stream');
const STREAM_DIR = process.env.STREAM_DIR || (IS_VPS ? '/var/lib/stream' : path.join(__dirname, 'data', 'var'));
const CONF_DIR = process.env.CONF_DIR || (IS_VPS ? '/etc/stream' : path.join(__dirname, 'data', 'etc'));
const KIT_DIR = process.env.KIT_DIR || (IS_VPS ? '/opt/stream' : path.join(ROOT_DIR, 'stream-kit'));
const VAULT_FILE = path.join(CONF_DIR, 'stream-keys.json');
const STREAMS_FILE = path.join(CONF_DIR, 'live-streams.json');
const USERS_FILE = path.join(CONF_DIR, 'users.json');
const YT_OAUTH_FILE = path.join(CONF_DIR, 'youtube-oauth.json');
const PLAYLIST_META = ch => path.join(STREAM_DIR, 'channels', ch, 'playlist-order.json');
const ALLOWED_EXT = new Set(['.mp4', '.mkv', '.mov', '.avi', '.webm', '.m4v', '.ts', '.flv']);
const CH_RE = /^[a-z0-9]{1,20}$/;
const USER_RE = /^[a-zA-Z0-9._-]{2,32}$/;

const PLATFORM_RTMP = {
  youtube:  { url: 'rtmp://a.rtmp.youtube.com/live2/', limit: 0 },
  facebook: { url: 'rtmps://live-api-s.facebook.com:443/rtmp/', limit: 28200 },
  twitch:   { url: 'rtmp://live.twitch.tv/app/', limit: 0 },
  kick:     { url: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app/', limit: 0 },
  custom:   { url: '', limit: 0 },
};

function ensureChannel(ch) {
  const base = path.join(STREAM_DIR, 'channels', ch);
  fs.mkdirSync(path.join(base, 'incoming'), { recursive: true });
  fs.mkdirSync(path.join(base, 'library'), { recursive: true });
  fs.mkdirSync(path.join(CONF_DIR, 'channels'), { recursive: true });
  const conf = path.join(CONF_DIR, 'channels', `${ch}.conf`);
  if (!fs.existsSync(conf)) {
    fs.writeFileSync(conf, 'ENABLED=true\nSCHEDULE=24/7\nDAYS=*\nTIMEZONE=Europe/Paris\nRES=1280:720\nVBITRATE=2500k\nABITRATE=160k\nFPS=30\nPRESET=veryfast\nLOUDNORM=true\nLOGO=""\nBANNER=""\n', 'utf8');
  }
}
ensureChannel('ch1');

// --- Users, Scrypt Auth & RBAC (chmod 600) ---
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}
function verifyPassword(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hashHex] = stored.split(':');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(pw), salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
function readUsers() {
  if (!fs.existsSync(USERS_FILE)) return [];
  try {
    const arr = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function writeUsers(users) {
  fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(USERS_FILE, 0o600); } catch {}
}
function ensureUsers() {
  let users = readUsers();
  if (!users.length) {
    users = [{
      id: 'usr-admin',
      username: 'admin',
      role: 'admin',
      passwordHash: hashPassword(process.env.STUDIO_ADMIN_PASS || 'admin1234'),
      channels: ['*'],
      quotaGb: 80,
      active: true,
      createdAt: new Date().toISOString(),
    }];
    writeUsers(users);
  }
  return users;
}
ensureUsers();

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    channels: u.channels || [],
    quotaGb: Number(u.quotaGb || 10),
    active: u.active !== false,
    defaultPassword: u.role === 'admin' && verifyPassword('admin1234', u.passwordHash),
    createdAt: u.createdAt,
  };
}

const sessions = new Map();
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}
function getSessionUser(req) {
  const users = ensureUsers();
  if (STUDIO_TOKEN) {
    const auth = req.headers.authorization || '';
    if (auth === `Bearer ${STUDIO_TOKEN}` || req.headers['x-studio-token'] === STUDIO_TOKEN) {
      return users.find(u => u.role === 'admin' && u.active !== false) || users[0];
    }
  }
  const sid = parseCookies(req).sk_sid;
  if (!sid) return null;
  const sess = sessions.get(sid);
  if (!sess || Date.now() > sess.expiresAt) {
    if (sess) sessions.delete(sid);
    return null;
  }
  const u = users.find(x => x.id === sess.userId && x.active !== false);
  if (!u) return null;
  return u;
}
function cookieFlags(req, maxAgeSec) {
  const isHttps = req.headers['x-forwarded-proto'] === 'https';
  return `HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${isHttps ? '; Secure' : ''}`;
}
function canAccessChannel(user, ch) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return Array.isArray(user.channels) && user.channels.includes(ch);
}
function userAllowedChannels(user) {
  if (!user) return [];
  if (user.role === 'admin') return listChannels();
  return (user.channels || []).filter(c => CH_RE.test(c));
}
function userStorageUsed(user) {
  let sum = 0;
  for (const ch of userAllowedChannels(user)) {
    sum += dirSize(path.join(STREAM_DIR, 'channels', ch));
  }
  return sum;
}

// --- Stream Keys Vault (chmod 600, jamais renvoyé en clair) ---
function readVault() {
  if (!fs.existsSync(VAULT_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8')); } catch { return []; }
}
function writeVault(keys) {
  fs.mkdirSync(path.dirname(VAULT_FILE), { recursive: true });
  fs.writeFileSync(VAULT_FILE, JSON.stringify(keys, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(VAULT_FILE, 0o600); } catch {}
}
function publicVault(user = null) {
  return readVault()
    .filter(k => !user || user.role === 'admin' || k.ownerId === user.id)
    .map(k => ({
      id: k.id,
      ownerId: k.ownerId || 'usr-admin',
      name: k.name,
      platform: k.platform,
      source: k.source || 'manual',
      customUrl: k.customUrl || '',
      maskedKey: k.streamKey ? `••••••••${k.streamKey.slice(-4)}` : '••••',
      createdAt: k.createdAt,
    }));
}

// --- YouTube OAuth 2.0 & Data API v3 (chmod 600, 0 dependance NPM) ---
const oauthStates = new Map();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
function readYouTubeOAuth() {
  let data = { clientId: '', clientSecret: '', redirectUri: '', accounts: [] };
  if (fs.existsSync(YT_OAUTH_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(YT_OAUTH_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') data = { ...data, ...parsed, accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [] };
    } catch {}
  }
  if (!data.clientId && process.env.YT_OAUTH_CLIENT_ID) data.clientId = process.env.YT_OAUTH_CLIENT_ID;
  if (!data.clientSecret && process.env.YT_OAUTH_CLIENT_SECRET) data.clientSecret = process.env.YT_OAUTH_CLIENT_SECRET;
  if (!data.redirectUri && process.env.YT_OAUTH_REDIRECT_URI) data.redirectUri = process.env.YT_OAUTH_REDIRECT_URI;
  return data;
}
function writeYouTubeOAuth(data) {
  fs.mkdirSync(path.dirname(YT_OAUTH_FILE), { recursive: true });
  fs.writeFileSync(YT_OAUTH_FILE, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(YT_OAUTH_FILE, 0o600); } catch {}
}
function publicYouTubeAccounts(user) {
  const cfg = readYouTubeOAuth();
  return cfg.accounts
    .filter(a => !user || user.role === 'admin' || a.ownerId === user.id)
    .map(a => ({
      id: a.id,
      ownerId: a.ownerId,
      channelId: a.channelId,
      channelTitle: a.channelTitle,
      channelThumb: a.channelThumb || '',
      connectedAt: a.connectedAt,
    }));
}
function resolveRedirectUri(req, cfg) {
  if (cfg.redirectUri) return cfg.redirectUri;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}/api/oauth/youtube/callback`;
}
async function ensureValidYouTubeToken(account, cfg) {
  if (account.accessToken && account.expiresAt && Date.now() < account.expiresAt - 60000) {
    return account.accessToken;
  }
  if (!account.refreshToken) throw new Error('Token expiré sans refresh_token : reconnectez la chaîne YouTube.');
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: account.refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const tok = await resp.json();
  if (!resp.ok || !tok.access_token) {
    throw new Error(tok.error_description || tok.error || 'Échec rafraîchissement token Google OAuth');
  }
  const latest = readYouTubeOAuth();
  const idx = latest.accounts.findIndex(a => a.id === account.id);
  const newExp = Date.now() + Number(tok.expires_in || 3600) * 1000;
  if (idx >= 0) {
    latest.accounts[idx].accessToken = tok.access_token;
    latest.accounts[idx].expiresAt = newExp;
    writeYouTubeOAuth(latest);
  }
  account.accessToken = tok.access_token;
  account.expiresAt = newExp;
  return tok.access_token;
}
async function syncYouTubeStreamKeys(account, cfg) {
  const token = await ensureValidYouTubeToken(account, cfg);
  const resp = await fetch('https://www.googleapis.com/youtube/v3/liveStreams?part=snippet,cdn&mine=true&maxResults=25', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data.error?.message || `Erreur YouTube API HTTP ${resp.status}`);
  }
  const items = Array.isArray(data.items) ? data.items : [];
  const keys = readVault();
  let synced = 0;
  for (const item of items) {
    const streamName = item.cdn?.ingestionInfo?.streamName;
    if (!streamName) continue;
    const title = String(item.snippet?.title || `${account.channelTitle} (OAuth)`).trim().slice(0, 60);
    const idx = keys.findIndex(k => k.ytStreamId === item.id && k.ownerId === account.ownerId);
    if (idx >= 0) {
      keys[idx] = { ...keys[idx], name: title, streamKey: streamName, source: 'youtube-oauth', ytAccountId: account.id };
    } else {
      keys.unshift({
        id: crypto.randomUUID().slice(0, 8),
        ownerId: account.ownerId,
        name: title,
        platform: 'youtube',
        source: 'youtube-oauth',
        ytAccountId: account.id,
        ytStreamId: item.id,
        customUrl: '',
        streamKey: streamName,
        createdAt: new Date().toISOString(),
      });
    }
    synced++;
  }
  writeVault(keys);
  return { synced, total: items.length };
}

// --- Live Streams History & Runtime Status ---
function readStreams() {
  if (!fs.existsSync(STREAMS_FILE)) return [];
  try {
    const arr = JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function writeStreams(list) {
  fs.mkdirSync(path.dirname(STREAMS_FILE), { recursive: true });
  fs.writeFileSync(STREAMS_FILE, JSON.stringify(list.slice(0, 100), null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(STREAMS_FILE, 0o600); } catch {}
}
function serviceActive(unit) {
  if (!IS_VPS || !/^stream@[a-z0-9]+-[a-z0-9]+$/.test(unit)) return 'inactive';
  try {
    return execFileSync('systemctl', ['is-active', unit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'inactive';
  } catch { return 'inactive'; }
}
function serviceUptime(unit) {
  if (!IS_VPS || !/^stream@[a-z0-9]+-[a-z0-9]+$/.test(unit)) return '';
  try {
    const val = execFileSync('systemctl', ['show', '-p', 'ActiveEnterTimestamp', '--value', unit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return val || '';
  } catch { return ''; }
}
function parseSimpleEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[k] = v;
  }
  return out;
}
function readWatchdogEnv() {
  const kv = parseSimpleEnv(path.join(CONF_DIR, 'watchdog.env'));
  return {
    telegramBotToken: kv.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: kv.TELEGRAM_CHAT_ID || '',
    heartbeatUrl: kv.HEARTBEAT_URL || kv.HEALTHCHECK_URL || '',
    bwLimitGb: Number(kv.BW_LIMIT_GB || 7500),
    alertCooldownS: Number(kv.ALERT_COOLDOWN_S ?? 3600),
  };
}
function writeWatchdogEnv(cfg) {
  const p = path.join(CONF_DIR, 'watchdog.env');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const lines = [
    '# Configuration Watchdog — StreamKit Studio',
    `TELEGRAM_BOT_TOKEN=${String(cfg.telegramBotToken || '').replace(/[\r\n]/g, '')}`,
    `TELEGRAM_CHAT_ID=${String(cfg.telegramChatId || '').replace(/[\r\n]/g, '')}`,
    `HEARTBEAT_URL=${String(cfg.heartbeatUrl || '').replace(/[\r\n]/g, '')}`,
    `BW_LIMIT_GB=${Number(cfg.bwLimitGb || 7500)}`,
    `ALERT_COOLDOWN_S=${Number(cfg.alertCooldownS ?? 3600)}`,
    '',
  ];
  fs.writeFileSync(p, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch {}
}
function getSystemMetrics() {
  const cpuCount = os.cpus().length || 1;
  const load1 = os.loadavg()[0] || 0;
  const cpuPct = process.platform === 'win32' ? 0 : Math.min(100, Math.round((load1 / cpuCount) * 100));
  const memTotalBytes = os.totalmem();
  const memUsedBytes = memTotalBytes - os.freemem();
  let diskTotalBytes = 0, diskFreeBytes = 0, diskUsedBytes = 0;
  try {
    const st = fs.statfsSync(STREAM_DIR);
    diskTotalBytes = st.blocks * st.bsize;
    diskFreeBytes = st.bavail * st.bsize;
    diskUsedBytes = diskTotalBytes - st.bfree * st.bsize;
  } catch {}
  let txGb = 0;
  if (IS_VPS) {
    try {
      const raw = execFileSync('vnstat', ['--json', 'm'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const data = JSON.parse(raw);
      const now = new Date();
      for (const iface of data.interfaces || []) {
        for (const m of iface.traffic?.month || []) {
          const dt = m.date || {};
          if (dt.year === now.getFullYear() && dt.month === (now.getMonth() + 1)) {
            txGb = Math.max(txGb, Math.floor((m.tx || 0) / 1e9));
          }
        }
      }
    } catch {}
  }
  const wd = readWatchdogEnv();
  return {
    cpuCount,
    cpuPct,
    memTotalBytes,
    memUsedBytes,
    diskTotalBytes,
    diskFreeBytes,
    diskUsedBytes,
    txGb,
    bwQuotaGb: 8000,
    bwLimitGb: wd.bwLimitGb || 7500,
  };
}
function resolveFontPath() {
  const candidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
    'C:/Windows/Fonts/arial.ttf',
  ];
  return candidates.find(f => fs.existsSync(f)) || '';
}
function discoverLegacyRunningStreams(existingList) {
  const chDir = path.join(CONF_DIR, 'channels');
  if (!fs.existsSync(chDir)) return [];
  const trackedServices = new Set();
  for (const s of existingList) {
    for (const d of s.destinations || []) {
      if (d.serviceName) trackedServices.add(d.serviceName);
    }
  }
  const found = [];
  for (const entry of fs.readdirSync(chDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.env')) continue;
    const instance = entry.name.slice(0, -4);
    if (!instance.includes('-')) continue;
    const svc = `stream@${instance}`;
    if (trackedServices.has(svc)) continue;
    const full = path.join(chDir, entry.name);
    const content = fs.readFileSync(full, 'utf8');
    if (content.includes('REMPLACER')) continue;
    const urlLine = content.split(/\r?\n/).find(l => l.startsWith('RTMP_URL=')) || '';
    const rtmp = urlLine.slice('RTMP_URL='.length).trim();
    if (!rtmp) continue;
    const ch = instance.split('-')[0];
    const libDir = path.join(STREAM_DIR, 'channels', ch, 'library');
    const incDir = path.join(STREAM_DIR, 'channels', ch, 'incoming');
    let videos = listFiles(libDir).filter(f => f.name.endsWith('.mp4')).map(f => f.name);
    if (!videos.length) videos = listFiles(incDir).filter(f => ALLOWED_EXT.has(path.extname(f.name).toLowerCase())).map(f => f.name);
    const plat = rtmp.includes('facebook') ? 'facebook' : rtmp.includes('twitch') ? 'twitch' : rtmp.includes('kick') ? 'kick' : 'youtube';
    const st = fs.statSync(full);
    found.push({
      id: `env-${instance}`,
      channel: ch,
      discovered: true,
      startedAt: st.mtime.toISOString(),
      stoppedAt: null,
      videos,
      destinations: [{
        keyId: null,
        name: instance,
        platform: plat,
        maskedKey: `••••••••${rtmp.slice(-4)}`,
        serviceName: svc,
      }],
      settings: { orientation: 'horizontal', resolution: '1280:720', vbitrate: '2500k', fps: 30, schedule: '24/7' },
    });
  }
  return found;
}
function getEnrichedStreams() {
  const saved = readStreams();
  const discovered = discoverLegacyRunningStreams(saved);
  return [...saved, ...discovered].map(s => {
    const dests = (s.destinations || []).map(d => {
      const active = serviceActive(d.serviceName || '');
      const activeSince = (active === 'active' || active === 'activating') ? serviceUptime(d.serviceName || '') : '';
      return { ...d, active, activeSince };
    });
    const isLive = dests.some(d => d.active === 'active' || d.active === 'activating');
    return {
      ...s,
      destinations: dests,
      runtimeStatus: isLive ? 'live' : 'stopped',
    };
  });
}

// --- SSE Live Console ---
const sseClients = new Set();
const recentLogs = [];
function broadcast(event, data) {
  const entry = { ts: new Date().toISOString().slice(11, 19), event, data };
  if (event === 'log') {
    recentLogs.push(entry);
    if (recentLogs.length > 150) recentLogs.shift();
  }
  const payload = `event: ${event}\ndata: ${JSON.stringify(entry)}\n\n`;
  for (const client of sseClients) {
    if (event === 'log' && client.role !== 'admin') continue;
    try { client.res.write(payload); } catch { sseClients.delete(client); }
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) { reject(new Error('Payload trop volumineux')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('JSON invalide')); }
    });
    req.on('error', reject);
  });
}

function sanitizeFilename(raw) {
  const base = path.basename(String(raw || '')).trim();
  const ext = path.extname(base).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) return null;
  const stem = base.slice(0, -ext.length).replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 60) || 'video';
  return `${stem}${ext}`;
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    return low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80');
  }
  return true;
}

async function validatePublicUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('URL invalide'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Seuls http:// et https:// sont autorisés');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('Hôte local interdit (SSRF)');
  if (net.isIP(host)) { if (isPrivateIp(host)) throw new Error('IP privée interdite (SSRF)'); }
  else {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('IP privée interdite (SSRF)');
  }
  return u;
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(d => d.isFile() && !d.name.startsWith('.'))
    .map(d => {
      const st = fs.statSync(path.join(dir, d.name));
      return { name: d.name, size: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

function dirSize(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

function getChannelState(ch) {
  ensureChannel(ch);
  const base = path.join(STREAM_DIR, 'channels', ch);
  const incoming = listFiles(path.join(base, 'incoming')).filter(f => ALLOWED_EXT.has(path.extname(f.name).toLowerCase()));
  const library = listFiles(path.join(base, 'library')).filter(f => f.name.endsWith('.mp4'));
  const allMedia = [
    ...library.map(f => ({ ...f, bucket: 'library', ready: true })),
    ...incoming.map(f => ({ ...f, bucket: 'incoming', ready: false })),
  ];
  let playlist = { mode: 'sequential', items: allMedia.map(m => m.name) };
  const pmFile = PLAYLIST_META(ch);
  if (fs.existsSync(pmFile)) {
    try { playlist = JSON.parse(fs.readFileSync(pmFile, 'utf8')); } catch {}
  }
  const loopPath = path.join(base, 'loop.ts');
  const hasLoop = fs.existsSync(loopPath);
  const logoPath = path.join(base, 'logo.png');
  return {
    channel: ch,
    mode: IS_VPS ? 'VPS_PRODUCTION' : 'LOCAL_STUDIO',
    storageUsedBytes: dirSize(path.join(STREAM_DIR, 'channels')),
    storageQuotaBytes: 80 * 1024 ** 3,
    media: allMedia,
    playlist,
    hasLogo: fs.existsSync(logoPath),
    loop: { exists: hasLoop, size: hasLoop ? fs.statSync(loopPath).size : 0 },
  };
}

function listChannels() {
  const dir = path.join(STREAM_DIR, 'channels');
  if (!fs.existsSync(dir)) return ['ch1'];
  const chs = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && CH_RE.test(d.name)).map(d => d.name).sort();
  return chs.length ? chs : ['ch1'];
}

let activeJob = null;
function runScriptSequence(label, steps) {
  if (activeJob) return { ok: false, error: `Tâche en cours : ${activeJob}` };
  const bashBin = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  const toPosix = p => process.platform === 'win32' ? p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`) : p;
  activeJob = label;
  broadcast('job', { status: 'running', label });
  broadcast('log', { level: 'info', msg: `▶ ${label}` });

  (async () => {
    let allOk = true;
    for (const [scriptName, args] of steps) {
      const scriptPath = path.join(KIT_DIR, scriptName);
      if (!fs.existsSync(scriptPath)) { broadcast('log', { level: 'err', msg: `✗ Introuvable : ${scriptName}` }); allOk = false; break; }
      const code = await new Promise(resolve => {
        const child = spawn(bashBin, [toPosix(scriptPath), ...args], {
          env: { ...process.env, STREAM_DIR: toPosix(STREAM_DIR), CONF_DIR: toPosix(CONF_DIR) },
        });
        const emit = (buf, lvl) => String(buf).split(/\r?\n/).filter(Boolean).forEach(l => broadcast('log', { level: lvl, msg: l }));
        child.stdout.on('data', d => emit(d, 'info'));
        child.stderr.on('data', d => emit(d, 'warn'));
        child.on('close', c => resolve(c ?? 1));
      });
      if (code !== 0) { broadcast('log', { level: 'err', msg: `✗ Échec ${scriptName} (code=${code})` }); allOk = false; break; }
    }
    broadcast('log', { level: allOk ? 'ok' : 'err', msg: allOk ? `✓ Terminé : ${label}` : `✗ Interrompu : ${label}` });
    activeJob = null;
    broadcast('job', { status: allOk ? 'idle' : 'error', label });
    broadcast('refresh', {});
  })();
  return { ok: true };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ts': 'video/mp2t',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // --- Public Auth Endpoints ---
  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const u = getSessionUser(req);
    return sendJson(res, 200, u ? { authenticated: true, user: publicUser(u) } : { authenticated: false });
  }
  if (pathname === '/api/auth/login' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const username = String(b.username || '').trim();
      const password = String(b.password || '');
      const u = ensureUsers().find(x => x.username === username && x.active !== false);
      if (!u || !verifyPassword(password, u.passwordHash)) {
        return sendJson(res, 401, { error: 'Identifiant ou mot de passe incorrect' });
      }
      const sid = crypto.randomBytes(24).toString('hex');
      sessions.set(sid, { userId: u.id, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': `sk_sid=${sid}; ${cookieFlags(req, 86400)}`,
      });
      return res.end(JSON.stringify({ ok: true, user: publicUser(u) }));
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const sid = parseCookies(req).sk_sid;
    if (sid) sessions.delete(sid);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': `sk_sid=; ${cookieFlags(req, 0)}`,
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  // --- YouTube OAuth 2.0 Callback (protégé par state CSRF à usage unique) ---
  if (pathname === '/api/oauth/youtube/callback' && req.method === 'GET') {
    const errParam = url.searchParams.get('error');
    if (errParam) {
      res.writeHead(302, { Location: `/?yt_error=${encodeURIComponent(errParam)}` });
      return res.end();
    }
    const stateKey = url.searchParams.get('state') || '';
    const code = url.searchParams.get('code') || '';
    const st = oauthStates.get(stateKey);
    oauthStates.delete(stateKey);
    if (!st || Date.now() > st.expiresAt || !code) {
      res.writeHead(302, { Location: '/?yt_error=' + encodeURIComponent('Session OAuth invalide ou expirée') });
      return res.end();
    }
    try {
      const cfg = readYouTubeOAuth();
      if (!cfg.clientId || !cfg.clientSecret) throw new Error('OAuth YouTube non configuré');
      const redirectUri = st.redirectUri || resolveRedirectUri(req, cfg);
      const tokResp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }),
      });
      const tok = await tokResp.json();
      if (!tokResp.ok || !tok.access_token) {
        throw new Error(tok.error_description || tok.error || 'Échec échange code OAuth');
      }
      const chResp = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { Authorization: `Bearer ${tok.access_token}` },
      });
      const chData = await chResp.json();
      if (!chResp.ok) throw new Error(chData.error?.message || `YouTube channels HTTP ${chResp.status}`);
      const chItem = chData.items?.[0];
      if (!chItem) throw new Error('Aucune chaîne YouTube trouvée sur ce compte Google');

      const cur = readYouTubeOAuth();
      const idx = cur.accounts.findIndex(a => a.channelId === chItem.id && a.ownerId === st.userId);
      const accountObj = {
        id: idx >= 0 ? cur.accounts[idx].id : `yt-${crypto.randomUUID().slice(0, 8)}`,
        ownerId: st.userId,
        channelId: chItem.id,
        channelTitle: String(chItem.snippet?.title || 'Chaîne YouTube').slice(0, 80),
        channelThumb: chItem.snippet?.thumbnails?.default?.url || '',
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token || (idx >= 0 ? cur.accounts[idx].refreshToken : ''),
        expiresAt: Date.now() + Number(tok.expires_in || 3600) * 1000,
        connectedAt: new Date().toISOString(),
      };
      if (idx >= 0) cur.accounts[idx] = accountObj;
      else cur.accounts.unshift(accountObj);
      writeYouTubeOAuth(cur);

      let synced = 0;
      let syncNote = '';
      try {
        const sRes = await syncYouTubeStreamKeys(accountObj, cur);
        synced = sRes.synced;
      } catch (se) {
        syncNote = se.message;
      }
      broadcast('log', { level: 'ok', msg: `📺 Chaîne YouTube connectée via OAuth : ${accountObj.channelTitle} (${synced} clé(s) synchronisée(s))` });
      broadcast('refresh', {});
      const q = new URLSearchParams({ yt_connected: '1', yt_keys: String(synced), yt_channel: accountObj.channelTitle });
      if (syncNote) q.set('yt_warn', syncNote);
      res.writeHead(302, { Location: `/?${q.toString()}` });
      return res.end();
    } catch (err) {
      res.writeHead(302, { Location: `/?yt_error=${encodeURIComponent(err.message)}` });
      return res.end();
    }
  }

  // --- Auth Gate for all other /api/* endpoints ---
  let user = null;
  if (pathname.startsWith('/api/')) {
    user = getSessionUser(req);
    if (!user) return sendJson(res, 401, { error: 'Authentification requise' });
  }

  // Change own password
  if (pathname === '/api/auth/password' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const cur = String(b.currentPassword || '');
      const next = String(b.newPassword || '');
      if (next.length < 8) return sendJson(res, 400, { error: 'Le nouveau mot de passe doit contenir au moins 8 caractères.' });
      const users = readUsers();
      const idx = users.findIndex(x => x.id === user.id);
      if (idx < 0 || !verifyPassword(cur, users[idx].passwordHash)) {
        return sendJson(res, 403, { error: 'Mot de passe actuel incorrect.' });
      }
      users[idx].passwordHash = hashPassword(next);
      writeUsers(users);
      return sendJson(res, 200, { ok: true });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  // SSE
  if (pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const logs = user.role === 'admin' ? recentLogs : [];
    res.write(`event: init\ndata: ${JSON.stringify({ activeJob, recentLogs: logs })}\n\n`);
    const client = { res, role: user.role };
    sseClients.add(client);
    req.on('close', () => sseClients.delete(client));
    return;
  }

  // State (scoped by tenant / user)
  if (pathname === '/api/state' && req.method === 'GET') {
    const allowed = userAllowedChannels(user);
    const ch = url.searchParams.get('channel') || allowed[0] || 'ch1';
    if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
    if (!canAccessChannel(user, ch)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
    const allStreams = getEnrichedStreams();
    const ytCfg = readYouTubeOAuth();
    return sendJson(res, 200, {
      user: publicUser(user),
      channels: allowed,
      activeJob,
      streamKeys: publicVault(user),
      youtubeOauth: {
        configured: Boolean(ytCfg.clientId && ytCfg.clientSecret),
        accounts: publicYouTubeAccounts(user),
      },
      liveStreams: user.role === 'admin' ? allStreams : allStreams.filter(s => canAccessChannel(user, s.channel)),
      metrics: user.role === 'admin' ? getSystemMetrics() : null,
      userStorageBytes: userStorageUsed(user),
      state: getChannelState(ch),
    });
  }

  // --- ADMIN-ONLY ROUTES ---
  if (pathname === '/api/metrics' && req.method === 'GET') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    return sendJson(res, 200, getSystemMetrics());
  }

  if (pathname === '/api/admin/users' && req.method === 'GET') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    const users = readUsers().map(u => ({
      ...publicUser(u),
      storageUsedBytes: userStorageUsed(u),
    }));
    return sendJson(res, 200, { users });
  }

  if (pathname === '/api/admin/users' && req.method === 'POST') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    try {
      const b = await readJsonBody(req);
      const username = String(b.username || '').trim();
      const role = b.role === 'admin' ? 'admin' : 'user';
      const quotaGb = Math.max(1, Math.min(500, Number(b.quotaGb || 20)));
      const active = b.active !== false;
      const rawChs = Array.isArray(b.channels)
        ? b.channels
        : String(b.channels || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const channels = role === 'admin' ? ['*'] : rawChs.filter(c => CH_RE.test(c));
      if (!USER_RE.test(username)) return sendJson(res, 400, { error: 'Nom d\'utilisateur invalide (2-32 caractères alphanumériques).' });
      if (role === 'user' && !channels.length) return sendJson(res, 400, { error: 'Attribuez au moins un canal valide (ex: client1).' });

      const users = readUsers();
      if (b.id) {
        const idx = users.findIndex(x => x.id === b.id);
        if (idx < 0) return sendJson(res, 404, { error: 'Utilisateur introuvable' });
        if (users.some(x => x.username === username && x.id !== b.id)) return sendJson(res, 409, { error: 'Ce nom existe déjà' });
        users[idx] = {
          ...users[idx],
          username,
          role,
          channels,
          quotaGb,
          active,
          passwordHash: b.password ? hashPassword(b.password) : users[idx].passwordHash,
        };
      } else {
        if (String(b.password || '').length < 6) return sendJson(res, 400, { error: 'Mot de passe requis (6 caractères minimum).' });
        if (users.some(x => x.username === username)) return sendJson(res, 409, { error: 'Ce nom existe déjà' });
        users.push({
          id: `usr-${crypto.randomUUID().slice(0, 8)}`,
          username,
          role,
          channels,
          quotaGb,
          active,
          passwordHash: hashPassword(b.password),
          createdAt: new Date().toISOString(),
        });
      }
      if (role === 'user') channels.forEach(c => ensureChannel(c));
      writeUsers(users);
      broadcast('log', { level: 'ok', msg: `👤 Compte ${username} (${role}) enregistré.` });
      return sendJson(res, b.id ? 200 : 201, { ok: true });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  if (pathname === '/api/admin/users' && req.method === 'DELETE') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    const id = url.searchParams.get('id') || '';
    if (id === user.id) return sendJson(res, 400, { error: 'Impossible de supprimer votre propre compte connecté.' });
    const users = readUsers();
    const target = users.find(u => u.id === id);
    if (!target) return sendJson(res, 404, { error: 'Utilisateur introuvable' });
    if (target.role === 'admin' && users.filter(u => u.role === 'admin').length <= 1) {
      return sendJson(res, 400, { error: 'Impossible de supprimer le dernier administrateur.' });
    }
    writeUsers(users.filter(u => u.id !== id));
    for (const [sid, sess] of sessions.entries()) {
      if (sess.userId === id) sessions.delete(sid);
    }
    return sendJson(res, 200, { ok: true });
  }

  // Create channel (admin only)
  if (pathname === '/api/channels' && req.method === 'POST') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    try {
      const b = await readJsonBody(req);
      const name = String(b.name || '').trim().toLowerCase();
      if (!CH_RE.test(name)) return sendJson(res, 400, { error: 'Nom invalide (minuscules et chiffres uniquement, sans tiret, ex: ch2, lofi)' });
      ensureChannel(name);
      broadcast('log', { level: 'ok', msg: `✓ Canal '${name}' créé et prêt.` });
      broadcast('refresh', { channel: name });
      return sendJson(res, 201, { ok: true, channel: name, channels: listChannels() });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  // Clone channel to Vertical 9:16 (admin only)
  if (pathname === '/api/channels/clone-vertical' && req.method === 'POST') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    try {
      const b = await readJsonBody(req);
      const src = String(b.sourceChannel || 'ch1').trim().toLowerCase();
      const target = String(b.targetChannel || `${src}shorts`).trim().toLowerCase().slice(0, 20);
      if (!CH_RE.test(src) || !CH_RE.test(target) || src === target) {
        return sendJson(res, 400, { error: 'Noms de canaux invalides' });
      }
      const srcBase = path.join(STREAM_DIR, 'channels', src);
      if (!fs.existsSync(srcBase)) return sendJson(res, 404, { error: `Canal source '${src}' introuvable` });
      ensureChannel(target);
      const tgtBase = path.join(STREAM_DIR, 'channels', target);
      const srcConf = parseSimpleEnv(path.join(CONF_DIR, 'channels', `${src}.conf`));
      fs.writeFileSync(path.join(CONF_DIR, 'channels', `${target}.conf`), [
        `# Canal ${target} — Clone Vertical 9:16 (Shorts Live) depuis ${src}`,
        'ENABLED=true',
        `SCHEDULE=${srcConf.SCHEDULE || '24/7'}`,
        `DAYS=${srcConf.DAYS || '*'}`,
        `TIMEZONE=${srcConf.TIMEZONE || 'Europe/Paris'}`,
        'RES=720:1280',
        'VBITRATE=2500k',
        'ABITRATE=160k',
        'FPS=30',
        'PRESET=veryfast',
        `LOUDNORM=${srcConf.LOUDNORM || 'true'}`,
        'LOGO=""',
        `BANNER="${srcConf.BANNER || ''}"`,
        '',
      ].join('\n'), 'utf8');

      // Copier les vidéos sources (library si dispo, sinon incoming) + logo.png
      const srcLib = listFiles(path.join(srcBase, 'library')).filter(f => f.name.endsWith('.mp4'));
      const srcDir = srcLib.length ? path.join(srcBase, 'library') : path.join(srcBase, 'incoming');
      const files = srcLib.length ? srcLib : listFiles(srcDir).filter(f => ALLOWED_EXT.has(path.extname(f.name).toLowerCase()));
      let copiedCount = 0;
      for (const f of files) {
        const from = path.join(srcDir, f.name);
        const to = path.join(tgtBase, 'incoming', f.name);
        if (!fs.existsSync(to)) {
          fs.copyFileSync(from, to);
          copiedCount++;
        }
      }
      const srcLogo = path.join(srcBase, 'logo.png');
      if (fs.existsSync(srcLogo)) fs.copyFileSync(srcLogo, path.join(tgtBase, 'logo.png'));

      broadcast('log', { level: 'ok', msg: `📱 Canal vertical 9:16 '${target}' cloné depuis '${src}' (${copiedCount} vidéo(s) copiée(s))` });
      broadcast('refresh', { channel: target });
      return sendJson(res, 201, { ok: true, channel: target, copiedCount, channels: listChannels() });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  // Watchdog config (admin only)
  if (pathname === '/api/watchdog-config' && req.method === 'GET') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    const wd = readWatchdogEnv();
    return sendJson(res, 200, {
      hasToken: Boolean(wd.telegramBotToken),
      maskedToken: wd.telegramBotToken ? `••••••••${wd.telegramBotToken.slice(-6)}` : '',
      chatId: wd.telegramChatId,
      heartbeatUrl: wd.heartbeatUrl,
      bwLimitGb: wd.bwLimitGb,
      alertCooldownS: wd.alertCooldownS,
    });
  }
  if (pathname === '/api/watchdog-config' && req.method === 'POST') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    try {
      const b = await readJsonBody(req);
      const cur = readWatchdogEnv();
      const newToken = String(b.telegramBotToken || '').trim();
      writeWatchdogEnv({
        telegramBotToken: newToken || cur.telegramBotToken,
        telegramChatId: b.chatId !== undefined ? String(b.chatId).trim() : cur.telegramChatId,
        heartbeatUrl: b.heartbeatUrl !== undefined ? String(b.heartbeatUrl).trim() : cur.heartbeatUrl,
        bwLimitGb: b.bwLimitGb !== undefined ? Number(b.bwLimitGb) : cur.bwLimitGb,
        alertCooldownS: b.alertCooldownS !== undefined ? Number(b.alertCooldownS) : cur.alertCooldownS,
      });
      broadcast('log', { level: 'ok', msg: '⚙ Paramètres Watchdog (Telegram / Heartbeat / Quota) enregistrés (chmod 600).' });
      return sendJson(res, 200, { ok: true });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/watchdog-test' && req.method === 'POST') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    try {
      const wd = readWatchdogEnv();
      if (!wd.telegramBotToken || !wd.telegramChatId) {
        return sendJson(res, 400, { error: 'Enregistrez d\'abord un TELEGRAM_BOT_TOKEN et un TELEGRAM_CHAT_ID.' });
      }
      const resp = await fetch(`https://api.telegram.org/bot${wd.telegramBotToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: wd.telegramChatId,
          text: `[StreamKit Studio @ ${os.hostname()}] Test d'alerte Telegram réussi ✓`,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) return sendJson(res, 400, { error: data.description || `Erreur Telegram HTTP ${resp.status}` });
      broadcast('log', { level: 'ok', msg: '📨 Message test Telegram envoyé avec succès.' });
      return sendJson(res, 200, { ok: true });
    } catch (err) { return sendJson(res, 500, { error: err.message }); }
  }

  // --- YouTube OAuth 2.0 Config (Admin only) & User Endpoints ---
  if (pathname === '/api/oauth/youtube/config' && req.method === 'GET') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    const cfg = readYouTubeOAuth();
    return sendJson(res, 200, {
      configured: Boolean(cfg.clientId && cfg.clientSecret),
      clientId: cfg.clientId || '',
      hasClientSecret: Boolean(cfg.clientSecret),
      maskedSecret: cfg.clientSecret ? `••••••••${cfg.clientSecret.slice(-4)}` : '',
      redirectUri: cfg.redirectUri || '',
      suggestedRedirectUri: resolveRedirectUri(req, { ...cfg, redirectUri: '' }),
    });
  }
  if (pathname === '/api/oauth/youtube/config' && req.method === 'POST') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    try {
      const b = await readJsonBody(req);
      const cur = readYouTubeOAuth();
      const clientId = String(b.clientId ?? cur.clientId ?? '').trim();
      const clientSecret = String(b.clientSecret || '').trim() || cur.clientSecret || '';
      const redirectUri = b.redirectUri !== undefined ? String(b.redirectUri).trim() : (cur.redirectUri || '');
      if (redirectUri && !/^https?:\/\//i.test(redirectUri)) {
        return sendJson(res, 400, { error: 'Redirect URI invalide (http:// ou https:// requis).' });
      }
      writeYouTubeOAuth({ ...cur, clientId, clientSecret, redirectUri });
      broadcast('log', { level: 'ok', msg: '🔑 Configuration YouTube OAuth enregistrée (chmod 600).' });
      broadcast('refresh', {});
      return sendJson(res, 200, { ok: true, configured: Boolean(clientId && clientSecret) });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/oauth/youtube/import-json' && req.method === 'POST') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    try {
      const b = await readJsonBody(req);
      const raw = typeof b.jsonText === 'string' ? JSON.parse(b.jsonText) : b;
      const block = raw.web || raw.installed || raw;
      const clientId = String(block.client_id || '').trim();
      const clientSecret = String(block.client_secret || '').trim();
      if (!clientId || !clientSecret) {
        return sendJson(res, 400, { error: 'JSON Google invalide : client_id et client_secret introuvables.' });
      }
      const uris = Array.isArray(block.redirect_uris) ? block.redirect_uris.map(u => String(u).trim()).filter(Boolean) : [];
      const cur = readYouTubeOAuth();
      const matchedUri = uris.find(u => u.includes('/api/oauth/youtube/callback')) || uris[0] || cur.redirectUri || '';
      writeYouTubeOAuth({ ...cur, clientId, clientSecret, redirectUri: matchedUri });
      broadcast('log', { level: 'ok', msg: '📄 Fichier client_secret.json Google importé (chmod 600).' });
      broadcast('refresh', {});
      return sendJson(res, 200, { ok: true, configured: true, clientId, redirectUri: matchedUri });
    } catch (err) { return sendJson(res, 400, { error: `Import JSON impossible : ${err.message}` }); }
  }

  // Diagnostic Plug & Play (admin only)
  if (pathname === '/api/preflight' && req.method === 'GET') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    const hasBin = (bin, args = ['-version']) => {
      try { execFileSync(bin, args, { stdio: 'ignore', timeout: 2500 }); return true; }
      catch { return false; }
    };
    const checks = [];
    const ffOk = hasBin('ffmpeg', ['-version']);
    checks.push({ id: 'ffmpeg', label: 'FFmpeg (encodage & -c copy)', status: ffOk ? 'ok' : 'fail', detail: ffOk ? 'Disponible' : 'Absent du PATH', fix: 'sudo apt-get install -y ffmpeg' });
    const fpOk = hasBin('ffprobe', ['-version']);
    checks.push({ id: 'ffprobe', label: 'FFprobe (analyse flux)', status: fpOk ? 'ok' : 'fail', detail: fpOk ? 'Disponible' : 'Absent du PATH', fix: 'sudo apt-get install -y ffmpeg' });
    const ytDlpOk = hasBin('yt-dlp', ['--version']);
    checks.push({ id: 'yt-dlp', label: 'yt-dlp (import URL vidéo)', status: ytDlpOk ? 'ok' : 'warn', detail: ytDlpOk ? 'Disponible' : 'Non installé (optionnel si upload direct)', fix: 'sudo curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod +x /usr/local/bin/yt-dlp' });

    if (IS_VPS) {
      const vnOk = hasBin('vnstat', ['--version']);
      checks.push({ id: 'vnstat', label: 'vnStat (quota 8 To/mois)', status: vnOk ? 'ok' : 'warn', detail: vnOk ? 'Actif' : 'Absent', fix: 'sudo apt-get install -y vnstat' });
      const scOk = fs.existsSync('/usr/local/bin/streamctl') || fs.existsSync('/opt/stream/streamctl');
      checks.push({ id: 'streamctl', label: 'Moteur streamctl & scripts', status: scOk ? 'ok' : 'fail', detail: scOk ? 'Installé dans /opt/stream' : 'Manquant', fix: 'Lancer deploy.sh' });
      const repoOk = fs.existsSync('/opt/stream/repo/.git');
      checks.push({ id: 'repo', label: 'Mise à jour 1-clic (/opt/stream/repo)', status: repoOk ? 'ok' : 'warn', detail: repoOk ? 'Prêt' : 'Ancienne installation (/root/live-streaming)', fix: 'curl -fsSL https://raw.githubusercontent.com/origguard/live-streaming-project-/main/deploy.sh | sudo bash' });
    }

    const metrics = getSystemMetrics();
    const freeGb = metrics.diskFreeBytes / (1024 ** 3);
    checks.push({ id: 'disk', label: 'Espace disque libre (>= 5 Go)', status: freeGb >= 5 ? 'ok' : 'warn', detail: `${freeGb.toFixed(1)} Go libres`, fix: 'Purger les anciennes vidéos ou sources processed/' });

    const adm = readUsers().find(u => u.id === user.id);
    const defaultPw = adm ? verifyPassword('admin1234', adm.passwordHash) : false;
    checks.push({ id: 'password', label: 'Mot de passe Admin personnalisé', status: defaultPw ? 'warn' : 'ok', detail: defaultPw ? 'Mot de passe par défaut (admin1234) encore actif' : 'Sécurisé', fix: 'Utilisez l\'Assistant Premier Démarrage ou Mon Compte' });

    const ytCfg = readYouTubeOAuth();
    const ytOk = Boolean(ytCfg.clientId && ytCfg.clientSecret);
    checks.push({ id: 'oauth', label: 'YouTube OAuth 2.0 configuré', status: ytOk ? 'ok' : 'warn', detail: ytOk ? 'Client ID + Secret enregistrés' : 'Non configuré', fix: 'Importez client_secret.json dans Admin VPS' });

    const mediaTotal = listChannels().reduce((acc, c) => acc + getChannelState(c).media.length, 0);
    checks.push({ id: 'media', label: 'Vidéo(s) prêtes dans la médiathèque', status: mediaTotal > 0 ? 'ok' : 'warn', detail: `${mediaTotal} vidéo(s)`, fix: 'Uploadez ou importez au moins 1 vidéo dans Nouveau Live' });

    const keysTotal = readVault().length;
    checks.push({ id: 'keys', label: 'Destination(s) / Stream Key configurée(s)', status: keysTotal > 0 ? 'ok' : 'warn', detail: `${keysTotal} clé(s) dans le coffre`, fix: 'Connectez YouTube (OAuth) ou ajoutez une Stream Key' });

    return sendJson(res, 200, { ok: checks.every(c => c.status !== 'fail'), isVps: IS_VPS, checks });
  }

  // Self-update 1-clic depuis GitHub (admin only)
  if (pathname === '/api/admin/self-update' && req.method === 'POST') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    if (!IS_VPS) {
      return sendJson(res, 200, { ok: true, simulated: true, commit: 'local-dev', message: 'Mode local : mise à jour simulée.' });
    }
    const repoDir = '/opt/stream/repo';
    if (!fs.existsSync(path.join(repoDir, '.git'))) {
      return sendJson(res, 400, { error: 'Dépôt /opt/stream/repo introuvable. Lancez une fois deploy.sh pour activer la mise à jour 1-clic.' });
    }
    try {
      execFileSync('git', ['-C', repoDir, 'pull', '--ff-only'], { encoding: 'utf8', timeout: 60000 });
      const studioSrc = path.join(repoDir, 'studio');
      fs.cpSync(studioSrc, '/opt/stream/studio', { recursive: true, force: true });
      const kitSrc = path.join(repoDir, 'stream-kit');
      for (const s of ['run.sh', 'normalize.sh', 'make-playlist.sh', 'add-channel.sh', 'scheduler.sh', 'watchdog.sh', 'streamctl']) {
        const src = path.join(kitSrc, s);
        const dst = path.join('/opt/stream', s);
        if (fs.existsSync(src)) { fs.copyFileSync(src, dst); fs.chmodSync(dst, 0o755); }
      }
      const commit = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
      broadcast('log', { level: 'ok', msg: `⬆ Mise à jour déployée (${commit}) — redémarrage automatique du Studio...` });
      sendJson(res, 200, { ok: true, commit, restarting: true });
      setTimeout(() => process.exit(0), 600);
      return;
    } catch (err) {
      return sendJson(res, 500, { error: `Échec mise à jour : ${err.message}` });
    }
  }

  if (pathname === '/api/oauth/youtube/start' && req.method === 'GET') {
    const cfg = readYouTubeOAuth();
    if (!cfg.clientId || !cfg.clientSecret) {
      return sendJson(res, 400, { error: 'YouTube OAuth non configuré. L\'administrateur doit renseigner Client ID et Client Secret dans Admin VPS.' });
    }
    const redirectUri = resolveRedirectUri(req, cfg);
    const stateKey = crypto.randomBytes(32).toString('hex');
    oauthStates.set(stateKey, { userId: user.id, redirectUri, expiresAt: Date.now() + OAUTH_STATE_TTL_MS });
    for (const [k, v] of oauthStates.entries()) {
      if (Date.now() > v.expiresAt) oauthStates.delete(k);
    }
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', cfg.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/youtube.force-ssl');
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');
    authUrl.searchParams.set('state', stateKey);
    if (url.searchParams.get('format') === 'json') {
      return sendJson(res, 200, { url: authUrl.toString(), redirectUri });
    }
    res.writeHead(302, { Location: authUrl.toString(), 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (pathname === '/api/oauth/youtube/sync' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const cfg = readYouTubeOAuth();
      if (!cfg.clientId || !cfg.clientSecret) return sendJson(res, 400, { error: 'YouTube OAuth non configuré.' });
      const targets = cfg.accounts.filter(a => (!b.accountId || a.id === b.accountId) && (user.role === 'admin' || a.ownerId === user.id));
      if (!targets.length) return sendJson(res, 404, { error: 'Aucun compte YouTube connecté autorisé.' });
      let totalSynced = 0;
      for (const acc of targets) {
        const r = await syncYouTubeStreamKeys(acc, cfg);
        totalSynced += r.synced;
      }
      broadcast('log', { level: 'ok', msg: `🔄 Synchronisation YouTube OAuth : ${totalSynced} clé(s) importée(s)` });
      broadcast('refresh', {});
      return sendJson(res, 200, { ok: true, synced: totalSynced, streamKeys: publicVault(user) });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  if (pathname === '/api/oauth/youtube/create-broadcast' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const cfg = readYouTubeOAuth();
      if (!cfg.clientId || !cfg.clientSecret) return sendJson(res, 400, { error: 'YouTube OAuth non configuré.' });
      const account = cfg.accounts.find(a => a.id === b.accountId);
      if (!account) return sendJson(res, 404, { error: 'Compte YouTube introuvable.' });
      if (user.role !== 'admin' && account.ownerId !== user.id) return sendJson(res, 403, { error: 'Accès refusé à ce compte YouTube.' });

      const token = await ensureValidYouTubeToken(account, cfg);
      const title = String(b.title || `Live 24/7 — ${account.channelTitle}`).trim().slice(0, 100);
      const description = String(b.description || 'Diffusion continue 24/7 via StreamKit Studio').trim().slice(0, 2000);
      const privacyStatus = ['public', 'unlisted', 'private'].includes(b.privacyStatus) ? b.privacyStatus : 'unlisted';
      const resolution = b.resolution === '1080p' ? '1080p' : '720p';

      // 1. Créer un liveStream réutilisable pour obtenir une vraie Stream Key permanente
      const lsResp = await fetch('https://www.googleapis.com/youtube/v3/liveStreams?part=snippet,cdn', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          snippet: { title: `${title} [Key]`.slice(0, 128) },
          cdn: { frameRate: '30fps', ingestionType: 'rtmp', resolution },
        }),
      });
      const lsData = await lsResp.json();
      if (!lsResp.ok || !lsData.id) throw new Error(lsData.error?.message || `Échec création liveStream HTTP ${lsResp.status}`);

      // 2. Créer le liveBroadcast (autoStart + autoStop pour déclenchement dès que ffmpeg pousse le flux)
      const lbResp = await fetch('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,status,contentDetails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          snippet: { title, description, scheduledStartTime: new Date(Date.now() + 60000).toISOString() },
          status: { privacyStatus, selfDeclaredMadeForKids: false },
          contentDetails: { enableAutoStart: true, enableAutoStop: true, enableDvr: true },
        }),
      });
      const lbData = await lbResp.json();
      if (!lbResp.ok || !lbData.id) throw new Error(lbData.error?.message || `Échec création liveBroadcast HTTP ${lbResp.status}`);

      // 3. Lier le liveBroadcast au liveStream
      const bindUrl = `https://www.googleapis.com/youtube/v3/liveBroadcasts/bind?id=${encodeURIComponent(lbData.id)}&part=id,contentDetails&streamId=${encodeURIComponent(lsData.id)}`;
      const bindResp = await fetch(bindUrl, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const bindData = await bindResp.json();
      if (!bindResp.ok) throw new Error(bindData.error?.message || `Échec liaison liveBroadcast/liveStream HTTP ${bindResp.status}`);

      const streamName = lsData.cdn?.ingestionInfo?.streamName;
      let createdKeyId = '';
      if (streamName) {
        const keys = readVault();
        createdKeyId = crypto.randomUUID().slice(0, 8);
        keys.unshift({
          id: createdKeyId,
          ownerId: account.ownerId,
          name: title.slice(0, 60),
          platform: 'youtube',
          source: 'youtube-oauth',
          ytAccountId: account.id,
          ytStreamId: lsData.id,
          ytBroadcastId: lbData.id,
          customUrl: '',
          streamKey: streamName,
          createdAt: new Date().toISOString(),
        });
        writeVault(keys);
      }

      const watchUrl = `https://www.youtube.com/watch?v=${lbData.id}`;
      broadcast('log', { level: 'ok', msg: `🎥 Live YouTube créé via OAuth : "${title}" (${privacyStatus}) -> ${watchUrl}` });
      broadcast('refresh', {});
      return sendJson(res, 201, { ok: true, broadcastId: lbData.id, streamId: lsData.id, keyId: createdKeyId, watchUrl, streamKeyName: title, streamKeys: publicVault(user) });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  if (pathname === '/api/oauth/youtube/account' && req.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    const cfg = readYouTubeOAuth();
    const target = cfg.accounts.find(a => a.id === id);
    if (!target) return sendJson(res, 404, { error: 'Compte YouTube introuvable.' });
    if (user.role !== 'admin' && target.ownerId !== user.id) return sendJson(res, 403, { error: 'Accès refusé.' });
    if (target.refreshToken || target.accessToken) {
      try {
        await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: target.refreshToken || target.accessToken }),
        });
      } catch {}
    }
    cfg.accounts = cfg.accounts.filter(a => a.id !== id);
    writeYouTubeOAuth(cfg);
    broadcast('log', { level: 'warn', msg: `🔌 Chaîne YouTube déconnectée : ${target.channelTitle}` });
    broadcast('refresh', {});
    return sendJson(res, 200, { ok: true, accounts: publicYouTubeAccounts(user) });
  }

  // 1-Click Backup Download (.tar.gz — admin only)
  if (pathname === '/api/backup/download' && req.method === 'GET') {
    if (user.role !== 'admin') return sendJson(res, 403, { error: 'Accès réservé à l\'administrateur' });
    const tmpTar = path.join(os.tmpdir(), `streamkit-backup-${Date.now()}.tar.gz`);
    try {
      const items = [CONF_DIR];
      for (const ch of listChannels()) {
        for (const f of ['playlist.txt', 'logo.png']) {
          const p = path.join(STREAM_DIR, 'channels', ch, f);
          if (fs.existsSync(p)) items.push(p);
        }
      }
      execFileSync('tar', ['-czf', tmpTar, ...items], { stdio: 'ignore' });
      const st = fs.statSync(tmpTar);
      const dateStr = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': st.size,
        'Content-Disposition': `attachment; filename="streamkit-backup-${dateStr}.tar.gz"`,
        'Cache-Control': 'no-store',
      });
      const rs = fs.createReadStream(tmpTar);
      const cleanup = () => fs.rmSync(tmpTar, { force: true });
      res.on('close', cleanup);
      res.on('finish', cleanup);
      return rs.pipe(res);
    } catch (err) {
      fs.rmSync(tmpTar, { force: true });
      return sendJson(res, 500, { error: err.message });
    }
  }

  // 3-Second Branded Transition Bumper Generator (ffmpeg)
  if (pathname === '/api/bumper' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const ch = String(b.channel || userAllowedChannels(user)[0] || 'ch1');
      if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
      if (!canAccessChannel(user, ch)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
      if (activeJob) return sendJson(res, 409, { error: `Tâche en cours : ${activeJob}` });
      ensureChannel(ch);

      const text = String(b.text || 'EN DIRECT').trim().slice(0, 60) || 'EN DIRECT';
      const bg = /^#[0-9A-Fa-f]{6}$/.test(String(b.bgColor || '')) ? String(b.bgColor) : '#120e2e';
      const isVert = b.orientation === 'vertical';
      const size = isVert ? '720x1280' : '1280x720';
      const fsize = isVert ? 44 : 52;
      const slug = text.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 32) || 'jingle';
      const outPath = path.join(STREAM_DIR, 'channels', ch, 'incoming', `00_bumper_${slug}.mp4`);
      const txtTmp = path.join(os.tmpdir(), `bumper-${Date.now()}.txt`);
      fs.writeFileSync(txtTmp, text, 'utf8');

      const escPath = p => p.replace(/\\/g, '/').replace(/:/g, '\\:');
      const font = resolveFontPath();
      const fontOpt = font ? `fontfile='${escPath(font)}':` : '';
      const vf = `drawtext=${fontOpt}textfile='${escPath(txtTmp)}':expansion=none:fontcolor=white:fontsize=${fsize}:x=(w-text_w)/2:y=(h-text_h)/2,format=yuv420p`;

      activeJob = `Génération Jingle 3s (${ch})`;
      broadcast('job', { status: 'running', label: activeJob });
      broadcast('log', { level: 'info', msg: `✨ Génération jingle 3s : "${text}" (${size})` });

      const child = spawn('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `color=c=${bg}:s=${size}:r=30:d=3`,
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
        '-vf', vf,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-t', '3',
        '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
        '-shortest', outPath,
      ]);
      child.on('error', err => {
        fs.rmSync(txtTmp, { force: true });
        broadcast('log', { level: 'err', msg: `✗ Erreur ffmpeg jingle : ${err.message}` });
        activeJob = null; broadcast('job', { status: 'error' });
      });
      child.stderr.on('data', d => String(d).split(/\r?\n/).filter(Boolean).forEach(l => broadcast('log', { level: 'warn', msg: l })));
      child.on('close', code => {
        fs.rmSync(txtTmp, { force: true });
        if (code === 0) broadcast('log', { level: 'ok', msg: `✓ Jingle 3s prêt dans ${ch}/incoming/ : ${path.basename(outPath)}` });
        else broadcast('log', { level: 'err', msg: `✗ Échec génération jingle (code=${code})` });
        activeJob = null; broadcast('job', { status: code === 0 ? 'idle' : 'error' }); broadcast('refresh', { channel: ch });
      });
      return sendJson(res, 202, { ok: true, filename: path.basename(outPath) });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  // Stream video file with HTTP Range support (206 Partial Content) for instant preview & seeking
  if (pathname === '/api/media' && req.method === 'GET') {
    const ch = url.searchParams.get('channel') || userAllowedChannels(user)[0] || 'ch1';
    const bucket = url.searchParams.get('bucket') || '';
    const name = path.basename(url.searchParams.get('name') || '');
    const ext = path.extname(name).toLowerCase();
    if (!CH_RE.test(ch) || !['incoming', 'library'].includes(bucket) || !ALLOWED_EXT.has(ext)) {
      res.writeHead(400); return res.end('Paramètres invalides');
    }
    if (!canAccessChannel(user, ch)) { res.writeHead(403); return res.end('Accès refusé'); }
    const baseDir = path.join(STREAM_DIR, 'channels', ch, bucket);
    const fullPath = path.join(baseDir, name);
    if (!fullPath.startsWith(baseDir) || !fs.existsSync(fullPath)) {
      res.writeHead(404); return res.end('Vidéo introuvable');
    }
    const stat = fs.statSync(fullPath);
    const total = stat.size;
    const ctype = MIME[ext] || 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); return res.end(); }
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : Math.min(start + 2 * 1024 * 1024 - 1, total - 1);
      if (start >= total || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); return res.end(); }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': ctype,
        'Cache-Control': 'no-store',
      });
      return fs.createReadStream(fullPath, { start, end }).pipe(res);
    }
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': total,
      'Content-Type': ctype,
      'Cache-Control': 'no-store',
    });
    return fs.createReadStream(fullPath).pipe(res);
  }

  // Serve channel logo for canvas preview
  if (pathname === '/api/logo' && req.method === 'GET') {
    const ch = url.searchParams.get('channel') || userAllowedChannels(user)[0] || 'ch1';
    if (!CH_RE.test(ch)) { res.writeHead(400); return res.end(); }
    if (!canAccessChannel(user, ch)) { res.writeHead(403); return res.end(); }
    const p = path.join(STREAM_DIR, 'channels', ch, 'logo.png');
    if (!fs.existsSync(p)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    return fs.createReadStream(p).pipe(res);
  }

  // Stream Keys CRUD (isolated by ownerId)
  if (pathname === '/api/stream-keys' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const platform = PLATFORM_RTMP[b.platform] ? b.platform : 'youtube';
      const streamKey = String(b.streamKey || '').trim().replace(/[\r\n\s]/g, '');
      const name = String(b.name || `${platform.toUpperCase()} Stream`).trim().slice(0, 60);
      const customUrl = platform === 'custom' ? String(b.customUrl || '').trim() : '';
      if (!b.id && !streamKey) return sendJson(res, 400, { error: 'La clé de flux est obligatoire' });
      if (streamKey && platform !== 'custom' && /^rtmps?:\/\//i.test(streamKey) && /\/(live2|rtmp|app)\/?$/i.test(streamKey)) {
        return sendJson(res, 400, { error: 'Vous avez collé la Stream URL au lieu de la Stream Key (ex: xxxx-xxxx-xxxx-xxxx).' });
      }
      const keys = readVault();
      if (b.id) {
        const idx = keys.findIndex(k => k.id === b.id);
        if (idx < 0) return sendJson(res, 404, { error: 'Stream Key introuvable' });
        if (user.role !== 'admin' && keys[idx].ownerId !== user.id) return sendJson(res, 403, { error: 'Accès refusé' });
        keys[idx] = {
          ...keys[idx],
          name,
          platform,
          customUrl,
          streamKey: streamKey || keys[idx].streamKey,
        };
      } else {
        keys.unshift({ id: crypto.randomUUID().slice(0, 8), ownerId: user.id, name, platform, customUrl, streamKey, createdAt: new Date().toISOString() });
      }
      writeVault(keys);
      broadcast('log', { level: 'ok', msg: `🔐 Stream Key enregistrée (${user.username}) : ${name} (${platform})` });
      broadcast('refresh', {});
      return sendJson(res, b.id ? 200 : 201, { ok: true, streamKeys: publicVault(user) });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  if (pathname === '/api/stream-keys' && req.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    const keys = readVault();
    const target = keys.find(k => k.id === id);
    if (!target) return sendJson(res, 404, { error: 'Clé introuvable' });
    if (user.role !== 'admin' && target.ownerId !== user.id) return sendJson(res, 403, { error: 'Accès refusé' });
    writeVault(keys.filter(k => k.id !== id));
    broadcast('log', { level: 'warn', msg: `🗑 Stream Key supprimée (${id})` });
    broadcast('refresh', {});
    return sendJson(res, 200, { ok: true, streamKeys: publicVault(user) });
  }

  // Save playlist order & mode
  if (pathname === '/api/playlist' && req.method === 'POST') {
    try {
      const { channel = userAllowedChannels(user)[0] || 'ch1', mode = 'sequential', items = [] } = await readJsonBody(req);
      if (!CH_RE.test(channel)) return sendJson(res, 400, { error: 'Canal invalide' });
      if (!canAccessChannel(user, channel)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
      ensureChannel(channel);
      fs.writeFileSync(PLAYLIST_META(channel), JSON.stringify({ mode, items }, null, 2), 'utf8');
      return sendJson(res, 200, { ok: true });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  // Launch / Build Live Stream from Step 3 Builder
  if (pathname === '/api/launch' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const ch = b.channel || userAllowedChannels(user)[0] || 'ch1';
      if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
      if (!canAccessChannel(user, ch)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
      ensureChannel(ch);

      const orientation = b.orientation === 'vertical' ? 'vertical' : 'horizontal';
      const baseRes = b.resolution === '1080'
        ? (orientation === 'vertical' ? '1080:1920' : '1920:1080')
        : (orientation === 'vertical' ? '720:1280' : '1280:720');
      const vbitrate = `${Math.max(1000, Math.min(8000, Number(b.vbitrate || 2500)))}k`;
      const abitrate = `${Math.max(96, Math.min(320, Number(b.abitrate || 160)))}k`;
      const fps = Number(b.fps) === 60 ? 60 : 30;
      const schedule = String(b.schedule || '24/7').trim();
      const days = /^(\*|[1-7,-]+)$/.test(String(b.days || '*').trim()) ? String(b.days || '*').trim() : '*';
      const tz = String(b.timezone || 'Europe/Paris').replace(/[^A-Za-z0-9_\/+-]/g, '');
      const loudnorm = b.loudnorm !== false ? 'true' : 'false';
      const vodArchive = Boolean(b.vodArchive);
      const banner = String(b.banner || '').replace(/[\r\n"]/g, '').slice(0, 80);

      fs.writeFileSync(path.join(CONF_DIR, 'channels', `${ch}.conf`), [
        `# Canal ${ch} — StreamKit Studio v3.3 (${orientation})`,
        'ENABLED=true',
        `SCHEDULE=${schedule}`,
        `DAYS=${days}`,
        `TIMEZONE=${tz}`,
        `RES=${baseRes}`,
        `VBITRATE=${vbitrate}`,
        `ABITRATE=${abitrate}`,
        `FPS=${fps}`,
        'PRESET=veryfast',
        `LOUDNORM=${loudnorm}`,
        'LOGO=""',
        `BANNER="${banner}"`,
        '',
      ].join('\n'), 'utf8');

      // Écriture des destinations .env (chmod 600) à partir des clés autorisées pour cet utilisateur
      const vault = readVault().filter(k => user.role === 'admin' || k.ownerId === user.id);
      const rawIds = Array.isArray(b.destinationIds) ? b.destinationIds : [];
      // Si aucune case cochée mais qu'une seule clé existe, on la sélectionne automatiquement
      const selectedIds = new Set(rawIds.length > 0 ? rawIds : (vault.length === 1 ? [vault[0].id] : []));
      if (selectedIds.size === 0) {
        return sendJson(res, 400, { error: 'Cochez au moins une destination (YouTube/Facebook) dans Stream destinations avant de lancer le live.' });
      }
      let destCount = 0;
      const destMeta = [];
      for (const k of vault) {
        if (!selectedIds.has(k.id)) continue;
        const meta = PLATFORM_RTMP[k.platform] || PLATFORM_RTMP.custom;
        const rtmpUrl = k.streamKey.startsWith('rtmp') ? k.streamKey : `${k.customUrl || meta.url}${k.streamKey}`;
        const slug = `${k.platform}${k.id}`.replace(/[^a-z0-9]/g, '');
        const svc = `stream@${ch}-${slug}`;
        const envPath = path.join(CONF_DIR, 'channels', `${ch}-${slug}.env`);
        const limitSec = k.platform === 'youtube' ? (vodArchive ? 42600 : 0) : meta.limit;
        fs.writeFileSync(envPath, `RTMP_URL=${rtmpUrl}\nPLAYLIST=/var/lib/stream/channels/${ch}/playlist.txt\nLIMIT=${limitSec}\nRW_TIMEOUT=15000000\n`, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(envPath, 0o600); } catch {}
        destMeta.push({
          keyId: k.id,
          name: k.name,
          platform: k.platform,
          maskedKey: k.streamKey ? `••••••••${k.streamKey.slice(-4)}` : '••••',
          serviceName: svc,
        });
        destCount++;
      }

      // Enregistrement dans l'historique des lives avec vidéos + clés dédiées
      let videos = Array.isArray(b.videos) ? b.videos.map(v => path.basename(String(v))).filter(Boolean) : [];
      if (!videos.length) {
        const pm = PLAYLIST_META(ch);
        if (fs.existsSync(pm)) {
          try {
            const parsedPm = JSON.parse(fs.readFileSync(pm, 'utf8'));
            if (Array.isArray(parsedPm.items)) videos = parsedPm.items.map(v => path.basename(String(v))).filter(Boolean);
          } catch {}
        }
      }
      if (!videos.length) {
        const stNow = getChannelState(ch);
        videos = stNow.media.map(m => m.name);
      }
      const streams = readStreams();
      streams.unshift({
        id: crypto.randomUUID().slice(0, 8),
        channel: ch,
        startedAt: new Date().toISOString(),
        stoppedAt: null,
        videos,
        destinations: destMeta,
        settings: { orientation, resolution: baseRes, vbitrate, abitrate, fps, schedule, days, timezone: tz, vodArchive },
      });
      writeStreams(streams);

      broadcast('log', { level: 'ok', msg: `✓ Live configuré (${ch} : ${baseRes}@${fps}fps, ${vbitrate}, ${destCount} destination(s), ${schedule})` });
      const steps = [['normalize.sh', [ch]], ['make-playlist.sh', [ch]]];
      if (IS_VPS) steps.push(['streamctl', ['restart', ch]]);
      const r = runScriptSequence(`Lancement Live (${ch})`, steps);
      return sendJson(res, r.ok ? 202 : 409, { ...r, destinations: destCount });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  // Control an active/historical stream (start | stop | restart)
  if (pathname === '/api/streams/control' && req.method === 'POST') {
    try {
      const { streamId = '', action = '' } = await readJsonBody(req);
      if (!streamId || !['start', 'stop', 'restart'].includes(action)) {
        return sendJson(res, 400, { error: 'Paramètres invalides' });
      }
      const target = getEnrichedStreams().find(s => s.id === streamId);
      if (!target) return sendJson(res, 404, { error: 'Diffusion introuvable' });
      if (!canAccessChannel(user, target.channel)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
      const services = (target.destinations || []).map(d => d.serviceName).filter(s => /^stream@[a-z0-9]+-[a-z0-9]+$/.test(s || ''));
      if (!services.length) return sendJson(res, 400, { error: 'Aucun service systemd associé' });

      if (!IS_VPS) {
        broadcast('log', { level: 'warn', msg: `[MODE LOCAL] Action simulée : systemctl ${action} ${services.join(' ')}` });
      } else {
        for (const svc of services) {
          execFileSync('systemctl', [action, svc], { stdio: 'ignore' });
        }
        broadcast('log', { level: 'ok', msg: `✓ systemctl ${action} exécuté sur : ${services.join(', ')}` });
      }

      const saved = readStreams();
      const idx = saved.findIndex(s => s.id === streamId);
      if (idx >= 0) {
        if (action === 'stop') saved[idx].stoppedAt = new Date().toISOString();
        else { saved[idx].startedAt = new Date().toISOString(); saved[idx].stoppedAt = null; }
        writeStreams(saved);
      }
      broadcast('refresh', {});
      return sendJson(res, 200, { ok: true, simulated: !IS_VPS });
    } catch (err) { return sendJson(res, 500, { error: err.message }); }
  }

  // Delete stream history entry
  if (pathname === '/api/streams' && req.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    const saved = readStreams();
    const target = saved.find(s => s.id === id);
    if (target && !canAccessChannel(user, target.channel)) return sendJson(res, 403, { error: 'Accès refusé' });
    writeStreams(saved.filter(s => s.id !== id));
    broadcast('log', { level: 'warn', msg: `🗑 Entrée d'historique supprimée (${id})` });
    broadcast('refresh', {});
    return sendJson(res, 200, { ok: true });
  }

  // Upload Video (with RBAC & disk quota)
  if (pathname === '/api/upload' && req.method === 'POST') {
    const ch = url.searchParams.get('channel') || userAllowedChannels(user)[0] || 'ch1';
    const safeName = sanitizeFilename(url.searchParams.get('filename') || '');
    if (!CH_RE.test(ch) || !safeName) return sendJson(res, 400, { error: 'Paramètre ou extension invalide' });
    if (!canAccessChannel(user, ch)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
    if (userStorageUsed(user) >= Number(user.quotaGb || 20) * 1024 ** 3) {
      return sendJson(res, 413, { error: `Quota disque dépassé (${user.quotaGb} Go max).` });
    }
    const destDir = path.join(STREAM_DIR, 'channels', ch, 'incoming');
    fs.mkdirSync(destDir, { recursive: true });
    const partPath = path.join(destDir, `.${safeName}.up`);
    const finalPath = path.join(destDir, safeName);
    let bytes = 0;
    const ws = fs.createWriteStream(partPath);
    req.on('data', c => { bytes += c.length; });
    req.pipe(ws);
    ws.on('finish', () => {
      fs.renameSync(partPath, finalPath);
      broadcast('log', { level: 'ok', msg: `⬆ Uploadé : ${safeName} (${(bytes / 1048576).toFixed(2)} Mo)` });
      broadcast('refresh', { channel: ch });
      sendJson(res, 200, { ok: true, filename: safeName, bytes });
    });
    ws.on('error', err => { fs.rmSync(partPath, { force: true }); sendJson(res, 500, { error: err.message }); });
    return;
  }

  // Upload Logo PNG
  if (pathname === '/api/upload-logo' && req.method === 'POST') {
    const ch = url.searchParams.get('channel') || userAllowedChannels(user)[0] || 'ch1';
    if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
    if (!canAccessChannel(user, ch)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
    const dest = path.join(STREAM_DIR, 'channels', ch, 'logo.png');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const ws = fs.createWriteStream(dest);
    req.pipe(ws);
    ws.on('finish', () => {
      broadcast('log', { level: 'ok', msg: `✓ Logo PNG mis à jour pour ${ch}` });
      broadcast('refresh', { channel: ch });
      sendJson(res, 200, { ok: true });
    });
    ws.on('error', err => sendJson(res, 500, { error: err.message }));
    return;
  }

  // Import URL
  if (pathname === '/api/ingest-url' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const ch = b.channel || userAllowedChannels(user)[0] || 'ch1';
      if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
      if (!canAccessChannel(user, ch)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
      if (userStorageUsed(user) >= Number(user.quotaGb || 20) * 1024 ** 3) {
        return sendJson(res, 413, { error: `Quota disque dépassé (${user.quotaGb} Go max).` });
      }
      const parsed = await validatePublicUrl(b.url);
      const destDir = path.join(STREAM_DIR, 'channels', ch, 'incoming');
      fs.mkdirSync(destDir, { recursive: true });
      if (activeJob) return sendJson(res, 409, { error: `Tâche en cours : ${activeJob}` });
      activeJob = `Import URL (${parsed.hostname})`;
      broadcast('job', { status: 'running', label: activeJob });
      broadcast('log', { level: 'info', msg: `🔗 Import URL : ${parsed.href}` });

      let targetHref = parsed.href;
      let forcedDirectExt = '';
      if (parsed.hostname.toLowerCase() === 'drive.google.com') {
        const gm = /\/file\/d\/([A-Za-z0-9_-]+)/.exec(parsed.pathname);
        if (gm) {
          targetHref = `https://drive.usercontent.google.com/download?id=${gm[1]}&export=download&confirm=t`;
          forcedDirectExt = '.mp4';
          broadcast('log', { level: 'info', msg: '☁ Lien Google Drive converti en téléchargement direct.' });
        }
      } else if (parsed.hostname.toLowerCase().endsWith('dropbox.com')) {
        const du = new URL(parsed.href);
        du.searchParams.set('dl', '1');
        targetHref = du.href;
        forcedDirectExt = path.extname(du.pathname).toLowerCase() || '.mp4';
        broadcast('log', { level: 'info', msg: '☁ Lien Dropbox converti en téléchargement direct (?dl=1).' });
      }

      const ext = forcedDirectExt || path.extname(parsed.pathname).toLowerCase();
      if (ALLOWED_EXT.has(ext)) {
        const baseName = sanitizeFilename(b.title ? `${b.title}${ext}` : (forcedDirectExt ? `cloud_${Date.now()}${ext}` : path.basename(parsed.pathname))) || `url_${Date.now()}${ext}`;
        const part = path.join(destDir, `.${baseName}.dl`);
        const fin = path.join(destDir, baseName);
        sendJson(res, 202, { ok: true, filename: baseName, message: 'Téléchargement cloud/HTTP démarré' });
        (async () => {
          try {
            const resp = await fetch(targetHref, { redirect: 'follow' });
            if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
            const ws = fs.createWriteStream(part);
            let total = 0;
            for await (const c of resp.body) { total += c.length; ws.write(c); }
            ws.end(); await new Promise(r => ws.on('finish', r));
            fs.renameSync(part, fin);
            broadcast('log', { level: 'ok', msg: `✓ Téléchargé : ${baseName} (${(total / 1048576).toFixed(2)} Mo)` });
            activeJob = null; broadcast('job', { status: 'idle' }); broadcast('refresh', { channel: ch });
          } catch (err) {
            fs.rmSync(part, { force: true });
            broadcast('log', { level: 'err', msg: `✗ Erreur : ${err.message}` });
            activeJob = null; broadcast('job', { status: 'error' });
          }
        })();
        return;
      }

      const tpl = path.join(destDir, b.title ? `${String(b.title).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50)}.%(ext)s` : '%(title).50s.%(ext)s');
      const ytArgs = ['--no-update', '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b', '--merge-output-format', 'mp4'];
      const cookiesPath = process.env.YTDLP_COOKIES || path.join(CONF_DIR, 'youtube-cookies.txt');
      if (fs.existsSync(cookiesPath)) {
        ytArgs.push('--cookies', cookiesPath);
        broadcast('log', { level: 'info', msg: `🍪 Authentification yt-dlp via ${cookiesPath}` });
      }
      ytArgs.push('-o', tpl, parsed.href);
      const child = spawn('yt-dlp', ytArgs);
      child.on('error', () => {
        broadcast('log', { level: 'err', msg: '✗ yt-dlp non installé. Sur le VPS : sudo apt-get install -y yt-dlp' });
        activeJob = null; broadcast('job', { status: 'error' });
      });
      child.stdout.on('data', d => String(d).split(/\r?\n/).filter(Boolean).forEach(l => broadcast('log', { level: 'info', msg: l })));
      child.stderr.on('data', d => String(d).split(/\r?\n/).filter(Boolean).forEach(l => broadcast('log', { level: 'warn', msg: l })));
      child.on('close', code => {
        if (code === 0) {
          broadcast('log', { level: 'ok', msg: '✓ Import yt-dlp terminé' });
        } else {
          broadcast('log', { level: 'err', msg: `✗ Échec yt-dlp (code=${code}). Si YouTube demande une connexion depuis le VPS, ajoutez vos cookies dans ${cookiesPath} (chmod 600) ou utilisez Upload Video / un lien direct .mp4.` });
        }
        activeJob = null; broadcast('job', { status: code === 0 ? 'idle' : 'error' }); broadcast('refresh', { channel: ch });
      });
      return sendJson(res, 202, { ok: true, message: 'Import yt-dlp lancé' });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  // Delete media file
  if (pathname === '/api/file' && req.method === 'DELETE') {
    const ch = url.searchParams.get('channel') || userAllowedChannels(user)[0] || 'ch1';
    const bucket = url.searchParams.get('bucket') || '';
    const name = path.basename(url.searchParams.get('name') || '');
    if (!CH_RE.test(ch) || !['incoming', 'library'].includes(bucket) || !name) return sendJson(res, 400, { error: 'Invalide' });
    if (!canAccessChannel(user, ch)) return sendJson(res, 403, { error: 'Accès refusé à ce canal' });
    const target = path.join(STREAM_DIR, 'channels', ch, bucket, name);
    if (fs.existsSync(target)) { fs.unlinkSync(target); broadcast('refresh', { channel: ch }); }
    return sendJson(res, 200, { ok: true });
  }

  // Static UI
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const full = path.join(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full)) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`StreamKit Studio v4.2 Plug & Play prêt sur http://${HOST}:${PORT} (mode=${IS_VPS ? 'VPS' : 'LOCAL'})`);
});
