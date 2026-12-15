if (!requireAuth('student')) throw new Error('not logged in');
addLogoutButton();

const profile    = getProfile();
const STUDENT_ID = profile.id;
const BUS_ID     = profile.busId || 'BUS-01';

document.getElementById('student-id').textContent = STUDENT_ID;
document.getElementById('bus-id').textContent     = BUS_ID;

const map = L.map('map').setView([17.2778, 78.4962], 14);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors'
}).addTo(map);

// Add this after the map is initialized
setTimeout(() => map.invalidateSize(), 300);
window.addEventListener('resize', () => map.invalidateSize());

let busMarker    = null;
let livePoly     = null;
let livePath     = [];
let studentWatch = null;

const socket = connectSocket('student', STUDENT_ID);
socket.on('connect', () => setConnectionUI(true));
socket.on('disconnect', () => setConnectionUI(false));

socket.on('location-update', (loc) => {
  if (loc.busId !== BUS_ID) return;
  const ll = [loc.lat, loc.lng];

  if (!busMarker) {
    busMarker = L.marker(ll, { icon: makeBusIcon() }).addTo(map);
    map.setView(ll, 15);
  } else {
    busMarker.setLatLng(ll);
    map.panTo(ll);
  }

  livePath.push(ll);
  if (livePath.length > 500) livePath.shift();
  if (livePoly) map.removeLayer(livePoly);
  livePoly = L.polyline(livePath, { color: '#22c55e', weight: 3 }).addTo(map);

  document.getElementById('bus-status').textContent =
    'Updated ' + new Date(loc.ts).toLocaleTimeString();
  document.getElementById('speed').textContent =
    Math.round(loc.speed) + ' km/h';
});

document.getElementById('share-btn').onclick = () => {
  if (!navigator.geolocation) return alert('Geolocation not supported.');
  if (!socket?.connected) return alert('Not connected.');

  if (studentWatch !== null) {
    navigator.geolocation.clearWatch(studentWatch);
    studentWatch = null;
    document.getElementById('share-btn').textContent = '📍 Share my location with driver';
    return;
  }

  studentWatch = navigator.geolocation.watchPosition(
    (pos) => {
      socket.emit('student-location', {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude
      });
    },
    (err) => console.error('Student GPS error:', err),
    { enableHighAccuracy: false, maximumAge: 10000, timeout: 30000 }
  );
  document.getElementById('share-btn').textContent = '⏹ Stop sharing';
};