// The GitHub Pages version, as far as it goes without a browser. The rest is
// pages/check.mjs, which plays it in real ones.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as shim from '../pages/src/shim/crypto.js';

test('the stand-in for node:crypto gives the same answers', () => {
  for (const s of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'é😀'.repeat(300)]) {
    for (const as of ['hex', 'base64url']) {
      assert.equal(shim.createHash('sha256').update(s).digest(as), crypto.createHash('sha256').update(s).digest(as), `${s.length} characters`);
    }
  }
  assert.match(shim.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(shim.randomBytes(6).toString('base64url').length, 8);
});

test('its random numbers are in range and even', () => {
  const seen = new Array(7).fill(0);
  for (let i = 0; i < 14_000; i++) seen[shim.randomInt(7)]++;
  assert.ok(seen.every((n) => n > 1700 && n < 2300), seen.join());
  for (let i = 0; i < 200; i++) assert.ok([3, 4].includes(shim.randomInt(3, 5)));
  assert.throws(() => shim.randomInt(0));
});

test('the build is complete: every import leads to a file and nothing of the server’s is left in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipe-pages-'));
  execFileSync(process.execPath, [fileURLToPath(new URL('../pages/build.mjs', import.meta.url)), dir]);
  const files = fs.readdirSync(dir, { recursive: true }).map(String);
  for (const f of files.filter((f) => f.endsWith('.js'))) {
    const js = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const [, from] of js.matchAll(/^(?:import|export|\}) ?.*?from '([^']+)'/gm)) {
      assert.ok(from.startsWith('.') && fs.existsSync(path.join(dir, path.dirname(f), from)), `${f} imports ${from}`);
    }
  }
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /\{\{/);
  assert.match(html, /no server/);
  assert.ok(!files.some((f) => f.startsWith('admin')), 'no admin page');
  const sw = fs.readFileSync(path.join(dir, 'sw.js'), 'utf8');
  assert.doesNotMatch(sw, /\{\{/);
  for (const f of JSON.parse(/const FILES = (\[.*\]);/.exec(sw)[1])) assert.ok(f === './' || fs.existsSync(path.join(dir, f)), f);
  fs.rmSync(dir, { recursive: true });
});
