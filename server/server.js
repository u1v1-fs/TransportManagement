const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  transports: ['polling', 'websocket'],
  trustProxy: true,
  perMessageDeflate: false
});

app.use(express.static(path.join(__dirname, '..', 'public')));

const activeBuses = new Map();
const busRoutes = new Map();

busRoutes.set('BUS-01', { name: 'Route A – Live', stops: [] });
busRoutes.set('BUS-02', { name: 'Route B – Live', stops: [] });

io.on('connection', (socket) => {
  const { role, userId, busId } = socket.handshake.query;
  console.log(`[connect] role=${role} user=${userId || '-'} bus=${busId || '-'}`);

  if (role === 'driver' && busId) {
    socket.join(`bus-${busId}`);
    socket.on('driver-location', (pkt) => {
      const loc = {
        busId,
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
    });
    socket.on('disconnect', () => {
      activeBuses.delete(busId);
      io.to('admins').emit('bus-offline', { busId });
      io.to('dashboard').emit('bus-offline', { busId });
    });
  }

  if (role === 'student') {
    socket.on('subscribe-bus', (id) => {
      socket.join(`bus-${id}`);
      const r = busRoutes.get(id);
      if (r) socket.emit('route-info', { busId: id, ...r });
      if (activeBuses.has(id)) socket.emit('location-update', activeBuses.get(id));
    });
  }

  if (role === 'admin') socket.join('admins');
  if (role === 'dashboard') socket.join('dashboard');

  if (role === 'admin' || role === 'dashboard') {
    socket.on('request-fleet', () =>
      socket.emit('fleet-snapshot', [...activeBuses.values()])
    );
    socket.on('request-routes', () =>
      socket.emit('routes-snapshot',
        [...busRoutes.entries()].map(([id, r]) => ({ busId: id, ...r })))
    );
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});