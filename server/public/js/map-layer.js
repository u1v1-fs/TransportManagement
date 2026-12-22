// ============================================================
// MAP PROVIDER HELPER — shared by all portals
// ============================================================
(function () {
  const PROVIDERS = {
    osm: {
      name: 'OpenStreetMap (default)',
      url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution: '© OpenStreetMap contributors',
      maxZoom: 19
    },
    osm_de: {
      name: 'OpenStreetMap DE',
      url: 'https://{s}.tile.openstreetmap.de/{z}/{x}/{y}.png',
      attribution: '© OpenStreetMap DE',
      maxZoom: 18
    },
    carto_dark: {
      name: 'Carto Dark',
      url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
      attribution: '© OpenStreetMap, © CARTO',
      maxZoom: 19,
      subdomains: 'abcd'
    },
    carto_light: {
      name: 'Carto Light',
      url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
      attribution: '© OpenStreetMap, © CARTO',
      maxZoom: 19,
      subdomains: 'abcd'
    },
    carto_voyager: {
      name: 'Carto Voyager',
      url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
      attribution: '© OpenStreetMap, © CARTO',
      maxZoom: 19,
      subdomains: 'abcd'
    },
    wikimedia: {
      name: 'Wikimedia Maps',
      url: 'https://maps.wikimedia.org/osm-intl/{z}/{x}/{y}.png',
      attribution: '© Wikimedia, © OpenStreetMap',
      maxZoom: 19
    }
  };

  const STORAGE_KEY = 'map_provider';
  const FALLBACK = 'osm';

  window.MAP_PROVIDERS = PROVIDERS;

  window.getMapProvider = function () {
    const saved = localStorage.getItem(STORAGE_KEY);
    return PROVIDERS[saved] ? saved : 'osm';
  };

  window.setMapProvider = function (key) {
    if (!PROVIDERS[key]) return false;
    localStorage.setItem(STORAGE_KEY, key);
    window.dispatchEvent(new CustomEvent('map-provider-changed', { detail: key }));
    return true;
  };

  /**
   * Attach a tile layer to a Leaflet map with the selected (or saved) provider.
   * If tiles error out, automatically falls back to OSM and shows a small badge.
   */
  window.attachMapLayer = function (map, providerKey) {
    const key = providerKey || getMapProvider();
    const p = PROVIDERS[key] || PROVIDERS[FALLBACK];

    const layer = L.tileLayer(p.url, {
      attribution: p.attribution,
      maxZoom: p.maxZoom || 19,
      subdomains: p.subdomains || 'abc'
    });

    let errorCount = 0;
    let fellBack = false;

    layer.on('tileerror', () => {
      errorCount++;
      if (!fellBack && errorCount >= 4) {
        fellBack = true;
        console.warn(`Tile provider "${key}" failed, falling back to ${FALLBACK}`);
        try { map.removeLayer(layer); } catch {}
        const fb = PROVIDERS[FALLBACK];
        L.tileLayer(fb.url, {
          attribution: fb.attribution,
          maxZoom: fb.maxZoom || 19
        }).addTo(map);
        showFallbackBadge();
      }
    });

    layer.addTo(map);
    return layer;
  };

  function showFallbackBadge() {
    if (document.getElementById('map-fallback-badge')) return;
    const el = document.createElement('div');
    el.id = 'map-fallback-badge';
    el.textContent = '⚠️ Map provider unavailable — using OpenStreetMap fallback';
    el.style.cssText = `
      position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%);
      background: #78350f; color: #fef3c7; padding: 8px 14px; border-radius: 8px;
      font-size: 0.78rem; font-weight: 600; z-index: 9000;
      border: 1px solid #f59e0b; box-shadow: 0 6px 20px rgba(0,0,0,0.4);
    `;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 6000);
  }
})();