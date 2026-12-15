if (!requireAuth('dashboard')) throw new Error('not logged in');
addLogoutButton();

const map = L.map('map').setView([17.2778, 78.4962], 13);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors'
}).addTo(map);
setTimeout(() => map.invalidateSize(), 300);
window.addEventListener('resize', () => map.invalidateSize());

const socket = connectSocket('dashboard');
const markers = new Map();
const fleetData = new Map();
let dashboardSos = [];

socket.on('connect', () => {
  setConnectionUI(true);
  socket.emit('request-fleet');
  socket.emit('request-sos');
});
socket.on('disconnect', () => setConnectionUI(false));
socket.on('connect_error', err => console.error('Socket error:', err.message));

socket.on('fleet-snapshot', buses => buses.forEach(updateBus));
socket.on('fleet-location', updateBus);

socket.on('bus-offline', ({ busId }) => {
  const m = markers.get(busId);
  if (m) { map.removeLayer(m); markers.delete(busId); }
  fleetData.delete(busId);
  renderFleet();
  updateStats();
});

function updateBus(loc) {
  fleetData.set(loc.busId, loc);
  const ll = [loc.lat, loc.lng];

  if (!markers.has(loc.busId)) {
    markers.set(
      loc.busId,
      L.marker(ll, { icon: makeBusIcon() }).addTo(map).bindPopup(loc.busId)
    );
    map.setView(ll, 15);
  } else {
    markers.get(loc.busId).setLatLng(ll);
  }
  renderFleet();
  updateStats();
}

function renderFleet() {
  const list = [...fleetData.values()];
  document.getElementById('fleet-list').innerHTML = list.length
    ? list.map(b => `
        <div class="list-item">
          <div>
            <div class="name">🚌 ${b.busId}</div>
            <div class="meta">${new Date(b.ts).toLocaleTimeString()}</div>
          </div>
          <div class="meta">${Math.round(b.speed)} km/h</div>
        </div>`).join('')
    : '<p style="color:#94a3b8;font-size:.85rem">No vehicles online.</p>';
}

function updateStats() {
  const list = [...fleetData.values()];
  document.getElementById('stat-online').textContent = list.length;
  const avg = list.length ? list.reduce((s, b) => s + b.speed, 0) / list.length : 0;
  document.getElementById('stat-speed').textContent = Math.round(avg);
}

// ---------- SOS ----------
function renderDashSos() {
  const banner = document.getElementById('sos-banner');
  const text = document.getElementById('sos-banner-text');
  const sosBox = document.getElementById('stat-sos');
  if (sosBox) sosBox.textContent = dashboardSos.length;

  if (!dashboardSos.length) {
    banner.style.display = 'none';
    return;
  }
  const a = dashboardSos[0];
  text.textContent = `🆘 SOS from ${a.busId} (${a.driverName || a.driverId}) — ${a.message} — ${new Date(a.ts).toLocaleTimeString()}`;
  banner.style.display = 'flex';
}

socket.on('sos-alert', payload => {
  dashboardSos.unshift(payload);
  renderDashSos();
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification('🆘 SOS Alert', { body: `${payload.busId}: ${payload.message}` });
  }
});

socket.on('sos-snapshot', list => {
  dashboardSos = list;
  renderDashSos();
});

socket.on('sos-acknowledged', payload => {
  dashboardSos = dashboardSos.filter(x => x.id !== payload.id);
  renderDashSos();
});

fetch('/api/sos/active')
  .then(r => r.ok ? r.json() : [])
  .then(list => { dashboardSos = list; renderDashSos(); })
  .catch(() => { dashboardSos = []; renderDashSos(); });

updateStats();