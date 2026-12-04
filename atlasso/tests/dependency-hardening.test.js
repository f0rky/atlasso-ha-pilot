'use strict';

const assert = require('assert/strict');

async function run() {
  const { WorkOS } = require('@workos-inc/node');
  const { sealData, unsealData } = require('iron-session');
  const cookie = require('cookie');
  const client = new WorkOS('synthetic-not-a-real-api-key');
  const state = 'fixture state + & = /';
  const uri = new URL(client.userManagement.getAuthorizationUrl({ clientId: 'client_fixture', redirectUri: 'http://127.0.0.1:3107/auth/callback', provider: 'authkit', state, codeChallenge: 'synthetic-pkce-challenge', codeChallengeMethod: 'S256' }));
  assert.equal(uri.searchParams.get('state'), state, 'SDK query serialization must preserve opaque state');
  assert.equal(uri.searchParams.get('code_challenge'), 'synthetic-pkce-challenge');
  assert.equal(uri.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(cookie.parse(cookie.serialize('fixture', 'safe value')).fixture, 'safe value');
  assert.throws(() => cookie.serialize('bad\nname', 'value'), /invalid/i);
  const password = 'synthetic-fixture-password-that-is-longer-than-thirty-two-bytes';
  const sealed = await sealData({ fixture: true }, { password, ttl: 60 });
  assert.equal((await unsealData(sealed, { password, ttl: 60 })).fixture, true, 'WorkOS pinned iron-session remains compatible with patched cookie dependency');
  const sharp = require('sharp');
  const input = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#123456' } }).png().toBuffer();
  const output = await sharp(input).rotate().resize(2, 2).jpeg().toBuffer();
  assert.equal((await sharp(output).metadata()).format, 'jpeg');
  const { createCanvas } = require('canvas');
  const canvas = createCanvas(240, 64);
  require('jsbarcode')(canvas, 'ATEST2', { format: 'CODE128' });
  assert.ok(canvas.toBuffer('image/png').length > 100);
  console.log('dependency-hardening tests PASS: WorkOS query/PKCE, cookie/iron-session, Sharp decode/encode and canvas label rendering');
}
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { run };
