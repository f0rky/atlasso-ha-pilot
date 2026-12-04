/** Browser-visible URLs for canonical app-local paths. No browser API patches. */
(function installAppUrl() {
  'use strict';
  const basePath = window.ATLASSO_BASE_PATH === undefined ? '' : window.ATLASSO_BASE_PATH;
  if (typeof basePath !== 'string' || (basePath !== '' && !/^\/api\/hassio_ingress\/[A-Za-z0-9_-]+$/.test(basePath))) {
    throw new Error('Invalid Atlasso base path');
  }
  function atlassoUrl(value) {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\u0000-\u0020\u007f\\]/.test(value)) throw new Error('Invalid app path');
    // Validate the path before URL normalization can conceal traversal. Queries
    // and fragments are opaque, but literal controls/backslashes remain denied.
    const pathname = value.split(/[?#]/, 1)[0];
    let decoded = pathname;
    for (let depth = 0; depth < 8; depth++) {
      if (/[\u0000-\u0020\u007f\\]/.test(decoded) || decoded.startsWith('//') || /(^|\/)\.{1,2}(\/|$)/.test(decoded) || /%(?:2f|5c)/i.test(decoded)) throw new Error('Invalid app path');
      let next;
      try { next = decodeURIComponent(decoded); } catch { throw new Error('Invalid app path'); }
      if (next === decoded) break;
      decoded = next;
      if (depth === 7) throw new Error('Invalid app path');
    }
    if (basePath && (pathname === basePath || pathname.startsWith(basePath + '/'))) return value;
    return basePath + value;
  }
  Object.defineProperty(atlassoUrl, 'basePath', { value: basePath });
  window.atlassoUrl = atlassoUrl;
})();
