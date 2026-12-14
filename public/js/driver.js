const BUS_ID = 'BUS-01';
const DRIVER_ID = 'driver-001';

const map = L.map('map').setView([17.2778, 78.4962], 15);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors'
}).addTo(map);

let marker, watchId, socket;

document.getElementById('bus-id').textContent = BUS_ID;

function initSocket() {
  socket = connectSocket('driver', DRIVER_ID, BUS_ID);

  socket.on('connect', () => {
    setConnectionUI(true);
    document.getElementById('status-banner').className = 'status-banner on';
    document.getElementById('status-banner').textContent = '🟢 Connected — ready';
    document.getElementById('start-btn').disabled = false;
  });

  socket.on('connect_error', (err) => {
    console.error('Socket connect_error:', err.message);
    setConnectionUI(false);
  });

  socket.on('disconnect', () => setConnectionUI(false));
}

function startTrip() {
  if (!socket?.connected) return alert('Not connected yet.');
  document.getElementById('start-btn').disabled = true;
  document.getElementById('stop-btn').disabled = false;
  document.getElementById('status-banner').textContent = '🟢 Trip active — broadcasting GPS';
  beginGPS();
}

function beginGPS() {
  if (!navigator.geolocation) return alert('Geolocation not supported.');

  watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, speed, heading } = pos.coords;
      const kmh = speed ? speed * 3.6 : 0;

      document.getElementById('speed').textContent = kmh.toFixed(0) + ' km/h';
      document.getElementById('last-gps').textContent = new Date().toLocaleTimeString();

      const ll = [latitude, longitude];
      if (!marker) {
        marker = L.marker(ll, { icon: makeBusIcon() }).addTo(map);
        map.setView(ll, 15);
      } else {
        marker.setLatLng(ll);
        map.panTo(ll);
      }

      if (socket?.connected) {
        socket.emit('driver-location', {
          lat: latitude,
          lng: longitude,
          speed: kmh,
          heading: heading || 0
        });
      }
    },
    (err) => console.error('GPS error:', err),
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 }
  );
}

function stopTrip() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  document.getElementById('status-banner').className = 'status-banner off';
  document.getElementById('status-banner').textContent = '⚪ Trip stopped';
  document.getElementById('start-btn').disabled = false;
  document.getElementById('stop-btn').disabled = true;
}

document.getElementById('start-btn').onclick = startTrip;
document.getElementById('stop-btn').onclick = stopTrip;

initSocket();