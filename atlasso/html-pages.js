'use strict';

function renderPageHtml(source, basePath = '') {
  if (typeof basePath !== 'string' || (basePath !== '' && !/^\/api\/hassio_ingress\/[A-Za-z0-9_-]{1,512}$/.test(basePath))) throw new Error('Invalid HTML base');
  if (typeof source !== 'string' || !/<head(?:\s[^>]*)?>/i.test(source) || /<base\b/i.test(source)) throw new Error('Invalid HTML page template');
  const bootstrap = '<base href="' + basePath + '/"><script>window.ATLASSO_BASE_PATH=' + JSON.stringify(basePath) + ';</script><script src="' + basePath + '/app-url.js"></script>';
  const html = basePath ? source.replace(/<link\b[^>]*\brel=["']manifest["'][^>]*>/gi, '') : source;
  return html.replace(/<head(?:\s[^>]*)?>/i, match => match + bootstrap);
}
const fs = require('node:fs');
const path = require('node:path');
const { getIngressContext } = require('./ha-ingress');
const pages = new Set(['index.html', 'items.html', 'item.html', 'locations.html', 'location.html', 'scan.html', 'enrich.html', 'pending.html', 'shopping.html', 'nutrients.html', 'settings.html', 'onboarding.html', 'invite.html']);
function knownPageName(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded === '/') return 'index.html';
  if (typeof decoded !== 'string' || !decoded.startsWith('/')) return null;
  const filename = decoded.slice(1);
  return pages.has(filename) ? filename : null;
}
function createPageMiddleware({ publicDir, readFile = fs.readFileSync, contextFor = getIngressContext }) {
  return (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method)) return next();
    const filename = knownPageName(req.path);
    if (!filename) return next();
    try {
      const html = readFile(path.join(publicDir, filename), 'utf8');
      res.type('html');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(renderPageHtml(html, contextFor(req).basePath));
    } catch (error) { next(error); }
  };
}
module.exports = { renderPageHtml, knownPageName, createPageMiddleware };
