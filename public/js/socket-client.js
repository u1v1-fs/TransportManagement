const SERVER_URL =
  window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? 'http://localhost:3000'
    : window.location.origin;

if (typeof io === 'undefined') {
  console.error('❌ Socket.IO client script did not load!');
  alert('Socket.IO failed to load. Please refresh.');
}

function connectSocket(role, userId, busId) {
  const params = { role };
  if (userId) params.userId = userId;
  if (busId)  params.busId  = busId;

  return io(SERVER_URL, {
    query: params,
    transports: ['polling', 'websocket'],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionAttempts: Infinity,
    timeout: 20000
  });
}

function setConnectionUI(connected) {
  const dot  = document.getElementById('conn-dot');
  const text = document.getElementById('conn-text');
  if (!dot || !text) return;
  dot.classList.toggle('online', connected);
  text.textContent = connected ? 'Live' : 'Disconnected';
}

function makeBusIcon() {
  return L.divIcon({
    className: 'bus-icon',
    html: '🚌',
    iconSize: [30, 30],
    iconAnchor: [15, 15]
  });
}