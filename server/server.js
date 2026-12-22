const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const sqlite3 = require('sqlite3').verbose();
const webpush = require('web-push');
const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  transports: ['polling', 'websocket'],
  trustProxy: true,
  perMessageDeflate: false,
  pingInterval: 25000,
  pingTimeout: 60000
});

app.use(express.json({ limit: '1mb' }));

// ============================================================
// CORS FOR REST ENDPOINTS (needed for local keygen.html)
// ============================================================
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.header('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

// ============================================================
// CONFIG
// ============================================================
const DB_CAPACITY_MB = Number(process.env.DB_CAPACITY_MB || 25);
const AUTO_EXPORT_PERCENT = 25;
const ARRIVAL_DISTANCE_M = 500;
const SPEEDING_THRESHOLD_KMH = Number(process.env.SPEED_LIMIT_KMH || 60);
const DEVIATION_THRESHOLD_M = Number(process.env.DEVIATION_LIMIT_M || 250);
const SPEEDING_CONSECUTIVE = 3;
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const SCHEDULE_GRACE_MIN = 10;

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || '';
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
const WHATSAPP_SOS_TEMPLATE_NAME = process.env.WHATSAPP_SOS_TEMPLATE_NAME || 'sos_emergency_alert';
const WHATSAPP_TEMPLATE_LANG = process.env.WHATSAPP_TEMPLATE_LANG || 'en_US';
const WHATSAPP_API_VERSION = 'v21.0';
const WHATSAPP_ENABLED = !!(WHATSAPP_TOKEN && WHATSAPP_PHONE_NUMBER_ID);

const MODULE_PREFIX = { DRIVER: 'DRV', STUDENT: 'STU', ADMIN: 'ADM', DASHBOARD: 'DSH' };

// ============================================================
// HELPERS
// ============================================================
const cleanId = v => String(v || '').trim().toUpperCase().slice(0, 20);
const safeFloat = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

const rateBuckets = new Map();
function rateLimit(key, maxPerMinute) {
  const now = Date.now();
  const bucket = rateBuckets.get(key) || { count: 0, resetAt: now + 60000 };
  if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + 60000; }
  bucket.count++;
  rateBuckets.set(key, bucket);
  return bucket.count <= maxPerMinute;
}

// Schedule helpers
function todayStr(d = new Date()) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function nowHm(d = new Date()) {
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}
function dayOfWeek(d = new Date()) { return String(d.getDay()); }
function hmToMin(hm) {
  const [h, m] = String(hm || '0:0').split(':');
  return Number(h) * 60 + Number(m);
}
function isScheduleActive(sched, nowDate = new Date()) {
  if (!sched) return false;
  if (sched.daysOfWeek) {
    const days = sched.daysOfWeek.split(',').map(x => x.trim());
    if (!days.includes(dayOfWeek(nowDate))) return false;
  } else {
    if (sched.date !== todayStr(nowDate)) return false;
  }
  const hm = hmToMin(nowHm(nowDate));
  return hm >= hmToMin(sched.startTime) && hm <= hmToMin(sched.endTime);
}
async function getActiveScheduleForDriver(driverId, nowDate = new Date()) {
  const rows = await allQuery('SELECT * FROM driver_schedules WHERE driverId=?', [driverId]);
  return rows.find(s => isScheduleActive(s, nowDate)) || null;
}

// ============================================================
// STATIC FRONTEND
// ============================================================
const candidates = [
  path.join(__dirname, 'public'),
  path.join(__dirname, '..', 'public'),
  path.join(process.cwd(), 'public'),
  '/app/public'
];
let PUBLIC_DIR = null;
for (const dir of candidates) {
  if (fs.existsSync(path.join(dir, 'index.html'))) { PUBLIC_DIR = dir; break; }
}
if (PUBLIC_DIR) {
  console.log('✅ Serving static from:', PUBLIC_DIR);
  app.use(express.static(PUBLIC_DIR, { etag: true, maxAge: '1h' }));
  app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
}

// ============================================================
// SQLITE
// ============================================================
const DB_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
const DB_PATH = path.join(DB_DIR, 'transport.db');
const EXPORT_DIR = path.join(__dirname, 'exports');
if (!fs.existsSync(EXPORT_DIR)) fs.mkdirSync(EXPORT_DIR, { recursive: true });

const db = new sqlite3.Database(DB_PATH, err => {
  if (err) console.error('DB open error:', err);
  else console.log('✅ SQLite DB opened:', DB_PATH);
});

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS drivers (id TEXT PRIMARY KEY, name TEXT, busId TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS buses (id TEXT PRIMARY KEY, name TEXT, driverId TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS students (
    id TEXT PRIMARY KEY, name TEXT, busId TEXT,
    allowDriverTrack INTEGER DEFAULT 0, stopId INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS trips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    busId TEXT, driverId TEXT,
    startedAt INTEGER, endedAt INTEGER,
    distanceM REAL DEFAULT 0, avgSpeed REAL DEFAULT 0,
    maxSpeed REAL DEFAULT 0, points INTEGER DEFAULT 0
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS locations (id INTEGER PRIMARY KEY AUTOINCREMENT, busId TEXT, lat REAL, lng REAL, speed REAL, heading REAL, ts INTEGER)`);
  db.run(`CREATE TABLE IF NOT EXISTS stops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    busId TEXT, name TEXT, lat REAL, lng REAL,
    sortOrder INTEGER DEFAULT 0,
    status TEXT DEFAULT 'approved',
    proposedBy TEXT, proposedAt INTEGER, approvedAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS sos_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    busId TEXT, driverId TEXT, driverName TEXT,
    lat REAL, lng REAL, message TEXT,
    ts INTEGER, acknowledged INTEGER DEFAULT 0, acknowledgedAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS system_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    busId TEXT, driverId TEXT, driverName TEXT,
    type TEXT, message TEXT,
    lat REAL, lng REAL, speed REAL,
    ts INTEGER, acknowledged INTEGER DEFAULT 0, acknowledgedAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    studentId TEXT, busId TEXT, endpoint TEXT UNIQUE,
    p256dh TEXT, auth TEXT, ts INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS arrival_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    studentId TEXT, busId TEXT, stopId INTEGER, stopName TEXT, ts INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS parent_telegram (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    studentId TEXT, chatId TEXT UNIQUE,
    parentName TEXT, linkedAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS parent_whatsapp (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    studentId TEXT, phoneNumber TEXT UNIQUE,
    parentName TEXT, linkedAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS activation_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT UNIQUE, module TEXT, label TEXT,
    maxDevices INTEGER DEFAULT 1, expiresAt INTEGER,
    createdAt INTEGER, revoked INTEGER DEFAULT 0,
    createdBy TEXT DEFAULT 'admin'
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS key_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    keyId INTEGER, key TEXT, deviceId TEXT, module TEXT,
    firstSeen INTEGER, lastSeen INTEGER,
    UNIQUE(key, deviceId)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    keyId INTEGER, key TEXT, deviceId TEXT, module TEXT, refId TEXT,
    ip TEXT, userAgent TEXT, loginAt INTEGER, logoutAt INTEGER,
    active INTEGER DEFAULT 1
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS driver_schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    driverId TEXT, driverName TEXT, busId TEXT,
    date TEXT, startTime TEXT, endTime TEXT,
    daysOfWeek TEXT, label TEXT,
    createdAt INTEGER, createdBy TEXT DEFAULT 'admin'
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS schedule_attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scheduleId INTEGER, driverId TEXT, busId TEXT, date TEXT,
    loginAt INTEGER, tripStartAt INTEGER, tripEndAt INTEGER,
    status TEXT, followUp TEXT, followUpAt INTEGER, followUpNote TEXT
  )`);

  // Indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_locations_bus_ts ON locations(busId, ts)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trips_bus_started ON trips(busId, startedAt)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sos_ack ON sos_alerts(acknowledged, ts)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sys_ack ON system_alerts(acknowledged, ts)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_stops_bus ON stops(busId, sortOrder)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_keys_module ON activation_keys(module)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sessions_key ON sessions(keyId)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_sched_driver ON driver_schedules(driverId)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_att_schedule ON schedule_attendance(scheduleId, date)`);

  // Safe migrations
  db.run(`ALTER TABLE students ADD COLUMN stopId INTEGER`, () => {});
  ['distanceM REAL DEFAULT 0', 'avgSpeed REAL DEFAULT 0', 'maxSpeed REAL DEFAULT 0', 'points INTEGER DEFAULT 0']
    .forEach(col => db.run(`ALTER TABLE trips ADD COLUMN ${col}`, () => {}));
  db.run(`ALTER TABLE stops ADD COLUMN status TEXT DEFAULT 'approved'`, () => {});
  db.run(`ALTER TABLE stops ADD COLUMN proposedBy TEXT`, () => {});
  db.run(`ALTER TABLE stops ADD COLUMN proposedAt INTEGER`, () => {});
  db.run(`ALTER TABLE stops ADD COLUMN approvedAt INTEGER`, () => {});
});

const runQuery = (sql, p = []) => new Promise((res, rej) =>
  db.run(sql, p, function (e) { e ? rej(e) : res({ id: this.lastID, changes: this.changes }); }));
const allQuery = (sql, p = []) => new Promise((res, rej) =>
  db.all(sql, p, (e, r) => e ? rej(e) : res(r)));
const getQuery = (sql, p = []) => new Promise((res, rej) =>
  db.get(sql, p, (e, r) => e ? rej(e) : res(r)));

// ============================================================
// VAPID
// ============================================================
const VAPID_PATH = path.join(DB_DIR, 'vapid.json');
let vapidPublicKey = '';

(function initVapid() {
  try {
    if (fs.existsSync(VAPID_PATH)) {
      const saved = JSON.parse(fs.readFileSync(VAPID_PATH, 'utf-8'));
      vapidPublicKey = saved.publicKey;
      webpush.setVapidDetails(saved.subject, saved.publicKey, saved.privateKey);
      console.log('✅ Loaded saved VAPID keys');
    } else {
      const keys = webpush.generateVAPIDKeys();
      const subject = 'mailto:school@example.com';
      vapidPublicKey = keys.publicKey;
      fs.writeFileSync(VAPID_PATH, JSON.stringify({
        subject, publicKey: keys.publicKey, privateKey: keys.privateKey
      }, null, 2));
      webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
      console.log('✅ Generated new VAPID keys');
    }
  } catch (e) { console.error('VAPID init error:', e); }
})();

// ============================================================
// TELEGRAM BOT
// ============================================================
let telegramBot = null;
if (TELEGRAM_BOT_TOKEN) {
  telegramBot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });
  console.log('✅ Telegram bot polling started');

  telegramBot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
    const chatId = String(msg.chat.id);
    const studentId = match[1] ? cleanId(match[1]) : null;
    if (!studentId) {
      telegramBot.sendMessage(chatId,
        '👋 Welcome to School Transport Bot!\n\nTo link to your child, send:\n`/start STU-001`\n\n(Replace STU-001 with your child\'s Student ID)',
        { parse_mode: 'Markdown' });
      return;
    }
    const student = await getQuery('SELECT * FROM students WHERE id=?', [studentId]);
    if (!student) { telegramBot.sendMessage(chatId, `❌ Student ID "${studentId}" not found.`); return; }

    await runQuery(
      `INSERT INTO parent_telegram (studentId, chatId, parentName, linkedAt)
       VALUES (?,?,?,?)
       ON CONFLICT(chatId) DO UPDATE SET studentId=excluded.studentId, linkedAt=excluded.linkedAt`,
      [studentId, chatId, msg.from?.first_name || 'Parent', Date.now()]);

    telegramBot.sendMessage(chatId,
      `✅ Linked!\nStudent: *${student.name}* (${student.id})\nBus: ${student.busId || '—'}`,
      { parse_mode: 'Markdown' });
  });

  telegramBot.onText(/\/status/, async (msg) => {
    const chatId = String(msg.chat.id);
    const link = await getQuery('SELECT * FROM parent_telegram WHERE chatId=?', [chatId]);
    if (!link) return telegramBot.sendMessage(chatId, 'Not linked. Send `/start STU-001`.', { parse_mode: 'Markdown' });
    const student = await getQuery('SELECT * FROM students WHERE id=?', [link.studentId]);
    telegramBot.sendMessage(chatId, `📋 *Status*\n${student?.name || '—'} (${link.studentId})\nBus: ${student?.busId || '—'}`, { parse_mode: 'Markdown' });
  });
} else {
  console.warn('⚠️ TELEGRAM_BOT_TOKEN not set');
}

async function notifyParentsSOS(alert) {
  if (!telegramBot) return;
  try {
    const links = await allQuery(
      'SELECT * FROM parent_telegram WHERE studentId IN (SELECT id FROM students WHERE busId=?)',
      [alert.busId]);
    if (!links.length) return;
    const text =
      `🆘 *SOS EMERGENCY*\n\n🚌 Bus: *${alert.busId}*\n👨‍✈️ Driver: ${alert.driverName || alert.driverId || 'Unknown'}\n` +
      `📢 ${alert.message}\n📍 ${Number(alert.lat).toFixed(5)}, ${Number(alert.lng).toFixed(5)}\n` +
      `🕒 ${new Date(alert.ts).toLocaleString()}\n\nPlease contact the school immediately.`;
    for (const link of links) {
      try { await telegramBot.sendMessage(link.chatId, text, { parse_mode: 'Markdown' }); }
      catch (e) { console.error('TG send fail:', e.message); }
    }
  } catch (e) { console.error('notifyParentsSOS:', e); }
}

// ============================================================
// WHATSAPP CLOUD API
// ============================================================
async function sendWhatsAppTemplate(toPhone, templateName, languageCode, bodyParams) {
  if (!WHATSAPP_ENABLED) return false;
  try {
    const url = `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`;
    const payload = {
      messaging_product: 'whatsapp',
      to: String(toPhone).replace(/[^\d]/g, ''),
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        components: [{ type: 'body', parameters: bodyParams.map(p => ({ type: 'text', text: String(p) })) }]
      }
    };
    const resp = await axios.post(url, payload, {
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      timeout: 10000
    });
    console.log(`📱 WhatsApp sent to ${toPhone}:`, resp.data?.messages?.[0]?.id || 'ok');
    return true;
  } catch (err) {
    console.error(`WhatsApp send failed for ${toPhone}:`, err.response?.data?.error?.message || err.message);
    return false;
  }
}

async function notifyParentsWhatsAppSOS(alert) {
  if (!WHATSAPP_ENABLED) return;
  try {
    const links = await allQuery(
      'SELECT * FROM parent_whatsapp WHERE studentId IN (SELECT id FROM students WHERE busId=?)',
      [alert.busId]);
    if (!links.length) return;
    const params = [
      alert.busId, alert.driverName || alert.driverId || 'Unknown',
      alert.message || 'Emergency assistance needed!',
      Number(alert.lat).toFixed(5), Number(alert.lng).toFixed(5),
      new Date(alert.ts).toLocaleString()
    ];
    for (const link of links) {
      await sendWhatsAppTemplate(link.phoneNumber, WHATSAPP_SOS_TEMPLATE_NAME, WHATSAPP_TEMPLATE_LANG, params);
    }
    console.log(`📱 WhatsApp SOS sent to ${links.length} parent(s) for ${alert.busId}`);
  } catch (e) { console.error('notifyParentsWhatsAppSOS error:', e); }
}

// ============================================================
// ACTIVATION KEYS
// ============================================================
function generateKeyString(module) {
  const prefix = MODULE_PREFIX[module] || 'KEY';
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const chunk = () => {
    let out = '';
    for (let i = 0; i < 4; i++) out += alphabet[crypto.randomInt(0, alphabet.length)];
    return out;
  };
  return `${prefix}-${chunk()}-${chunk()}-${chunk()}`;
}

async function validateKey(key, module, deviceId) {
  const row = await getQuery('SELECT * FROM activation_keys WHERE key=? AND revoked=0', [key]);
  if (!row) return { ok: false, reason: 'Key not found or revoked' };
  if (row.module !== module) return { ok: false, reason: `Key is for ${row.module}, not ${module}` };
  if (row.expiresAt && Date.now() > row.expiresAt) return { ok: false, reason: 'Key expired' };

  const devices = await allQuery('SELECT * FROM key_devices WHERE key=?', [key]);
  const known = devices.find(d => d.deviceId === deviceId);
  if (known) {
    await runQuery('UPDATE key_devices SET lastSeen=? WHERE id=?', [Date.now(), known.id]);
    return { ok: true, key: row };
  }
  if (devices.length >= (row.maxDevices || 1)) {
    return { ok: false, reason: `Device limit reached (${row.maxDevices}). Ask admin to reset device binding.` };
  }
  await runQuery('INSERT INTO key_devices (keyId,key,deviceId,module,firstSeen,lastSeen) VALUES (?,?,?,?,?,?)',
    [row.id, key, deviceId, module, Date.now(), Date.now()]);
  return { ok: true, key: row };
}

// ============================================================
// SEED DEFAULTS
// ============================================================
async function seedDefaults() {
  const c = await getQuery('SELECT COUNT(*) AS c FROM drivers');
  if (c.c === 0) {
    await runQuery('INSERT INTO drivers (id,name,busId) VALUES (?,?,?)', ['DRV-01', 'Ahmed Khan', 'BUS-01']);
    await runQuery('INSERT INTO buses (id,name,driverId) VALUES (?,?,?)', ['BUS-01', 'Bus 01', 'DRV-01']);
    await runQuery('INSERT INTO buses (id,name,driverId) VALUES (?,?,?)', ['BUS-02', 'Bus 02', null]);
    await runQuery('INSERT INTO students (id,name,busId,allowDriverTrack) VALUES (?,?,?,?)', ['STU-001', 'Sara Ahmed', 'BUS-01', 1]);
    await runQuery('INSERT INTO students (id,name,busId,allowDriverTrack) VALUES (?,?,?,?)', ['STU-002', 'Omar Ali', 'BUS-01', 1]);
  }
  const b1 = await getQuery("SELECT COUNT(*) AS c FROM stops WHERE busId='BUS-01'");
  if (b1.c === 0) {
    const demo = [
      { name: 'School Gate', lat: 17.2778, lng: 78.4962, sortOrder: 1 },
      { name: 'Rizal Park', lat: 17.2810, lng: 78.5010, sortOrder: 2 },
      { name: 'Quiapo Church', lat: 17.2855, lng: 78.5075, sortOrder: 3 },
      { name: 'City Center', lat: 17.2900, lng: 78.5120, sortOrder: 4 }
    ];
    for (const s of demo)
      await runQuery('INSERT INTO stops (busId,name,lat,lng,sortOrder,status) VALUES (?,?,?,?,?,?)',
        ['BUS-01', s.name, s.lat, s.lng, s.sortOrder, 'approved']);
  }
  const b2 = await getQuery("SELECT COUNT(*) AS c FROM stops WHERE busId='BUS-02'");
  if (b2.c === 0) {
    const demo2 = [
      { name: 'School Gate', lat: 17.2778, lng: 78.4962, sortOrder: 1 },
      { name: 'East Market', lat: 17.2900, lng: 78.5200, sortOrder: 2 },
      { name: 'Tech Park', lat: 17.3000, lng: 78.5400, sortOrder: 3 }
    ];
    for (const s of demo2)
      await runQuery('INSERT INTO stops (busId,name,lat,lng,sortOrder,status) VALUES (?,?,?,?,?,?)',
        ['BUS-02', s.name, s.lat, s.lng, s.sortOrder, 'approved']);
  }
}

// ============================================================
// STATE
// ============================================================
const activeBuses = new Map();
const activeStudents = new Map();
const activeTrips = new Map();
const lastSave = new Map();
const lastNotified = new Map();
const speedStreaks = new Map();
const alertCooldowns = new Map();
let exportDebounce = null;

// ============================================================
// UTILS
// ============================================================
const getDbSizeBytes = () => { try { return fs.statSync(DB_PATH).size; } catch { return 0; } };

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function sendPushToSub(sub, payload) {
  try {
    await webpush.sendNotification({
      endpoint: sub.endpoint,
      keys: { p256dh: sub.p256dh, auth: sub.auth }
    }, JSON.stringify(payload));
    return true;
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) {
      await runQuery('DELETE FROM push_subscriptions WHERE endpoint=?', [sub.endpoint]);
    }
    return false;
  }
}

async function checkArrivalNotifications(busId, lat, lng) {
  const stops = await allQuery("SELECT * FROM stops WHERE busId=? AND status='approved' ORDER BY sortOrder ASC, id ASC", [busId]);
  if (!stops.length) return;
  const subs = await allQuery('SELECT * FROM push_subscriptions WHERE busId=?', [busId]);
  if (!subs.length) return;

  for (const stop of stops) {
    const dist = haversineMeters(lat, lng, stop.lat, stop.lng);
    if (dist > ARRIVAL_DISTANCE_M) continue;
    const key = `${busId}:${stop.id}`;
    const last = lastNotified.get(key) || 0;
    if (Date.now() - last < 10 * 60 * 1000) continue;
    lastNotified.set(key, Date.now());

    const payload = {
      title: '🚌 Bus Arriving Soon',
      body: `${busId} is arriving at ${stop.name} (${Math.round(dist)}m away)`,
      icon: '/icon-192.png',
      data: { busId, stopId: stop.id, stopName: stop.name }
    };
    for (const sub of subs) await sendPushToSub(sub, payload);
    for (const s of subs)
      await runQuery('INSERT INTO arrival_notifications (studentId,busId,stopId,stopName,ts) VALUES (?,?,?,?,?)',
        [s.studentId, busId, stop.id, stop.name, Date.now()]);
    io.to(`bus-${busId}`).emit('arrival-alert', payload);
  }
}

async function raiseSystemAlert(busId, driverId, driverName, type, message, lat, lng, speed) {
  const cooldownKey = `${busId}:${type}`;
  const last = alertCooldowns.get(cooldownKey) || 0;
  if (Date.now() - last < ALERT_COOLDOWN_MS) return null;
  alertCooldowns.set(cooldownKey, Date.now());

  const ts = Date.now();
  const r = await runQuery(
    `INSERT INTO system_alerts (busId,driverId,driverName,type,message,lat,lng,speed,ts,acknowledged)
     VALUES (?,?,?,?,?,?,?,?,?,0)`,
    [busId, driverId || null, driverName || driverId || '', type, message, lat, lng, speed || 0, ts]);
  const alert = await getQuery('SELECT * FROM system_alerts WHERE id=?', [r.id]);
  io.to('admins').emit('system-alert', alert);
  io.to('dashboard').emit('system-alert', alert);
  return alert;
}

async function raiseFollowUp(type, message, sched) {
  const ts = Date.now();
  const r = await runQuery(
    `INSERT INTO system_alerts (busId,driverId,driverName,type,message,lat,lng,speed,ts,acknowledged)
     VALUES (?,?,?,?,?,?,?,?,?,0)`,
    [sched?.busId || 'SCHED', sched?.driverId || 'scheduler', sched?.driverName || 'Scheduler',
     type, message, 0, 0, 0, ts]);
  const alert = await getQuery('SELECT * FROM system_alerts WHERE id=?', [r.id]);
  io.to('admins').emit('system-alert', alert);
  io.to('dashboard').emit('system-alert', alert);
  return alert;
}

async function checkSpeeding(busId, driverId, lat, lng, speedKmh) {
  if (speedKmh > SPEEDING_THRESHOLD_KMH) {
    const count = (speedStreaks.get(busId) || 0) + 1;
    speedStreaks.set(busId, count);
    if (count >= SPEEDING_CONSECUTIVE) {
      const driver = await getQuery('SELECT * FROM drivers WHERE id=?', [driverId]);
      await raiseSystemAlert(busId, driverId, driver?.name || driverId, 'SPEEDING',
        `${busId} exceeding speed limit: ${Math.round(speedKmh)} km/h`, lat, lng, speedKmh);
      speedStreaks.set(busId, 0);
    }
  } else { speedStreaks.delete(busId); }
}

async function checkRouteDeviation(busId, driverId, lat, lng, speedKmh) {
  const stops = await allQuery("SELECT * FROM stops WHERE busId=? AND status='approved'", [busId]);
  if (!stops.length) return;
  let minDist = Infinity;
  for (const s of stops) {
    const d = haversineMeters(lat, lng, s.lat, s.lng);
    if (d < minDist) minDist = d;
  }
  if (minDist > DEVIATION_THRESHOLD_M) {
    const driver = await getQuery('SELECT * FROM drivers WHERE id=?', [driverId]);
    await raiseSystemAlert(busId, driverId, driver?.name || driverId, 'DEVIATION',
      `${busId} is ${Math.round(minDist)} m from nearest stop`, lat, lng, speedKmh);
  }
}

async function startTrip(busId, driverId) {
  if (activeTrips.has(busId)) return activeTrips.get(busId);
  const startedAt = Date.now();
  const r = await runQuery(
    'INSERT INTO trips (busId,driverId,startedAt,endedAt,distanceM,avgSpeed,maxSpeed,points) VALUES (?,?,?,?,0,0,0,0)',
    [busId, driverId || null, startedAt, null]);
  const trip = { tripId: r.id, busId, driverId, startedAt, speeds: [], distanceM: 0, maxSpeed: 0, points: 0, lastLat: null, lastLng: null };
  activeTrips.set(busId, trip);
  return trip;
}

async function stopTrip(busId) {
  const trip = activeTrips.get(busId);
  if (!trip) return null;
  const endedAt = Date.now();
  const avgSpeed = trip.speeds.length ? trip.speeds.reduce((a, b) => a + b, 0) / trip.speeds.length : 0;
  await runQuery(
    'UPDATE trips SET endedAt=?, distanceM=?, avgSpeed=?, maxSpeed=?, points=? WHERE id=?',
    [endedAt, trip.distanceM, avgSpeed, trip.maxSpeed, trip.points, trip.tripId]);
  activeTrips.delete(busId);
  return { tripId: trip.tripId, busId, endedAt };
}

// ============================================================
// AUTO EXPORT
// ============================================================
async function exportAndCleanup(reason = 'manual') {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `export-${ts}.json`;
  const filePath = path.join(EXPORT_DIR, filename);

  const [drivers, buses, students, stops, trips, locations, sos, subs, sysAlerts, parentTg, parentWa, keys, sessions, scheds, att] = await Promise.all([
    allQuery('SELECT * FROM drivers'),
    allQuery('SELECT * FROM buses'),
    allQuery('SELECT * FROM students'),
    allQuery('SELECT * FROM stops'),
    allQuery('SELECT * FROM trips'),
    allQuery('SELECT * FROM locations'),
    allQuery('SELECT * FROM sos_alerts'),
    allQuery('SELECT studentId,busId,endpoint,p256dh,auth,ts FROM push_subscriptions'),
    allQuery('SELECT * FROM system_alerts'),
    allQuery('SELECT * FROM parent_telegram'),
    allQuery('SELECT * FROM parent_whatsapp'),
    allQuery('SELECT * FROM activation_keys'),
    allQuery('SELECT * FROM sessions'),
    allQuery('SELECT * FROM driver_schedules'),
    allQuery('SELECT * FROM schedule_attendance')
  ]);

  const payload = {
    exportedAt: new Date().toISOString(),
    reason,
    dbSizeBytes: getDbSizeBytes(),
    counts: {
      drivers: drivers.length, buses: buses.length, students: students.length,
      stops: stops.length, trips: trips.length, locations: locations.length,
      sos: sos.length, pushSubscriptions: subs.length,
      systemAlerts: sysAlerts.length, parentTelegram: parentTg.length,
      parentWhatsapp: parentWa.length, activationKeys: keys.length, sessions: sessions.length,
      driverSchedules: scheds.length, scheduleAttendance: att.length
    },
    data: {
      drivers, buses, students, stops, trips, locations,
      sos_alerts: sos, push_subscriptions: subs,
      system_alerts: sysAlerts, parent_telegram: parentTg, parent_whatsapp: parentWa,
      activation_keys: keys, sessions,
      driver_schedules: scheds, schedule_attendance: att
    }
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf-8');
  await runQuery('DELETE FROM locations');
  await runQuery('DELETE FROM trips');
  await runQuery('DELETE FROM sos_alerts WHERE acknowledged=1');
  await runQuery('DELETE FROM system_alerts WHERE acknowledged=1');
  await runQuery('VACUUM');
  return { filename, path: filePath, counts: payload.counts };
}

function scheduleAutoExportCheck() {
  if (exportDebounce) return;
  exportDebounce = setTimeout(async () => {
    exportDebounce = null;
    const size = getDbSizeBytes();
    const cap = DB_CAPACITY_MB * 1024 * 1024;
    const pct = cap ? (size / cap) * 100 : 0;
    if (pct >= AUTO_EXPORT_PERCENT) {
      console.log(`⚠️ DB at ${pct.toFixed(1)}% → auto export`);
      await exportAndCleanup(`auto-${AUTO_EXPORT_PERCENT}%`).catch(e => console.error(e));
    }
  }, 5000);
}

// ============================================================
// DB INFO
// ============================================================
app.get('/api/db/info', async (_req, res) => {
  try {
    const [d, b, s, st, tr, lo, so, ps, sa, pt, pw, ak, ses, sc, at] = await Promise.all([
      getQuery('SELECT COUNT(*) AS c FROM drivers'),
      getQuery('SELECT COUNT(*) AS c FROM buses'),
      getQuery('SELECT COUNT(*) AS c FROM students'),
      getQuery('SELECT COUNT(*) AS c FROM stops'),
      getQuery('SELECT COUNT(*) AS c FROM trips'),
      getQuery('SELECT COUNT(*) AS c FROM locations'),
      getQuery('SELECT COUNT(*) AS c FROM sos_alerts'),
      getQuery('SELECT COUNT(*) AS c FROM push_subscriptions'),
      getQuery('SELECT COUNT(*) AS c FROM system_alerts'),
      getQuery('SELECT COUNT(*) AS c FROM parent_telegram'),
      getQuery('SELECT COUNT(*) AS c FROM parent_whatsapp'),
      getQuery('SELECT COUNT(*) AS c FROM activation_keys'),
      getQuery('SELECT COUNT(*) AS c FROM sessions'),
      getQuery('SELECT COUNT(*) AS c FROM driver_schedules'),
      getQuery('SELECT COUNT(*) AS c FROM schedule_attendance')
    ]);
    const size = getDbSizeBytes();
    const cap = DB_CAPACITY_MB * 1024 * 1024;
    const pct = cap ? (size / cap) * 100 : 0;

    const exports = fs.existsSync(EXPORT_DIR)
      ? fs.readdirSync(EXPORT_DIR).filter(f => f.endsWith('.json'))
          .map(f => {
            const s = fs.statSync(path.join(EXPORT_DIR, f));
            return { filename: f, sizeBytes: s.size, modifiedAt: s.mtimeMs };
          })
          .sort((a, b) => b.modifiedAt - a.modifiedAt)
      : [];

    res.json({
      dbPath: DB_PATH, sizeBytes: size, capacityBytes: cap,
      percentUsed: Number(pct.toFixed(2)),
      autoExportPercent: AUTO_EXPORT_PERCENT,
      counts: {
        drivers: d.c, buses: b.c, students: s.c, stops: st.c,
        trips: tr.c, locations: lo.c, sos: so.c, pushSubscriptions: ps.c,
        systemAlerts: sa.c, parentTelegram: pt.c, parentWhatsapp: pw.c,
        activationKeys: ak.c, sessions: ses.c,
        driverSchedules: sc.c, scheduleAttendance: at.c
      },
      exports
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/db/export', async (_req, res) => {
  try { res.json({ ok: true, ...(await exportAndCleanup('manual')) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.use('/exports', express.static(EXPORT_DIR));

// ============================================================
// DRIVER SCHEDULES
// ============================================================
app.get('/api/schedules', async (_req, res) => {
  try {
    const rows = await allQuery('SELECT * FROM driver_schedules ORDER BY date DESC, startTime ASC');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/schedules/attendance', async (req, res) => {
  try {
    const date = req.query.date || todayStr();
    const rows = await allQuery('SELECT * FROM schedule_attendance WHERE date=? ORDER BY id DESC', [date]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/schedules', async (req, res) => {
  const { driverId, driverName, busId, date, startTime, endTime, daysOfWeek, label } = req.body;
  if (!driverId || !date || !startTime || !endTime) {
    return res.status(400).json({ error: 'driverId, date, startTime, endTime required' });
  }
  const r = await runQuery(
    `INSERT INTO driver_schedules (driverId,driverName,busId,date,startTime,endTime,daysOfWeek,label,createdAt)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [cleanId(driverId), String(driverName || '').slice(0,80), cleanId(busId),
     date, startTime, endTime, daysOfWeek || '', String(label || '').slice(0,120), Date.now()]
  );
  res.json(await getQuery('SELECT * FROM driver_schedules WHERE id=?', [r.id]));
});

app.delete('/api/schedules/:id', async (req, res) => {
  await runQuery('DELETE FROM driver_schedules WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/schedules/attendance/:id/resolve', async (req, res) => {
  try {
    await runQuery(
      `UPDATE schedule_attendance SET followUp='resolved', followUpAt=?, followUpNote=? WHERE id=?`,
      [Date.now(), String(req.body.note || '').slice(0, 200), req.params.id]);
    const row = await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [req.params.id]);
    io.to('admins').emit('followup-resolved', row);
    io.to('dashboard').emit('followup-resolved', row);
    res.json({ ok: true, attendance: row });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/schedules/check', async (req, res) => {
  const driverId = cleanId(req.query.driverId);
  if (!driverId) return res.status(400).json({ error: 'driverId required' });
  try {
    const active = await getActiveScheduleForDriver(driverId);
    if (!active) return res.json({ active: false });
    let att = await getQuery('SELECT * FROM schedule_attendance WHERE scheduleId=? AND date=?', [active.id, todayStr()]);
    if (!att) {
      const r = await runQuery(
        `INSERT INTO schedule_attendance (scheduleId,driverId,busId,date,status) VALUES (?,?,?,?,?)`,
        [active.id, active.driverId, active.busId, todayStr(), 'pending']);
      att = await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [r.id]);
    }
    res.json({ active: true, schedule: active, attendance: att });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/schedules/login', async (req, res) => {
  const { scheduleId, driverId, busId } = req.body;
  try {
    let row = await getQuery('SELECT * FROM schedule_attendance WHERE scheduleId=? AND date=?', [scheduleId, todayStr()]);
    if (!row) {
      const r = await runQuery(
        `INSERT INTO schedule_attendance (scheduleId,driverId,busId,date,loginAt,status) VALUES (?,?,?,?,?,?)`,
        [scheduleId, cleanId(driverId), cleanId(busId), todayStr(), Date.now(), 'logged_in']);
      row = await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [r.id]);
    } else if (!row.loginAt) {
      await runQuery('UPDATE schedule_attendance SET loginAt=?, status=? WHERE id=?', [Date.now(), 'logged_in', row.id]);
      row = await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [row.id]);
    }
    res.json({ ok: true, attendance: row });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// ACTIVATION KEY API
// ============================================================
app.post('/api/keys/generate', async (req, res) => {
  try {
    const module = String(req.body.module || '').toUpperCase();
    if (!MODULE_PREFIX[module]) return res.status(400).json({ error: 'module must be DRIVER/STUDENT/ADMIN/DASHBOARD' });
    const label = String(req.body.label || '').slice(0, 120);
    const maxDevices = Math.max(1, Number(req.body.maxDevices || 1));
    const days = Number(req.body.expiryDays || 0);
    const expiresAt = days > 0 ? Date.now() + days * 24 * 60 * 60 * 1000 : 0;

    let key = generateKeyString(module);
    let exists = await getQuery('SELECT id FROM activation_keys WHERE key=?', [key]);
    while (exists) {
      key = generateKeyString(module);
      exists = await getQuery('SELECT id FROM activation_keys WHERE key=?', [key]);
    }

    const r = await runQuery(
      'INSERT INTO activation_keys (key,module,label,maxDevices,expiresAt,createdAt,createdBy) VALUES (?,?,?,?,?,?,?)',
      [key, module, label, maxDevices, expiresAt, Date.now(), 'admin']);
    res.json({ id: r.id, key, module, label, maxDevices, expiresAt });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/keys', async (_req, res) => {
  try {
    const rows = await allQuery('SELECT * FROM activation_keys ORDER BY createdAt DESC');
    const devices = await allQuery('SELECT * FROM key_devices ORDER BY lastSeen DESC');
    const byKey = {};
    for (const d of devices) (byKey[d.key] = byKey[d.key] || []).push(d);
    res.json(rows.map(r => ({ ...r, devices: byKey[r.key] || [] })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/keys/:id/revoke', async (req, res) => {
  await runQuery('UPDATE activation_keys SET revoked=1 WHERE id=?', [req.params.id]);
  await runQuery('UPDATE sessions SET active=0, logoutAt=? WHERE keyId=? AND active=1', [Date.now(), req.params.id]);
  res.json({ ok: true });
});

app.delete('/api/keys/:id', async (req, res) => {
  await runQuery('DELETE FROM key_devices WHERE keyId=?', [req.params.id]);
  await runQuery('DELETE FROM activation_keys WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/keys/:id/reset-devices', async (req, res) => {
  await runQuery('DELETE FROM key_devices WHERE keyId=?', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/keys/activate', async (req, res) => {
  if (!rateLimit('activate:' + req.ip, 20)) return res.status(429).json({ error: 'Too many attempts' });
  const { key, module, deviceId } = req.body;
  if (!key || !module || !deviceId) return res.status(400).json({ error: 'key, module, deviceId required' });
  const result = await validateKey(String(key).trim().toUpperCase(), String(module).toUpperCase(), deviceId);
  if (!result.ok) return res.status(403).json({ error: result.reason });

  const s = await runQuery(
    `INSERT INTO sessions (keyId,key,deviceId,module,ip,userAgent,loginAt,active)
     VALUES (?,?,?,?,?,?,?,1)`,
    [result.key.id, result.key.key, deviceId, module,
     req.ip || '', String(req.headers['user-agent'] || '').slice(0, 200), Date.now()]);
  res.json({ ok: true, sessionId: s.id, keyId: result.key.id, expiresAt: result.key.expiresAt });
});

app.post('/api/keys/logout', async (req, res) => {
  const { sessionId } = req.body;
  if (sessionId) await runQuery('UPDATE sessions SET active=0, logoutAt=? WHERE id=?', [Date.now(), sessionId]);
  res.json({ ok: true });
});

app.get('/api/sessions', async (_req, res) => {
  try { res.json(await allQuery('SELECT * FROM sessions ORDER BY loginAt DESC LIMIT 200')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/sessions/:id/force-logout', async (req, res) => {
  await runQuery('UPDATE sessions SET active=0, logoutAt=? WHERE id=?', [Date.now(), req.params.id]);
  res.json({ ok: true });
});

// ============================================================
// PUSH API
// ============================================================
app.get('/api/push/vapid-public-key', (_req, res) => res.json({ publicKey: vapidPublicKey }));

app.post('/api/push/subscribe', async (req, res) => {
  if (!rateLimit('push:' + req.ip, 10)) return res.status(429).json({ error: 'Too many requests' });
  try {
    const { studentId, busId, subscription } = req.body;
    if (!studentId || !busId || !subscription?.endpoint) return res.status(400).json({ error: 'studentId, busId, subscription required' });
    const { endpoint, keys } = subscription;
    if (!keys?.p256dh || !keys?.auth) return res.status(400).json({ error: 'keys required' });

    await runQuery(
      `INSERT INTO push_subscriptions (studentId,busId,endpoint,p256dh,auth,ts)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET studentId=excluded.studentId, busId=excluded.busId, ts=excluded.ts`,
      [cleanId(studentId), cleanId(busId), endpoint, keys.p256dh, keys.auth, Date.now()]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/push/unsubscribe', async (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint) return res.status(400).json({ error: 'endpoint required' });
  await runQuery('DELETE FROM push_subscriptions WHERE endpoint=?', [endpoint]);
  res.json({ ok: true });
});

app.get('/api/push/test', async (req, res) => {
  const busId = req.query.busId ? cleanId(req.query.busId) : null;
  const subs = busId
    ? await allQuery('SELECT * FROM push_subscriptions WHERE busId=?', [busId])
    : await allQuery('SELECT * FROM push_subscriptions');
  let sent = 0;
  for (const sub of subs) {
    if (await sendPushToSub(sub, { title: '🔔 Test Notification', body: 'Push notifications are working!', icon: '/icon-192.png' })) sent++;
  }
  res.json({ ok: true, subscriptions: subs.length, sent });
});

// ============================================================
// SOS
// ============================================================
app.get('/api/sos/active', async (_req, res) => {
  try { res.json(await allQuery('SELECT * FROM sos_alerts WHERE acknowledged=0 ORDER BY ts DESC')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/sos', async (_req, res) => {
  try { res.json(await allQuery('SELECT * FROM sos_alerts ORDER BY ts DESC LIMIT 100')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/sos/:id/ack', async (req, res) => {
  try {
    await runQuery('UPDATE sos_alerts SET acknowledged=1, acknowledgedAt=? WHERE id=?', [Date.now(), req.params.id]);
    const updated = await getQuery('SELECT * FROM sos_alerts WHERE id=?', [req.params.id]);
    io.to('admins').emit('sos-acknowledged', updated);
    io.to('dashboard').emit('sos-acknowledged', updated);
    io.to(`bus-${updated.busId}`).emit('sos-acknowledged', updated);
    res.json({ ok: true, alert: updated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// SYSTEM ALERTS
// ============================================================
app.get('/api/alerts/active', async (_req, res) => {
  try { res.json(await allQuery('SELECT * FROM system_alerts WHERE acknowledged=0 ORDER BY ts DESC')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/alerts', async (_req, res) => {
  try { res.json(await allQuery('SELECT * FROM system_alerts ORDER BY ts DESC LIMIT 200')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/alerts/:id/ack', async (req, res) => {
  try {
    await runQuery('UPDATE system_alerts SET acknowledged=1, acknowledgedAt=? WHERE id=?', [Date.now(), req.params.id]);
    const updated = await getQuery('SELECT * FROM system_alerts WHERE id=?', [req.params.id]);
    io.to('admins').emit('system-alert-acknowledged', updated);
    io.to('dashboard').emit('system-alert-acknowledged', updated);
    res.json({ ok: true, alert: updated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// TRIP REPORTS
// ============================================================
app.get('/api/trips', async (req, res) => {
  const date = req.query.date || todayStr();
  const start = new Date(date + 'T00:00:00').getTime();
  const end   = new Date(date + 'T23:59:59.999').getTime();
  try { res.json({ date, trips: await allQuery('SELECT * FROM trips WHERE startedAt BETWEEN ? AND ? ORDER BY startedAt ASC', [start, end]) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reports/daily', async (req, res) => {
  const date = req.query.date || todayStr();
  const start = new Date(date + 'T00:00:00').getTime();
  const end   = new Date(date + 'T23:59:59.999').getTime();
  try {
    const trips = await allQuery('SELECT * FROM trips WHERE startedAt BETWEEN ? AND ? ORDER BY startedAt ASC', [start, end]);
    const byBus = {};
    for (const t of trips) {
      if (!byBus[t.busId]) byBus[t.busId] = { busId: t.busId, trips: 0, distanceM: 0, durationMs: 0, maxSpeed: 0, points: 0 };
      const b = byBus[t.busId];
      b.trips++; b.distanceM += t.distanceM || 0;
      b.maxSpeed = Math.max(b.maxSpeed, t.maxSpeed || 0);
      b.points += t.points || 0;
      b.durationMs += ((t.endedAt || Date.now()) - (t.startedAt || 0));
    }
    const summary = Object.values(byBus).map(b => ({
      busId: b.busId, trips: b.trips,
      distanceKm: Number((b.distanceM / 1000).toFixed(2)),
      durationMin: Math.round(b.durationMs / 60000),
      avgSpeedKmh: b.durationMs > 0 ? Number(((b.distanceM / 1000) / (b.durationMs / 3600000)).toFixed(1)) : 0,
      maxSpeedKmh: Math.round(b.maxSpeed), points: b.points
    }));
    res.json({ date, summary, trips });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reports/daily.csv', async (req, res) => {
  const date = req.query.date || todayStr();
  const start = new Date(date + 'T00:00:00').getTime();
  const end   = new Date(date + 'T23:59:59.999').getTime();
  try {
    const trips = await allQuery('SELECT * FROM trips WHERE startedAt BETWEEN ? AND ? ORDER BY startedAt ASC', [start, end]);
    const lines = [['TripID','BusID','DriverID','Start','End','DurationMin','DistanceKm','AvgSpeedKmh','MaxSpeedKmh','Points'].join(',')];
    for (const t of trips) {
      const durationMin = ((t.endedAt || Date.now()) - (t.startedAt || 0)) / 60000;
      const distanceKm = (t.distanceM || 0) / 1000;
      const avgKmh = durationMin > 0 ? (distanceKm / (durationMin / 60)) : 0;
      lines.push([t.id, t.busId, t.driverId || '', new Date(t.startedAt).toISOString(),
        t.endedAt ? new Date(t.endedAt).toISOString() : '', durationMin.toFixed(1),
        distanceKm.toFixed(2), avgKmh.toFixed(1), Math.round(t.maxSpeed || 0), t.points || 0].join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="trip-report-${date}.csv"`);
    res.send(lines.join('\n'));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// MASTER DATA
// ============================================================
app.get('/api/state', async (_req, res) => {
  const drivers = await allQuery('SELECT * FROM drivers');
  const buses = await allQuery('SELECT * FROM buses');
  const students = await allQuery('SELECT * FROM students');
  res.json({ drivers, buses, students: students.map(s => ({ ...s, allowDriverTrack: !!s.allowDriverTrack })) });
});

app.post('/api/drivers', async (req, res) => {
  const id = cleanId(req.body.id);
  const name = String(req.body.name || '').slice(0, 80);
  const busId = req.body.busId ? cleanId(req.body.busId) : null;
  if (!id) return res.status(400).json({ error: 'id required' });
  await runQuery(`INSERT INTO drivers (id,name,busId) VALUES (?,?,?)
                  ON CONFLICT(id) DO UPDATE SET name=excluded.name, busId=excluded.busId`,
                 [id, name, busId]);
  if (busId) await runQuery('UPDATE buses SET driverId=? WHERE id=?', [id, busId]);
  res.json(await getQuery('SELECT * FROM drivers WHERE id=?', [id]));
});

app.delete('/api/drivers/:id', async (req, res) => {
  const d = await getQuery('SELECT * FROM drivers WHERE id=?', [req.params.id]);
  if (d?.busId) await runQuery('UPDATE buses SET driverId=NULL WHERE id=?', [d.busId]);
  await runQuery('DELETE FROM drivers WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/students', async (req, res) => {
  const id = cleanId(req.body.id);
  const name = String(req.body.name || '').slice(0, 80);
  const busId = req.body.busId ? cleanId(req.body.busId) : null;
  const stopId = req.body.stopId ? Number(req.body.stopId) : null;
  const allow = !!req.body.allowDriverTrack;
  if (!id) return res.status(400).json({ error: 'id required' });
  await runQuery(
    `INSERT INTO students (id,name,busId,allowDriverTrack,stopId) VALUES (?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, busId=excluded.busId,
       allowDriverTrack=excluded.allowDriverTrack, stopId=excluded.stopId`,
    [id, name, busId, allow ? 1 : 0, stopId]);
  const row = await getQuery('SELECT * FROM students WHERE id=?', [id]);
  res.json({ ...row, allowDriverTrack: !!row.allowDriverTrack });
});

app.delete('/api/students/:id', async (req, res) => {
  await runQuery('DELETE FROM students WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/buses', async (req, res) => {
  const id = cleanId(req.body.id);
  const name = String(req.body.name || id).slice(0, 80);
  const driverId = req.body.driverId ? cleanId(req.body.driverId) : null;
  if (!id) return res.status(400).json({ error: 'id required' });
  await runQuery(`INSERT INTO buses (id,name,driverId) VALUES (?,?,?)
                  ON CONFLICT(id) DO UPDATE SET name=excluded.name, driverId=excluded.driverId`,
                 [id, name, driverId]);
  if (driverId) await runQuery('UPDATE drivers SET busId=? WHERE id=?', [id, driverId]);
  res.json(await getQuery('SELECT * FROM buses WHERE id=?', [id]));
});

app.delete('/api/buses/:id', async (req, res) => {
  const b = await getQuery('SELECT * FROM buses WHERE id=?', [req.params.id]);
  if (b?.driverId) await runQuery('UPDATE drivers SET busId=NULL WHERE id=?', [b.driverId]);
  await runQuery('DELETE FROM buses WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/login', async (req, res) => {
  if (!rateLimit('login:' + req.ip, 30)) return res.status(429).json({ error: 'Too many attempts' });
  const { role, id, key, deviceId } = req.body;

  if (role === 'admin') {
    if (!key || !deviceId) return res.status(403).json({ error: 'Activation key + deviceId required' });
    const valid = await validateKey(String(key).trim().toUpperCase(), 'ADMIN', deviceId);
    if (!valid.ok) return res.status(403).json({ error: valid.reason });
    const sess = await runQuery(
      `INSERT INTO sessions (keyId,key,deviceId,module,refId,ip,userAgent,loginAt,active)
       VALUES (?,?,?,?,?,?,?,?,1)`,
      [valid.key.id, valid.key.key, deviceId, 'ADMIN', 'admin',
       req.ip || '', String(req.headers['user-agent'] || '').slice(0, 200), Date.now()]);
    return res.json({ ok: true, profile: { role: 'admin', id: 'admin', keyId: valid.key.id, key: valid.key.key, sessionId: sess.id, expiresAt: valid.key.expiresAt } });
  }

  if (role === 'dashboard') {
    return res.json({ ok: true, profile: { role: 'dashboard', id: 'dashboard' } });
  }

  if (!key || !deviceId) return res.status(403).json({ error: 'Activation key + deviceId required' });
  const moduleName = role === 'driver' ? 'DRIVER' : role === 'student' ? 'STUDENT' : null;
  if (!moduleName) return res.status(400).json({ error: 'unknown role' });

  const valid = await validateKey(String(key).trim().toUpperCase(), moduleName, deviceId);
  if (!valid.ok) return res.status(403).json({ error: valid.reason });

  const sess = await runQuery(
    `INSERT INTO sessions (keyId,key,deviceId,module,refId,ip,userAgent,loginAt,active)
     VALUES (?,?,?,?,?,?,?,?,1)`,
    [valid.key.id, valid.key.key, deviceId, moduleName, cleanId(id),
     req.ip || '', String(req.headers['user-agent'] || '').slice(0, 200), Date.now()]);

  if (role === 'driver') {
    const d = await getQuery('SELECT * FROM drivers WHERE id=?', [cleanId(id)]);
    if (!d) return res.status(404).json({ error: 'Driver ID not found' });

    // Schedule check
    const active = await getActiveScheduleForDriver(cleanId(id));
    if (!active) {
      return res.status(403).json({ error: 'No active schedule for this driver right now. Contact Admin.' });
    }

    let att = await getQuery('SELECT * FROM schedule_attendance WHERE scheduleId=? AND date=?', [active.id, todayStr()]);
    if (!att) {
      const r = await runQuery(
        `INSERT INTO schedule_attendance (scheduleId,driverId,busId,date,loginAt,status) VALUES (?,?,?,?,?,?)`,
        [active.id, d.id, active.busId, todayStr(), Date.now(), 'logged_in']);
      att = await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [r.id]);
    } else if (!att.loginAt) {
      await runQuery('UPDATE schedule_attendance SET loginAt=?, status=? WHERE id=?', [Date.now(), 'logged_in', att.id]);
      att = await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [att.id]);
    }

    return res.json({
      ok: true,
      profile: {
        role: 'driver', ...d,
        keyId: valid.key.id, key: valid.key.key, sessionId: sess.id, expiresAt: valid.key.expiresAt,
        schedule: active, attendanceId: att.id
      }
    });
  }
  if (role === 'student') {
    const s = await getQuery('SELECT * FROM students WHERE id=?', [cleanId(id)]);
    if (!s) return res.status(404).json({ error: 'Student ID not found' });
    let homeStop = null;
    if (s.stopId) homeStop = await getQuery('SELECT * FROM stops WHERE id=?', [s.stopId]);
    return res.json({ ok: true, profile: { role: 'student', ...s, allowDriverTrack: !!s.allowDriverTrack, homeStop, keyId: valid.key.id, key: valid.key.key, sessionId: sess.id, expiresAt: valid.key.expiresAt } });
  }
  res.status(400).json({ error: 'unknown role' });
});

// ============================================================
// STOPS
// ============================================================
app.get('/api/stops/:busId', async (req, res) => {
  const busId = cleanId(req.params.busId);
  const includePending = req.query.all === '1';
  const sql = includePending
    ? 'SELECT * FROM stops WHERE busId=? ORDER BY sortOrder ASC, id ASC'
    : "SELECT * FROM stops WHERE busId=? AND status='approved' ORDER BY sortOrder ASC, id ASC";
  res.json(await allQuery(sql, [busId]));
});

app.get('/api/stops/pending/all', async (_req, res) => {
  try {
    const rows = await allQuery("SELECT * FROM stops WHERE status='pending' ORDER BY proposedAt DESC");
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/stops', async (req, res) => {
  const busId = cleanId(req.body.busId);
  const name = String(req.body.name || '').slice(0, 80);
  const lat = safeFloat(req.body.lat);
  const lng = safeFloat(req.body.lng);
  const sortOrder = Number(req.body.sortOrder) || 0;
  const status = req.body.pending ? 'pending' : 'approved';
  const proposedBy = req.body.proposedBy || 'admin';
  if (!busId || !name) return res.status(400).json({ error: 'busId and name required' });
  if (!lat || !lng) return res.status(400).json({ error: 'valid lat, lng required' });
  const r = await runQuery(
    `INSERT INTO stops (busId,name,lat,lng,sortOrder,status,proposedBy,proposedAt,approvedAt)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [busId, name, lat, lng, sortOrder, status, proposedBy, Date.now(), status === 'approved' ? Date.now() : null]);
  const row = await getQuery('SELECT * FROM stops WHERE id=?', [r.id]);
  if (status === 'approved') {
    io.to('admins').emit('stop-added', row);
    io.to('dashboard').emit('stop-added', row);
  } else {
    io.to('admins').emit('stop-proposed', row);
    io.to('dashboard').emit('stop-proposed', row);
  }
  res.json(row);
});

app.post('/api/stops/:id/approve', async (req, res) => {
  try {
    await runQuery("UPDATE stops SET status='approved', approvedAt=? WHERE id=?", [Date.now(), req.params.id]);
    const row = await getQuery('SELECT * FROM stops WHERE id=?', [req.params.id]);
    io.to('admins').emit('stop-approved', row);
    io.to('dashboard').emit('stop-approved', row);
    io.to(`bus-${row.busId}`).emit('stop-approved', row);
    res.json({ ok: true, stop: row });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/stops/:id/reject', async (req, res) => {
  try {
    const row = await getQuery('SELECT * FROM stops WHERE id=?', [req.params.id]);
    await runQuery('DELETE FROM stops WHERE id=?', [req.params.id]);
    io.to('admins').emit('stop-rejected', row);
    io.to('dashboard').emit('stop-rejected', row);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/stops/:id', async (req, res) => {
  await runQuery('DELETE FROM stops WHERE id=?', [req.params.id]);
  await runQuery('UPDATE students SET stopId=NULL WHERE stopId=?', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/stops/reorder', async (req, res) => {
  const busId = cleanId(req.body.busId);
  const order = req.body.order;
  if (!busId || !Array.isArray(order)) return res.status(400).json({ error: 'busId and order[] required' });
  for (let i = 0; i < order.length; i++)
    await runQuery('UPDATE stops SET sortOrder=? WHERE id=? AND busId=?', [i + 1, order[i], busId]);
  res.json({ ok: true });
});

app.post('/api/stops/propose', async (req, res) => {
  const busId = cleanId(req.body.busId);
  const name = String(req.body.name || '').slice(0, 80);
  const lat = safeFloat(req.body.lat);
  const lng = safeFloat(req.body.lng);
  const proposedBy = String(req.body.proposedBy || 'driver').slice(0, 40);
  if (!busId || !name) return res.status(400).json({ error: 'busId and name required' });
  if (!lat || !lng) return res.status(400).json({ error: 'valid lat, lng required' });

  const r = await runQuery(
    `INSERT INTO stops (busId,name,lat,lng,sortOrder,status,proposedBy,proposedAt)
     VALUES (?,?,?,?,?,?,?,?)`,
    [busId, name, lat, lng, 999, 'pending', proposedBy, Date.now()]);
  const row = await getQuery('SELECT * FROM stops WHERE id=?', [r.id]);
  io.to('admins').emit('stop-proposed', row);
  io.to('dashboard').emit('stop-proposed', row);
  res.json(row);
});

// ============================================================
// OSRM + ETA + HISTORY
// ============================================================
app.get('/api/route', async (req, res) => {
  const { from, to } = req.query;
  if (!from) return res.status(400).json({ error: 'from required' });
  const coordStr = to ? `${from};${to}` : from;
  try {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson`);
    const json = await r.json();
    if (!json.routes?.length) return res.status(404).json({ error: 'no route' });
    res.json({ distance: json.routes[0].distance, duration: json.routes[0].duration, geometry: json.routes[0].geometry });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get('/api/eta/student/:studentId', async (req, res) => {
  const s = await getQuery('SELECT * FROM students WHERE id=?', [cleanId(req.params.studentId)]);
  if (!s) return res.status(404).json({ error: 'student not found' });
  if (!s.stopId) return res.json({ stop: null, eta: null });
  const stop = await getQuery("SELECT * FROM stops WHERE id=? AND status='approved'", [s.stopId]);
  if (!stop) return res.json({ stop: null, eta: null });
  const current = activeBuses.get(s.busId);
  if (!current) return res.json({ stop, eta: null, distance_m: null, live: false });
  try {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${current.lng},${current.lat};${stop.lng},${stop.lat}?overview=false`);
    const j = await r.json();
    const rt = j.routes?.[0];
    res.json({ stop, live: true, busId: s.busId, distance_m: rt?.distance ?? null, eta_seconds: rt?.duration ?? null,
      from: { lat: current.lat, lng: current.lng } });
  } catch (e) { res.status(502).json({ error: 'OSRM failed' }); }
});

app.get('/api/eta/:busId', async (req, res) => {
  const busId = cleanId(req.params.busId);
  const current = activeBuses.get(busId);
  if (!current) return res.status(404).json({ error: 'bus not live' });
  const stops = await allQuery("SELECT * FROM stops WHERE busId=? AND status='approved' ORDER BY sortOrder ASC, id ASC", [busId]);
  if (!stops.length) return res.json({ etas: [] });
  const results = [];
  for (const s of stops) {
    try {
      const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${current.lng},${current.lat};${s.lng},${s.lat}?overview=false`);
      const j = await r.json();
      const rt = j.routes?.[0];
      results.push({ stopId: s.id, name: s.name, lat: s.lat, lng: s.lng,
        distance_m: rt?.distance ?? null, eta_seconds: rt?.duration ?? null });
    } catch {
      results.push({ stopId: s.id, name: s.name, lat: s.lat, lng: s.lng, distance_m: null, eta_seconds: null });
    }
  }
  res.json({ busId, etas: results });
});

app.get('/api/history/:busId', async (req, res) => {
  const limit = Math.min(Number(req.query.limit || 1000), 5000);
  const rows = await allQuery('SELECT lat,lng,speed,heading,ts FROM locations WHERE busId=? ORDER BY ts ASC LIMIT ?',
    [cleanId(req.params.busId), limit]);
  res.json({ busId: cleanId(req.params.busId), count: rows.length, points: rows });
});

// ============================================================
// PARENT TELEGRAM
// ============================================================
app.get('/api/parent-telegram', async (_req, res) => {
  try { res.json(await allQuery('SELECT * FROM parent_telegram ORDER BY linkedAt DESC')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/parent-telegram', async (req, res) => {
  try {
    const { studentId, chatId, parentName } = req.body;
    if (!studentId || !chatId) return res.status(400).json({ error: 'studentId and chatId required' });
    const cleanedChat = String(chatId).trim();
    if (!/^-?\d+$/.test(cleanedChat)) {
      return res.status(400).json({ error: 'chatId must be numeric (e.g. 123456789 or -1001234567890)' });
    }
    const student = await getQuery('SELECT * FROM students WHERE id=?', [cleanId(studentId)]);
    if (!student) return res.status(404).json({ error: 'Student ID not found' });

    await runQuery(
      `INSERT INTO parent_telegram (studentId, chatId, parentName, linkedAt)
       VALUES (?,?,?,?)
       ON CONFLICT(chatId) DO UPDATE SET studentId=excluded.studentId, parentName=excluded.parentName, linkedAt=excluded.linkedAt`,
      [cleanId(studentId), cleanedChat, String(parentName || 'Parent').slice(0, 80), Date.now()]
    );
    const row = await getQuery('SELECT * FROM parent_telegram WHERE chatId=?', [cleanedChat]);
    res.json({ ok: true, link: row });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/parent-telegram/:id', async (req, res) => {
  try { await runQuery('DELETE FROM parent_telegram WHERE id=?', [req.params.id]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// PARENT WHATSAPP
// ============================================================
app.get('/api/parent-whatsapp', async (_req, res) => {
  try { res.json(await allQuery('SELECT * FROM parent_whatsapp ORDER BY linkedAt DESC')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/parent-whatsapp', async (req, res) => {
  try {
    const { studentId, phoneNumber, parentName } = req.body;
    if (!studentId || !phoneNumber) return res.status(400).json({ error: 'studentId and phoneNumber required' });
    const cleaned = String(phoneNumber).replace(/[^\d]/g, '');
    if (cleaned.length < 10) return res.status(400).json({ error: 'invalid phone number' });

    await runQuery(
      `INSERT INTO parent_whatsapp (studentId, phoneNumber, parentName, linkedAt)
       VALUES (?,?,?,?)
       ON CONFLICT(phoneNumber) DO UPDATE SET studentId=excluded.studentId, parentName=excluded.parentName, linkedAt=excluded.linkedAt`,
      [cleanId(studentId), cleaned, String(parentName || 'Parent').slice(0, 80), Date.now()]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/parent-whatsapp/:id', async (req, res) => {
  try { await runQuery('DELETE FROM parent_whatsapp WHERE id=?', [req.params.id]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// SOCKET.IO
// ============================================================
io.on('connection', socket => {
  const { role, userId, busId, key, deviceId } = socket.handshake.query;
  const uid = cleanId(userId);
  const bid = cleanId(busId);

  if (role === 'driver' || role === 'student' || role === 'admin') {
    if (!key || !deviceId) { socket.disconnect(true); return; }
    const moduleName = role === 'driver' ? 'DRIVER' : role === 'student' ? 'STUDENT' : 'ADMIN';
    validateKey(String(key).toUpperCase(), moduleName, String(deviceId)).then(v => {
      if (!v.ok) socket.disconnect(true);
    });
  }

  if (role === 'driver' && bid) {
    socket.join(`bus-${bid}`);
    socket.on('trip-start', async () => {
      await startTrip(bid, uid);
      const active = await getActiveScheduleForDriver(uid);
      if (active) {
        const att = await getQuery('SELECT * FROM schedule_attendance WHERE scheduleId=? AND date=?', [active.id, todayStr()]);
        if (att) {
          await runQuery('UPDATE schedule_attendance SET tripStartAt=?, status=? WHERE id=?', [Date.now(), 'in_trip', att.id]);
          io.to('admins').emit('schedule-updated', await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [att.id]));
        }
      }
    });
    socket.on('trip-stop', async () => {
      await stopTrip(bid);
      const active = await getActiveScheduleForDriver(uid);
      if (active) {
        const att = await getQuery('SELECT * FROM schedule_attendance WHERE scheduleId=? AND date=?', [active.id, todayStr()]);
        if (att) {
          await runQuery('UPDATE schedule_attendance SET tripEndAt=?, status=? WHERE id=?', [Date.now(), 'completed', att.id]);
          io.to('admins').emit('schedule-updated', await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [att.id]));
        }
      }
    });

    socket.on('driver-location', async pkt => {
      const lat = safeFloat(pkt.lat);
      const lng = safeFloat(pkt.lng);
      if (!lat && !lng) return;
      const loc = { busId: bid, driverId: uid, lat, lng, speed: safeFloat(pkt.speed), heading: safeFloat(pkt.heading), ts: Date.now() };
      activeBuses.set(bid, loc);
      io.to(`bus-${bid}`).emit('location-update', loc);
      io.to('admins').emit('fleet-location', loc);
      io.to('dashboard').emit('fleet-location', loc);

      checkSpeeding(bid, uid, lat, lng, loc.speed).catch(() => {});
      checkRouteDeviation(bid, uid, lat, lng, loc.speed).catch(() => {});

      const trip = activeTrips.get(bid);
      if (trip) {
        trip.speeds.push(loc.speed);
        trip.maxSpeed = Math.max(trip.maxSpeed, loc.speed);
        trip.points++;
        if (trip.lastLat != null) trip.distanceM += haversineMeters(trip.lastLat, trip.lastLng, lat, lng);
        trip.lastLat = lat; trip.lastLng = lng;
      }

      if (!lastSave.has(bid) || Date.now() - lastSave.get(bid) > 10000) {
        lastSave.set(bid, Date.now());
        try {
          await runQuery('INSERT INTO locations (busId,lat,lng,speed,heading,ts) VALUES (?,?,?,?,?,?)',
            [bid, lat, lng, loc.speed, loc.heading, loc.ts]);
          scheduleAutoExportCheck();
        } catch (e) { /* ignore */ }
      }

      checkArrivalNotifications(bid, lat, lng).catch(() => {});
    });

    socket.on('sos-trigger', async pkt => {
      const driver = await getQuery('SELECT * FROM drivers WHERE id=?', [uid]);
      const cur = activeBuses.get(bid);
      const lat = safeFloat(pkt.lat ?? cur?.lat ?? 0);
      const lng = safeFloat(pkt.lng ?? cur?.lng ?? 0);
      const msg = String(pkt.message || 'Emergency assistance needed!').slice(0, 200);
      const ts = Date.now();

      const r = await runQuery(
        `INSERT INTO sos_alerts (busId,driverId,driverName,lat,lng,message,ts,acknowledged)
         VALUES (?,?,?,?,?,?,?,0)`,
        [bid, uid, driver?.name || uid, lat, lng, msg, ts]);
      const alert = await getQuery('SELECT * FROM sos_alerts WHERE id=?', [r.id]);
      io.to('admins').emit('sos-alert', alert);
      io.to('dashboard').emit('sos-alert', alert);
      io.to(`bus-${bid}`).emit('sos-alert', alert);

      notifyParentsSOS(alert).catch(e => console.error('Parent SOS notify:', e));
      notifyParentsWhatsAppSOS(alert).catch(e => console.error('Parent WhatsApp SOS notify:', e));
    });

    socket.on('request-my-students', async () => {
      const assigned = await allQuery('SELECT * FROM students WHERE busId=? AND allowDriverTrack=1', [bid]);
      socket.emit('my-students', assigned);
      for (const st of activeStudents.values())
        if (st.busId === bid) socket.emit('student-location-update', st);
    });

    socket.on('disconnect', async () => {
      await stopTrip(bid).catch(() => {});
      activeBuses.delete(bid);
      io.to('admins').emit('bus-offline', { busId: bid });
      io.to('dashboard').emit('bus-offline', { busId: bid });
    });
  }

  if (role === 'student' && uid) {
    getQuery('SELECT * FROM students WHERE id=?', [uid]).then(student => {
      if (student?.busId) {
        socket.join(`bus-${student.busId}`);
        if (activeBuses.has(student.busId)) socket.emit('location-update', activeBuses.get(student.busId));
      }
    });

    socket.on('student-location', async pkt => {
      const s = await getQuery('SELECT * FROM students WHERE id=?', [uid]);
      if (!s) return;
      const loc = { studentId: uid, name: s.name, busId: s.busId, lat: safeFloat(pkt.lat), lng: safeFloat(pkt.lng), ts: Date.now() };
      activeStudents.set(uid, loc);
      if (s.busId) io.to(`bus-${s.busId}`).emit('student-location-update', loc);
      io.to('admins').emit('student-location-update', loc);
      io.to('dashboard').emit('student-location-update', loc);
    });
  }

  if (role === 'admin')     socket.join('admins');
  if (role === 'dashboard') socket.join('dashboard');

  if (role === 'admin' || role === 'dashboard') {
    socket.on('request-fleet', () => socket.emit('fleet-snapshot', [...activeBuses.values()]));
    socket.on('request-students', () => socket.emit('students-snapshot', [...activeStudents.values()]));
    socket.on('request-sos', async () => {
      const active = await allQuery('SELECT * FROM sos_alerts WHERE acknowledged=0 ORDER BY ts DESC');
      socket.emit('sos-snapshot', active);
    });
    socket.on('request-system-alerts', async () => {
      const active = await allQuery('SELECT * FROM system_alerts WHERE acknowledged=0 ORDER BY ts DESC');
      socket.emit('system-alert-snapshot', active);
    });
  }
});

// ============================================================
// SCHEDULE FOLLOW-UP WORKER
// ============================================================
setInterval(async () => {
  try {
    const today = todayStr();
    const hm = nowHm();
    const dayOfWk = dayOfWeek();

    const allScheds = await allQuery('SELECT * FROM driver_schedules');
    const todaysScheds = allScheds.filter(s =>
      (s.daysOfWeek && s.daysOfWeek.split(',').map(x => x.trim()).includes(dayOfWk)) || s.date === today
    );

    for (const sched of todaysScheds) {
      const startMin = hmToMin(sched.startTime);
      const endMin = hmToMin(sched.endTime);
      const nowMin = hmToMin(hm);

      if (nowMin < startMin + SCHEDULE_GRACE_MIN) continue;

      let att = await getQuery('SELECT * FROM schedule_attendance WHERE scheduleId=? AND date=?', [sched.id, today]);
      if (!att) {
        const r = await runQuery(
          `INSERT INTO schedule_attendance (scheduleId,driverId,busId,date,status,followUp,followUpAt)
           VALUES (?,?,?,?,?,?,?)`,
          [sched.id, sched.driverId, sched.busId, today, 'missed', 'missed_login', Date.now()]);
        att = await getQuery('SELECT * FROM schedule_attendance WHERE id=?', [r.id]);
        await raiseFollowUp('SCHEDULE_MISSED_LOGIN',
          `Driver ${sched.driverId} hasn't logged in for shift "${sched.label || sched.startTime + '–' + sched.endTime}".`, sched);
      } else if (!att.loginAt && !att.followUp) {
        await runQuery('UPDATE schedule_attendance SET status=?, followUp=?, followUpAt=? WHERE id=?',
          ['missed', 'missed_login', Date.now(), att.id]);
        await raiseFollowUp('SCHEDULE_MISSED_LOGIN',
          `Driver ${sched.driverId} missed login for shift "${sched.label || ''}".`, sched);
      }

      if (nowMin > endMin && att && att.status !== 'completed' && (!att.followUp || att.followUp === 'resolved')) {
        await runQuery('UPDATE schedule_attendance SET status=?, followUp=?, followUpAt=? WHERE id=?',
          ['missed', 'no_trip', Date.now(), att.id]);
        await raiseFollowUp('SCHEDULE_NO_TRIP',
          `Driver ${sched.driverId} did not run a trip for shift "${sched.label || ''}".`, sched);
      }
    }
  } catch (e) { console.error('Follow-up worker error:', e); }
}, 60000);

// ============================================================
// GRACEFUL SHUTDOWN
// ============================================================
async function shutdown(signal) {
  console.log(`\n🛑 ${signal} received. Stopping trips & closing…`);
  for (const busId of activeTrips.keys()) {
    await stopTrip(busId).catch(() => {});
  }
  io.close();
  server.close(() => {
    db.close(() => {
      console.log('✅ DB closed. Bye.');
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(0), 5000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ============================================================
// START
// ============================================================
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', async () => {
  await seedDefaults().catch(e => console.error(e));
  console.log(`Server running on port ${PORT}`);
  console.log(`DB auto-export: ${AUTO_EXPORT_PERCENT}% of ${DB_CAPACITY_MB} MB`);
  console.log(`Arrival: ${ARRIVAL_DISTANCE_M}m | Speed: ${SPEEDING_THRESHOLD_KMH} km/h | Deviation: ${DEVIATION_THRESHOLD_M}m`);
  console.log(`Telegram: ${TELEGRAM_BOT_TOKEN ? 'enabled' : 'disabled'} | WhatsApp: ${WHATSAPP_ENABLED ? 'enabled' : 'disabled'}`);
});