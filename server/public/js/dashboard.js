const map = L.map('map').setView([14.5995, 120.9842], 13);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors'
}).addTo(map);

const socket    = connectSocket('dashboard');
const markers   = new Map();
const fleetData = new Map();

const listEl    = document.getElementById('fleet-list');
const statOnline = document.getElementById('stat-online');
const statSpeed  = document.getElementById('stat-speed');

socket.on('connect', () => {
  setConnectionUI(true);
  socket.emit('request-fleet');
});

socket.on('disconnect', () => setConnectionUI(false));
socket.on('connect_error', (err) => console.error('Socket connect_error:', err.message));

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
      L.marker(ll, { icon: makeBusIcon() }).addTo(map).bindPopup(`<b>${loc.busId}</b>`)
    );
    map.fitBounds(L.latLngBounds(ll, ll).pad(0.5));
  } else {
    markers.get(loc.busId).setLatLng(ll);
  }

  renderFleet();
  updateStats();
}

function renderFleet() {
  const list = [...fleetData.values()];
  if (list.length === 0) {
    listEl.innerHTML = '<p style="color:#94a3b8;font-size:.85rem">No vehicles online yet.</p>';
    return;
  }
  listEl.innerHTML = list.map(b => `
    <div class="list-item">
      <div>
        <div class="name">🚌 ${b.busId}</div>
        <div class="meta">${new Date(b.ts).toLocaleTimeString()}</div>
      </div>
      <div class="meta">${Math.round(b.speed)} km/h</div>
    </div>
  `).join('');
}

function updateStats() {
  const list = [...fleetData.values()];
  statOnline.textContent = list.length;
  const avg = list.length ? list.reduce((s, b) => s + b.speed, 0) / list.length : 0;
  statSpeed.textContent = Math.round(avg);
}