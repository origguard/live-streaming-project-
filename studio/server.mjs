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
const PLAYLIST_META = ch => path.join(STREAM_DIR, 'channels', ch, 'playlist-order.json');
const ALLOWED_EXT = new Set(['.mp4', '.mkv', '.mov', '.avi', '.webm', '.m4v', '.ts', '.flv']);
const CH_RE = /^[a-z0-9]{1,20}$/;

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
function publicVault() {
  return readVault().map(k => ({
    id: k.id,
    name: k.name,
    platform: k.platform,
    customUrl: k.customUrl || '',
    maskedKey: k.streamKey ? `••••••••${k.streamKey.slice(-4)}` : '••••',
    createdAt: k.createdAt,
  }));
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
      return { ...d, active };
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
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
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

function checkAuth(req) {
  if (!STUDIO_TOKEN) return true;
  return req.headers.authorization === `Bearer ${STUDIO_TOKEN}` || req.headers['x-studio-token'] === STUDIO_TOKEN;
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
  if (pathname.startsWith('/api/') && !checkAuth(req)) return sendJson(res, 401, { error: 'Non autorisé' });

  // SSE
  if (pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: init\ndata: ${JSON.stringify({ activeJob, recentLogs })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // State
  if (pathname === '/api/state' && req.method === 'GET') {
    const ch = url.searchParams.get('channel') || 'ch1';
    if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
    return sendJson(res, 200, {
      channels: listChannels(),
      activeJob,
      streamKeys: publicVault(),
      liveStreams: getEnrichedStreams(),
      state: getChannelState(ch),
    });
  }

  // Stream video file with HTTP Range support (206 Partial Content) for instant preview & seeking
  if (pathname === '/api/media' && req.method === 'GET') {
    const ch = url.searchParams.get('channel') || 'ch1';
    const bucket = url.searchParams.get('bucket') || '';
    const name = path.basename(url.searchParams.get('name') || '');
    const ext = path.extname(name).toLowerCase();
    if (!CH_RE.test(ch) || !['incoming', 'library'].includes(bucket) || !ALLOWED_EXT.has(ext)) {
      res.writeHead(400); return res.end('Paramètres invalides');
    }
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
    const ch = url.searchParams.get('channel') || 'ch1';
    if (!CH_RE.test(ch)) { res.writeHead(400); return res.end(); }
    const p = path.join(STREAM_DIR, 'channels', ch, 'logo.png');
    if (!fs.existsSync(p)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    return fs.createReadStream(p).pipe(res);
  }

  // Stream Keys CRUD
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
        keys[idx] = {
          ...keys[idx],
          name,
          platform,
          customUrl,
          streamKey: streamKey || keys[idx].streamKey,
        };
      } else {
        keys.unshift({ id: crypto.randomUUID().slice(0, 8), name, platform, customUrl, streamKey, createdAt: new Date().toISOString() });
      }
      writeVault(keys);
      broadcast('log', { level: 'ok', msg: `🔐 Stream Key enregistrée (chmod 600) : ${name} (${platform})` });
      broadcast('refresh', {});
      return sendJson(res, b.id ? 200 : 201, { ok: true, streamKeys: publicVault() });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  if (pathname === '/api/stream-keys' && req.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    const keys = readVault().filter(k => k.id !== id);
    writeVault(keys);
    broadcast('log', { level: 'warn', msg: `🗑 Stream Key supprimée (${id})` });
    broadcast('refresh', {});
    return sendJson(res, 200, { ok: true, streamKeys: publicVault() });
  }

  // Save playlist order & mode
  if (pathname === '/api/playlist' && req.method === 'POST') {
    try {
      const { channel = 'ch1', mode = 'sequential', items = [] } = await readJsonBody(req);
      if (!CH_RE.test(channel)) return sendJson(res, 400, { error: 'Canal invalide' });
      ensureChannel(channel);
      fs.writeFileSync(PLAYLIST_META(channel), JSON.stringify({ mode, items }, null, 2), 'utf8');
      return sendJson(res, 200, { ok: true });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }

  // Launch / Build Live Stream from Step 3 Builder
  if (pathname === '/api/launch' && req.method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const ch = b.channel || 'ch1';
      if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
      ensureChannel(ch);

      const orientation = b.orientation === 'vertical' ? 'vertical' : 'horizontal';
      const baseRes = b.resolution === '1080'
        ? (orientation === 'vertical' ? '1080:1920' : '1920:1080')
        : (orientation === 'vertical' ? '720:1280' : '1280:720');
      const vbitrate = `${Math.max(1000, Math.min(8000, Number(b.vbitrate || 2500)))}k`;
      const abitrate = `${Math.max(96, Math.min(320, Number(b.abitrate || 160)))}k`;
      const fps = Number(b.fps) === 60 ? 60 : 30;
      const schedule = String(b.schedule || '24/7').trim();
      const tz = String(b.timezone || 'Europe/Paris').replace(/[^A-Za-z0-9_\/+-]/g, '');
      const loudnorm = b.loudnorm !== false ? 'true' : 'false';
      const banner = String(b.banner || '').replace(/[\r\n"]/g, '').slice(0, 80);

      fs.writeFileSync(path.join(CONF_DIR, 'channels', `${ch}.conf`), [
        `# Canal ${ch} — StreamKit Studio v3.0 (${orientation})`,
        'ENABLED=true',
        `SCHEDULE=${schedule}`,
        'DAYS=*',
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

      // Écriture des destinations .env (chmod 600) à partir des clés sélectionnées
      const vault = readVault();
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
        fs.writeFileSync(envPath, `RTMP_URL=${rtmpUrl}\nPLAYLIST=/var/lib/stream/channels/${ch}/playlist.txt\nLIMIT=${meta.limit}\nRW_TIMEOUT=15000000\n`, { encoding: 'utf8', mode: 0o600 });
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
        settings: { orientation, resolution: baseRes, vbitrate, abitrate, fps, schedule },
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
    const saved = readStreams().filter(s => s.id !== id);
    writeStreams(saved);
    broadcast('log', { level: 'warn', msg: `🗑 Entrée d'historique supprimée (${id})` });
    broadcast('refresh', {});
    return sendJson(res, 200, { ok: true });
  }

  // Upload Video
  if (pathname === '/api/upload' && req.method === 'POST') {
    const ch = url.searchParams.get('channel') || 'ch1';
    const safeName = sanitizeFilename(url.searchParams.get('filename') || '');
    if (!CH_RE.test(ch) || !safeName) return sendJson(res, 400, { error: 'Paramètre ou extension invalide' });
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
    const ch = url.searchParams.get('channel') || 'ch1';
    if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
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
      const ch = b.channel || 'ch1';
      if (!CH_RE.test(ch)) return sendJson(res, 400, { error: 'Canal invalide' });
      const parsed = await validatePublicUrl(b.url);
      const destDir = path.join(STREAM_DIR, 'channels', ch, 'incoming');
      fs.mkdirSync(destDir, { recursive: true });
      if (activeJob) return sendJson(res, 409, { error: `Tâche en cours : ${activeJob}` });
      activeJob = `Import URL (${parsed.hostname})`;
      broadcast('job', { status: 'running', label: activeJob });
      broadcast('log', { level: 'info', msg: `🔗 Import URL : ${parsed.href}` });

      const ext = path.extname(parsed.pathname).toLowerCase();
      if (ALLOWED_EXT.has(ext)) {
        const baseName = sanitizeFilename(b.title ? `${b.title}${ext}` : path.basename(parsed.pathname)) || `url_${Date.now()}${ext}`;
        const part = path.join(destDir, `.${baseName}.dl`);
        const fin = path.join(destDir, baseName);
        sendJson(res, 202, { ok: true, filename: baseName, message: 'Téléchargement démarré' });
        (async () => {
          try {
            const resp = await fetch(parsed.href, { redirect: 'follow' });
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
    const ch = url.searchParams.get('channel') || 'ch1';
    const bucket = url.searchParams.get('bucket') || '';
    const name = path.basename(url.searchParams.get('name') || '');
    if (!CH_RE.test(ch) || !['incoming', 'library'].includes(bucket) || !name) return sendJson(res, 400, { error: 'Invalide' });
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
  console.log(`StreamKit Studio v3.0 prêt sur http://${HOST}:${PORT} (mode=${IS_VPS ? 'VPS' : 'LOCAL'})`);
});
