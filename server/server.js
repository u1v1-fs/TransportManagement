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
  const idx = path.join(dir, 'index.html');
  const exists = fs.existsSync(idx);
  console.log('Checking:', dir, '→ index.html exists?', exists);
  if (exists) { PUBLIC_DIR = dir; break; }
}

if (PUBLIC_DIR) {
  console.log('✅ Serving static from:', PUBLIC_DIR);
  app.use(express.static(PUBLIC_DIR));
  app.get('/', (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });
} else {
  console.error('❌ Could not find public/index.html anywhere!');
  app.get('/', (req, res) => {
    res.status(500).send('Public folder not found. Check server logs.');
  });
}

// ============================================================
// SQLITE DATABASE
// ============================================================
const DB_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
const DB_PATH = path.join(DB_DIR, 'transport.db');
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) console.error('DB open error:', err);
  else console.log('✅ SQLite DB opened:', DB_PATH);
});

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS drivers (
    id TEXT PRIMARY KEY,
    name TEXT,
    busId TEXT
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS buses (
    id TEXT PRIMARY KEY,
    name TEXT,
    driverId TEXT
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS students (
    id TEXT PRIMARY KEY,
    name TEXT,
    busId TEXT,
    allowDriverTrack INTEGER DEFAULT 0
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS trips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    busId TEXT,
    driverId TEXT,
    startedAt INTEGER,
    endedAt INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    busId TEXT,
    lat REAL,
    lng REAL,
    speed REAL,
    heading REAL,
    ts INTEGER
  )`);
});

// Promise helpers
function runQuery(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ id: this.lastID, changes: this.changes });
    });
  });
}
function allQuery(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}
function getQuery(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

// Seed default data if empty
async function seedDefaults() {
  const driverCount = await getQuery('SELECT COUNT(*) AS c FROM drivers');
  if (driverCount.c === 0) {
    await runQuery('INSERT INTO drivers (id,name,busId) VALUES (?,?,?)', ['DRV-01', 'Ahmed Khan', 'BUS-01']);
    await runQuery('INSERT INTO buses (id,name,driverId) VALUES (?,?,?)', ['BUS-01', 'Bus 01', 'DRV-01']);
    await runQuery('INSERT INTO buses (id,name,driverId) VALUES (?,?,?)', ['BUS-02', 'Bus 02', null]);
    await runQuery('INSERT INTO students (id,name,busId,allowDriverTrack) VALUES (?,?,?,?)', ['STU-001', 'Sara Ahmed', 'BUS-01', 1]);
    await runQuery('INSERT INTO students (id,name,busId,allowDriverTrack) VALUES (?,?,?,?)', ['STU-002', 'Omar Ali', 'BUS-01', 1]);
    console.log('✅ Seeded default demo data');
  }
}

// Runtime state (non-persistent live positions)
const activeBuses = new Map();
const activeStudents = new Map();

// ============================================================
// REST API
// ============================================================
app.get('/api/state', async (req, res) => {
  try {
    const drivers = await allQuery('SELECT * FROM drivers');
    const buses = await allQuery('SELECT * FROM buses');
    const students = await allQuery('SELECT * FROM students');
    res.json({
      drivers,
      buses,
      students: students.map(s => ({ ...s, allowDriverTrack: !!s.allowDriverTrack }))
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/drivers', async (req, res) => {
  const { id, name, busId } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    await runQuery(
      `INSERT INTO drivers (id,name,busId) VALUES (?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, busId=excluded.busId`,
      [id, name || '', busId || null]
    );
    if (busId) {
      await runQuery('UPDATE buses SET driverId=? WHERE id=?', [id, busId]);
    }
    const row = await getQuery('SELECT * FROM drivers WHERE id=?', [id]);
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/drivers/:id', async (req, res) => {
  try {
    const d = await getQuery('SELECT * FROM drivers WHERE id=?', [req.params.id]);
    if (d?.busId) await runQuery('UPDATE buses SET driverId=NULL WHERE id=?', [d.busId]);
    await runQuery('DELETE FROM drivers WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/students', async (req, res) => {
  const { id, name, busId, allowDriverTrack } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    await runQuery(
      `INSERT INTO students (id,name,busId,allowDriverTrack) VALUES (?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, busId=excluded.busId, allowDriverTrack=excluded.allowDriverTrack`,
      [id, name || '', busId || null, allowDriverTrack ? 1 : 0]
    );
    const row = await getQuery('SELECT * FROM students WHERE id=?', [id]);
    res.json({ ...row, allowDriverTrack: !!row.allowDriverTrack });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/students/:id', async (req, res) => {
  try {
    await runQuery('DELETE FROM students WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/buses', async (req, res) => {
  const { id, name, driverId } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    await runQuery(
      `INSERT INTO buses (id,name,driverId) VALUES (?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, driverId=excluded.driverId`,
      [id, name || id, driverId || null]
    );
    if (driverId) {
      await runQuery('UPDATE drivers SET busId=? WHERE id=?', [id, driverId]);
    }
    const row = await getQuery('SELECT * FROM buses WHERE id=?', [id]);
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/buses/:id', async (req, res) => {
  try {
    const b = await getQuery('SELECT * FROM buses WHERE id=?', [req.params.id]);
    if (b?.driverId) await runQuery('UPDATE drivers SET busId=NULL WHERE id=?', [b.driverId]);
    await runQuery('DELETE FROM buses WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/login', async (req, res) => {
  const { role, id } = req.body;
  try {
    if (role === 'admin') return res.json({ ok: true, profile: { role: 'admin', id: 'admin' } });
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
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// SOCKET.IO
// ============================================================
io.on('connection', (socket) => {
  const { role, userId, busId } = socket.handshake.query;
  console.log(`[connect] role=${role} user=${userId || '-'} bus=${busId || '-'} id=${socket.id}`);

  if (role === 'driver' && busId) {
    socket.join(`bus-${busId}`);

    socket.on('driver-location', async (pkt) => {
      const loc = {
        busId,
        driverId: userId,
        lat: Number(pkt.lat),
        lng: Number(pkt.lng),
        speed: Number(pkt.speed) || 0,
        heading: Number(pkt.heading) || 0,
        ts: Date.now()
      };
      activeBuses.set(busId, loc);
      io.to(`bus-${busId}`).emit('location-update', loc);
      io.to('admins').emit('fleet-location', loc);
      io.to('dashboard').emit('fleet-location', loc);

      // Persist every ~10 seconds to avoid DB spam
      if (!lastSave.has(busId) || Date.now() - lastSave.get(busId) > 10000) {
        lastSave.set(busId, Date.now());
        runQuery(
          'INSERT INTO locations (busId,lat,lng,speed,heading,ts) VALUES (?,?,?,?,?,?)',
          [busId, loc.lat, loc.lng, loc.speed, loc.heading, loc.ts]
        ).catch(() => {});
      }
    });

    socket.on('request-my-students', async () => {
      const assigned = await allQuery(
        'SELECT * FROM students WHERE busId=? AND allowDriverTrack=1',
        [busId]
      );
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
        if (activeBuses.has(student.busId)) {
          socket.emit('location-update', activeBuses.get(student.busId));
        }
      }
    });

    socket.on('student-location', async (pkt) => {
      const s = await getQuery('SELECT * FROM students WHERE id=?', [userId]);
      if (!s) return;
      const loc = {
        studentId: userId,
        name: s.name,
        busId: s.busId,
        lat: Number(pkt.lat),
        lng: Number(pkt.lng),
        ts: Date.now()
      };
      activeStudents.set(userId, loc);
      if (s.busId) io.to(`bus-${s.busId}`).emit('student-location-update', loc);
      io.to('admins').emit('student-location-update', loc);
      io.to('dashboard').emit('student-location-update', loc);
    });
  }

  if (role === 'admin')     socket.join('admins');
  if (role === 'dashboard') socket.join('dashboard');

  if (role === 'admin' || role === 'dashboard') {
    socket.on('request-fleet', () => {
      socket.emit('fleet-snapshot', [...activeBuses.values()]);
    });
    socket.on('request-students', () => {
      socket.emit('students-snapshot', [...activeStudents.values()]);
    });
  }
});

const lastSave = new Map();

// ============================================================
// START
// ============================================================
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', async () => {
  await seedDefaults().catch(err => console.error('Seed error:', err));
  console.log(`Server running on port ${PORT}`);
});