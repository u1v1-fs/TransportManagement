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

setTimeout(() => map.invalidateSize(), 300);
window.addEventListener('resize', () => map.invalidateSize());

let busMarker = null;
let livePoly  = null;
let routePoly = null;
let livePath  = [];
let studentWatch = null;
let lastEtaRefresh = 0;

const socket = connectSocket('student', STUDENT_ID);
socket.on('connect', () => {
  setConnectionUI(true);
  // Load any stops for this bus and draw the planned route via OSRM
  fetchStopsAndRoute();
});
socket.on('disconnect', () => setConnectionUI(false));

socket.on('location-update', loc => {
  if (loc.busId !== BUS_ID) return;
  const ll = [loc.lat, loc.lng];

  if (!busMarker) {
    busMarker = L.marker(ll, { icon: makeBusIcon() }).addTo(map);
    map.setView(ll, 15);
  } else {
    busMarker.setLatLng(ll);
    map.panTo(ll, { animate: true });
  }

  livePath.push(ll);
  if (livePath.length > 500) livePath.shift();
  if (livePoly) map.removeLayer(livePoly);
  livePoly = L.polyline(livePath, { color: '#22c55e', weight: 3 }).addTo(map);

  document.getElementById('bus-status').textContent = 'Updated ' + new Date(loc.ts).toLocaleTimeString();
  document.getElementById('speed').textContent = Math.round(loc.speed) + ' km/h';

  // Refresh ETA every 15s (so we don't spam OSRM)
  if (Date.now() - lastEtaRefresh > 15000) {
    lastEtaRefresh = Date.now();
    refreshEtas();
  }
});

async function fetchStopsAndRoute() {
  try {
    const r = await fetch(`/api/stops/${encodeURIComponent(BUS_ID)}`);
    const stops = await r.json();
    if (!stops.length) {
      document.getElementById('eta-list').innerHTML =
        '<p style="color:#94a3b8;font-size:.82rem">No stops configured for this bus.</p>';
      return;
    }

    stops.forEach(s => {
      L.circleMarker([s.lat, s.lng], { radius: 6, color: '#f59e0b', fillOpacity: 1 })
        .addTo(map).bindPopup(s.name);
    });

    // Draw planned road route connecting stops in order
    const ordered = stops.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
    const from = `${ordered[0].lat},${ordered[0].lng}`;
    const to   = `${ordered[ordered.length - 1].lat},${ordered[ordered.length - 1].lng}`;
    const mid  = ordered.slice(1, -1).map(s => `${s.lat},${s.lng}`).join(';');
    const all  = mid ? `${from};${mid};${to}` : `${from};${to}`;

    const rr = await fetch(`/api/route?from=${encodeURIComponent(all)}`);
    const geo = await rr.json();
    if (geo.geometry) {
      if (routePoly) map.removeLayer(routePoly);
      // GeoJSON coords are [lng,lat]; Leaflet needs [lat,lng]
      const latlngs = geo.geometry.coordinates.map(c => [c[1], c[0]]);
      routePoly = L.polyline(latlngs, { color: '#3b82f6', weight: 4, dashArray: '8 6' }).addTo(map);
      map.fitBounds(routePoly.getBounds().pad(0.2));
    }
  } catch (e) { console.warn('Stops/route error:', e); }
}

async function refreshEtas() {
  try {
    const r = await fetch(`/api/eta/${encodeURIComponent(BUS_ID)}`);
    if (!r.ok) return;
    const data = await r.json();
    const el = document.getElementById('eta-list');
    if (!data.etas?.length) return;

    el.innerHTML = data.etas.map(e => {
      const mins = e.eta_seconds != null ? Math.round(e.eta_seconds / 60) : '—';
      const dist = e.distance_m != null ? (e.distance_m / 1000).toFixed(1) + ' km' : '';
      return `
        <div class="list-item">
          <div>
            <div class="name">🚏 ${e.name}</div>
            <div class="meta">${dist}</div>
          </div>
          <div class="meta" style="font-size:0.9rem;color:#38bdf8;font-weight:700">${mins} min</div>
        </div>`;
    }).join('');
  } catch (e) { console.warn('ETA refresh failed:', e); }
}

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
    pos => socket.emit('student-location', { lat: pos.coords.latitude, lng: pos.coords.longitude }),
    err => console.error('Student GPS error:', err),
    { enableHighAccuracy: false, maximumAge: 10000, timeout: 30000 }
  );
  document.getElementById('share-btn').textContent = '⏹ Stop sharing';
};
// ============================================================
// PUSH NOTIFICATIONS — BUS ARRIVAL ALERTS
// ============================================================
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function enablePushNotifications() {
  const statusEl = document.getElementById('notify-status');
  const setStatus = msg => { if (statusEl) statusEl.textContent = msg; };

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    setStatus('❌ Push not supported in this browser');
    return;
  }

  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      setStatus('❌ Permission denied');
      return;
    }

    setStatus('⏳ Registering…');

    const reg = await navigator.serviceWorker.ready;
    const vapidResp = await fetch('/api/push/vapid-public-key');
    const { publicKey } = await vapidResp.json();

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
    }

    const resp = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: STUDENT_ID,
        busId: BUS_ID,
        subscription: sub.toJSON()
      })
    });

    if (!resp.ok) throw new Error('Subscribe failed: ' + resp.status);

    setStatus('✅ Arrival alerts enabled!');
    document.getElementById('notify-btn').textContent = '🔕 Disable arrival alerts';
    document.getElementById('notify-btn').dataset.enabled = '1';
  } catch (e) {
    console.error('Push error:', e);
    setStatus('❌ Failed: ' + e.message);
  }
}

async function disablePushNotifications() {
  const statusEl = document.getElementById('notify-status');
  const setStatus = msg => { if (statusEl) statusEl.textContent = msg; };
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await fetch('/api/push/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint })
      });
      await sub.unsubscribe();
    }
    setStatus('🔕 Alerts disabled');
    document.getElementById('notify-btn').textContent = '🔔 Enable arrival alerts';
    document.getElementById('notify-btn').dataset.enabled = '0';
  } catch (e) {
    setStatus('❌ Error: ' + e.message);
  }
}

const notifyBtn = document.getElementById('notify-btn');
if (notifyBtn) {
  notifyBtn.onclick = () => {
    if (notifyBtn.dataset.enabled === '1') {
      disablePushNotifications();
    } else {
      enablePushNotifications();
    }
  };
}

// Listen for in-app arrival alerts too
socket.on('arrival-alert', payload => {
  const msg = payload.body || payload.title || 'Bus arriving soon';
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification(payload.title || '🚌 Bus Arriving', { body: msg, icon: '/icon-192.png' });
  }
  const statusEl = document.getElementById('bus-status');
  if (statusEl) statusEl.textContent = '🔔 ' + msg;
});