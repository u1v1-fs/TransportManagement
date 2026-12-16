const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();
const webpush = require('web-push');
const TelegramBot = require('node-telegram-bot-api');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  transports: ['polling', 'websocket'],
  trustProxy: true,
  perMessageDeflate: false
});

app.use(express.json());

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
  app.use(express.static(PUBLIC_DIR));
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

const DB_CAPACITY_MB = Number(process.env.DB_CAPACITY_MB || 25);
const AUTO_EXPORT_PERCENT = 25;
const ARRIVAL_DISTANCE_M = 500;
const SPEEDING_THRESHOLD_KMH = Number(process.env.SPEED_LIMIT_KMH || 60);
const DEVIATION_THRESHOLD_M = Number(process.env.DEVIATION_LIMIT_M || 250);
const SPEEDING_CONSECUTIVE = 3;
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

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
    distanceM REAL DEFAULT 0,
    avgSpeed REAL DEFAULT 0,
    maxSpeed REAL DEFAULT 0,
    points INTEGER DEFAULT 0
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS locations (id INTEGER PRIMARY KEY AUTOINCREMENT, busId TEXT, lat REAL, lng REAL, speed REAL, heading REAL, ts INTEGER)`);
  db.run(`CREATE TABLE IF NOT EXISTS stops (id INTEGER PRIMARY KEY AUTOINCREMENT, busId TEXT, name TEXT, lat REAL, lng REAL, sortOrder INTEGER DEFAULT 0)`);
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

  // Safe migrations
  db.run(`ALTER TABLE students ADD COLUMN stopId INTEGER`, err => {
    if (err && !String(err.message).includes('duplicate column')) {
      console.error('ALTER students error:', err.message);
    }
  });
  ['distanceM REAL DEFAULT 0', 'avgSpeed REAL DEFAULT 0', 'maxSpeed REAL DEFAULT 0', 'points INTEGER DEFAULT 0']
    .forEach(col => {
      db.run(`ALTER TABLE trips ADD COLUMN ${col}`, err => {
        if (err && !String(err.message).includes('duplicate column')) { /* ignore */ }
      });
    });
});

const runQuery = (sql, p = []) => new Promise((res, rej) =>
  db.run(sql, p, function (e) { e ? rej(e) : res({ id: this.lastID, changes: this.changes }); }));
const allQuery = (sql, p = []) => new Promise((res, rej) =>
  db.all(sql, p, (e, r) => e ? rej(e) : res(r)));
const getQuery = (sql, p = []) => new Promise((res, rej) =>
  db.get(sql, p, (e, r) => e ? rej(e) : res(r)));

// ============================================================
// VAPID KEYS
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
    const studentId = match[1] ? match[1].trim().toUpperCase() : null;

    if (!studentId) {
      telegramBot.sendMessage(chatId,
        '👋 Welcome to School Transport Bot!\n\n' +
        'To link to your child, send:\n' +
        '`/start STU-001`\n\n' +
        '(Replace STU-001 with your child\'s Student ID)',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const student = await getQuery('SELECT * FROM students WHERE id=?', [studentId]);
    if (!student) {
      telegramBot.sendMessage(chatId, `❌ Student ID "${studentId}" not found. Please check and try again.`);
      return;
    }

    await runQuery(
      `INSERT INTO parent_telegram (studentId, chatId, parentName, linkedAt)
       VALUES (?,?,?,?)
       ON CONFLICT(chatId) DO UPDATE SET studentId=excluded.studentId, linkedAt=excluded.linkedAt`,
      [studentId, chatId, msg.from?.first_name || 'Parent', Date.now()]
    );

    telegramBot.sendMessage(chatId,
      `✅ Linked successfully!\n\n` +
      `👦 Student: *${student.name}* (${student.id})\n` +
      `🚌 Bus: ${student.busId || '—'}\n\n` +
      `You will now receive *SOS emergency alerts* for this student.`,
      { parse_mode: 'Markdown' }
    );
    console.log(`📱 Parent linked: chat ${chatId} → ${studentId}`);
  });

  telegramBot.onText(/\/status/, async (msg) => {
    const chatId = String(msg.chat.id);
    const link = await getQuery('SELECT * FROM parent_telegram WHERE chatId=?', [chatId]);
    if (!link) {
      telegramBot.sendMessage(chatId, 'Not linked. Send `/start STU-001` to link.', { parse_mode: 'Markdown' });
      return;
    }
    const student = await getQuery('SELECT * FROM students WHERE id=?', [link.studentId]);
    telegramBot.sendMessage(chatId,
      `📋 *Status*\nStudent: ${student?.name || '—'} (${link.studentId})\nBus: ${student?.busId || '—'}`,
      { parse_mode: 'Markdown' }
    );
  });
} else {
  console.warn('⚠️ TELEGRAM_BOT_TOKEN not set — Telegram notifications disabled');
}

async function notifyParentsSOS(alert) {
  if (!telegramBot) return;
  try {
    const links = await allQuery(
      'SELECT * FROM parent_telegram WHERE studentId IN (SELECT id FROM students WHERE busId=?)',
      [alert.busId]
    );
    if (!links.length) return;

    const text =
      `🆘 *SOS EMERGENCY ALERT*\n\n` +
      `🚌 Bus: *${alert.busId}*\n` +
      `👨‍✈️ Driver: ${alert.driverName || alert.driverId || 'Unknown'}\n` +
      `📢 Message: ${alert.message}\n` +
      `📍 Location: ${Number(alert.lat).toFixed(5)}, ${Number(alert.lng).toFixed(5)}\n` +
      `🕒 Time: ${new Date(alert.ts).toLocaleString()}\n\n` +
      `Please contact the school immediately.`;

    for (const link of links) {
      try {
        await telegramBot.sendMessage(link.chatId, text, { parse_mode: 'Markdown' });
        console.log(`📨 Telegram SOS sent to parent chat ${link.chatId} (student ${link.studentId})`);
      } catch (e) {
        console.error(`Telegram send failed for ${link.chatId}:`, e.message);
      }
    }
  } catch (e) {
    console.error('notifyParentsSOS error:', e);
  }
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
      await runQuery('INSERT INTO stops (busId,name,lat,lng,sortOrder) VALUES (?,?,?,?,?)',
        ['BUS-01', s.name, s.lat, s.lng, s.sortOrder]);
  }
  const b2 = await getQuery("SELECT COUNT(*) AS c FROM stops WHERE busId='BUS-02'");
  if (b2.c === 0) {
    const demo2 = [
      { name: 'School Gate', lat: 17.2778, lng: 78.4962, sortOrder: 1 },
      { name: 'East Market', lat: 17.2900, lng: 78.5200, sortOrder: 2 },
      { name: 'Tech Park', lat: 17.3000, lng: 78.5400, sortOrder: 3 }
    ];
    for (const s of demo2)
      await runQuery('INSERT INTO stops (busId,name,lat,lng,sortOrder) VALUES (?,?,?,?,?)',
        ['BUS-02', s.name, s.lat, s.lng, s.sortOrder]);
  }
}

const activeBuses = new Map();
const activeStudents = new Map();
const activeTrips = new Map();
const lastSave = new Map();
const lastNotified = new Map();
const speedStreaks = new Map();
const alertCooldowns = new Map();

// ============================================================
// HELPERS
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
    console.warn('Push failed for', sub.endpoint, err.statusCode);
    if (err.statusCode === 404 || err.statusCode === 410) {
      await runQuery('DELETE FROM push_subscriptions WHERE endpoint=?', [sub.endpoint]);
    }
    return false;
  }
}

async function checkArrivalNotifications(busId, lat, lng) {
  const stops = await allQuery('SELECT * FROM stops WHERE busId=? ORDER BY sortOrder ASC, id ASC', [busId]);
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
      data: { busId, stopId: stop.id, stopName: stop.name, lat: stop.lat, lng: stop.lng }
    };

    for (const sub of subs) await sendPushToSub(sub, payload);
    for (const s of subs) {
      await runQuery(
        'INSERT INTO arrival_notifications (studentId,busId,stopId,stopName,ts) VALUES (?,?,?,?,?)',
        [s.studentId, busId, stop.id, stop.name, Date.now()]
      );
    }
    io.to(`bus-${busId}`).emit('arrival-alert', payload);
    console.log(`🔔 Arrival push sent: ${busId} near ${stop.name}`);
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
    [busId, driverId || null, driverName || driverId || '', type, message, lat, lng, speed || 0, ts]
  );
  const alert = await getQuery('SELECT * FROM system_alerts WHERE id=?', [r.id]);
  io.to('admins').emit('system-alert', alert);
  io.to('dashboard').emit('system-alert', alert);
  console.log(`⚠️ [${type}] ${busId}: ${message}`);
  return alert;
}

async function checkSpeeding(busId, driverId, lat, lng, speedKmh) {
  if (speedKmh > SPEEDING_THRESHOLD_KMH) {
    const count = (speedStreaks.get(busId) || 0) + 1;
    speedStreaks.set(busId, count);
    if (count >= SPEEDING_CONSECUTIVE) {
      const driver = await getQuery('SELECT * FROM drivers WHERE id=?', [driverId]);
      await raiseSystemAlert(
        busId, driverId, driver?.name || driverId,
        'SPEEDING',
        `${busId} exceeding speed limit: ${Math.round(speedKmh)} km/h (limit ${SPEEDING_THRESHOLD_KMH} km/h)`,
        lat, lng, speedKmh
      );
      speedStreaks.set(busId, 0);
    }
  } else {
    speedStreaks.delete(busId);
  }
}

async function checkRouteDeviation(busId, driverId, lat, lng, speedKmh) {
  const stops = await allQuery('SELECT * FROM stops WHERE busId=?', [busId]);
  if (!stops.length) return;

  let minDist = Infinity;
  for (const s of stops) {
    const d = haversineMeters(lat, lng, s.lat, s.lng);
    if (d < minDist) minDist = d;
  }
  if (minDist > DEVIATION_THRESHOLD_M) {
    const driver = await getQuery('SELECT * FROM drivers WHERE id=?', [driverId]);
    await raiseSystemAlert(
      busId, driverId, driver?.name || driverId,
      'DEVIATION',
      `${busId} is ${Math.round(minDist)} m away from nearest stop (limit ${DEVIATION_THRESHOLD_M} m)`,
      lat, lng, speedKmh
    );
  }
}

async function startTrip(busId, driverId) {
  if (activeTrips.has(busId)) return activeTrips.get(busId);
  const startedAt = Date.now();
  const r = await runQuery(
    'INSERT INTO trips (busId,driverId,startedAt,endedAt,distanceM,avgSpeed,maxSpeed,points) VALUES (?,?,?,?,0,0,0,0)',
    [busId, driverId || null, startedAt, null]
  );
  const trip = {
    tripId: r.id, busId, driverId,
    startedAt, speeds: [], distanceM: 0, maxSpeed: 0, points: 0,
    lastLat: null, lastLng: null
  };
  activeTrips.set(busId, trip);
  console.log(`🚌 Trip #${r.id} started for ${busId}`);
  return trip;
}

async function stopTrip(busId) {
  const trip = activeTrips.get(busId);
  if (!trip) return null;
  const endedAt = Date.now();
  const avgSpeed = trip.speeds.length
    ? trip.speeds.reduce((a, b) => a + b, 0) / trip.speeds.length
    : 0;
  await runQuery(
    'UPDATE trips SET endedAt=?, distanceM=?, avgSpeed=?, maxSpeed=?, points=? WHERE id=?',
    [endedAt, trip.distanceM, avgSpeed, trip.maxSpeed, trip.points, trip.tripId]
  );
  activeTrips.delete(busId);
  return { tripId: trip.tripId, busId, endedAt, distanceM: trip.distanceM, avgSpeed, maxSpeed: trip.maxSpeed, points: trip.points };
}

// ============================================================
// DB SIZE + AUTO EXPORT
// ============================================================
async function exportAndCleanup(reason = 'manual') {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `export-${ts}.json`;
  const filePath = path.join(EXPORT_DIR, filename);

  const [drivers, buses, students, stops, trips, locations, sos, subs, sysAlerts, parentTg] = await Promise.all([
    allQuery('SELECT * FROM drivers'),
    allQuery('SELECT * FROM buses'),
    allQuery('SELECT * FROM students'),
    allQuery('SELECT * FROM stops'),
    allQuery('SELECT * FROM trips'),
    allQuery('SELECT * FROM locations'),
    allQuery('SELECT * FROM sos_alerts'),
    allQuery('SELECT studentId,busId,endpoint,p256dh,auth,ts FROM push_subscriptions'),
    allQuery('SELECT * FROM system_alerts'),
    allQuery('SELECT * FROM parent_telegram')
  ]);

  const payload = {
    exportedAt: new Date().toISOString(),
    reason,
    dbSizeBytes: getDbSizeBytes(),
    counts: {
      drivers: drivers.length, buses: buses.length, students: students.length,
      stops: stops.length, trips: trips.length, locations: locations.length,
      sos: sos.length, pushSubscriptions: subs.length,
      systemAlerts: sysAlerts.length, parentTelegram: parentTg.length
    },
    data: {
      drivers, buses, students, stops, trips, locations,
      sos_alerts: sos, push_subscriptions: subs,
      system_alerts: sysAlerts, parent_telegram: parentTg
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

async function checkAutoExport() {
  const size = getDbSizeBytes();
  const cap = DB_CAPACITY_MB * 1024 * 1024;
  const pct = cap ? (size / cap) * 100 : 0;
  if (pct >= AUTO_EXPORT_PERCENT) {
    console.log(`⚠️ DB reached ${pct.toFixed(1)}%. Auto-exporting…`);
    await exportAndCleanup(`auto-${AUTO_EXPORT_PERCENT}%`).catch(e => console.error(e));
  }
}

// ============================================================
// DB INFO + EXPORT API
// ============================================================
app.get('/api/db/info', async (_req, res) => {
  try {
    const [d, b, s, st, tr, lo, so, ps, sa, pt] = await Promise.all([
      getQuery('SELECT COUNT(*) AS c FROM drivers'),
      getQuery('SELECT COUNT(*) AS c FROM buses'),
      getQuery('SELECT COUNT(*) AS c FROM students'),
      getQuery('SELECT COUNT(*) AS c FROM stops'),
      getQuery('SELECT COUNT(*) AS c FROM trips'),
      getQuery('SELECT COUNT(*) AS c FROM locations'),
      getQuery('SELECT COUNT(*) AS c FROM sos_alerts'),
      getQuery('SELECT COUNT(*) AS c FROM push_subscriptions'),
      getQuery('SELECT COUNT(*) AS c FROM system_alerts'),
      getQuery('SELECT COUNT(*) AS c FROM parent_telegram')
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
        systemAlerts: sa.c, parentTelegram: pt.c
      },
      exports
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/db/export', async (_req, res) => {
  try {
    const r = await exportAndCleanup('manual');
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.use('/exports', express.static(EXPORT_DIR));

// ============================================================
// PARENT TELEGRAM API
// ============================================================
app.get('/api/parent-telegram', async (_req, res) => {
  try {
    const rows = await allQuery('SELECT * FROM parent_telegram ORDER BY linkedAt DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/parent-telegram/:id', async (req, res) => {
  try {
    await runQuery('DELETE FROM parent_telegram WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// PUSH API
// ============================================================
app.get('/api/push/vapid-public-key', (_req, res) => {
  res.json({ publicKey: vapidPublicKey });
});

app.post('/api/push/subscribe', async (req, res) => {
  try {
    const { studentId, busId, subscription } = req.body;
    if (!studentId || !busId || !subscription?.endpoint) {
      return res.status(400).json({ error: 'studentId, busId, subscription required' });
    }
    const { endpoint, keys } = subscription;
    if (!keys?.p256dh || !keys?.auth) {
      return res.status(400).json({ error: 'subscription keys required' });
    }
    await runQuery(
      `INSERT INTO push_subscriptions (studentId,busId,endpoint,p256dh,auth,ts)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET
         studentId=excluded.studentId, busId=excluded.busId, ts=excluded.ts`,
      [studentId, busId, endpoint, keys.p256dh, keys.auth, Date.now()]
    );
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
  const busId = req.query.busId;
  const subs = busId
    ? await allQuery('SELECT * FROM push_subscriptions WHERE busId=?', [busId])
    : await allQuery('SELECT * FROM push_subscriptions');

  let sent = 0;
  for (const sub of subs) {
    const ok = await sendPushToSub(sub, {
      title: '🔔 Test Notification',
      body: 'Push notifications are working!',
      icon: '/icon-192.png'
    });
    if (ok) sent++;
  }
  res.json({ ok: true, subscriptions: subs.length, sent });
});

// ============================================================
// SOS ROUTES
// ============================================================
app.get('/api/sos/active', async (_req, res) => {
  try {
    const rows = await allQuery('SELECT * FROM sos_alerts WHERE acknowledged=0 ORDER BY ts DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sos', async (_req, res) => {
  try {
    const alerts = await allQuery('SELECT * FROM sos_alerts ORDER BY ts DESC LIMIT 100');
    res.json(alerts);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/sos/:id/ack', async (req, res) => {
  try {
    await runQuery('UPDATE sos_alerts SET acknowledged=1, acknowledgedAt=? WHERE id=?',
      [Date.now(), req.params.id]);
    const updated = await getQuery('SELECT * FROM sos_alerts WHERE id=?', [req.params.id]);
    io.to('admins').emit('sos-acknowledged', updated);
    io.to('dashboard').emit('sos-acknowledged', updated);
    io.to(`bus-${updated.busId}`).emit('sos-acknowledged', updated);
    res.json({ ok: true, alert: updated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// SYSTEM ALERTS (Speeding / Deviation)
// ============================================================
app.get('/api/alerts/active', async (_req, res) => {
  try {
    const rows = await allQuery('SELECT * FROM system_alerts WHERE acknowledged=0 ORDER BY ts DESC');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/alerts', async (_req, res) => {
  try {
    const rows = await allQuery('SELECT * FROM system_alerts ORDER BY ts DESC LIMIT 200');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/alerts/:id/ack', async (req, res) => {
  try {
    await runQuery('UPDATE system_alerts SET acknowledged=1, acknowledgedAt=? WHERE id=?',
      [Date.now(), req.params.id]);
    const updated = await getQuery('SELECT * FROM system_alerts WHERE id=?', [req.params.id]);
    io.to('admins').emit('system-alert-acknowledged', updated);
    io.to('dashboard').emit('system-alert-acknowledged', updated);
    res.json({ ok: true, alert: updated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// TRIP REPORTS + CSV
// ============================================================
app.get('/api/trips', async (req, res) => {
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const start = new Date(date + 'T00:00:00').getTime();
  const end   = new Date(date + 'T23:59:59.999').getTime();
  try {
    const rows = await allQuery(
      'SELECT * FROM trips WHERE startedAt BETWEEN ? AND ? ORDER BY startedAt ASC',
      [start, end]
    );
    res.json({ date, trips: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reports/daily', async (req, res) => {
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const start = new Date(date + 'T00:00:00').getTime();
  const end   = new Date(date + 'T23:59:59.999').getTime();
  try {
    const trips = await allQuery(
      'SELECT * FROM trips WHERE startedAt BETWEEN ? AND ? ORDER BY startedAt ASC',
      [start, end]
    );
    const byBus = {};
    for (const t of trips) {
      if (!byBus[t.busId]) byBus[t.busId] = {
        busId: t.busId, trips: 0, distanceM: 0, durationMs: 0,
        maxSpeed: 0, points: 0
      };
      const b = byBus[t.busId];
      b.trips += 1;
      b.distanceM += (t.distanceM || 0);
      b.maxSpeed = Math.max(b.maxSpeed, t.maxSpeed || 0);
      b.points += (t.points || 0);
      b.durationMs += ((t.endedAt || Date.now()) - (t.startedAt || 0));
    }
    const summary = Object.values(byBus).map(b => ({
      busId: b.busId,
      trips: b.trips,
      distanceKm: Number((b.distanceM / 1000).toFixed(2)),
      durationMin: Math.round(b.durationMs / 60000),
      avgSpeedKmh: b.durationMs > 0
        ? Number(((b.distanceM / 1000) / (b.durationMs / 3600000)).toFixed(1))
        : 0,
      maxSpeedKmh: Math.round(b.maxSpeed),
      points: b.points
    }));
    res.json({ date, summary, trips });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reports/daily.csv', async (req, res) => {
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const start = new Date(date + 'T00:00:00').getTime();
  const end   = new Date(date + 'T23:59:59.999').getTime();
  try {
    const trips = await allQuery(
      'SELECT * FROM trips WHERE startedAt BETWEEN ? AND ? ORDER BY startedAt ASC',
      [start, end]
    );

    const header = ['TripID','BusID','DriverID','Start','End','DurationMin','DistanceKm','AvgSpeedKmh','MaxSpeedKmh','Points'];
    const lines = [header.join(',')];

    for (const t of trips) {
      const durationMin = ((t.endedAt || Date.now()) - (t.startedAt || 0)) / 60000;
      const distanceKm  = (t.distanceM || 0) / 1000;
      const avgKmh = durationMin > 0 ? (distanceKm / (durationMin / 60)) : 0;
      lines.push([
        t.id, t.busId, t.driverId || '',
        new Date(t.startedAt).toISOString(),
        t.endedAt ? new Date(t.endedAt).toISOString() : '',
        durationMin.toFixed(1), distanceKm.toFixed(2), avgKmh.toFixed(1),
        Math.round(t.maxSpeed || 0), t.points || 0
      ].join(','));
    }

    const csv = lines.join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="trip-report-${date}.csv"`);
    res.send(csv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// MASTER DATA API
// ============================================================
app.get('/api/state', async (_req, res) => {
  const drivers = await allQuery('SELECT * FROM drivers');
  const buses = await allQuery('SELECT * FROM buses');
  const students = await allQuery('SELECT * FROM students');
  res.json({
    drivers, buses,
    students: students.map(s => ({ ...s, allowDriverTrack: !!s.allowDriverTrack }))
  });
});

app.post('/api/drivers', async (req, res) => {
  const { id, name, busId } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  await runQuery(`INSERT INTO drivers (id,name,busId) VALUES (?,?,?)
                  ON CONFLICT(id) DO UPDATE SET name=excluded.name, busId=excluded.busId`,
                 [id, name || '', busId || null]);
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
  const { id, name, busId, allowDriverTrack, stopId } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  await runQuery(
    `INSERT INTO students (id,name,busId,allowDriverTrack,stopId) VALUES (?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name,
       busId=excluded.busId,
       allowDriverTrack=excluded.allowDriverTrack,
       stopId=excluded.stopId`,
    [id, name || '', busId || null, allowDriverTrack ? 1 : 0, stopId || null]
  );
  const row = await getQuery('SELECT * FROM students WHERE id=?', [id]);
  res.json({ ...row, allowDriverTrack: !!row.allowDriverTrack });
});

app.delete('/api/students/:id', async (req, res) => {
  await runQuery('DELETE FROM students WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

app.post('/api/buses', async (req, res) => {
  const { id, name, driverId } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  await runQuery(`INSERT INTO buses (id,name,driverId) VALUES (?,?,?)
                  ON CONFLICT(id) DO UPDATE SET name=excluded.name, driverId=excluded.driverId`,
                 [id, name || id, driverId || null]);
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
  const { role, id } = req.body;
  if (role === 'admin')     return res.json({ ok: true, profile: { role: 'admin', id: 'admin' } });
  if (role === 'dashboard') return res.json({ ok: true, profile: { role: 'dashboard', id: 'dashboard' } });
  if (role === 'driver') {
    const d = await getQuery('SELECT * FROM drivers WHERE id=?', [id]);
    if (!d) return res.status(404).json({ error: 'Driver ID not found' });
    return res.json({ ok: true, profile: { role: 'driver', ...d } });
  }
  if (role === 'student') {
    const s = await getQuery('SELECT * FROM students WHERE id=?', [id]);
    if (!s) return res.status(404).json({ error: 'Student ID not found' });
    let homeStop = null;
    if (s.stopId) homeStop = await getQuery('SELECT * FROM stops WHERE id=?', [s.stopId]);
    return res.json({
      ok: true,
      profile: {
        role: 'student', ...s,
        allowDriverTrack: !!s.allowDriverTrack,
        homeStop
      }
    });
  }
  res.status(400).json({ error: 'unknown role' });
});

// ============================================================
// STOPS
// ============================================================
app.get('/api/stops/:busId', async (req, res) => {
  res.json(await allQuery('SELECT * FROM stops WHERE busId=? ORDER BY sortOrder ASC, id ASC', [req.params.busId]));
});
app.post('/api/stops', async (req, res) => {
  const { busId, name, lat, lng, sortOrder } = req.body;
  if (!busId || !name || lat == null || lng == null) return res.status(400).json({ error: 'busId, name, lat, lng required' });
  const r = await runQuery('INSERT INTO stops (busId,name,lat,lng,sortOrder) VALUES (?,?,?,?,?)',
    [busId, name, Number(lat), Number(lng), sortOrder || 0]);
  res.json({ id: r.id, busId, name, lat: Number(lat), lng: Number(lng), sortOrder: sortOrder || 0 });
});
app.delete('/api/stops/:id', async (req, res) => {
  await runQuery('DELETE FROM stops WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});
app.post('/api/stops/reorder', async (req, res) => {
  const { busId, order } = req.body;
  if (!busId || !Array.isArray(order)) return res.status(400).json({ error: 'busId and order[] required' });
  for (let i = 0; i < order.length; i++)
    await runQuery('UPDATE stops SET sortOrder=? WHERE id=? AND busId=?', [i + 1, order[i], busId]);
  res.json({ ok: true });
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
  const s = await getQuery('SELECT * FROM students WHERE id=?', [req.params.studentId]);
  if (!s) return res.status(404).json({ error: 'student not found' });
  if (!s.stopId) return res.json({ stop: null, eta: null });
  const stop = await getQuery('SELECT * FROM stops WHERE id=?', [s.stopId]);
  if (!stop) return res.json({ stop: null, eta: null });

  const current = activeBuses.get(s.busId);
  if (!current) return res.json({ stop, eta: null, distance_m: null, live: false });

  try {
    const r = await fetch(
      `https://router.project-osrm.org/route/v1/driving/${current.lng},${current.lat};${stop.lng},${stop.lat}?overview=false`
    );
    const j = await r.json();
    const rt = j.routes?.[0];
    res.json({
      stop, live: true, busId: s.busId,
      distance_m: rt?.distance ?? null,
      eta_seconds: rt?.duration ?? null,
      from: { lat: current.lat, lng: current.lng }
    });
  } catch (e) { res.status(502).json({ error: 'OSRM failed: ' + e.message }); }
});

app.get('/api/eta/:busId', async (req, res) => {
  const busId = req.params.busId;
  const current = activeBuses.get(busId);
  if (!current) return res.status(404).json({ error: 'bus not live' });
  const stops = await allQuery('SELECT * FROM stops WHERE busId=? ORDER BY sortOrder ASC, id ASC', [busId]);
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
  const limit = Number(req.query.limit || 1000);
  const rows = await allQuery('SELECT lat,lng,speed,heading,ts FROM locations WHERE busId=? ORDER BY ts ASC LIMIT ?',
    [req.params.busId, limit]);
  res.json({ busId: req.params.busId, count: rows.length, points: rows });
});

// ============================================================
// SOCKET.IO
// ============================================================
io.on('connection', socket => {
  const { role, userId, busId } = socket.handshake.query;

  if (role === 'driver' && busId) {
    socket.join(`bus-${busId}`);
    socket.on('trip-start', async () => { await startTrip(busId, userId); });
    socket.on('trip-stop', async () => { await stopTrip(busId); });

    socket.on('driver-location', async pkt => {
      const loc = {
        busId, driverId: userId,
        lat: Number(pkt.lat), lng: Number(pkt.lng),
        speed: Number(pkt.speed) || 0, heading: Number(pkt.heading) || 0,
        ts: Date.now()
      };
      activeBuses.set(busId, loc);
      io.to(`bus-${busId}`).emit('location-update', loc);
      io.to('admins').emit('fleet-location', loc);
      io.to('dashboard').emit('fleet-location', loc);

      checkSpeeding(busId, userId, loc.lat, loc.lng, loc.speed).catch(e => console.error(e));
      checkRouteDeviation(busId, userId, loc.lat, loc.lng, loc.speed).catch(e => console.error(e));

      const trip = activeTrips.get(busId);
      if (trip) {
        trip.speeds.push(loc.speed);
        trip.maxSpeed = Math.max(trip.maxSpeed, loc.speed);
        trip.points += 1;
        if (trip.lastLat != null && trip.lastLng != null) {
          trip.distanceM += haversineMeters(trip.lastLat, trip.lastLng, loc.lat, loc.lng);
        }
        trip.lastLat = loc.lat;
        trip.lastLng = loc.lng;
      }

      if (!lastSave.has(busId) || Date.now() - lastSave.get(busId) > 10000) {
        lastSave.set(busId, Date.now());
        try {
          await runQuery('INSERT INTO locations (busId,lat,lng,speed,heading,ts) VALUES (?,?,?,?,?,?)',
            [busId, loc.lat, loc.lng, loc.speed, loc.heading, loc.ts]);
          await checkAutoExport();
        } catch (e) { console.error(e); }
      }

      checkArrivalNotifications(busId, loc.lat, loc.lng).catch(e => console.error('Arrival check:', e));
    });

    socket.on('sos-trigger', async pkt => {
      const driver = await getQuery('SELECT * FROM drivers WHERE id=?', [userId]);
      const current = activeBuses.get(busId);
      const lat = Number(pkt.lat ?? current?.lat ?? 0);
      const lng = Number(pkt.lng ?? current?.lng ?? 0);
      const msg = pkt.message || 'Emergency assistance needed!';
      const ts = Date.now();

      const r = await runQuery(
        `INSERT INTO sos_alerts (busId,driverId,driverName,lat,lng,message,ts,acknowledged)
         VALUES (?,?,?,?,?,?,?,0)`,
        [busId, userId, driver?.name || userId, lat, lng, msg, ts]
      );
      const alert = await getQuery('SELECT * FROM sos_alerts WHERE id=?', [r.id]);
      io.to('admins').emit('sos-alert', alert);
      io.to('dashboard').emit('sos-alert', alert);
      io.to(`bus-${busId}`).emit('sos-alert', alert);
      console.log(`🆘 SOS from ${busId} (${userId}): ${msg}`);

      notifyParentsSOS(alert).catch(e => console.error('Parent SOS notify:', e));
    });

    socket.on('request-my-students', async () => {
      const assigned = await allQuery('SELECT * FROM students WHERE busId=? AND allowDriverTrack=1', [busId]);
      socket.emit('my-students', assigned);
      for (const st of activeStudents.values())
        if (st.busId === busId) socket.emit('student-location-update', st);
    });

    socket.on('disconnect', async () => {
      await stopTrip(busId).catch(() => {});
      activeBuses.delete(busId);
      io.to('admins').emit('bus-offline', { busId });
      io.to('dashboard').emit('bus-offline', { busId });
    });
  }

  if (role === 'student' && userId) {
    getQuery('SELECT * FROM students WHERE id=?', [userId]).then(student => {
      if (student?.busId) {
        socket.join(`bus-${student.busId}`);
        if (activeBuses.has(student.busId)) socket.emit('location-update', activeBuses.get(student.busId));
      }
    });

    socket.on('student-location', async pkt => {
      const s = await getQuery('SELECT * FROM students WHERE id=?', [userId]);
      if (!s) return;
      const loc = { studentId: userId, name: s.name, busId: s.busId,
        lat: Number(pkt.lat), lng: Number(pkt.lng), ts: Date.now() };
      activeStudents.set(userId, loc);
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
// START
// ============================================================
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', async () => {
  await seedDefaults().catch(e => console.error(e));
  console.log(`Server running on port ${PORT}`);
  console.log(`DB auto-export: ${AUTO_EXPORT_PERCENT}% of ${DB_CAPACITY_MB} MB`);
  console.log(`Arrival push: ${ARRIVAL_DISTANCE_M}m | Speed limit: ${SPEEDING_THRESHOLD_KMH} km/h | Deviation: ${DEVIATION_THRESHOLD_M}m`);
});