const SERVER_URL =
  window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? 'http://localhost:3000'
    : window.location.origin;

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
// ------------------------------------------------------------
// Footer credit: "Prepared by Habib, Jazak Allahu Khayran"
// Name is assembled at runtime from char codes to keep it out
// of the plain HTML source.
// ------------------------------------------------------------
(function addFooterCredit() {
  const name = String.fromCharCode(72, 97, 98, 105, 98); // H a b i b
  const footer = document.createElement('footer');
  footer.style.cssText = `
    text-align: center;
    padding: 12px;
    font-size: 0.8rem;
    color: #94a3b8;
    background: #1e293b;
    border-top: 1px solid #334155;
    margin-top: auto;
  `;
  footer.innerHTML = `Prepared by <strong style="color:#38bdf8;">${name}</strong>, Jazak Allahu Khayran`;
  document.body.appendChild(footer);
})();