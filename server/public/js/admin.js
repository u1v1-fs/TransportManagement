if (!requireAuth('admin')) throw new Error('not logged in');
addLogoutButton();

const map = L.map('map').setView([17.2778, 78.4962], 13);
attachMapLayer(map);
let currentTileLayer = map._layers[Object.keys(map._layers)[0]];
window.addEventListener('map-provider-changed', () => {
  if (currentTileLayer) map.removeLayer(currentTileLayer);
  currentTileLayer = attachMapLayer(map);
});

setTimeout(() => map.invalidateSize(), 300);
window.addEventListener('resize', () => map.invalidateSize());

const busMarkers = new Map();
const studentMarkers = new Map();
const liveData = new Map();
const livePaths = new Map();
const pathCoords = new Map();
const stopMarkers = new Map();

let masterState = { drivers: [], buses: [], students: [] };
let replayPolyline = null, replayMarker = null, replayTimer = null;
let pickMode = false, pickedCoords = null;
let sosAlerts = [];
let sysAlerts = [];
let currentStopBusId = null;
let pickBannerEl = null;

function toast(msg, type = 'info') {
  const t = document.createElement('div');
  t.textContent = msg;
  t.style.cssText = `
    position: fixed; bottom: 20px; right: 20px; z-index: 10000;
    background: ${type === 'error' ? '#7f1d1d' : type === 'success' ? '#14532d' : '#1e293b'};
    color: #fff; padding: 12px 18px; border-radius: 8px;
    border: 1px solid ${type === 'error' ? '#ef4444' : type === 'success' ? '#22c55e' : '#475569'};
    font-size: 0.85rem; box-shadow: 0 6px 20px rgba(0,0,0,0.4);
    animation: fadeSlideUp 0.3s ease;
  `;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

const socket = connectSocket('admin');
socket.on('connect', () => {
  setConnectionUI(true);
  socket.emit('request-fleet');
  socket.emit('request-students');
  socket.emit('request-sos');
  socket.emit('request-system-alerts');
  loadPendingStops();
});
socket.on('disconnect', () => setConnectionUI(false));
socket.on('connect_error', err => console.error('Socket error:', err.message));

async function loadState() {
  try {
    const res = await fetch('/api/state');
    if (!res.ok) throw new Error('State load failed');
    masterState = await res.json();
    renderDrivers(masterState.drivers);
    renderBuses(masterState.buses);
    renderStudents(masterState.students);
    populateBusSelects();
  } catch (e) { toast('Failed to load data: ' + e.message, 'error'); }
}

// ---------- RENDERERS ----------
function renderDrivers(drivers) {
  const q = (document.getElementById('search-drivers')?.value || '').toLowerCase();
  const filtered = drivers.filter(d =>
    !q || d.id.toLowerCase().includes(q) || (d.name || '').toLowerCase().includes(q));
  document.getElementById('drivers-list').innerHTML = filtered.length
    ? filtered.map(d => `
        <div class="list-item">
          <div><div class="name">${d.name || d.id}</div><div class="meta">ID: ${d.id} · Bus: ${d.busId || '—'}</div></div>
          <div class="item-actions">
            <button class="edit-btn" onclick="editDriver('${d.id}')">✎</button>
            <button class="del-btn" onclick="removeDriver('${d.id}')">✕</button>
          </div>
        </div>`).join('')
    : '<p style="color:#94a3b8;font-size:.8rem">No matching drivers.</p>';
}

function renderBuses(buses) {
  const q = (document.getElementById('search-buses')?.value || '').toLowerCase();
  const filtered = buses.filter(b =>
    !q || b.id.toLowerCase().includes(q) || (b.name || '').toLowerCase().includes(q));
  document.getElementById('buses-list').innerHTML = filtered.length
    ? filtered.map(b => `
        <div class="list-item">
          <div><div class="name">${b.name || b.id}</div><div class="meta">ID: ${b.id} · Driver: ${b.driverId || '—'}</div></div>
          <div class="item-actions">
            <button class="edit-btn" onclick="editBus('${b.id}')">✎</button>
            <button class="del-btn" onclick="removeBus('${b.id}')">✕</button>
          </div>
        </div>`).join('')
    : '<p style="color:#94a3b8;font-size:.8rem">No matching buses.</p>';
}

function renderStudents(students) {
  const q = (document.getElementById('search-students')?.value || '').toLowerCase();
  const filtered = students.filter(s =>
    !q || s.id.toLowerCase().includes(q) || (s.name || '').toLowerCase().includes(q) ||
    (s.busId || '').toLowerCase().includes(q));
  document.getElementById('students-list').innerHTML = filtered.length
    ? filtered.map(s => `
        <div class="list-item">
          <div>
            <div class="name">${s.name || s.id}</div>
            <div class="meta">ID: ${s.id} · Bus: ${s.busId || '—'} · Stop: ${s.stopId ? '#' + s.stopId : '—'} · ${s.allowDriverTrack ? '✅' : '❌'}</div>
          </div>
          <div class="item-actions">
            <button class="edit-btn" onclick="editStudent('${s.id}')">✎</button>
            <button class="del-btn" onclick="removeStudent('${s.id}')">✕</button>
          </div>
        </div>`).join('')
    : '<p style="color:#94a3b8;font-size:.8rem">No matching students.</p>';
}

// ---------- MODAL ----------
function openModal(html) {
  document.getElementById('modal-box').innerHTML = html;
  document.getElementById('modal-backdrop').classList.add('open');
}
function closeModal() {
  document.getElementById('modal-backdrop').classList.remove('open');
  if (pickMode) { pickMode = false; hidePickBanner(); }
}
window.closeModal = closeModal;

function busOptions(selected) {
  return masterState.buses.map(b =>
    `<option value="${b.id}" ${b.id === selected ? 'selected' : ''}>${b.id} – ${b.name}</option>`).join('');
}
function driverOptions(selected) {
  return `<option value="">— none —</option>` +
    masterState.drivers.map(d =>
      `<option value="${d.id}" ${d.id === selected ? 'selected' : ''}>${d.id} – ${d.name}</option>`).join('');
}

async function loadStopOptions(busId, selectedStopId) {
  if (!busId) return `<option value="">— no bus selected —</option>`;
  const r = await fetch(`/api/stops/${encodeURIComponent(busId)}?all=1`);
  const stops = await r.json();
  const approved = stops.filter(s => s.status !== 'pending');
  if (!approved.length) return `<option value="">— no stops for this bus —</option>`;
  return `<option value="">— none (use all stops) —</option>` + approved.map(s =>
    `<option value="${s.id}" ${Number(s.id) === Number(selectedStopId) ? 'selected' : ''}>${s.name}</option>`
  ).join('');
}

// ---------- DRIVER CRUD ----------
window.addDriver = () => openModal(`
  <h2>Add Driver</h2>
  <label>Driver ID</label><input type="text" id="f-id" placeholder="DRV-02" />
  <label>Name</label><input type="text" id="f-name" placeholder="Driver name" />
  <label>Assign Bus</label><select id="f-bus">${busOptions('')}</select>
  <div class="modal-actions">
    <button class="btn ghost" onclick="closeModal()">Cancel</button>
    <button class="btn" onclick="submitDriver()">Save</button>
  </div>`);

window.editDriver = (id) => {
  const d = masterState.drivers.find(x => x.id === id); if (!d) return;
  openModal(`
    <h2>Edit Driver</h2>
    <label>Driver ID</label><input type="text" id="f-id" value="${d.id}" disabled />
    <label>Name</label><input type="text" id="f-name" value="${d.name || ''}" />
    <label>Assign Bus</label><select id="f-bus">${busOptions(d.busId || '')}</select>
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitDriver()">Update</button>
    </div>`);
};

window.submitDriver = async () => {
  const id = document.getElementById('f-id').value.trim();
  const name = document.getElementById('f-name').value.trim();
  const busId = document.getElementById('f-bus').value || null;
  if (!id) return toast('Driver ID required', 'error');
  try {
    const r = await fetch('/api/drivers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name, busId })
    });
    if (!r.ok) throw new Error('Save failed');
    closeModal();
    await loadState();
    toast(`Driver ${id} saved`, 'success');
  } catch (e) { toast('Error: ' + e.message, 'error'); }
};

window.removeDriver = async (id) => {
  if (!confirm(`Delete driver ${id}?`)) return;
  await fetch(`/api/drivers/${id}`, { method: 'DELETE' });
  await loadState();
  toast(`Driver ${id} deleted`, 'success');
};

// ---------- BUS CRUD ----------
window.addBus = () => openModal(`
  <h2>Add Bus</h2>
  <label>Bus ID</label><input type="text" id="f-id" placeholder="BUS-03" />
  <label>Bus Name</label><input type="text" id="f-name" placeholder="Bus 03" />
  <label>Assign Driver</label><select id="f-driver">${driverOptions('')}</select>
  <div class="modal-actions">
    <button class="btn ghost" onclick="closeModal()">Cancel</button>
    <button class="btn" onclick="submitBus()">Save</button>
  </div>`);

window.editBus = (id) => {
  const b = masterState.buses.find(x => x.id === id); if (!b) return;
  openModal(`
    <h2>Edit Bus</h2>
    <label>Bus ID</label><input type="text" id="f-id" value="${b.id}" disabled />
    <label>Bus Name</label><input type="text" id="f-name" value="${b.name || ''}" />
    <label>Assign Driver</label><select id="f-driver">${driverOptions(b.driverId || '')}</select>
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitBus()">Update</button>
    </div>`);
};

window.submitBus = async () => {
  const id = document.getElementById('f-id').value.trim();
  const name = document.getElementById('f-name').value.trim();
  const driverId = document.getElementById('f-driver').value || null;
  if (!id) return toast('Bus ID required', 'error');
  try {
    const r = await fetch('/api/buses', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name, driverId })
    });
    if (!r.ok) throw new Error('Save failed');
    closeModal();
    await loadState();
    toast(`Bus ${id} saved`, 'success');
  } catch (e) { toast('Error: ' + e.message, 'error'); }
};

window.removeBus = async (id) => {
  const hasStudents = masterState.students.some(s => s.busId === id);
  const msg = hasStudents ? `Bus ${id} has students assigned. Delete anyway?` : `Delete bus ${id}?`;
  if (!confirm(msg)) return;
  await fetch(`/api/buses/${id}`, { method: 'DELETE' });
  await loadState();
  toast(`Bus ${id} deleted`, 'success');
};

// ---------- STUDENT CRUD ----------
window.addStudent = async () => {
  const busId = masterState.buses[0]?.id || '';
  const stopOpts = await loadStopOptions(busId, null);
  openModal(`
    <h2>Add Student</h2>
    <label>Student ID</label><input type="text" id="f-id" placeholder="STU-003" />
    <label>Name</label><input type="text" id="f-name" placeholder="Student name" />
    <label>Assign Bus</label>
    <select id="f-bus" onchange="refreshStopOptions()">${busOptions('')}</select>
    <label>Home Stop (for ETA)</label>
    <select id="f-stop">${stopOpts}</select>
    <div class="checkbox-row">
      <input type="checkbox" id="f-allow" checked />
      <label for="f-allow" style="margin:0">Allow driver to see location</label>
    </div>
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitStudent()">Save</button>
    </div>`);
};

window.editStudent = async (id) => {
  const s = masterState.students.find(x => x.id === id); if (!s) return;
  const stopOpts = await loadStopOptions(s.busId || '', s.stopId || null);
  openModal(`
    <h2>Edit Student</h2>
    <label>Student ID</label><input type="text" id="f-id" value="${s.id}" disabled />
    <label>Name</label><input type="text" id="f-name" value="${s.name || ''}" />
    <label>Assign Bus</label>
    <select id="f-bus" onchange="refreshStopOptions()">${busOptions(s.busId || '')}</select>
    <label>Home Stop (for ETA)</label>
    <select id="f-stop">${stopOpts}</select>
    <div class="checkbox-row">
      <input type="checkbox" id="f-allow" ${s.allowDriverTrack ? 'checked' : ''} />
      <label for="f-allow" style="margin:0">Allow driver to see location</label>
    </div>
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitStudent()">Update</button>
    </div>`);
};

window.refreshStopOptions = async () => {
  const busId = document.getElementById('f-bus')?.value;
  const sel   = document.getElementById('f-stop');
  if (!sel) return;
  sel.innerHTML = await loadStopOptions(busId, null);
};

window.submitStudent = async () => {
  const id = document.getElementById('f-id').value.trim();
  const name = document.getElementById('f-name').value.trim();
  const busId = document.getElementById('f-bus').value || null;
  const stopId = document.getElementById('f-stop')?.value || null;
  const allowDriverTrack = document.getElementById('f-allow').checked;
  if (!id) return toast('Student ID required', 'error');
  try {
    const r = await fetch('/api/students', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name, busId, allowDriverTrack, stopId })
    });
    if (!r.ok) throw new Error('Save failed');
    closeModal();
    await loadState();
    toast(`Student ${id} saved`, 'success');
  } catch (e) { toast('Error: ' + e.message, 'error'); }
};

window.removeStudent = async (id) => {
  if (!confirm(`Delete student ${id}?`)) return;
  await fetch(`/api/students/${id}`, { method: 'DELETE' });
  await loadState();
  toast(`Student ${id} deleted`, 'success');
};

// ---------- STOPS ----------
function populateBusSelects() {
  const opts = masterState.buses.map(b => `<option value="${b.id}">${b.id} – ${b.name}</option>`).join('');
  const s1 = document.getElementById('stops-bus-select');
  const s2 = document.getElementById('history-bus-select');
  if (s1) s1.innerHTML = opts;
  if (s2) s2.innerHTML = opts;
  if (s1 && s1.value) renderStops(s1.value);
}

async function renderStops(busId) {
  if (!busId) return;
  const r = await fetch(`/api/stops/${encodeURIComponent(busId)}?all=1`);
  const stops = await r.json();
  const el = document.getElementById('stops-list');

  stopMarkers.forEach(m => map.removeLayer(m));
  stopMarkers.clear();

  if (!stops.length) {
    el.innerHTML = '<p style="color:#94a3b8;font-size:.8rem">No stops yet.</p>';
    return;
  }

  el.innerHTML = stops.map((s, idx) => {
    const pending = s.status === 'pending';
    return `
      <div class="list-item" draggable="${!pending}" data-stop-id="${s.id}"
           ${pending ? '' : `ondragstart="dragStart(event, ${s.id})" ondragover="event.preventDefault()" ondrop="dropStop(event, ${s.id}, '${busId}')"`}>
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="color:#94a3b8;cursor:${pending ? 'default' : 'grab'};">${pending ? '⏳' : '☰'}</span>
          <div>
            <div class="name">${pending ? '' : (idx + 1) + '. '}${s.name}${pending ? ' <span style="color:#fbbf24;font-size:.7rem;">PENDING</span>' : ''}</div>
            <div class="meta">${Number(s.lat).toFixed(4)}, ${Number(s.lng).toFixed(4)}${pending ? ' · by ' + (s.proposedBy || 'driver') : ''}</div>
          </div>
        </div>
        <div class="item-actions">
          ${pending ? `<button class="edit-btn" onclick="approveStop(${s.id}, '${busId}')" title="Approve">✓</button>` : ''}
          <button class="del-btn" onclick="removeStop(${s.id},'${busId}')">✕</button>
        </div>
      </div>`;
  }).join('');

  stops.filter(s => s.status !== 'pending').forEach((s, idx) => {
    const m = L.circleMarker([s.lat, s.lng], { radius: 7, color: '#f59e0b', fillOpacity: 1 })
      .addTo(map).bindPopup(`${idx + 1}. ${s.name}`);
    stopMarkers.set(s.id, m);
  });
}
window.renderStops = renderStops;

let dragStopId = null;
window.dragStart = (e, id) => { dragStopId = id; };
window.dropStop = async (e, targetId, busId) => {
  e.preventDefault();
  if (dragStopId === null || dragStopId === targetId) return;
  const items = [...document.querySelectorAll('#stops-list .list-item')].filter(el => el.draggable);
  const currentOrder = items.map(el => Number(el.dataset.stopId));
  const fromIdx = currentOrder.indexOf(dragStopId);
  const toIdx   = currentOrder.indexOf(targetId);
  if (fromIdx < 0 || toIdx < 0) return;
  currentOrder.splice(fromIdx, 1);
  currentOrder.splice(toIdx, 0, dragStopId);
  dragStopId = null;

  await fetch('/api/stops/reorder', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ busId, order: currentOrder })
  });
  renderStops(busId);
};

window.addStopPrompt = async () => {
  const busId = document.getElementById('stops-bus-select')?.value;
  if (!busId) return;
  currentStopBusId = busId;
  pickedCoords = null;
  openModal(`
    <h2>Add Stop for ${busId}</h2>
    <label>Stop Name</label><input type="text" id="s-name" placeholder="e.g. Rizal Park" />
    <label>Latitude</label><input type="text" id="s-lat" placeholder="e.g. 17.2810" />
    <label>Longitude</label><input type="text" id="s-lng" placeholder="e.g. 78.5010" />
    <label>Order (1,2,3…)</label><input type="text" id="s-order" value="1" />
    <button class="btn ghost" style="width:100%;margin-top:10px" onclick="enablePickMode()">📍 Pick on map</button>
    <p id="pick-status" style="font-size:0.75rem;color:#94a3b8;margin-top:6px;">Click map to choose location</p>
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitStop('${busId}')">Save</button>
    </div>`);
};

window.enablePickMode = () => {
  pickMode = true;
  document.getElementById('modal-backdrop').classList.remove('open');
  showPickBanner();
};

function showPickBanner() {
  if (pickBannerEl) return;
  pickBannerEl = document.createElement('div');
  pickBannerEl.textContent = '📍 Tap the map to choose the stop location…';
  pickBannerEl.style.cssText = `
    position: fixed; top: 70px; left: 50%; transform: translateX(-50%);
    background: #1e293b; color: #e2e8f0; padding: 10px 18px;
    border: 1px solid #3b82f6; border-radius: 10px;
    font-size: 0.85rem; font-weight: 600; z-index: 10001;
    box-shadow: 0 6px 20px rgba(0,0,0,0.4);
    animation: fadeSlideUp 0.25s ease;
  `;
  document.body.appendChild(pickBannerEl);
}
function hidePickBanner() {
  if (pickBannerEl) { pickBannerEl.remove(); pickBannerEl = null; }
}

map.on('click', e => {
  if (!pickMode) return;
  pickedCoords = { lat: e.latlng.lat, lng: e.latlng.lng };
  pickMode = false;
  hidePickBanner();

  openModal(`
    <h2>Add Stop for ${currentStopBusId || ''}</h2>
    <label>Stop Name</label><input type="text" id="s-name" placeholder="e.g. Rizal Park" />
    <label>Latitude</label><input type="text" id="s-lat" value="${e.latlng.lat.toFixed(6)}" />
    <label>Longitude</label><input type="text" id="s-lng" value="${e.latlng.lng.toFixed(6)}" />
    <label>Order (1,2,3…)</label><input type="text" id="s-order" value="1" />
    <p id="pick-status" style="font-size:0.75rem;color:#22c55e;margin-top:6px;">✅ Location selected</p>
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitStop('${currentStopBusId}')">Save</button>
    </div>`);
});

window.submitStop = async (busId) => {
  const name = document.getElementById('s-name').value.trim();
  const lat = parseFloat(document.getElementById('s-lat').value);
  const lng = parseFloat(document.getElementById('s-lng').value);
  const order = parseInt(document.getElementById('s-order').value || '1', 10);
  if (!name || isNaN(lat) || isNaN(lng)) return toast('Name, lat, lng required', 'error');
  await fetch('/api/stops', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ busId, name, lat, lng, sortOrder: order })
  });
  closeModal();
  renderStops(busId);
  toast(`Stop "${name}" added`, 'success');
  currentStopBusId = null;
};

window.removeStop = async (id, busId) => {
  if (!confirm('Delete stop?')) return;
  await fetch(`/api/stops/${id}`, { method: 'DELETE' });
  renderStops(busId);
  toast('Stop deleted', 'success');
};

// ---------- PENDING STOPS ----------
async function loadPendingStops() {
  try {
    const r = await fetch('/api/stops/pending/all');
    const rows = await r.json();
    const el = document.getElementById('pending-stops-list');
    const countEl = document.getElementById('pending-count');
    if (countEl) countEl.textContent = rows.length;

    if (!rows.length) {
      el.innerHTML = '<p style="color:#94a3b8;font-size:.8rem">No pending stops.</p>';
      return;
    }
    el.innerHTML = rows.map(s => `
      <div class="list-item" style="border-left:3px solid #fbbf24;">
        <div>
          <div class="name">📥 ${s.name}</div>
          <div class="meta">Bus ${s.busId} · by ${s.proposedBy || 'driver'}</div>
          <div class="meta">${Number(s.lat).toFixed(4)}, ${Number(s.lng).toFixed(4)}</div>
        </div>
        <div class="item-actions">
          <button class="edit-btn" onclick="approveStop(${s.id}, '${s.busId}')" title="Approve">✓</button>
          <button class="del-btn" onclick="rejectStop(${s.id}, '${s.busId}')" title="Reject">✕</button>
        </div>
      </div>`).join('');
  } catch (e) { console.warn('Pending stops error:', e); }
}
window.loadPendingStops = loadPendingStops;

window.approveStop = async (id, busId) => {
  if (!confirm('Approve this stop?')) return;
  await fetch(`/api/stops/${id}/approve`, { method: 'POST' });
  await loadPendingStops();
  renderStops(busId);
  toast('Stop approved', 'success');
};

window.rejectStop = async (id, busId) => {
  if (!confirm('Reject and delete this proposed stop?')) return;
  await fetch(`/api/stops/${id}/reject`, { method: 'POST' });
  await loadPendingStops();
  renderStops(busId);
  toast('Stop rejected', 'success');
};

socket.on('stop-proposed', () => loadPendingStops());
socket.on('stop-approved', () => loadPendingStops());

// ---------- DRIVER SCHEDULES ----------
function initSchedDate() {
  const el = document.getElementById('sched-filter-date');
  if (el && !el.value) el.value = new Date().toISOString().slice(0, 10);
}

window.addSchedulePrompt = () => {
  const today = new Date().toISOString().slice(0, 10);
  openModal(`
    <h2>Add Driver Shift</h2>
    <label>Driver</label>
    <select id="sc-driver">${driverOptions('')}</select>
    <label>Bus</label>
    <select id="sc-bus">${busOptions('')}</select>
    <label>Date (for one-time shifts)</label>
    <input type="date" id="sc-date" value="${today}" />
    <label>Start Time</label>
    <input type="time" id="sc-start" value="07:00" />
    <label>End Time</label>
    <input type="time" id="sc-end" value="09:00" />
    <label>Repeat Days (optional: 1,2,3,4,5)</label>
    <input type="text" id="sc-days" placeholder="e.g. 1,2,3,4,5 (Mon–Fri)" />
    <label>Label</label>
    <input type="text" id="sc-label" placeholder="Morning route" />
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitSchedule()">Save</button>
    </div>`);
};

window.submitSchedule = async () => {
  const driverId = document.getElementById('sc-driver').value;
  const busId = document.getElementById('sc-bus').value;
  const date = document.getElementById('sc-date').value;
  const startTime = document.getElementById('sc-start').value;
  const endTime = document.getElementById('sc-end').value;
  const daysOfWeek = document.getElementById('sc-days').value.trim();
  const label = document.getElementById('sc-label').value.trim();
  if (!driverId || !busId || !date || !startTime || !endTime) return toast('All fields required', 'error');
  const driver = masterState.drivers.find(d => d.id === driverId);
  await fetch('/api/schedules', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ driverId, driverName: driver?.name || '', busId, date, startTime, endTime, daysOfWeek, label })
  });
  closeModal();
  renderSchedules();
  toast('Shift added', 'success');
};

async function renderSchedules() {
  initSchedDate();
  const date = document.getElementById('sched-filter-date').value;
  const el = document.getElementById('schedules-list');
  if (!date) return;

  try {
    const [schedRes, attRes] = await Promise.all([
      fetch(`/api/schedules`),
      fetch(`/api/schedules/attendance?date=${encodeURIComponent(date)}`)
    ]);
    const allSched = await schedRes.json();
    const attList = await attRes.json();

    const dayOfWeek = String(new Date(date + 'T00:00:00').getDay());
    const schedForDay = allSched.filter(s => {
      if (s.date === date) return true;
      if (s.daysOfWeek && s.daysOfWeek.split(',').map(x => x.trim()).includes(dayOfWeek)) return true;
      return false;
    });

    if (!schedForDay.length) {
      el.innerHTML = `<p style="color:#94a3b8;font-size:.8rem">No shifts on ${date}.</p>`;
      return;
    }

    el.innerHTML = schedForDay.map(s => {
      const att = attList.find(a => a.scheduleId === s.id && a.date === date);
      const status = att?.status || 'pending';
      const followUp = att?.followUp;
      const badgeColor = status === 'completed' ? '#22c55e'
        : status === 'in_trip' ? '#38bdf8'
        : status === 'logged_in' ? '#fbbf24'
        : status === 'missed' ? '#ef4444' : '#94a3b8';
      const fuTag = followUp && followUp !== 'resolved'
        ? `<div class="meta" style="color:#f87171;">⚠️ ${followUp.replace('_',' ')}</div>` : '';

      return `
        <div class="list-item" style="flex-direction:column;align-items:flex-start;">
          <div style="display:flex;justify-content:space-between;width:100%;">
            <div>
              <div class="name">${s.label || 'Shift'} · ${s.startTime}–${s.endTime}</div>
              <div class="meta">Driver: ${s.driverName || s.driverId} · Bus: ${s.busId || '—'}</div>
              ${att?.loginAt ? `<div class="meta">Login: ${new Date(att.loginAt).toLocaleTimeString()}</div>` : ''}
              ${att?.tripStartAt ? `<div class="meta">Trip: ${new Date(att.tripStartAt).toLocaleTimeString()} → ${att.tripEndAt ? new Date(att.tripEndAt).toLocaleTimeString() : 'active'}</div>` : ''}
              ${fuTag}
            </div>
            <div style="text-align:right;">
              <span style="background:${badgeColor};color:#fff;padding:2px 8px;border-radius:6px;font-size:0.72rem;font-weight:700;">${status.toUpperCase()}</span>
            </div>
          </div>
          <div class="item-actions" style="margin-top:8px;">
            ${att && followUp && followUp !== 'resolved' ? `<button class="edit-btn" onclick="resolveFollowUp(${att.id})">✓ Resolve follow-up</button>` : ''}
            <button class="del-btn" onclick="deleteSchedule(${s.id})">✕ Delete shift</button>
          </div>
        </div>`;
    }).join('');
  } catch (e) { console.error('Schedules render:', e); }
}
window.renderSchedules = renderSchedules;

window.deleteSchedule = async (id) => {
  if (!confirm('Delete this shift?')) return;
  await fetch(`/api/schedules/${id}`, { method: 'DELETE' });
  renderSchedules();
  toast('Shift deleted', 'success');
};

window.resolveFollowUp = async (attendanceId) => {
  const note = prompt('Resolution note (optional):', '');
  if (note === null) return;
  await fetch(`/api/schedules/attendance/${attendanceId}/resolve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note })
  });
  renderSchedules();
  toast('Follow-up resolved', 'success');
};

socket.on('schedule-updated', () => renderSchedules());
socket.on('followup-resolved', () => renderSchedules());

// ---------- HISTORY ----------
window.clearHistory = () => {
  if (replayTimer) clearInterval(replayTimer);
  if (replayPolyline) map.removeLayer(replayPolyline);
  if (replayMarker) map.removeLayer(replayMarker);
  replayPolyline = null; replayMarker = null; replayTimer = null;
};

window.loadHistory = async () => {
  const busId = document.getElementById('history-bus-select')?.value;
  if (!busId) return;
  clearHistory();
  const r = await fetch(`/api/history/${encodeURIComponent(busId)}?limit=800`);
  const data = await r.json();
  if (!data.points || !data.points.length) return toast('No history saved yet for ' + busId, 'error');

  const latlngs = data.points.map(p => [p.lat, p.lng]);
  replayPolyline = L.polyline(latlngs, { color: '#f59e0b', weight: 4 }).addTo(map);
  map.fitBounds(replayPolyline.getBounds().pad(0.2));

  let i = 0;
  replayMarker = L.marker(latlngs[0], { icon: makeBusIcon() }).addTo(map);
  replayTimer = setInterval(() => {
    i++;
    if (i >= latlngs.length) { clearInterval(replayTimer); replayTimer = null; return; }
    replayMarker.setLatLng(latlngs[i]);
    map.panTo(latlngs[i], { animate: true, duration: 0.4 });
  }, 400);
};

// ---------- SOS ALERTS ----------
async function loadSosAlerts() {
  try {
    const r = await fetch('/api/sos/active');
    if (!r.ok) throw new Error('SOS endpoint not ready: ' + r.status);
    sosAlerts = await r.json();
    renderSosBanner();
    renderSosList();
  } catch (e) {
    sosAlerts = [];
    renderSosBanner();
    renderSosList();
  }
}

function renderSosBanner() {
  const banner = document.getElementById('sos-banner');
  const text   = document.getElementById('sos-banner-text');
  if (!sosAlerts.length) { banner.style.display = 'none'; return; }
  const a = sosAlerts[0];
  text.textContent = `🆘 SOS from ${a.busId} (${a.driverName || a.driverId}) — ${a.message}`;
  banner.style.display = 'flex';
}

function renderSosList() {
  const el = document.getElementById('sos-list');
  document.getElementById('sos-count').textContent = sosAlerts.length;
  if (!sosAlerts.length) {
    el.innerHTML = '<p style="color:#94a3b8;font-size:.8rem">No active SOS.</p>';
    return;
  }
  el.innerHTML = sosAlerts.map(a => `
    <div class="list-item" style="border-left:3px solid #ef4444;">
      <div>
        <div class="name">🆘 ${a.busId} — ${a.driverName || a.driverId}</div>
        <div class="meta">${a.message}</div>
        <div class="meta">${new Date(a.ts).toLocaleTimeString()} · ${Number(a.lat).toFixed(4)}, ${Number(a.lng).toFixed(4)}</div>
      </div>
      <div class="item-actions">
        <button class="edit-btn" onclick="focusSosOnMap(${a.id})">📍</button>
        <button class="del-btn" onclick="ackSos(${a.id})">✓</button>
      </div>
    </div>`).join('');
}

window.focusSosOnMap = (id) => {
  const a = (id ? sosAlerts.find(x => x.id === id) : null) || sosAlerts[0];
  if (!a) return;
  map.setView([a.lat, a.lng], 16);
  L.marker([a.lat, a.lng], {
    icon: L.divIcon({ html: '🆘', className: '', iconSize: [30, 30] })
  }).addTo(map).bindPopup(`🆘 ${a.busId}: ${a.message}`).openPopup();
};

window.ackSos = async (id) => {
  if (!confirm('Acknowledge this SOS alert?')) return;
  await fetch(`/api/sos/${id}/ack`, { method: 'POST' });
  loadSosAlerts();
  toast('SOS acknowledged', 'success');
};

socket.on('sos-alert', payload => {
  sosAlerts.unshift(payload);
  renderSosBanner();
  renderSosList();
  window.alert(`🆘 SOS from ${payload.busId} (${payload.driverName || payload.driverId})`);
});
socket.on('sos-snapshot', list => { sosAlerts = list; renderSosBanner(); renderSosList(); });
socket.on('sos-acknowledged', payload => {
  sosAlerts = sosAlerts.filter(a => a.id !== payload.id);
  renderSosBanner(); renderSosList();
});

// ---------- SYSTEM ALERTS ----------
async function loadSysAlerts() {
  try {
    const r = await fetch('/api/alerts/active');
    if (!r.ok) throw new Error('Endpoint not ready: ' + r.status);
    sysAlerts = await r.json();
    renderSysBanner();
    renderSysList();
  } catch (e) {
    sysAlerts = [];
    renderSysBanner();
    renderSysList();
  }
}

function renderSysBanner() {
  const banner = document.getElementById('sys-banner');
  const text   = document.getElementById('sys-banner-text');
  if (!banner) return;
  if (!sysAlerts.length) { banner.style.display = 'none'; return; }
  const a = sysAlerts[0];
  text.textContent = `⚠️ ${a.type} — ${a.message}`;
  banner.style.display = 'flex';
}

function renderSysList() {
  const el = document.getElementById('sys-list');
  const countEl = document.getElementById('sys-count');
  if (!el) return;
  if (countEl) countEl.textContent = sysAlerts.length;
  if (!sysAlerts.length) {
    el.innerHTML = '<p style="color:#94a3b8;font-size:.8rem">No active alerts.</p>';
    return;
  }
  el.innerHTML = sysAlerts.map(a => {
    const color = a.type === 'SPEEDING' ? '#ef4444' : '#f59e0b';
    const icon  = a.type === 'SPEEDING' ? '⚡' : '🛣';
    return `
      <div class="list-item" style="border-left:3px solid ${color};">
        <div>
          <div class="name">${icon} ${a.type} — ${a.busId}</div>
          <div class="meta">${a.message}</div>
          <div class="meta">${new Date(a.ts).toLocaleTimeString()} · ${Number(a.lat).toFixed(4)}, ${Number(a.lng).toFixed(4)}</div>
        </div>
        <div class="item-actions">
          <button class="edit-btn" onclick="focusSysAlert(${a.id})">📍</button>
          <button class="del-btn" onclick="ackSysAlert(${a.id})">✓</button>
        </div>
      </div>`;
  }).join('');
}

window.focusSysAlert = (id) => {
  const a = (id ? sysAlerts.find(x => x.id === id) : null) || sysAlerts[0];
  if (!a) return;
  map.setView([a.lat, a.lng], 16);
  L.marker([a.lat, a.lng], {
    icon: L.divIcon({ html: a.type === 'SPEEDING' ? '⚡' : '🛣', className: '', iconSize: [28, 28] })
  }).addTo(map).bindPopup(`${a.type}: ${a.message}`).openPopup();
};

window.ackSysAlert = async (id) => {
  if (!confirm('Acknowledge this alert?')) return;
  await fetch(`/api/alerts/${id}/ack`, { method: 'POST' });
  loadSysAlerts();
  toast('Alert acknowledged', 'success');
};

socket.on('system-alert', payload => {
  sysAlerts.unshift(payload);
  renderSysBanner(); renderSysList();
  window.alert(`⚠️ ${payload.type} — ${payload.busId}: ${payload.message}`);
});
socket.on('system-alert-snapshot', list => { sysAlerts = list; renderSysBanner(); renderSysList(); });
socket.on('system-alert-acknowledged', payload => {
  sysAlerts = sysAlerts.filter(a => a.id !== payload.id);
  renderSysBanner(); renderSysList();
});

// ---------- PARENT TELEGRAM ----------
async function loadParentTelegram() {
  try {
    const r = await fetch('/api/parent-telegram');
    if (!r.ok) throw new Error('Endpoint not ready: ' + r.status);
    const links = await r.json();
    const el = document.getElementById('telegram-list');
    if (!links.length) {
      el.innerHTML = '<p style="color:#94a3b8;">No parents linked yet.</p>';
      return;
    }
    el.innerHTML = links.map(l => `
      <div class="list-item">
        <div>
          <div class="name">📱 ${l.parentName || 'Parent'}</div>
          <div class="meta">Student: ${l.studentId} · Chat: ${l.chatId}</div>
          <div class="meta">${new Date(l.linkedAt).toLocaleString()}</div>
        </div>
        <button class="del-btn" onclick="removeTelegramLink(${l.id})">✕</button>
      </div>
    `).join('');
  } catch (e) { console.warn('TG links skipped:', e.message); }
}

window.addTelegramParent = () => {
  openModal(`
    <h2>Link Parent Telegram</h2>
    <label>Student ID</label>
    <input type="text" id="tg-student" placeholder="STU-001" />
    <label>Telegram Chat ID</label>
    <input type="text" id="tg-chat" placeholder="123456789" />
    <p style="font-size:0.7rem;color:#94a3b8;margin-top:4px;">
      Numeric ID. Parents can get their Chat ID by messaging
      <strong>@userinfobot</strong> on Telegram, or simply send
      <code>/start STU-001</code> to your school bot to auto-link.
    </p>
    <label>Parent Name</label>
    <input type="text" id="tg-name" placeholder="Parent name" />
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitTelegramParent()">Link</button>
    </div>`);
};

window.submitTelegramParent = async () => {
  const studentId = document.getElementById('tg-student').value.trim();
  const chatId = document.getElementById('tg-chat').value.trim();
  const parentName = document.getElementById('tg-name').value.trim();
  if (!studentId || !chatId) return toast('Student ID and chat ID required', 'error');
  try {
    const r = await fetch('/api/parent-telegram', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId, chatId, parentName })
    });
    if (!r.ok) {
      const err = await r.json();
      throw new Error(err.error || 'Link failed');
    }
    closeModal();
    await loadParentTelegram();
    toast(`Telegram parent linked: ${chatId}`, 'success');
  } catch (e) { toast('Error: ' + e.message, 'error'); }
};

window.removeTelegramLink = async (id) => {
  if (!confirm('Remove this parent Telegram link?')) return;
  await fetch(`/api/parent-telegram/${id}`, { method: 'DELETE' });
  loadParentTelegram();
  toast('Parent link removed', 'success');
};

// ---------- PARENT WHATSAPP ----------
async function loadParentWhatsApp() {
  try {
    const r = await fetch('/api/parent-whatsapp');
    if (!r.ok) throw new Error('Endpoint not ready: ' + r.status);
    const links = await r.json();
    const el = document.getElementById('whatsapp-list');
    if (!links.length) {
      el.innerHTML = '<p style="color:#94a3b8;">No WhatsApp parents linked yet.</p>';
      return;
    }
    el.innerHTML = links.map(l => `
      <div class="list-item">
        <div>
          <div class="name">📱 ${l.parentName || 'Parent'}</div>
          <div class="meta">Student: ${l.studentId} · Phone: ${l.phoneNumber}</div>
          <div class="meta">${new Date(l.linkedAt).toLocaleString()}</div>
        </div>
        <button class="del-btn" onclick="removeWhatsAppLink(${l.id})">✕</button>
      </div>
    `).join('');
  } catch (e) { console.warn('WA links skipped:', e.message); }
}

window.addWhatsAppParent = () => {
  openModal(`
    <h2>Link Parent WhatsApp</h2>
    <label>Student ID</label>
    <input type="text" id="wa-student" placeholder="STU-001" />
    <label>Parent Phone Number</label>
    <input type="text" id="wa-phone" placeholder="919876543210" />
    <p style="font-size:0.7rem;color:#94a3b8;margin-top:4px;">
      International format, digits only (no + or spaces).<br>Example: 919876543210
    </p>
    <label>Parent Name</label>
    <input type="text" id="wa-name" placeholder="Parent name" />
    <div class="modal-actions">
      <button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn" onclick="submitWhatsAppParent()">Link</button>
    </div>`);
};

window.submitWhatsAppParent = async () => {
  const studentId = document.getElementById('wa-student').value.trim();
  const phoneNumber = document.getElementById('wa-phone').value.trim();
  const parentName = document.getElementById('wa-name').value.trim();
  if (!studentId || !phoneNumber) return toast('Student ID and phone required', 'error');
  try {
    const r = await fetch('/api/parent-whatsapp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId, phoneNumber, parentName })
    });
    if (!r.ok) { const err = await r.json(); throw new Error(err.error || 'Link failed'); }
    closeModal();
    await loadParentWhatsApp();
    toast(`WhatsApp parent linked: ${phoneNumber}`, 'success');
  } catch (e) { toast('Error: ' + e.message, 'error'); }
};

window.removeWhatsAppLink = async (id) => {
  if (!confirm('Remove this WhatsApp parent link?')) return;
  await fetch(`/api/parent-whatsapp/${id}`, { method: 'DELETE' });
  loadParentWhatsApp();
  toast('WhatsApp link removed', 'success');
};

// ---------- DAILY REPORTS ----------
function getSelectedReportDate() {
  const el = document.getElementById('report-date');
  if (el && el.value) return el.value;
  return new Date().toISOString().slice(0, 10);
}

window.loadDailyReport = async () => {
  const date = getSelectedReportDate();
  const dateEl = document.getElementById('report-date');
  if (dateEl && !dateEl.value) dateEl.value = date;

  const csvLink = document.getElementById('csv-download-link');
  if (csvLink) csvLink.href = `/api/reports/daily.csv?date=${encodeURIComponent(date)}`;

  const summaryEl = document.getElementById('report-summary');
  const tripsEl   = document.getElementById('report-trips');
  summaryEl.innerHTML = '<p style="color:#94a3b8;">Loading…</p>';
  tripsEl.innerHTML = '';

  try {
    const r = await fetch(`/api/reports/daily?date=${encodeURIComponent(date)}`);
    const data = await r.json();

    if (!data.summary?.length) {
      summaryEl.innerHTML = `<p style="color:#94a3b8;">No trips on ${date}.</p>`;
      return;
    }

    summaryEl.innerHTML = `
      <div style="color:#94a3b8;margin-bottom:6px;">Report for <strong>${date}</strong></div>
      ` + data.summary.map(s => `
        <div class="stat-box" style="padding:10px;margin-bottom:8px;">
          <div><strong>🚌 ${s.busId}</strong> — ${s.trips} trip(s)</div>
          <div style="color:#94a3b8;font-size:0.75rem;margin-top:4px;">
            📏 ${s.distanceKm} km · ⏱ ${s.durationMin} min<br>
            ⚡ Avg ${s.avgSpeedKmh} km/h · Max ${s.maxSpeedKmh} km/h<br>
            📍 ${s.points} location points
          </div>
        </div>
      `).join('');

    if (data.trips?.length) {
      tripsEl.innerHTML = `<div style="color:#94a3b8;margin:6px 0;">Trip details</div>` +
        data.trips.map(t => `
          <div class="list-item">
            <div>
              <div class="name">#${t.id} · ${t.busId}</div>
              <div class="meta">
                ${new Date(t.startedAt).toLocaleTimeString()} → ${t.endedAt ? new Date(t.endedAt).toLocaleTimeString() : 'active'}
              </div>
            </div>
            <div class="meta">${((t.distanceM || 0) / 1000).toFixed(2)} km</div>
          </div>
        `).join('');
    }
  } catch (e) {
    summaryEl.innerHTML = `<p style="color:#f87171;">Report failed: ${e.message}</p>`;
  }
};

// ---------- DB INFO ----------
async function refreshDbInfo() {
  try {
    const r = await fetch('/api/db/info');
    const d = await r.json();
    const kb = (d.sizeBytes / 1024).toFixed(1);
    const mb = (d.sizeBytes / 1024 / 1024).toFixed(2);
    const capMb = (d.capacityBytes / 1024 / 1024).toFixed(0);

    document.getElementById('db-info').innerHTML = `
      <div><strong>DB size:</strong> ${kb} KB (${mb} MB)</div>
      <div><strong>Capacity:</strong> ${capMb} MB</div>
      <div><strong>Used:</strong> ${d.percentUsed}% (auto-export at ${d.autoExportPercent}%)</div>
      <hr style="border-color:#334155;margin:6px 0">
      <div>🚐 Drivers: ${d.counts.drivers}</div>
      <div>🚌 Buses: ${d.counts.buses}</div>
      <div>🎒 Students: ${d.counts.students}</div>
      <div>🚏 Stops: ${d.counts.stops}</div>
      <div>🛣 Locations: ${d.counts.locations}</div>
      <div>🧭 Trips: ${d.counts.trips}</div>
      <div>🆘 SOS: ${d.counts.sos ?? 0}</div>
      <div>⚠️ Alerts: ${d.counts.systemAlerts ?? 0}</div>
      <div>🔔 Push subs: ${d.counts.pushSubscriptions ?? 0}</div>
      <div>📱 Telegram links: ${d.counts.parentTelegram ?? 0}</div>
      <div>📱 WhatsApp links: ${d.counts.parentWhatsapp ?? 0}</div>
      <div>🔑 Keys: ${d.counts.activationKeys ?? 0}</div>
      <div>👤 Sessions: ${d.counts.sessions ?? 0}</div>
      <div>🕒 Schedules: ${d.counts.driverSchedules ?? 0}</div>
      <div>📋 Attendance: ${d.counts.scheduleAttendance ?? 0}</div>`;

    const expEl = document.getElementById('db-exports');
    if (d.exports && d.exports.length) {
      expEl.innerHTML = '<strong>Exports:</strong><br>' + d.exports.slice(0, 8).map(f => `
        <div style="display:flex;justify-content:space-between;gap:6px;margin-top:4px;">
          <a href="/exports/${f.filename}" download
             style="color:#38bdf8;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
            ⬇ ${f.filename}
          </a>
          <span style="color:#94a3b8;">${(f.sizeBytes / 1024).toFixed(1)} KB</span>
        </div>`).join('');
    } else {
      expEl.innerHTML = '<span style="color:#94a3b8;">No exports yet.</span>';
    }
  } catch (e) { console.error('DB info error:', e); }
}

window.manualExport = async () => {
  if (!confirm('Export all data to JSON and clean up locations/trips from DB?')) return;
  try {
    const r = await fetch('/api/db/export', { method: 'POST' });
    const data = await r.json();
    window.alert(`Exported ${data.filename}\nLocations: ${data.counts.locations}, Trips: ${data.counts.trips}, SOS: ${data.counts.sos}`);
    refreshDbInfo();
  } catch (e) { window.alert('Export failed: ' + e.message); }
};

// ---------- LIVE FLEET ----------
socket.on('fleet-snapshot', buses => buses.forEach(updateBus));
socket.on('fleet-location', updateBus);
socket.on('bus-offline', ({ busId }) => {
  const m = busMarkers.get(busId); if (m) { map.removeLayer(m); busMarkers.delete(busId); }
  const p = livePaths.get(busId); if (p) { map.removeLayer(p); livePaths.delete(busId); }
  pathCoords.delete(busId); liveData.delete(busId); renderLive();
});

function updateBus(loc) {
  liveData.set(loc.busId, loc);
  const ll = [loc.lat, loc.lng];
  if (!busMarkers.has(loc.busId)) {
    busMarkers.set(loc.busId, L.marker(ll, { icon: makeBusIcon() }).addTo(map).bindPopup(loc.busId));
    map.setView(ll, 15);
  } else busMarkers.get(loc.busId).setLatLng(ll);

  if (!pathCoords.has(loc.busId)) pathCoords.set(loc.busId, []);
  const coords = pathCoords.get(loc.busId);
  coords.push(ll); if (coords.length > 500) coords.shift();
  if (livePaths.has(loc.busId)) map.removeLayer(livePaths.get(loc.busId));
  livePaths.set(loc.busId, L.polyline(coords, { color: '#22c55e', weight: 3 }).addTo(map));
  renderLive();
}

socket.on('students-snapshot', students => students.forEach(updateStudent));
socket.on('student-location-update', updateStudent);

function updateStudent(loc) {
  const ll = [loc.lat, loc.lng];
  if (studentMarkers.has(loc.studentId)) studentMarkers.get(loc.studentId).setLatLng(ll);
  else {
    const m = L.marker(ll, { icon: L.divIcon({ html: '🎒', className: '', iconSize: [24, 24] }) })
      .addTo(map).bindPopup(`🎒 ${loc.name || loc.studentId}`);
    studentMarkers.set(loc.studentId, m);
  }
}

function renderLive() {
  const list = [...liveData.values()];
  document.getElementById('live-list').innerHTML = list.length
    ? list.map(b => `
        <div class="list-item">
          <div><div class="name">🚌 ${b.busId}</div><div class="meta">${new Date(b.ts).toLocaleTimeString()}</div></div>
          <div class="meta">${Math.round(b.speed)} km/h</div>
        </div>`).join('')
    : '<p style="color:#94a3b8;font-size:.8rem">No live vehicles.</p>';
}

// ---------- INIT ----------
loadState();
loadSosAlerts();
loadSysAlerts();
loadParentTelegram();
loadParentWhatsApp();
loadPendingStops();
refreshDbInfo();
(function initReports() {
  const el = document.getElementById('report-date');
  if (el && !el.value) el.value = new Date().toISOString().slice(0, 10);
  loadDailyReport();
})();
setInterval(refreshDbInfo, 15000);
setInterval(loadSosAlerts, 30000);
setInterval(loadSysAlerts, 30000);
setInterval(loadParentTelegram, 30000);
setInterval(loadParentWhatsApp, 30000);
setInterval(loadPendingStops, 15000);
setInterval(renderSchedules, 20000);
renderSchedules();