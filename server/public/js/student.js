if (!requireAuth('student')) throw new Error('not logged in');
addLogoutButton();

const profile    = getProfile();
const STUDENT_ID = profile.id;
const BUS_ID     = profile.busId || 'BUS-01';
const HOME_STOP  = profile.homeStop || null;

document.getElementById('student-id').textContent = STUDENT_ID;
document.getElementById('bus-id').textContent     = BUS_ID;

const map = L.map('map').setView([17.2778, 78.4962], 14);
attachMapLayer(map);
let currentTileLayer = attachMapLayer(map);
window.addEventListener('map-provider-changed', () => {
  if (currentTileLayer) map.removeLayer(currentTileLayer);
  currentTileLayer = attachMapLayer(map);
});

setTimeout(() => map.invalidateSize(), 300);
window.addEventListener('resize', () => map.invalidateSize());

let busMarker = null;
let livePoly  = null;
let routePoly = null;
let homeStopMarker = null;
let livePath  = [];
let studentWatch = null;
let lastEtaRefresh = 0;

if (HOME_STOP) {
  document.getElementById('my-stop-name').textContent = `🏠 ${HOME_STOP.name}`;
}

// Offline cache: remember last known bus location
(function restoreLastKnown() {
  try {
    const raw = localStorage.getItem(`last_bus_${BUS_ID}`);
    if (!raw) return;
    const loc = JSON.parse(raw);
    if (Date.now() - loc.ts > 24 * 60 * 60 * 1000) return;
    const ll = [loc.lat, loc.lng];
    busMarker = L.marker(ll, { icon: makeBusIcon() }).addTo(map);
    map.setView(ll, 14);
    document.getElementById('bus-status').textContent =
      'Offline — last seen ' + new Date(loc.ts).toLocaleTimeString();
  } catch (e) { /* ignore */ }
})();

const socket = connectSocket('student', STUDENT_ID);
socket.on('connect', () => {
  setConnectionUI(true);
  fetchStopsAndRoute();
  refreshMyStopEta();
});
socket.on('disconnect', () => setConnectionUI(false));

socket.on('location-update', loc => {
  if (loc.busId !== BUS_ID) return;
  try { localStorage.setItem(`last_bus_${BUS_ID}`, JSON.stringify(loc)); } catch {}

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

  refreshMyStopEta();

  if (Date.now() - lastEtaRefresh > 15000) {
    lastEtaRefresh = Date.now();
    refreshEtas();
  }
});

socket.on('arrival-alert', payload => {
  const name = payload?.data?.stopName || payload?.stopName || '';
  if (HOME_STOP && name && name === HOME_STOP.name) {
    const etaEl = document.getElementById('my-stop-eta');
    if (etaEl) { etaEl.textContent = 'Arriving!'; etaEl.style.color = '#22c55e'; }
  }
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification(payload.title || '🚌 Bus Arriving', {
      body: payload.body || '',
      icon: '/icon-192.png'
    });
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
      const isHome = HOME_STOP && Number(s.id) === Number(HOME_STOP.id);
      const marker = L.circleMarker([s.lat, s.lng], {
        radius: isHome ? 9 : 6,
        color: isHome ? '#22c55e' : '#f59e0b',
        fillOpacity: 1
      }).addTo(map).bindPopup((isHome ? '🏠 ' : '') + s.name);
      if (isHome) homeStopMarker = marker;
    });

    const ordered = stops.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
    const from = `${ordered[0].lat},${ordered[0].lng}`;
    const to   = `${ordered[ordered.length - 1].lat},${ordered[ordered.length - 1].lng}`;
    const mid  = ordered.slice(1, -1).map(s => `${s.lat},${s.lng}`).join(';');
    const all  = mid ? `${from};${mid};${to}` : `${from};${to}`;

    const rr = await fetch(`/api/route?from=${encodeURIComponent(all)}`);
    const geo = await rr.json();
    if (geo.geometry) {
      if (routePoly) map.removeLayer(routePoly);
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

async function refreshMyStopEta() {
  try {
    const r = await fetch(`/api/eta/student/${encodeURIComponent(STUDENT_ID)}`);
    if (!r.ok) return;
    const data = await r.json();
    const etaEl = document.getElementById('my-stop-eta');
    const nameEl = document.getElementById('my-stop-name');

    if (!data.stop) {
      etaEl.textContent = '—';
      nameEl.textContent = 'No stop assigned';
      return;
    }

    nameEl.textContent = `🏠 ${data.stop.name}`;

    if (!data.live || data.eta_seconds == null) {
      etaEl.textContent = 'waiting…';
      etaEl.style.color = '#e2e8f0';
      return;
    }

    if (data.eta_seconds < 60) {
      etaEl.textContent = `${Math.max(1, Math.round(data.eta_seconds))} sec`;
      etaEl.style.color = '#22c55e';
    } else {
      const mins = Math.round(data.eta_seconds / 60);
      etaEl.textContent = `${mins} min`;
      etaEl.style.color = mins <= 5 ? '#22c55e' : '#e2e8f0';
    }
  } catch (e) { console.warn('My stop ETA error:', e); }
}

document.getElementById('share-btn').onclick = () => {
  if (!navigator.geolocation) return window.alert('Geolocation not supported.');
  if (!socket?.connected) return window.alert('Not connected.');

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
// PUSH NOTIFICATIONS
// ============================================================
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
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
      body: JSON.stringify({ studentId: STUDENT_ID, busId: BUS_ID, subscription: sub.toJSON() })
    });

    if (!resp.ok) throw new Error('Subscribe failed: ' + resp.status);

    setStatus('✅ Arrival alerts enabled!');
    const btn = document.getElementById('notify-btn');
    if (btn) { btn.textContent = '🔕 Disable arrival alerts'; btn.dataset.enabled = '1'; }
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
    const btn = document.getElementById('notify-btn');
    if (btn) { btn.textContent = '🔔 Enable arrival alerts'; btn.dataset.enabled = '0'; }
  } catch (e) {
    setStatus('❌ Error: ' + e.message);
  }
}

const notifyBtn = document.getElementById('notify-btn');
if (notifyBtn) {
  notifyBtn.onclick = () => {
    if (notifyBtn.dataset.enabled === '1') disablePushNotifications();
    else enablePushNotifications();
  };
}

setInterval(refreshMyStopEta, 10000);
refreshMyStopEta();