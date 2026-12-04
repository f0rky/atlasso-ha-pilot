/**
 * Atlasso — Shared frontend utilities
 * Mirrors the Stash app.js pattern: theme management, API helpers, toasts.
 */

// ─── Theme ───────────────────────────────────────────────────────────────────

(function applyTheme() {
  const theme = localStorage.getItem('atlasso-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', theme);
})();

// ─── API helper ──────────────────────────────────────────────────────────────

// Legacy direct-only VM fixtures may omit the early bootstrap. Ingress may not.
if (typeof window.atlassoUrl !== 'function' && window.ATLASSO_BASE_PATH !== undefined && window.ATLASSO_BASE_PATH !== '') throw new Error('Missing Atlasso URL helper');
const appUrl = window.atlassoUrl || (window.atlassoUrl = value => value);

const api = {
  async request(method, path, body, { signal, headers = {}, redirectOnUnauthorized = true } = {}) {
    const opts = {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      signal,
    };
    if (body != null) opts.body = JSON.stringify(body);
    const res = await fetch(appUrl(path), opts);
    if (res.status === 401 && redirectOnUnauthorized !== false) {
      window.location.href = appUrl('/auth/login?returnTo=' + encodeURIComponent(window.location.pathname + (window.location.search || '') + (window.location.hash || '')));
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data.error || `HTTP ${res.status}`);
      error.status = res.status; error.data = data;
      throw error;
    }
    return data;
  },
  get:    (path, options) => api.request('GET', path, undefined, options),
  post:   (path, body, options) => api.request('POST', path, body, options),
  put:    (path, body, options) => api.request('PUT', path, body, options),
  patch:  (path, body, options) => api.request('PATCH', path, body, options),
  delete: (path, options) => api.request('DELETE', path, undefined, options),
};

// ─── Toast ───────────────────────────────────────────────────────────────────

let toastContainer = null;

function toast(message, type = 'info', duration = 3000) {
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.className = 'toast-container';
    document.body.appendChild(toastContainer);
  }

  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  toastContainer.appendChild(el);

  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s';
    setTimeout(() => el.remove(), 200);
  }, duration);
}

// ─── Active nav item ──────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  // Compare pathname only — ignore query params so /item.html?id=… still marks Items active
  const current = window.location.pathname;
  document.querySelectorAll('.nav-item').forEach((item) => {
    const href = item.getAttribute('href');
    if (!href) return;
    const hrefPath = href.split('?')[0];
    const resolvedPath = new URL(hrefPath, document.baseURI || window.location.href).pathname;
    if (current === resolvedPath || (resolvedPath !== appUrl('/') && current.startsWith(resolvedPath))) {
      item.classList.add('active');
      item.setAttribute('aria-current', 'page');
    }
  });

  // Sync theme from server
  api.get('/api/me').then((data) => {
    if (data?.settings?.theme) {
      const serverTheme = data.settings.theme;
      const localTheme = localStorage.getItem('atlasso-theme');
      if (serverTheme !== localTheme) {
        localStorage.setItem('atlasso-theme', serverTheme);
        document.documentElement.setAttribute('data-theme', serverTheme);
      }
    }
  }).catch(() => {});
});

// ─── Relative time ────────────────────────────────────────────────────────────

function relativeTime(dateStr) {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1)  return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24)  return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7)  return `${days}d ago`;
  return new Date(dateStr).toLocaleDateString();
}

// ─── Format helpers ───────────────────────────────────────────────────────────

function formatQty(n) {
  return n == null ? '—' : String(n);
}

function itemTypeIcon(type) {
  switch (type) {
    case 'asset':      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M9 9h6M9 12h6M9 15h4"/></svg>`;
    case 'consumable': return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a4 4 0 0 1 4 4v2H8V6a4 4 0 0 1 4-4z"/><rect x="4" y="8" width="16" height="14" rx="2"/></svg>`;
    case 'plant':      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22V12"/><path d="M5 7c0-1.1.9-2 2-2h10a2 2 0 0 1 2 2v5H5V7z"/><path d="M8 19.5C8 17 10 15 12 15s4 2 4 4.5"/></svg>`;
    default:           return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/></svg>`;
  }
}

function actionIcon(action) {
  switch (action) {
    case 'check-in':  return '↓';
    case 'check-out': return '↑';
    case 'transfer':  return '⇄';
    case 'adjust':    return '≈';
    case 'consume':   return '×';
    default:          return '·';
  }
}

// ─── Modal helpers ────────────────────────────────────────────────────────────

function openModal(el) {
  if (typeof el === 'string') el = document.getElementById(el);
  if (!el) return;
  el.classList.remove('hidden');
  document.body.style.overflow = 'hidden';

  // Close on overlay click
  el.addEventListener('click', (e) => {
    if (e.target === el) closeModal(el);
  }, { once: true });
}

function closeModal(el) {
  if (typeof el === 'string') el = document.getElementById(el);
  if (!el) return;
  el.classList.add('hidden');
  document.body.style.overflow = '';
}

// ESC to close modals
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal-overlay:not(.hidden)').forEach(closeModal);
  }
});

// ─── Expose globals ───────────────────────────────────────────────────────────

// Media from inventory is untrusted. Local media and these provider origins only.
// Blob URLs are deliberately excluded: capture previews assign locally minted URLs directly.
function safeImageUrl(value) {
  if (typeof value !== 'string' || !value || /[\u0000-\u0020\u007f"'<>\\]/.test(value) || value.startsWith('//')) return '';
  try {
    const url = new URL(value.startsWith('/') ? appUrl(value) : value, window.location.href);
    const local = url.origin === window.location.origin;
    if (local && /^https?:\/\//i.test(value)) {
      // Validate the raw absolute path before URL's dot-segment normalization,
      // then adapt canonical same-origin media without double-prefixing it.
      const rawPath = value.match(/^https?:\/\/[^/?#]+(\/[^?#]*)?/i)?.[1] || '/';
      appUrl(rawPath);
      url.pathname = appUrl(url.pathname);
    }
    const provider = ['https://images.openfoodfacts.org', 'https://static.openfoodfacts.org', 'https://lh3.googleusercontent.com', 'https://workoscdn.com'].includes(url.origin);
    if (url.username || url.password || (!local && !provider) || !['https:', 'http:'].includes(url.protocol)) return '';
    return url.href;
  } catch { return ''; }
}
function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function imageSrc(value) { return escapeHtml(safeImageUrl(value)); }

window.atlasso = { url: appUrl, api, toast, relativeTime, formatQty, itemTypeIcon, actionIcon, openModal, closeModal, safeImageUrl, imageSrc, escapeHtml };

// ─── Service Worker ───────────────────────────────────────────────────────────
// Caches the YOLO ONNX model + WASM bundles after first scan page visit.
if (!window.ATLASSO_BASE_PATH && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Non-fatal — scanning works without SW; model just re-downloads on reload
    });
  });
}
