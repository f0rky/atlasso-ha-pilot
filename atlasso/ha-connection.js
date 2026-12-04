'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Local connection namespace, not a claimed HA instance UUID or an OIDC issuer.
function loadHaConnection({ config, dataDir }) {
  if (!config.haEnabled) return null;
  const filename = path.join(dataDir, 'ha-connection.json');
  if (!fs.existsSync(filename)) {
    let created;
    try {
      created = fs.openSync(filename, 'wx', 0o600);
      fs.writeFileSync(created, JSON.stringify({ version: 1, origin: config.haOrigin, id: crypto.randomUUID() }) + '\n');
      fs.fsyncSync(created);
      const directory = fs.openSync(dataDir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { if (created !== undefined) fs.closeSync(created); }
  }
  let fd;
  let binding;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > 4096 || (info.mode & 0o022)) throw new Error('Invalid binding');
    binding = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!binding || binding.version !== 1 || typeof binding.origin !== 'string' || typeof binding.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(binding.id)) throw new Error('Invalid binding');
  } catch {
    throw new Error('Invalid HA connection binding');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (binding.origin !== config.haOrigin) throw new Error('HA origin changed; explicit identity connection migration required');
  return Object.freeze({ origin: binding.origin, issuer: 'home-assistant:' + binding.id });
}
module.exports = { loadHaConnection };
