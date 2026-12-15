function saveProfile(profile) {
  localStorage.setItem('transport_profile', JSON.stringify(profile));
  // Remember last ID used for this role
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

function requireAuth(role) {
  const p = getProfile();
  if (!p || p.role !== role) {
    window.location.href = 'index.html';
    return false;
  }
  return true;
}

function addLogoutButton() {
  const topbar = document.querySelector('.topbar');
  if (!topbar) return;
  const btn = document.createElement('button');
  btn.textContent = 'Logout';
  btn.className = 'btn ghost';
  btn.style.marginLeft = '12px';
  btn.onclick = () => {
    clearProfile();
    window.location.href = 'index.html';
  };
  topbar.appendChild(btn);
}

async function login(role, id) {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role, id })
  });
  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error || 'Login failed');
  }
  const data = await res.json();
  saveProfile(data.profile);
  return data.profile;
}