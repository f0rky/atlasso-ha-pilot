'use strict';
const http = require('node:http');
const contextKey = Symbol('admitted Supervisor ingress transport');
const directContext = Object.freeze({ isIngress: false, basePath: '', subject: null, displayName: null });
function getIngressContext(req) { return req[contextKey] || directContext; }
function createIngressListener(app, { createServer = http.createServer } = {}) {
  return createServer((req, res) => {
    if (!['172.30.32.2', '::ffff:172.30.32.2'].includes(req.socket?.remoteAddress)) {
      res.writeHead(403, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      return res.end('Supervisor ingress transport required');
    }
    const health = ['GET', 'HEAD'].includes(req.method) && req.url === '/api/health';
    const basePath = req.headers['x-ingress-path'];
    const subject = req.headers['x-remote-user-id'];
    if ((!health && (typeof basePath !== 'string' || !/^\/api\/hassio_ingress\/[A-Za-z0-9_-]{1,512}$/.test(basePath))) || (subject !== undefined && (typeof subject !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(subject)))) {
      res.writeHead(400, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      return res.end('Invalid ingress request context');
    }
    const display = req.headers['x-remote-user-display-name'];
    const displayName = typeof display === 'string' && display.trim() && !/[\x00-\x1f\x7f]/.test(display) ? display.trim().slice(0, 200) : 'Home Assistant user';
    req[contextKey] = Object.freeze({ isIngress: true, basePath: health ? '' : basePath, subject: subject || null, displayName });
    app(req, res);
  });
}
module.exports = { getIngressContext, createIngressListener };
