const map = L.map('map').setView([17.2778, 78.4962], 13);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors'
}).addTo(map);

const socket = connectSocket('admin');
const markers = new Map();
const liveData = new Map();
const livePaths = new Map();
const pathCoords = new Map();

socket.on('connect', () => {
  setConnectionUI(true);
  socket.emit('request-fleet');
  socket.emit('request-routes');
});

socket.on('disconnect', () => setConnectionUI(false));

socket.on('routes-snapshot', (routes) => {
  document.getElementById('routes-list').innerHTML = routes.map(r => `
    <div class="list-item">
      <div>
        <div class="name">${r.busId}</div>
        <div class="meta">${r.name}</div>
      </div>
    </div>
  `).join('');
});

socket.on('fleet-snapshot', (buses) => buses.forEach(updateBus));
socket.on('fleet-location', updateBus);

socket.on('bus-offline', ({ busId }) => {
  const m = markers.get(busId);
  if (m) { map.removeLayer(m); markers.delete(busId); }
  const p = livePaths.get(busId);
  if (p) { map.removeLayer(p); livePaths.delete(busId); }
  pathCoords.delete(busId);
  liveData.delete(busId);
  renderLive();
});

function updateBus(loc) {
  liveData.set(loc.busId, loc);
  const ll = [loc.lat, loc.lng];

  if (!markers.has(loc.busId)) {
    markers.set(
      loc.busId,
      L.marker(ll, { icon: makeBusIcon() }).addTo(map).bindPopup(loc.busId)
    );
    map.setView(ll, 15);
  } else {
    markers.get(loc.busId).setLatLng(ll);
    map.panTo(ll);
  }

  if (!pathCoords.has(loc.busId)) pathCoords.set(loc.busId, []);
  const coords = pathCoords.get(loc.busId);
  coords.push(ll);
  if (coords.length > 500) coords.shift();

  if (livePaths.has(loc.busId)) map.removeLayer(livePaths.get(loc.busId));
  livePaths.set(
    loc.busId,
    L.polyline(coords, { color: '#22c55e', weight: 3 }).addTo(map)
  );

  renderLive();
}

function renderLive() {
  const list = [...liveData.values()];
  document.getElementById('live-list').innerHTML = list.length
    ? list.map(b => `
        <div class="list-item">
          <div>
            <div class="name">🚌 ${b.busId}</div>
            <div class="meta">${new Date(b.ts).toLocaleTimeString()}</div>
          </div>
          <div class="meta">${Math.round(b.speed)} km/h</div>
        </div>
      `).join('')
    : '<p style="color:#94a3b8;font-size:.85rem">No live vehicles.</p>';
}