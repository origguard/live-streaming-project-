#!/usr/bin/env node
/**
 * G0D-PRÆTOR // Harnais de Vérification Étendu & Packaging — Kit Streaming v2.2
 * 100% natif Node.js ESM, zéro dépendance NPM. Portable Windows (Git Bash)
 * et Linux/macOS (bash système) — exécutable tel quel dans GitHub Actions.
 * Vérifie : LF strict, bash -n, 17 tests horaires, garde .conf non guillemettée,
 *           S1 loudnorm 2 passes mesuré en LUFS, S2 logo+bandeau vérifiés au pixel,
 *           S3 heartbeat reçu par un vrai serveur HTTP, boucle -c copy FLV,
 *           loop.ts pré-muxé (couture unique) + préférence/fallback run.sh,
 *           validation stricte LIMIT/RW_TIMEOUT (run.sh), anti-collision slugs +
 *           garde disque + sources processed/ (normalize.sh), alerte loop.ts
 *           périmé + anti-spam Telegram (watchdog.sh), backup --encrypt + logos
 *           (streamctl), packaging tar.gz.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KIT_DIR = path.join(__dirname, 'stream-kit');
const ARCHIVE_OUT = path.join(__dirname, 'stream-kit-v2.2-praetor.tar.gz');
const GIT_BASH = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';

let passed = 0;
let failed = 0;
const failures = [];

function ok(label) {
  passed++;
  console.log(`  [PASS] ${label}`);
}

function fail(label, detail = '') {
  failed++;
  failures.push(detail ? `${label} -> ${detail}` : label);
  console.error(`  [FAIL] ${label}${detail ? ` -> ${detail}` : ''}`);
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function toPosix(p) {
  if (process.platform !== 'win32') return p;
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
}

function runBash(script) {
  return execFileSync(GIT_BASH, ['-c', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function measureLufs(filePath) {
  // ffmpeg écrit le JSON loudnorm sur stderr même en exit 0 -> fusion via le shell :
  const out = runBash(`ffmpeg -hide_banner -nostdin -vn -i "${toPosix(filePath)}" -af "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json" -f null - 2>&1`);
  const m = out.match(/"input_i"\s*:\s*"([^"]+)"/);
  return m ? parseFloat(m[1]) : NaN;
}

console.log('=== G0D-PRÆTOR // VÉRIFICATION ÉTENDUE KIT STREAMING v2.2 ===\n');

// 1. Inventaire + Contrôle LF strict + Empreintes SHA-256
console.log('1) Contrôle LF strict (0 octet CR) :');
const files = walkFiles(KIT_DIR);
for (const { full, rel } of files) {
  const buf = fs.readFileSync(full);
  if (buf.includes(0x0d)) fail(`LF strict : ${rel}`, 'Contient des octets CR (\\r)');
  else ok(`LF strict : ${rel}`);
}

// 2. Validation syntaxique bash -n
console.log('\n2) Validation syntaxique bash -n :');
const bashFiles = files.filter(f => f.rel.endsWith('.sh') || f.rel === 'streamctl');
for (const { full, rel } of bashFiles) {
  try {
    runBash(`bash -n "${toPosix(full)}"`);
    ok(`bash -n : ${rel}`);
  } catch (err) {
    fail(`bash -n : ${rel}`, err.stderr || err.message);
  }
}

// 3. Tests unitaires scheduler.sh (17 cas)
console.log('\n3) Tests unitaires scheduler.sh (horaires, minuit, jours, bornes invalides) :');
const schedPosix = toPosix(path.join(KIT_DIR, 'scheduler.sh'));
const schedCases = [
  ['06:00-23:00', '*', 360, 1, 0, '06:00 inclus'],
  ['06:00-23:00', '*', 1379, 1, 0, '22:59 inclus'],
  ['06:00-23:00', '*', 1380, 1, 1, '23:00 exclu'],
  ['06:00-23:00', '*', 359, 1, 1, '05:59 exclu'],
  ['20:00-02:00', '5', 1260, 5, 0, 'Minuit : vendredi 21h actif'],
  ['20:00-02:00', '5', 60, 6, 0, 'Minuit : samedi 01h actif (hérite vendredi)'],
  ['20:00-02:00', '5', 60, 7, 1, 'Minuit : dimanche 01h inactif'],
  ['20:00-02:00', '5', 1140, 6, 1, 'Minuit : samedi 19h inactif'],
  ['24/7', '1-5', 600, 3, 0, '24/7 lundi-vendredi (mercredi actif)'],
  ['24/7', '1-5', 600, 6, 1, '24/7 lundi-vendredi (samedi inactif)'],
  ['off', '*', 600, 1, 1, 'off toujours arrêté'],
  ['08:00-08:00', '6,7', 120, 7, 0, 'début==fin : journée entière jours autorisés'],
  ['06:00-24:00', '*', 1439, 1, 0, 'fin 24:00 valide'],
  ['06:00-24:59', '*', 600, 1, 2, 'CORRECTIF : 24:59 rejeté (code 2)'],
  ['24:01-23:00', '*', 600, 1, 2, 'CORRECTIF : 24:01 rejeté (code 2)'],
  ['25:00-23:00', '*', 600, 1, 2, '25:00 rejeté (code 2)'],
  ['invalid', '*', 600, 1, 2, 'format invalide rejeté (code 2)'],
];

for (const [sched, days, now, dow, expectedRc, desc] of schedCases) {
  const out = runBash(`source "${schedPosix}"; in_window "${sched}" "${days}" ${now} ${dow}; echo $?`).trim();
  if (Number(out) === expectedRc) ok(desc);
  else fail(desc, `attendu rc=${expectedRc}, obtenu rc=${out}`);
}

// 4. Tests d'intégration complets (S1 LUFS, S2 Pixel, S3 HTTP Heartbeat, Boucle FLV)
console.log('\n4) Tests d\'intégration v2.2 (S1 LUFS 2 passes, S2 pixel logo+bandeau, S3 HTTP heartbeat, boucle FLV) :');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'praetor-stream-v22-'));
const tmpPosix = toPosix(tmpRoot);
const kitPosix = toPosix(KIT_DIR);

try {
  // 4a. add-channel rejette tiret & crée ch1
  const dashRc = runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/add-channel.sh" bad-name >/dev/null 2>&1; echo $?`).trim();
  if (dashRc === '1') ok('add-channel.sh rejette un nom avec tiret');
  else fail('add-channel.sh tiret', `rc=${dashRc}`);

  runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/add-channel.sh" ch1 >/dev/null`);
  const ch1Conf = path.join(tmpRoot, 'etc', 'channels', 'ch1.conf');
  if (fs.existsSync(ch1Conf)) ok('add-channel.sh crée ch1');
  else fail('add-channel.sh ch1');

  // 4b. Garde anti-espaces non guillemettés dans .conf
  fs.writeFileSync(ch1Conf, 'ENABLED=true\nBANNER=EN DIRECT SANS GUILLEMETS\n', 'utf8');
  const unquotedOut = runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/normalize.sh" ch1 2>&1; echo "RC=$?"`);
  if (unquotedOut.includes('RC=1') && unquotedOut.includes('non guillemettée')) {
    ok('Garde .conf : rejette BANNER=EN DIRECT non guillemettée avec message explicite');
  } else {
    fail('Garde .conf non guillemettée', unquotedOut);
  }

  // 4c. streamctl off même si ENABLED= absent
  fs.writeFileSync(ch1Conf, 'SCHEDULE=24/7\nDAYS=*\nTIMEZONE=Europe/Paris\n', 'utf8');
  runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/streamctl" off ch1 >/dev/null 2>&1 || true`);
  if (/^ENABLED=false$/m.test(fs.readFileSync(ch1Conf, 'utf8'))) {
    ok('streamctl off ajoute ENABLED=false si absent');
  } else {
    fail('streamctl off ENABLED absent');
  }

  // 4d. S1 : Loudnorm 2 passes linéaire mesuré en LUFS (~28 LU d'écart -> tous deux à -16.0 LUFS)
  const inc1 = path.join(tmpRoot, 'var', 'channels', 'ch1', 'incoming');
  const lib1 = path.join(tmpRoot, 'var', 'channels', 'ch1', 'library');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-af', 'volume=-2dB', '-c:v', 'libx264', '-c:a', 'aac', path.join(inc1, '01_fort.mp4')]);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-af', 'volume=-30dB', '-c:v', 'libx264', '-c:a', 'aac', path.join(inc1, '02_faible.mp4')]);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2', '-c:v', 'libx264', path.join(inc1, '03_muet.mp4')]);

  const normLog = runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" RES=320:180 VBITRATE=500k FPS=30 PRESET=ultrafast LOUDNORM=true bash "${kitPosix}/normalize.sh" ch1 2>&1`);

  const lufsFort = measureLufs(path.join(lib1, '01_fort.mp4'));
  const lufsFaible = measureLufs(path.join(lib1, '02_faible.mp4'));
  if (Math.abs(lufsFort - (-16.0)) <= 1.0 && Math.abs(lufsFaible - (-16.0)) <= 1.0) {
    ok(`S1 Loudnorm 2 passes vérifié en LUFS : fort=${lufsFort.toFixed(1)} LUFS, faible=${lufsFaible.toFixed(1)} LUFS (cible -16.0)`);
  } else {
    fail('S1 Loudnorm 2 passes LUFS', `fort=${lufsFort}, faible=${lufsFaible}`);
  }
  if (fs.existsSync(path.join(lib1, '03_muet.mp4'))) ok('S1 Piste muette normalisée avec anullsrc sans erreur');
  else fail('S1 Piste muette');

  // Régression mawk : le chemin LINÉAIRE 2 passes doit être réellement emprunté
  // (l'ancien awk gawk-only échouait sur mawk, awk par défaut d'Ubuntu, et
  // retombait silencieusement en 1 passe dynamique tout en atteignant -16 LUFS).
  const linearPasses = (normLog.match(/loudnorm 2 passes/g) || []).length;
  if (linearPasses >= 2) ok(`S1 : chemin linéaire 2 passes réellement emprunté (${linearPasses} mesures — awk POSIX mawk/gawk)`);
  else fail('S1 chemin 2 passes (awk portable)', normLog.slice(0, 300));

  // 4e. Playlist + Boucle -c copy FLV
  runBash(`STREAM_DIR="${tmpPosix}/var" bash "${kitPosix}/make-playlist.sh" ch1 >/dev/null`);
  const plContent = fs.readFileSync(path.join(tmpRoot, 'var', 'channels', 'ch1', 'playlist.txt'), 'utf8');
  const winPlPath = path.join(tmpRoot, 'playlist-win.txt');
  fs.writeFileSync(winPlPath, plContent.replace(/file '\/([a-z])\//g, (_, d) => `file '${d.toUpperCase()}:/`), 'utf8');
  const loopOut = path.join(tmpRoot, 'loop-test.flv');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-stream_loop', '-1', '-f', 'concat', '-safe', '0',
    '-i', winPlPath, '-c', 'copy', '-t', '10',
    '-flvflags', 'no_duration_filesize', '-f', 'flv', loopOut
  ]);
  const dur = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', loopOut], { encoding: 'utf8' }).trim());
  if (dur >= 9.5) ok(`Boucle -c copy FLV validée (${dur.toFixed(2)} s produites sur 8 s de contenu, 0 erreur)`);
  else fail('Boucle -c copy FLV', `dur=${dur}`);

  // 4e-bis. loop.ts : pré-mux couture unique + préférence/fallback de run.sh
  const ch1Base = path.join(tmpRoot, 'var', 'channels', 'ch1');
  const loopTs = path.join(ch1Base, 'loop.ts');
  const plPath = path.join(ch1Base, 'playlist.txt');
  if (fs.existsSync(loopTs) && fs.statSync(loopTs).size > 0) ok('make-playlist.sh génère loop.ts (pré-mux couture unique)');
  else fail('loop.ts généré par make-playlist.sh');

  const loopDur = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', loopTs], { encoding: 'utf8' }).trim());
  if (Math.abs(loopDur - 8) <= 0.6) ok(`loop.ts : durée conforme (${loopDur.toFixed(2)} s pour 8 s de bibliothèque, audio continu)`);
  else fail('loop.ts durée', `dur=${loopDur}`);

  const runLoopOut = path.join(tmpRoot, 'run-loop.flv');
  let runLog = '';
  try {
    runLog = runBash(`RTMP_URL="${toPosix(runLoopOut)}" PLAYLIST="${toPosix(plPath)}" LIMIT=10 RW_TIMEOUT=0 bash "${kitPosix}/run.sh" ch1-youtube 2>&1`);
  } catch (e) { runLog = `${e.stdout || ''}${e.stderr || ''}`; }
  const runDur = fs.existsSync(runLoopOut)
    ? parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', runLoopOut], { encoding: 'utf8' }).trim())
    : NaN;
  if (runLog.includes('loop.ts pré-muxé') && runDur >= 9.5) {
    ok(`run.sh préfère loop.ts et boucle en FLV (${runDur.toFixed(2)} s produites, 0 erreur)`);
  } else {
    fail('run.sh boucle loop.ts', `dur=${runDur}, log=${runLog.slice(0, 300)}`);
  }

  // loop.ts périmé (playlist plus récente) -> fallback playlist concat
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(loopTs, past, past);
  const runFbOut = path.join(tmpRoot, 'run-fallback.flv');
  let fbLog = '';
  try {
    fbLog = runBash(`RTMP_URL="${toPosix(runFbOut)}" PLAYLIST="${toPosix(plPath)}" LIMIT=3 RW_TIMEOUT=0 bash "${kitPosix}/run.sh" ch1-youtube 2>&1`);
  } catch (e) { fbLog = `${e.stdout || ''}${e.stderr || ''}`; }
  const fbDur = fs.existsSync(runFbOut)
    ? parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', runFbOut], { encoding: 'utf8' }).trim())
    : NaN;
  if (fbLog.includes('fallback') && fbDur >= 2.5) {
    ok(`run.sh : fallback playlist concat si loop.ts périmé (${fbDur.toFixed(2)} s produites)`);
  } else {
    fail('run.sh fallback concat', `dur=${fbDur}, log=${fbLog.slice(0, 300)}`);
  }

  // 4f. S2 : Logo PNG auto-détecté + Bandeau "EN DIRECT 100% — 24/7" vérifiés au pixel
  runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/add-channel.sh" ch2 >/dev/null`);
  const ch2Conf = path.join(tmpRoot, 'etc', 'channels', 'ch2.conf');
  fs.writeFileSync(ch2Conf, 'ENABLED=true\nSCHEDULE=24/7\nDAYS=*\nTIMEZONE=Europe/Paris\nRES=320:180\nVBITRATE=500k\nFPS=30\nPRESET=ultrafast\nLOUDNORM=false\nBANNER="EN DIRECT 100% — 24/7"\n', 'utf8');
  const ch2Base = path.join(tmpRoot, 'var', 'channels', 'ch2');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=40x40:d=0.1', '-frames:v', '1', path.join(ch2Base, 'logo.png')]);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=#808080:s=320x180:d=1', '-c:v', 'libx264', path.join(ch2Base, 'incoming', '01_gris.mp4')]);

  runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/normalize.sh" ch2 >/dev/null`);
  const rawFrame = execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', path.join(ch2Base, 'library', '01_gris.mp4'),
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
  ]);
  // Logo H/10 = 18x18 placé en (W-w-20, 20) = (282, 20) -> centre (291, 29)
  const pxIdx = (29 * 320 + 291) * 3;
  const [r, g, b] = [rawFrame[pxIdx], rawFrame[pxIdx + 1], rawFrame[pxIdx + 2]];
  if (r > 190 && g < 60 && b < 60) {
    ok(`S2 Logo PNG vérifié au pixel près en (291,29) : R=${r}, G=${g}, B=${b}`);
  } else {
    fail('S2 Logo PNG pixel', `R=${r}, G=${g}, B=${b}`);
  }
  // Bandeau bas gauche (x=15..160, y=140..172) : vérifie à la fois le fond sombre (<90) et le texte blanc (>180)
  let darkPx = 0, brightPx = 0;
  for (let y = 140; y <= 172; y++) {
    for (let x = 15; x <= 160; x++) {
      const idx = (y * 320 + x) * 3;
      const lum = (rawFrame[idx] + rawFrame[idx + 1] + rawFrame[idx + 2]) / 3;
      if (lum < 90) darkPx++;
      if (lum > 180) brightPx++;
    }
  }
  if (darkPx > 200 && brightPx > 40) {
    ok(`S2 Bandeau "EN DIRECT 100% — 24/7" vérifié au pixel (fond sombre=${darkPx} px, texte blanc=${brightPx} px)`);
  } else {
    fail('S2 Bandeau pixel', `darkPx=${darkPx}, brightPx=${brightPx}`);
  }

  // 4g. S3 : Heartbeat reçu par un vrai serveur HTTP local (appel async pour ne pas bloquer l'event loop)
  let hbHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/ping') hbHits++;
    res.writeHead(200);
    res.end('OK');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  fs.writeFileSync(path.join(tmpRoot, 'etc', 'watchdog.env'), `HEARTBEAT_URL=http://127.0.0.1:${port}/ping\n`, 'utf8');
  try {
    await execFileAsync(GIT_BASH, ['-c', `STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/watchdog.sh" >/dev/null 2>&1 || true`]);
  } finally {
    server.close();
  }
  if (hbHits >= 1) ok(`S3 Heartbeat reçu par le serveur HTTP réel (${hbHits} requête sur /ping)`);
  else fail('S3 Heartbeat HTTP', `hbHits=${hbHits}`);

  // 4h. run.sh : validation stricte LIMIT / RW_TIMEOUT (entiers exigés)
  console.log('\n4h) run.sh : validation stricte LIMIT / RW_TIMEOUT :');
  const runValidate = (env) => runBash(`${env} RTMP_URL=x PLAYLIST="${toPosix(plPath)}" bash "${kitPosix}/run.sh" ch1-youtube 2>&1; echo "RC=$?"`);
  const badLimitS = runValidate('LIMIT=28200s');
  if (badLimitS.includes('RC=1') && badLimitS.includes('LIMIT invalide')) {
    ok('run.sh rejette LIMIT=28200s (l\'arrêt propre Facebook ne peut plus être désactivé en silence)');
  } else fail('run.sh LIMIT=28200s', badLimitS.slice(0, 200));
  const badLimitA = runValidate('LIMIT=abc');
  if (badLimitA.includes('RC=1') && badLimitA.includes('LIMIT invalide')) ok('run.sh rejette LIMIT=abc');
  else fail('run.sh LIMIT=abc', badLimitA.slice(0, 200));
  const badRw = runValidate('RW_TIMEOUT=15s');
  if (badRw.includes('RC=1') && badRw.includes('RW_TIMEOUT invalide')) ok('run.sh rejette RW_TIMEOUT=15s');
  else fail('run.sh RW_TIMEOUT=15s', badRw.slice(0, 200));
  const zeros = runValidate('LIMIT=0 RW_TIMEOUT=0 FFMPEG_BIN=/usr/bin/true');
  if (zeros.includes('RC=0')) ok('run.sh accepte LIMIT=0 / RW_TIMEOUT=0 (désactivation explicite)');
  else fail('run.sh LIMIT=0 / RW_TIMEOUT=0', zeros.slice(0, 200));

  // 4i. normalize.sh : anti-collision slugs, garde disque, sources processed/
  console.log('\n4i) normalize.sh : anti-collision, garde disque, sources processed/ :');
  const ch2Inc = path.join(ch2Base, 'incoming');
  const ch2Lib = path.join(ch2Base, 'library');
  const tiny = (name) => execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=160x120:d=0.5', '-c:v', 'libx264', path.join(ch2Inc, name)]);
  const normCh2 = (extra = '') => runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" ${extra} bash "${kitPosix}/normalize.sh" ch2 2>&1`);
  const libCount = () => fs.readdirSync(ch2Lib).filter(n => n.endsWith('.mp4')).length;
  tiny('a b.mp4'); tiny('a_b.mp4');
  const normColl = normCh2();
  const hAb = crypto.createHash('sha256').update('a_b.mp4').digest('hex').slice(0, 8);
  if (fs.existsSync(path.join(ch2Lib, 'a_b.mp4')) && fs.existsSync(path.join(ch2Lib, `a_b-${hAb}.mp4`)) && normColl.includes('collision de nom')) {
    ok(`Anti-collision : "a b.mp4" et "a_b.mp4" -> 2 fichiers distincts (suffixe ${hAb}, plus d'ignorance silencieuse)`);
  } else fail('Anti-collision slugs', normColl.slice(0, 300));
  const nBefore = libCount();
  const rerun = normCh2();
  if (libCount() === nBefore && (rerun.match(/déjà normalisé/g) || []).length >= 2) {
    ok('Idempotent : re-run ne ré-encode rien (provenance library/.sources/)');
  } else fail('Idempotence normalize', `count=${libCount()} (avant ${nBefore})`);
  const procDir = path.join(ch2Inc, 'processed');
  const movedOk = ['a b.mp4', 'a_b.mp4', '01_gris.mp4'].every(n => fs.existsSync(path.join(procDir, n)))
    && fs.readdirSync(ch2Inc).filter(n => n.endsWith('.mp4')).length === 0;
  if (movedOk) ok('Sources traitées déplacées vers incoming/processed/ (rien n\'est supprimé)');
  else fail('Sources processed/', fs.readdirSync(ch2Inc).join(','));
  fs.rmSync(path.join(ch2Lib, '.sources', 'a_b.src'));
  normCh2();
  const adoptedMap = path.join(ch2Lib, '.sources', 'a_b.src');
  if (fs.existsSync(adoptedMap) && fs.readFileSync(adoptedMap, 'utf8').trim() === 'a b.mp4' && libCount() === nBefore) {
    ok('Fichier hérité sans provenance : adopté sans ré-encodage (migration douce)');
  } else fail('Adoption fichier hérité');
  tiny('c.mp4');
  normCh2('PURGE_SOURCES=true');
  if (fs.existsSync(path.join(ch2Lib, 'c.mp4')) && !fs.existsSync(path.join(ch2Inc, 'c.mp4')) && !fs.existsSync(path.join(procDir, 'c.mp4'))) {
    ok('PURGE_SOURCES=true : source supprimée après normalisation (disque libéré)');
  } else fail('PURGE_SOURCES=true');
  tiny('d.mp4');
  const diskOut = runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" MIN_FREE_MB=99999999 bash "${kitPosix}/normalize.sh" ch2 2>&1; echo "RC=$?"`);
  if (diskOut.includes('RC=1') && diskOut.includes('espace disque insuffisant')
      && !fs.existsSync(path.join(ch2Lib, 'd.mp4')) && fs.existsSync(path.join(ch2Inc, 'd.mp4'))) {
    ok('Garde disque : encodage refusé si espace insuffisant (MIN_FREE_MB), source conservée');
  } else fail('Garde disque normalize', diskOut.slice(0, 300));

  // 4j. watchdog.sh : alerte loop.ts périmé + anti-spam Telegram (stubs systemctl/curl/logger)
  console.log('\n4j) watchdog.sh : alerte loop.ts périmé + anti-spam Telegram :');
  const stubDir = path.join(tmpRoot, 'stub-bin');
  const stubLog = path.join(tmpRoot, 'stub-log');
  fs.mkdirSync(stubDir); fs.mkdirSync(stubLog);
  const writeStub = (name, body) => {
    const p = path.join(stubDir, name);
    fs.writeFileSync(p, body, 'utf8');
    fs.chmodSync(p, 0o755);
  };
  // MainPID=0 -> /proc/0 absent -> cpu=0 : le détecteur "flux figé" reste inactif,
  // on isole précisément l'alerte loop.ts et le cooldown.
  writeStub('systemctl', `#!/usr/bin/env bash
case "$1" in
  is-active) echo active ;;
  show) case "$*" in *MainPID*) echo 0 ;; *) echo 0 ;; esac ;;
  restart) echo "restart $*" >> "${toPosix(stubLog)}/restarts.log" ;;
esac
exit 0
`);
  writeStub('curl', `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(stubLog)}/curl.log"
exit 0
`);
  writeStub('logger', `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${toPosix(stubLog)}/journal.log"
exit 0
`);
  const etc2 = path.join(tmpRoot, 'etc2');
  fs.mkdirSync(path.join(etc2, 'channels'), { recursive: true });
  const wdEnv = path.join(etc2, 'watchdog.env');
  const wdConf = (cooldown) => fs.writeFileSync(wdEnv, `TELEGRAM_BOT_TOKEN=testtoken\nTELEGRAM_CHAT_ID=123\nALERT_COOLDOWN_S=${cooldown}\n`, 'utf8');
  fs.writeFileSync(path.join(etc2, 'channels', 'ch1-youtube.env'), `RTMP_URL=rtmp://example.invalid/live/cle\nPLAYLIST=${toPosix(plPath)}\n`, 'utf8');
  wdConf(3600);
  const wdRun = () => runBash(`PATH="${toPosix(stubDir)}:$PATH" STREAM_DIR="${tmpPosix}/var" CONF_DIR="${toPosix(etc2)}" bash "${kitPosix}/watchdog.sh" 2>&1 || true`);
  const curlLog = path.join(stubLog, 'curl.log');
  const curlCount = () => fs.existsSync(curlLog) ? fs.readFileSync(curlLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  const journalAlerts = () => fs.existsSync(path.join(stubLog, 'journal.log'))
    ? fs.readFileSync(path.join(stubLog, 'journal.log'), 'utf8').split('\n').filter(l => l.includes('ALERTE')).length : 0;
  // loop.ts est périmé ici (mtime passé par le test fallback 4e-bis) -> alerte attendue
  wdRun();
  const curlTxt = fs.existsSync(curlLog) ? fs.readFileSync(curlLog, 'utf8') : '';
  if (curlCount() === 1 && curlTxt.includes('loop.ts') && curlTxt.includes('make-playlist.sh ch1')) {
    ok('Watchdog : loop.ts périmé pendant la diffusion -> alerte Telegram avec remède (make-playlist.sh)');
  } else fail('Alerte loop.ts périmé', `envois=${curlCount()}`);
  wdRun();
  if (curlCount() === 1 && journalAlerts() >= 2) {
    ok('Anti-spam : 2e contrôle -> pas de nouvel envoi Telegram (cooldown), journal complet');
  } else fail('Anti-spam cooldown', `envois=${curlCount()}, journal=${journalAlerts()}`);
  wdConf(0);
  wdRun();
  if (curlCount() === 2) ok('ALERT_COOLDOWN_S=0 : aucune limitation (nouvel envoi)');
  else fail('Cooldown 0', `envois=${curlCount()}`);
  const future = new Date(Date.now() + 120000);
  fs.utimesSync(loopTs, future, future);
  fs.rmSync(path.join(tmpRoot, 'var', 'watchdog.state'), { force: true });
  wdConf(3600);
  wdRun();
  if (curlCount() === 2) ok('loop.ts frais : aucune alerte fallback (pas de faux positif)');
  else fail('loop.ts frais', `envois=${curlCount()}`);

  // 4k. streamctl backup : logos inclus + chiffrement --encrypt (age, fallback gpg)
  console.log('\n4k) streamctl backup : logos + chiffrement --encrypt :');
  const isWin = process.platform === 'win32';
  const bk1 = path.join(tmpRoot, 'bk1');
  runBash(`STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/streamctl" backup "${toPosix(bk1)}" >/dev/null 2>&1`);
  const t1 = fs.existsSync(bk1) ? fs.readdirSync(bk1).find(n => n.endsWith('.tar.gz')) : undefined;
  if (t1 && (isWin || (fs.statSync(path.join(bk1, t1)).mode & 0o777) === 0o600)) {
    ok(`backup : archive créée (${isWin ? 'mode 600 vérifié sur Linux/CI' : 'chmod 600'})`);
  } else fail('backup archive chmod 600', String(t1));
  const listing = t1 ? execFileSync('tar', ['tzf', path.join(bk1, t1)], { encoding: 'utf8' }) : '';
  if (listing.includes('etc/channels/ch1.conf') && listing.includes('etc/channels/ch1-youtube.env')
      && listing.includes('var/channels/ch1/playlist.txt') && listing.includes('var/channels/ch2/logo.png')) {
    ok('backup : configs + playlists + logo.png inclus (identité du canal complète)');
  } else fail('backup contenu', listing.slice(0, 300));
  // Stub age : vérifie le câblage (args -p -o, archive claire supprimée, chmod 600)
  writeStub('age', `#!/usr/bin/env bash
out=""; prev=""
for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done
for last; do :; done
cp "$last" "$out"
`);
  const bk2 = path.join(tmpRoot, 'bk2');
  runBash(`PATH="${toPosix(stubDir)}:$PATH" STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/streamctl" backup "${toPosix(bk2)}" --encrypt >/dev/null 2>&1`);
  const t2 = fs.existsSync(bk2) ? fs.readdirSync(bk2) : [];
  const ageFile = t2.find(n => n.endsWith('.tar.gz.age'));
  if (ageFile && !t2.some(n => n.endsWith('.tar.gz')) && (isWin || (fs.statSync(path.join(bk2, ageFile)).mode & 0o777) === 0o600)) {
    ok(`backup --encrypt (age) : archive chiffrée (${isWin ? 'mode 600 vérifié sur Linux/CI' : 'chmod 600'}), archive claire supprimée`);
  } else fail('backup --encrypt age', t2.join(','));
  // PATH minimal (sans age/gpg système) + stub gpg -> fallback gpg déterministe.
  // Wrappers à shebang absolu (pas de ln -s : sous Git Bash, ln -s COPIE le
  // binaire, ce qui casse les DLL MSYS ; le wrapper exec est portable).
  const miniTools = 'bash dirname mkdir date tar chmod rm cp gzip';
  const miniDir = path.join(tmpRoot, 'mini-bin');
  const miniGDir = path.join(tmpRoot, 'mini-g-bin');
  fs.mkdirSync(miniDir); fs.mkdirSync(miniGDir);
  runBash(`BASH_ABS="$(command -v bash)"; for t in ${miniTools}; do T="$(command -v "$t")"; for d in "${toPosix(miniDir)}" "${toPosix(miniGDir)}"; do printf '#!%s\\nexec "%s" "$@"\\n' "$BASH_ABS" "$T" > "$d/$t"; chmod +x "$d/$t"; done; done`);
  fs.writeFileSync(path.join(miniGDir, 'gpg'), `#!/usr/bin/env bash
out=""; prev=""
for a in "$@"; do if [ "$prev" = "--output" ] || [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done
for last; do :; done
cp "$last" "$out"
`, 'utf8');
  fs.chmodSync(path.join(miniGDir, 'gpg'), 0o755);
  const bk3 = path.join(tmpRoot, 'bk3');
  runBash(`PATH="${toPosix(miniGDir)}" STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/streamctl" backup "${toPosix(bk3)}" --encrypt >/dev/null 2>&1`);
  const t3 = fs.existsSync(bk3) ? fs.readdirSync(bk3) : [];
  if (t3.some(n => n.endsWith('.tar.gz.gpg')) && !t3.some(n => n.endsWith('.tar.gz'))) {
    ok('backup --encrypt : fallback gpg si age absent (archive claire supprimée)');
  } else fail('backup --encrypt fallback gpg', t3.join(','));
  const bk4 = path.join(tmpRoot, 'bk4');
  const noTool = runBash(`PATH="${toPosix(miniDir)}" STREAM_DIR="${tmpPosix}/var" CONF_DIR="${tmpPosix}/etc" bash "${kitPosix}/streamctl" backup "${toPosix(bk4)}" --encrypt 2>&1; echo "RC=$?"`);
  if (noTool.includes('RC=1') && noTool.includes('age') && noTool.includes('gpg') && !fs.existsSync(bk4)) {
    ok('backup --encrypt sans age ni gpg : erreur explicite, aucune archive créée');
  } else fail('backup --encrypt sans outil', noTool.slice(0, 300));
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// 5. Packaging archive tar.gz prête pour SCP vers Hostinger KVM 2
console.log('\n5) Packaging archive de déploiement :');
if (failed === 0) {
  try {
    execFileSync('tar', ['-czf', ARCHIVE_OUT, '-C', __dirname, 'stream-kit'], { stdio: 'inherit' });
    const stat = fs.statSync(ARCHIVE_OUT);
    const archiveSha = crypto.createHash('sha256').update(fs.readFileSync(ARCHIVE_OUT)).digest('hex');
    ok(`Archive générée : stream-kit-v2.2-praetor.tar.gz (${stat.size} octets)`);
    console.log(`  SHA-256 Archive : ${archiveSha}`);
  } catch (err) {
    fail('Packaging tar.gz', err.message);
  }
}

console.log(`\n=== BILAN G0D-PRÆTOR v2.2 : ${passed} PASS / ${failed} FAIL ===`);
if (failures.length > 0) {
  console.error('\nTests en échec :');
  for (const f of failures) console.error(`  - ${f}`);
}
process.exit(failed === 0 ? 0 : 1);
