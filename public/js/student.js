const MY_BUS = 'BUS-01';
const STUDENT_ID = 'student-001';

const map = L.map('map').setView([17.2778, 78.4962], 13);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors'
}).addTo(map);

let marker, livePoly;
const livePath = [];

document.getElementById('bus-id').textContent = MY_BUS;

const socket = connectSocket('student', STUDENT_ID);
socket.on('connect', () => {
  setConnectionUI(true);
  socket.emit('subscribe-bus', MY_BUS);
});
socket.on('disconnect', () => setConnectionUI(false));

socket.on('route-info', (route) => {
  document.getElementById('route-name').textContent = route.name;
  document.getElementById('stops-list').innerHTML =
    '<p style="color:#94a3b8;font-size:.85rem">Waiting for live route…</p>';
});

socket.on('location-update', (loc) => {
  const ll = [loc.lat, loc.lng];

  if (!marker) {
    marker = L.marker(ll, { icon: makeBusIcon() }).addTo(map);
    map.setView(ll, 15);
  } else {
    marker.setLatLng(ll);
    map.panTo(ll);
  }

  livePath.push(ll);
  if (livePath.length > 500) livePath.shift();
  if (livePoly) map.removeLayer(livePoly);
  livePoly = L.polyline(livePath, { color: '#22c55e', weight: 3 }).addTo(map);

  document.getElementById('stops-list').innerHTML =
    `<div class="list-item"><div>
      <div class="name">Live position</div>
      <div class="meta">${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}</div>
    </div></div>`;

  document.getElementById('bus-status').textContent =
    'Updated ' + new Date(loc.ts).toLocaleTimeString();
  document.getElementById('speed').textContent =
    Math.round(loc.speed) + ' km/h';
});