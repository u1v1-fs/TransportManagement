const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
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

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
console.log('Serving static from:', PUBLIC_DIR);
console.log('index.html exists?', require('fs').existsSync(path.join(PUBLIC_DIR, 'index.html')));

app.use(express.static(PUBLIC_DIR));

app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Auto-detect public folder (works locally AND on Railway)
const candidates = [
  path.join(__dirname, '..', 'public'),
  path.join(__dirname, 'public'),
  path.join(process.cwd(), 'public'),
  path.join(process.cwd(), '..', 'public')
];

let PUBLIC_DIR = null;
for (const dir of candidates) {
  const idx = path.join(dir, 'index.html');
  console.log('Checking:', dir, '→ index.html exists?', fs.existsSync(idx));
  if (fs.existsSync(idx)) { PUBLIC_DIR = dir; break; }
}

if (PUBLIC_DIR) {
  console.log('✅ Serving static from:', PUBLIC_DIR);
  app.use(express.static(PUBLIC_DIR));
  app.get('/', (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });
} else {
  console.error('❌ public/index.html not found!');
}


// const express = require('express');
// const http = require('http');
// const path = require('path');
// const fs = require('fs');
// const { Server } = require('socket.io');

// const app = express();
// const server = http.createServer(app);
// const io = new Server(server, {
//   cors: { origin: '*', methods: ['GET', 'POST'] },
//   transports: ['polling', 'websocket'],
//   trustProxy: true,
//   perMessageDeflate: false
// });

// app.use(express.json());

// // Find the public folder automatically (works both locally and on Railway)
// const candidates = [
//   path.join(__dirname, '..', 'public'),
//   path.join(__dirname, 'public'),
//   path.join(process.cwd(), 'public'),
//   path.join(process.cwd(), '..', 'public')
// ];

// let PUBLIC_DIR = null;
// for (const dir of candidates) {
//   const idx = path.join(dir, 'index.html');
//   console.log('Checking:', dir, '→ index.html exists?', fs.existsSync(idx));
//   if (fs.existsSync(idx)) { PUBLIC_DIR = dir; break; }
// }

// if (!PUBLIC_DIR) {
//   console.error('❌ Could not find public/index.html in any expected location!');
// } else {
//   console.log('✅ Serving static from:', PUBLIC_DIR);
//   app.use(express.static(PUBLIC_DIR));
//   app.get('/', (req, res) => {
//     res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
//   });
// }


// // ============================================================
// // IN-MEMORY DATABASE
// // ============================================================
// const db = {
//   drivers: new Map([
//     ['DRV-01', { id: 'DRV-01', name: 'Ahmed Khan', busId: 'BUS-01' }]
//   ]),
//   students: new Map([
//     ['STU-001', { id: 'STU-001', name: 'Sara Ahmed', busId: 'BUS-01', allowDriverTrack: true }],
//     ['STU-002', { id: 'STU-002', name: 'Omar Ali',   busId: 'BUS-01', allowDriverTrack: true }]
//   ]),
//   buses: new Map([
//     ['BUS-01', { id: 'BUS-01', name: 'Bus 01', driverId: 'DRV-01' }],
//     ['BUS-02', { id: 'BUS-02', name: 'Bus 02', driverId: null }]
//   ]),
//   activeBuses: new Map(),      // busId -> { lat, lng, speed, heading, ts, busId }
//   activeStudents: new Map(),   // studentId -> { studentId, name, busId, lat, lng, ts }
// };

// // ============================================================
// // REST API
// // ============================================================
// app.get('/api/state', (req, res) => {
//   res.json({
//     drivers: [...db.drivers.values()],
//     students: [...db.students.values()],
//     buses: [...db.buses.values()]
//   });
// });

// app.post('/api/drivers', (req, res) => {
//   const { id, name, busId } = req.body;
//   if (!id) return res.status(400).json({ error: 'id required' });
//   db.drivers.set(id, { id, name: name || '', busId: busId || null });
//   if (busId && db.buses.has(busId)) db.buses.get(busId).driverId = id;
//   res.json(db.drivers.get(id));
// });

// app.delete('/api/drivers/:id', (req, res) => {
//   const d = db.drivers.get(req.params.id);
//   if (d?.busId && db.buses.has(d.busId)) db.buses.get(d.busId).driverId = null;
//   db.drivers.delete(req.params.id);
//   res.json({ ok: true });
// });

// app.post('/api/students', (req, res) => {
//   const { id, name, busId, allowDriverTrack } = req.body;
//   if (!id) return res.status(400).json({ error: 'id required' });
//   db.students.set(id, {
//     id,
//     name: name || '',
//     busId: busId || null,
//     allowDriverTrack: !!allowDriverTrack
//   });
//   res.json(db.students.get(id));
// });

// app.delete('/api/students/:id', (req, res) => {
//   db.students.delete(req.params.id);
//   res.json({ ok: true });
// });

// app.post('/api/buses', (req, res) => {
//   const { id, name, driverId } = req.body;
//   if (!id) return res.status(400).json({ error: 'id required' });
//   db.buses.set(id, { id, name: name || id, driverId: driverId || null });
//   if (driverId && db.drivers.has(driverId)) db.drivers.get(driverId).busId = id;
//   res.json(db.buses.get(id));
// });

// app.delete('/api/buses/:id', (req, res) => {
//   const b = db.buses.get(req.params.id);
//   if (b?.driverId && db.drivers.has(b.driverId)) db.drivers.get(b.driverId).busId = null;
//   db.buses.delete(req.params.id);
//   res.json({ ok: true });
// });

// app.post('/api/login', (req, res) => {
//   const { role, id } = req.body;
//   if (role === 'admin')     return res.json({ ok: true, profile: { role: 'admin', id: 'admin' } });
//   if (role === 'dashboard') return res.json({ ok: true, profile: { role: 'dashboard', id: 'dashboard' } });
//   if (role === 'driver') {
//     const d = db.drivers.get(id);
//     if (!d) return res.status(404).json({ error: 'Driver ID not found' });
//     return res.json({ ok: true, profile: { role: 'driver', ...d } });
//   }
//   if (role === 'student') {
//     const s = db.students.get(id);
//     if (!s) return res.status(404).json({ error: 'Student ID not found' });
//     return res.json({ ok: true, profile: { role: 'student', ...s } });
//   }
//   res.status(400).json({ error: 'unknown role' });
// });

// // ============================================================
// // SOCKET.IO
// // ============================================================
// io.on('connection', (socket) => {
//   const { role, userId, busId } = socket.handshake.query;
//   console.log(`[connect] role=${role} user=${userId || '-'} bus=${busId || '-'} id=${socket.id}`);

//   // ---------- DRIVER ----------
//   if (role === 'driver' && busId) {
//     socket.join(`bus-${busId}`);

//     socket.on('driver-location', (pkt) => {
//       const loc = {
//         busId,
//         driverId: userId,
//         lat: Number(pkt.lat),
//         lng: Number(pkt.lng),
//         speed: Number(pkt.speed) || 0,
//         heading: Number(pkt.heading) || 0,
//         ts: Date.now()
//       };
//       db.activeBuses.set(busId, loc);

//       io.to(`bus-${busId}`).emit('location-update', loc);
//       io.to('admins').emit('fleet-location', loc);
//       io.to('dashboard').emit('fleet-location', loc);
//     });

//     socket.on('request-my-students', () => {
//       // Send list of trackable students assigned to this bus
//       const assigned = [...db.students.values()].filter(
//         s => s.busId === busId && s.allowDriverTrack
//       );
//       socket.emit('my-students', assigned);

//       // Also immediately send any active student locations for this bus
//       for (const st of db.activeStudents.values()) {
//         if (st.busId === busId) socket.emit('student-location-update', st);
//       }
//     });

//     socket.on('disconnect', () => {
//       db.activeBuses.delete(busId);
//       io.to('admins').emit('bus-offline', { busId });
//       io.to('dashboard').emit('bus-offline', { busId });
//     });
//   }

//   // ---------- STUDENT ----------
//   if (role === 'student' && userId) {
//     const student = db.students.get(userId);
//     if (student?.busId) {
//       socket.join(`bus-${student.busId}`);
//       if (db.activeBuses.has(student.busId)) {
//         socket.emit('location-update', db.activeBuses.get(student.busId));
//       }
//     }

//     socket.on('student-location', (pkt) => {
//       const s = db.students.get(userId);
//       if (!s) return;
//       const loc = {
//         studentId: userId,
//         name: s.name,
//         busId: s.busId,
//         lat: Number(pkt.lat),
//         lng: Number(pkt.lng),
//         ts: Date.now()
//       };
//       db.activeStudents.set(userId, loc);

//       // Send to bus room (driver + other students on same bus)
//       if (s.busId) io.to(`bus-${s.busId}`).emit('student-location-update', loc);
//       // Send to admins & dashboard
//       io.to('admins').emit('student-location-update', loc);
//       io.to('dashboard').emit('student-location-update', loc);
//     });

//     socket.on('disconnect', () => {
//       // keep last known position in db.activeStudents for admin snapshot
//     });
//   }

//   // ---------- ADMIN / DASHBOARD ----------
//   if (role === 'admin')     socket.join('admins');
//   if (role === 'dashboard') socket.join('dashboard');

//   if (role === 'admin' || role === 'dashboard') {
//     socket.on('request-fleet', () => {
//       socket.emit('fleet-snapshot', [...db.activeBuses.values()]);
//     });
//     socket.on('request-students', () => {
//       socket.emit('students-snapshot', [...db.activeStudents.values()]);
//     });
//   }
// });

// const PORT = process.env.PORT || 3000;
// server.listen(PORT, '0.0.0.0', () => {
//   console.log(`Server running on port ${PORT}`);
// });