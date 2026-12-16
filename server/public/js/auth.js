function saveProfile(profile) {
  localStorage.setItem('transport_profile', JSON.stringify(profile));
  if (profile.role && profile.id) {
    localStorage.setItem(`last_id_${profile.role}`, profile.id);
  }
}

function getProfile() {
  try {
    return JSON.parse(localStorage.getItem('transport_profile')) || null;
  } catch { return null; }
}

function clearProfile() {
  localStorage.removeItem('transport_profile');
}

function getLastId(role) {
  return localStorage.getItem(`last_id_${role}`) || '';
}

// Stable device ID per browser
function getDeviceId() {
  let id = localStorage.getItem('transport_device_id');
  if (!id) {
    id = 'dev-' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
    localStorage.setItem('transport_device_id', id);
  }
  return id;
}

function requireAuth(role) {
  const p = getProfile();
  if (!p || p.role !== role) {
    window.location.href = 'index.html';
    return false;
  }
  return true;
}

function addLogoutButton() {
  const topbar = document.querySelector('.topbar') || document.querySelector('.s-topbar');
  if (!topbar) return;
  const btn = document.createElement('button');
  btn.textContent = 'Logout';
  btn.className = 'btn ghost';
  btn.style.marginLeft = '12px';
  btn.onclick = async () => {
    try {
      const p = getProfile();
      if (p?.sessionId) {
        await fetch('/api/keys/logout', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: p.sessionId })
        });
      }
    } catch {}
    clearProfile();
    window.location.href = 'index.html';
  };
  topbar.appendChild(btn);
}

async function login(role, id, key) {
  const body = { role, id, deviceId: getDeviceId() };
  if (key) body.key = key;
  const res = await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error || 'Login failed');
  }
  const data = await res.json();
  data.profile.deviceId = getDeviceId();
  saveProfile(data.profile);
  return data.profile;
}