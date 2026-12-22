if (!requireAuth('driver')) throw new Error('not logged in');
addLogoutButton();

const profile   = getProfile();
const DRIVER_ID = profile.id;
const BUS_ID    = profile.busId || 'BUS-01';

document.getElementById('driver-id').textContent = DRIVER_ID;
document.getElementById('bus-id').textContent    = BUS_ID;

// const map = L.map('map').setView([17.2778, 78.4962], 15);
// L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
//   attribution: '© OpenStreetMap contributors'
// }).addTo(map);

const map = L.map('map').setView([17.2778, 78.4962], 15);
attachMapLayer(map);

let currentTileLayer = attachMapLayer(map);
window.addEventListener('map-provider-changed', () => {
  if (currentTileLayer) map.removeLayer(currentTileLayer);
  currentTileLayer = attachMapLayer(map);
});

setTimeout(() => map.invalidateSize(), 300);
window.addEventListener('resize', () => map.invalidateSize());

let busMarker = null;
let watchId   = null;
let socket    = null;
const studentMarkers = new Map();
let pickMode = false;

// Wake Lock
let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch {}
}
function releaseWakeLock() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } }
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && watchId !== null && !wakeLock) await requestWakeLock();
});

function initSocket() {
  socket = connectSocket('driver', DRIVER_ID, BUS_ID);

  socket.on('connect', () => {
    setConnectionUI(true);
    document.getElementById('status-banner').className   = 'status-banner on';
    document.getElementById('status-banner').textContent = '🟢 Connected — ready';
    socket.emit('request-my-students');
  });
  socket.on('connect_error', err => { console.error('Socket connect_error:', err.message); setConnectionUI(false); });
  socket.on('disconnect', () => setConnectionUI(false));

  socket.on('my-students', students => {
    const listEl = document.getElementById('students-list');
    if (!students || !students.length) {
      listEl.innerHTML = '<p style="color:#94a3b8;font-size:.85rem">No trackable students.</p>';
      return;
    }
    listEl.innerHTML = students.map(s => `
      <div class="list-item">
        <div><div class="name">🎒 ${s.name} (${s.id})</div><div class="meta">Bus: ${s.busId}</div></div>
      </div>
    `).join('');
  });

  socket.on('student-location-update', loc => {
    const ll = [loc.lat, loc.lng];
    if (studentMarkers.has(loc.studentId)) studentMarkers.get(loc.studentId).setLatLng(ll);
    else {
      const m = L.marker(ll, { icon: L.divIcon({ html: '🎒', className: '', iconSize: [24, 24] }) })
        .addTo(map).bindPopup(`🎒 ${loc.name || loc.studentId}`);
      studentMarkers.set(loc.studentId, m);
    }
    if (!busMarker) map.setView(ll, 15);
  });

  socket.on('sos-acknowledged', payload => {
    const statusEl = document.getElementById('sos-status');
    if (statusEl) statusEl.textContent = `✅ Admin acknowledged SOS at ${new Date(payload.acknowledgedAt).toLocaleTimeString()}`;
    window.alert(`✅ Admin acknowledged your SOS at ${new Date(payload.acknowledgedAt).toLocaleTimeString()}`);
  });

  socket.on('stop-approved', stop => {
    window.alert(`✅ Your proposed stop "${stop.name}" was approved by Admin!`);
  });
}

function startTrip() {
  if (!socket || !socket.connected) return window.alert('Not connected yet.');
  if (watchId !== null) return;
  document.getElementById('start-btn').disabled = true;
  document.getElementById('stop-btn').disabled  = false;
  document.getElementById('status-banner').textContent = '🟢 Trip active — broadcasting GPS';
  requestWakeLock();
  socket.emit('trip-start');
  beginGPS();
}

function beginGPS() {
  if (!navigator.geolocation) return window.alert('Geolocation not supported.');
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }

  watchId = navigator.geolocation.watchPosition(
    pos => {
      const { latitude, longitude, speed, heading, accuracy } = pos.coords;
      const kmh = speed ? speed * 3.6 : 0;
      document.getElementById('speed').textContent    = kmh.toFixed(0) + ' km/h';
      document.getElementById('last-gps').textContent = new Date().toLocaleTimeString() + (accuracy ? ` (±${Math.round(accuracy)}m)` : '');

      const ll = [latitude, longitude];
      if (!busMarker) {
        busMarker = L.marker(ll, { icon: makeBusIcon() }).addTo(map);
        map.setView(ll, 15);
      } else {
        busMarker.setLatLng(ll);
        map.panTo(ll);
      }
      if (socket && socket.connected) {
        socket.emit('driver-location', { lat: latitude, lng: longitude, speed: kmh, heading: heading || 0 });
      }
    },
    err => {
      console.error('GPS error:', err.code, err.message);
      if (err.code === 1) window.alert('Location permission denied. Allow location in browser.');
    },
    { enableHighAccuracy: false, maximumAge: 10000, timeout: 30000 }
  );
}

function stopTrip() {
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  releaseWakeLock();
  document.getElementById('status-banner').className   = 'status-banner off';
  document.getElementById('status-banner').textContent = '⚪ Trip stopped';
  document.getElementById('start-btn').disabled = false;
  document.getElementById('stop-btn').disabled  = true;
  if (socket && socket.connected) socket.emit('trip-stop');
}

function triggerSOS() {
  if (!socket || !socket.connected) { window.alert('Not connected to server.'); return; }
  const message = prompt('Describe the emergency (optional):', 'Emergency assistance needed!');
  if (message === null) return;
  const statusEl = document.getElementById('sos-status');
  if (statusEl) statusEl.textContent = '🚨 Sending SOS…';

  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      pos => {
        socket.emit('sos-trigger', { lat: pos.coords.latitude, lng: pos.coords.longitude, message: message || 'Emergency assistance needed!' });
        if (statusEl) statusEl.textContent = '🚨 SOS sent — waiting for Admin acknowledgement…';
        window.alert('🚨 SOS alert sent to Admin & Dashboard!');
      },
      () => {
        const fallbackLat = busMarker ? busMarker.getLatLng().lat : 0;
        const fallbackLng = busMarker ? busMarker.getLatLng().lng : 0;
        socket.emit('sos-trigger', { lat: fallbackLat, lng: fallbackLng, message: message || 'Emergency assistance needed!' });
        if (statusEl) statusEl.textContent = '🚨 SOS sent (without fresh GPS fix).';
        window.alert('🚨 SOS alert sent (GPS unavailable — used last known location).');
      },
      { enableHighAccuracy: false, timeout: 10000 }
    );
  } else {
    socket.emit('sos-trigger', { message: message || 'Emergency assistance needed!' });
    window.alert('🚨 SOS alert sent.');
  }
}

// ---------- PROPOSE STOP ----------
function startPickStop() {
  pickMode = true;
  showPickBanner('📍 Tap the map to choose the new stop location…');
}
function showPickBanner(text) {
  let el = document.getElementById('pick-banner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'pick-banner';
    el.style.cssText = `position:fixed;top:70px;left:50%;transform:translateX(-50%);
      background:#1e293b;color:#e2e8f0;padding:10px 18px;border:1px solid #3b82f6;
      border-radius:10px;font-size:0.85rem;font-weight:600;z-index:10001;
      box-shadow:0 6px 20px rgba(0,0,0,0.4);`;
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.style.display = 'block';
}
function hidePickBanner() {
  const el = document.getElementById('pick-banner');
  if (el) el.style.display = 'none';
}

map.on('click', async e => {
  if (!pickMode) return;
  pickMode = false;
  hidePickBanner();
  const name = prompt('Name for the new stop:', '');
  if (!name) return;
  try {
    const r = await fetch('/api/stops/propose', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ busId: BUS_ID, name, lat: e.latlng.lat, lng: e.latlng.lng, proposedBy: DRIVER_ID })
    });
    if (!r.ok) throw new Error('Failed to propose stop');
    window.alert(`📥 Stop "${name}" proposed. Waiting for Admin approval.`);
  } catch (err) {
    window.alert('Error: ' + err.message);
  }
});

// ---------- SHIFT SCHEDULE CHECK ----------
async function checkSchedule() {
  try {
    const r = await fetch(`/api/schedules/check?driverId=${encodeURIComponent(DRIVER_ID)}`);
    const data = await r.json();
    const box = document.getElementById('schedule-status');
    const win = document.getElementById('schedule-window');

    if (!data.active) {
      box.textContent = 'No active shift';
      box.style.color = '#f87171';
      win.textContent = 'Contact Admin to assign a shift.';
      document.getElementById('start-btn').disabled = true;
      return false;
    }

    const s = data.schedule;
    box.textContent = `${s.label || 'Shift'} ${s.startTime}–${s.endTime}`;
    box.style.color = '#22c55e';
    win.textContent = `Date: ${s.date} · Bus: ${s.busId || '—'}`;
    document.getElementById('start-btn').disabled = false;

    await fetch('/api/schedules/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduleId: s.id, driverId: DRIVER_ID, busId: BUS_ID })
    });
    return true;
  } catch (e) {
    console.error('Schedule check failed:', e);
    return false;
  }
}

document.getElementById('start-btn').onclick = startTrip;
document.getElementById('stop-btn').onclick  = stopTrip;
const sosBtn = document.getElementById('sos-btn');
if (sosBtn) sosBtn.onclick = triggerSOS;
const proposeBtn = document.getElementById('propose-stop-btn');
if (proposeBtn) proposeBtn.onclick = startPickStop;

initSocket();
checkSchedule();
setInterval(checkSchedule, 60000);