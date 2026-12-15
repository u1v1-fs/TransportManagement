const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();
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
// SERVE STATIC FRONTEND + EXPORT DOWNLOADS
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
// SQLITE DATABASE
// ============================================================
const DB_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
const DB_PATH = path.join(DB_DIR, 'transport.db');

const EXPORT_DIR = path.join(__dirname, 'exports');
if (!fs.existsSync(EXPORT_DIR)) fs.mkdirSync(EXPORT_DIR, { recursive: true });

// 25% of 25 MB = ~6.25 MB. Override with env var if needed.
const DB_CAPACITY_MB = Number(process.env.DB_CAPACITY_MB || 25);
const AUTO_EXPORT_PERCENT = 25;

const db = new sqlite3.Database(DB_PATH, err => {
  if (err) console.error('DB open error:', err);
  else console.log('✅ SQLite DB opened:', DB_PATH);
});

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS drivers (id TEXT PRIMARY KEY, name TEXT, busId TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS buses (id TEXT PRIMARY KEY, name TEXT, driverId TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS students (id TEXT PRIMARY KEY, name TEXT, busId TEXT, allowDriverTrack INTEGER DEFAULT 0)`);
  db.run(`CREATE TABLE IF NOT EXISTS trips (id INTEGER PRIMARY KEY AUTOINCREMENT, busId TEXT, driverId TEXT, startedAt INTEGER, endedAt INTEGER)`);
  db.run(`CREATE TABLE IF NOT EXISTS locations (id INTEGER PRIMARY KEY AUTOINCREMENT, busId TEXT, lat REAL, lng REAL, speed REAL, heading REAL, ts INTEGER)`);
  db.run(`CREATE TABLE IF NOT EXISTS stops (id INTEGER PRIMARY KEY AUTOINCREMENT, busId TEXT, name TEXT, lat REAL, lng REAL, sortOrder INTEGER DEFAULT 0)`);
});

const runQuery = (sql, params = []) => new Promise((res, rej) =>
  db.run(sql, params, function (err) { err ? rej(err) : res({ id: this.lastID, changes: this.changes }); }));
const allQuery = (sql, params = []) => new Promise((res, rej) =>
  db.all(sql, params, (err, rows) => err ? rej(err) : res(rows)));
const getQuery = (sql, params = []) => new Promise((res, rej) =>
  db.get(sql, params, (err, row) => err ? rej(err) : res(row)));

async function seedDefaults() {
  const c = await getQuery('SELECT COUNT(*) AS c FROM drivers');
  if (c.c === 0) {
    await runQuery('INSERT INTO drivers (id,name,busId) VALUES (?,?,?)', ['DRV-01', 'Ahmed Khan', 'BUS-01']);
    await runQuery('INSERT INTO buses (id,name,driverId) VALUES (?,?,?)', ['BUS-01', 'Bus 01', 'DRV-01']);
    await runQuery('INSERT INTO buses (id,name,driverId) VALUES (?,?,?)', ['BUS-02', 'Bus 02', null]);
    await runQuery('INSERT INTO students (id,name,busId,allowDriverTrack) VALUES (?,?,?,?)', ['STU-001', 'Sara Ahmed', 'BUS-01', 1]);
    await runQuery('INSERT INTO students (id,name,busId,allowDriverTrack) VALUES (?,?,?,?)', ['STU-002', 'Omar Ali', 'BUS-01', 1]);
    console.log('✅ Seeded default demo data');
  }
  const bus1Stops = await getQuery("SELECT COUNT(*) AS c FROM stops WHERE busId='BUS-01'");
  if (bus1Stops.c === 0) {
    const demo = [
      { name: 'School Gate',   lat: 17.2778, lng: 78.4962, sortOrder: 1 },
      { name: 'Rizal Park',    lat: 17.2810, lng: 78.5010, sortOrder: 2 },
      { name: 'Quiapo Church', lat: 17.2855, lng: 78.5075, sortOrder: 3 },
      { name: 'City Center',   lat: 17.2900, lng: 78.5120, sortOrder: 4 }
    ];
    for (const s of demo) {
      await runQuery('INSERT INTO stops (busId,name,lat,lng,sortOrder) VALUES (?,?,?,?,?)',
        ['BUS-01', s.name, s.lat, s.lng, s.sortOrder]);
    }
  }
  const bus2Stops = await getQuery("SELECT COUNT(*) AS c FROM stops WHERE busId='BUS-02'");
  if (bus2Stops.c === 0) {
    const demo2 = [
      { name: 'School Gate', lat: 17.2778, lng: 78.4962, sortOrder: 1 },
      { name: 'East Market', lat: 17.2900, lng: 78.5200, sortOrder: 2 },
      { name: 'Tech Park',   lat: 17.3000, lng: 78.5400, sortOrder: 3 }
    ];
    for (const s of demo2) {
      await runQuery('INSERT INTO stops (busId,name,lat,lng,sortOrder) VALUES (?,?,?,?,?)',
        ['BUS-02', s.name, s.lat, s.lng, s.sortOrder]);
    }
  }
}

const activeBuses = new Map();
const activeStudents = new Map();
const lastSave = new Map();

// ============================================================
// DB SIZE + AUTO EXPORT AT 25% THRESHOLD
// ============================================================
function getDbSizeBytes() {
  try { return fs.statSync(DB_PATH).size; } catch { return 0; }
}

async function exportAndCleanup(reason = 'manual') {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `export-${ts}.json`;
  const filePath = path.join(EXPORT_DIR, filename);

  const [drivers, buses, students, stops, trips, locations] = await Promise.all([
    allQuery('SELECT * FROM drivers'),
    allQuery('SELECT * FROM buses'),
    allQuery('SELECT * FROM students'),
    allQuery('SELECT * FROM stops'),
    allQuery('SELECT * FROM trips'),
    allQuery('SELECT * FROM locations')
  ]);

  const payload = {
    exportedAt: new Date().toISOString(),
    reason,
    dbSizeBytes: getDbSizeBytes(),
    counts: {
      drivers: drivers.length, buses: buses.length, students: students.length,
      stops: stops.length, trips: trips.length, locations: locations.length
    },
    data: { drivers, buses, students, stops, trips, locations }
  };

  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf-8');
  console.log(`📦 Exported ${filename} (${locations.length} locations, ${(fs.statSync(filePath).size / 1024).toFixed(1)} KB)`);

  // Cleanup: keep master data (drivers/buses/students/stops), trim heavy tables
  await runQuery('DELETE FROM locations');
  await runQuery('DELETE FROM trips');
  await runQuery('VACUUM');

  return { filename, path: filePath, counts: payload.counts };
}

async function checkAutoExport() {
  const size = getDbSizeBytes();
  const capacity = DB_CAPACITY_MB * 1024 * 1024;
  const percent = capacity ? (size / capacity) * 100 : 0;
  if (percent >= AUTO_EXPORT_PERCENT) {
    console.log(`⚠️ DB reached ${percent.toFixed(1)}% (${(size/1024/1024).toFixed(2)} MB). Auto-exporting…`);
    try { await exportAndCleanup(`auto-${AUTO_EXPORT_PERCENT}%`); }
    catch (e) { console.error('Auto export failed:', e); }
  }
}

// ============================================================
// DB INFO + EXPORT API
// ============================================================
app.get('/api/db/info', async (_req, res) => {
  try {
    const [drivers, buses, students, stops, trips, locations] = await Promise.all([
      getQuery('SELECT COUNT(*) AS c FROM drivers'),
      getQuery('SELECT COUNT(*) AS c FROM buses'),
      getQuery('SELECT COUNT(*) AS c FROM students'),
      getQuery('SELECT COUNT(*) AS c FROM stops'),
      getQuery('SELECT COUNT(*) AS c FROM trips'),
      getQuery('SELECT COUNT(*) AS c FROM locations')
    ]);

    const size = getDbSizeBytes();
    const capacity = DB_CAPACITY_MB * 1024 * 1024;
    const percent = capacity ? (size / capacity) * 100 : 0;

    const exports = fs.existsSync(EXPORT_DIR)
      ? fs.readdirSync(EXPORT_DIR)
          .filter(f => f.endsWith('.json'))
          .map(f => {
            const st = fs.statSync(path.join(EXPORT_DIR, f));
            return { filename: f, sizeBytes: st.size, modifiedAt: st.mtimeMs };
          })
          .sort((a, b) => b.modifiedAt - a.modifiedAt)
      : [];

    res.json({
      dbPath: DB_PATH,
      sizeBytes: size,
      capacityBytes: capacity,
      percentUsed: Number(percent.toFixed(2)),
      autoExportPercent: AUTO_EXPORT_PERCENT,
      counts: {
        drivers: drivers.c, buses: buses.c, students: students.c,
        stops: stops.c, trips: trips.c, locations: locations.c
      },
      exports
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/db/export', async (_req, res) => {
  try {
    const result = await exportAndCleanup('manual');
    res.json({ ok: true, ...result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/db/exports', (_req, res) => {
  if (!fs.existsSync(EXPORT_DIR)) return res.json([]);
  const list = fs.readdirSync(EXPORT_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      const st = fs.statSync(path.join(EXPORT_DIR, f));
      return { filename: f, sizeBytes: st.size, modifiedAt: st.mtimeMs };
    })
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
  res.json(list);
});

// Serve export JSON files for download
app.use('/exports', express.static(EXPORT_DIR));

// ============================================================
// REST API (drivers/buses/students)
// ============================================================
app.get('/api/state', async (_req, res) => {
  try {
    const drivers = await allQuery('SELECT * FROM drivers');
    const buses = await allQuery('SELECT * FROM buses');
    const students = await allQuery('SELECT * FROM students');
    res.json({
      drivers, buses,
      students: students.map(s => ({ ...s, allowDriverTrack: !!s.allowDriverTrack }))
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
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
  const { id, name, busId, allowDriverTrack } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  await runQuery(`INSERT INTO students (id,name,busId,allowDriverTrack) VALUES (?,?,?,?)
                  ON CONFLICT(id) DO UPDATE SET name=excluded.name, busId=excluded.busId, allowDriverTrack=excluded.allowDriverTrack`,
                 [id, name || '', busId || null, allowDriverTrack ? 1 : 0]);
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
    return res.json({ ok: true, profile: { role: 'student', ...s, allowDriverTrack: !!s.allowDriverTrack } });
  }
  res.status(400).json({ error: 'unknown role' });
});

// ============================================================
// STOPS
// ============================================================
app.get('/api/stops/:busId', async (req, res) => {
  const rows = await allQuery('SELECT * FROM stops WHERE busId=? ORDER BY sortOrder ASC, id ASC', [req.params.busId]);
  res.json(rows);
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
  for (let i = 0; i < order.length; i++) {
    await runQuery('UPDATE stops SET sortOrder=? WHERE id=? AND busId=?', [i + 1, order[i], busId]);
  }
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
    const route = json.routes[0];
    res.json({ distance: route.distance, duration: route.duration, geometry: route.geometry });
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
      const json = await r.json();
      const route = json.routes?.[0];
      results.push({ stopId: s.id, name: s.name, lat: s.lat, lng: s.lng,
        distance_m: route?.distance ?? null, eta_seconds: route?.duration ?? null });
    } catch {
      results.push({ stopId: s.id, name: s.name, lat: s.lat, lng: s.lng, distance_m: null, eta_seconds: null });
    }
  }
  res.json({ busId, from: { lat: current.lat, lng: current.lng }, etas: results });
});

app.get('/api/history/:busId', async (req, res) => {
  const busId = req.params.busId;
  const limit = Number(req.query.limit || 1000);
  const rows = await allQuery(
    `SELECT lat, lng, speed, heading, ts FROM locations WHERE busId=? ORDER BY ts ASC LIMIT ?`,
    [busId, limit]
  );
  res.json({ busId, count: rows.length, points: rows });
});

// ============================================================
// SOCKET.IO
// ============================================================
io.on('connection', socket => {
  const { role, userId, busId } = socket.handshake.query;

  if (role === 'driver' && busId) {
    socket.join(`bus-${busId}`);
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

      if (!lastSave.has(busId) || Date.now() - lastSave.get(busId) > 10000) {
        lastSave.set(busId, Date.now());
        try {
          await runQuery('INSERT INTO locations (busId,lat,lng,speed,heading,ts) VALUES (?,?,?,?,?,?)',
            [busId, loc.lat, loc.lng, loc.speed, loc.heading, loc.ts]);
          await checkAutoExport();
        } catch (e) { console.error('Location save error:', e); }
      }
    });

    socket.on('request-my-students', async () => {
      const assigned = await allQuery('SELECT * FROM students WHERE busId=? AND allowDriverTrack=1', [busId]);
      socket.emit('my-students', assigned);
      for (const st of activeStudents.values()) {
        if (st.busId === busId) socket.emit('student-location-update', st);
      }
    });

    socket.on('disconnect', () => {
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
      const loc = { studentId: userId, name: s.name, busId: s.busId, lat: Number(pkt.lat), lng: Number(pkt.lng), ts: Date.now() };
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
  }
});

// ============================================================
// START
// ============================================================
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', async () => {
  await seedDefaults().catch(err => console.error('Seed error:', err));
  console.log(`Server running on port ${PORT}`);
  console.log(`DB auto-export threshold: ${AUTO_EXPORT_PERCENT}% of ${DB_CAPACITY_MB} MB`);
});