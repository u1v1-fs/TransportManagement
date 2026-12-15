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
// SERVE STATIC FRONTEND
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
    console.log('✅ Seeded stops for BUS-01');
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
    console.log('✅ Seeded stops for BUS-02');
  }
}

const activeBuses = new Map();
const activeStudents = new Map();
const lastSave = new Map();

// ============================================================
// REST API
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
// STOPS + REORDER
// ============================================================
app.get('/api/stops/:busId', async (req, res) => {
  try {
    const rows = await allQuery('SELECT * FROM stops WHERE busId=? ORDER BY sortOrder ASC, id ASC', [req.params.busId]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/stops', async (req, res) => {
  const { busId, name, lat, lng, sortOrder } = req.body;
  if (!busId || !name || lat == null || lng == null) {
    return res.status(400).json({ error: 'busId, name, lat, lng required' });
  }
  const r = await runQuery(
    'INSERT INTO stops (busId,name,lat,lng,sortOrder) VALUES (?,?,?,?,?)',
    [busId, name, Number(lat), Number(lng), sortOrder || 0]
  );
  res.json({ id: r.id, busId, name, lat: Number(lat), lng: Number(lng), sortOrder: sortOrder || 0 });
});

app.delete('/api/stops/:id', async (req, res) => {
  await runQuery('DELETE FROM stops WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// Bulk reorder stops for a bus: body = { busId, order: [id1, id2, ...] }
app.post('/api/stops/reorder', async (req, res) => {
  const { busId, order } = req.body;
  if (!busId || !Array.isArray(order)) return res.status(400).json({ error: 'busId and order[] required' });
  try {
    for (let i = 0; i < order.length; i++) {
      await runQuery('UPDATE stops SET sortOrder=? WHERE id=? AND busId=?', [i + 1, order[i], busId]);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// OSRM ROUTE + ETA
// ============================================================
app.get('/api/route', async (req, res) => {
  const { from, to } = req.query;
  if (!from) return res.status(400).json({ error: 'from required' });
  const coordStr = to ? `${from};${to}` : from;
  const url = `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson`;
  try {
    const r = await fetch(url);
    const json = await r.json();
    if (!json.routes || !json.routes.length) return res.status(404).json({ error: 'no route' });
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
  try {
    for (const s of stops) {
      const url = `https://router.project-osrm.org/route/v1/driving/${current.lng},${current.lat};${s.lng},${s.lat}?overview=false`;
      const r = await fetch(url);
      const json = await r.json();
      const route = json.routes?.[0];
      results.push({
        stopId: s.id, name: s.name, lat: s.lat, lng: s.lng,
        distance_m: route?.distance ?? null,
        eta_seconds: route?.duration ?? null
      });
    }
    res.json({ busId, from: { lat: current.lat, lng: current.lng }, etas: results });
  } catch (e) { res.status(502).json({ error: 'ETA failed: ' + e.message }); }
});

// ============================================================
// HISTORY
// ============================================================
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
        runQuery('INSERT INTO locations (busId,lat,lng,speed,heading,ts) VALUES (?,?,?,?,?,?)',
          [busId, loc.lat, loc.lng, loc.speed, loc.heading, loc.ts]).catch(() => {});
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
});