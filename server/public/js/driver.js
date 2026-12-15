if (!requireAuth('driver')) throw new Error('not logged in');
addLogoutButton();

const profile = getProfile();
const DRIVER_ID = profile.id;
const BUS_ID    = profile.busId || 'BUS-01';

document.getElementById('driver-id').textContent = DRIVER_ID;
document.getElementById('bus-id').textContent = BUS_ID;

const map = L.map('map').setView([17.2778, 78.4962], 15);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors'
}).addTo(map);

// Add this after the map is initialized
setTimeout(() => map.invalidateSize(), 300);
window.addEventListener('resize', () => map.invalidateSize());

let busMarker = null;
let watchId   = null;
let socket    = null;
const studentMarkers = new Map();

function initSocket() {
  socket = connectSocket('driver', DRIVER_ID, BUS_ID);

  socket.on('connect', () => {
    setConnectionUI(true);
    document.getElementById('status-banner').className = 'status-banner on';
    document.getElementById('status-banner').textContent = '🟢 Connected — ready';
    document.getElementById('start-btn').disabled = false;
    socket.emit('request-my-students');
  });

  socket.on('connect_error', (err) => {
    console.error('Socket connect_error:', err.message);
    setConnectionUI(false);
  });

  socket.on('disconnect', () => setConnectionUI(false));

  socket.on('my-students', (students) => {
    const listEl = document.getElementById('students-list');
    if (!students.length) {
      listEl.innerHTML = '<p style="color:#94a3b8;font-size:.85rem">No trackable students.</p>';
      return;
    }
    listEl.innerHTML = students.map(s => `
      <div class="list-item">
        <div>
          <div class="name">🎒 ${s.name} (${s.id})</div>
          <div class="meta">Bus: ${s.busId}</div>
        </div>
      </div>
    `).join('');
  });

  socket.on('student-location-update', (loc) => {
    const ll = [loc.lat, loc.lng];
    if (studentMarkers.has(loc.studentId)) {
      studentMarkers.get(loc.studentId).setLatLng(ll);
    } else {
      const m = L.marker(ll, {
        icon: L.divIcon({ html: '🎒', className: '', iconSize: [24, 24] })
      }).addTo(map).bindPopup(`🎒 ${loc.name || loc.studentId}`);
      studentMarkers.set(loc.studentId, m);
    }
    if (!busMarker) map.setView(ll, 15);
  });
}

function startTrip() {
  if (!socket || !socket.connected) return alert('Not connected yet.');
  document.getElementById('start-btn').disabled = true;
  document.getElementById('stop-btn').disabled = false;
  document.getElementById('status-banner').textContent = '🟢 Trip active — broadcasting GPS';
  beginGPS();
}

function beginGPS() {
  if (!navigator.geolocation) return alert('Geolocation not supported.');

  if (watchId !== null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }

  watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, speed, heading } = pos.coords;
      const kmh = speed ? speed * 3.6 : 0;

      document.getElementById('speed').textContent = kmh.toFixed(0) + ' km/h';
      document.getElementById('last-gps').textContent = new Date().toLocaleTimeString();

      const ll = [latitude, longitude];
      if (!busMarker) {
        busMarker = L.marker(ll, { icon: makeBusIcon() }).addTo(map);
        map.setView(ll, 15);
      } else {
        busMarker.setLatLng(ll);
        map.panTo(ll);
      }

      if (socket && socket.connected) {
        socket.emit('driver-location', {
          lat: latitude,
          lng: longitude,
          speed: kmh,
          heading: heading || 0
        });
      }
    },
    (err) => {
      console.error('GPS error:', err.code, err.message);
      if (err.code === 1) alert('Location permission denied. Allow location in browser.');
      if (err.code === 2) console.warn('Location unavailable — retrying…');
      if (err.code === 3) console.warn('GPS timeout — retrying with relaxed settings…');
    },
    { enableHighAccuracy: false, maximumAge: 10000, timeout: 30000 }
  );
}

function stopTrip() {
  if (watchId !== null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
  document.getElementById('status-banner').className = 'status-banner off';
  document.getElementById('status-banner').textContent = '⚪ Trip stopped';
  document.getElementById('start-btn').disabled = false;
  document.getElementById('stop-btn').disabled = true;
}

document.getElementById('start-btn').onclick = startTrip;
document.getElementById('stop-btn').onclick = stopTrip;
initSocket();