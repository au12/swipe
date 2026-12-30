// The service worker, run outside a browser: its handlers are called with
// stand-ins for the things a browser would give them.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

function worker({ windows = [], scope = 'https://swipe.example.org/', fetch = null } = {}) {
  const handlers = {};
  const shown = [];
  const opened = [];
  const focused = [];
  const self = {
    addEventListener: (type, fn) => (handlers[type] = fn),
    skipWaiting: () => (self.skipped = true),
    registration: { scope, showNotification: async (title, options) => shown.push({ title, ...options }) },
    clients: {
      claim: async () => (self.claimed = true),
      matchAll: async () => windows.map((url) => ({ url, focus: async () => focused.push(url) })),
      openWindow: async (url) => opened.push(url),
    },
  };
  vm.runInNewContext(source, { self, URL, Response, setTimeout, clearTimeout, fetch });
  const fire = async (type, event = {}) => {
    let pending = null;
    handlers[type]({ ...event, waitUntil: (p) => (pending = p) });
    await pending;
  };
  return { self, handlers, shown, opened, focused, fire };
}
const message = (obj) => ({ data: { json: () => obj, text: () => JSON.stringify(obj) } });

test('it takes over straight away and listens for the right things', async () => {
  const w = worker();
  assert.deepEqual(Object.keys(w.handlers).sort(), ['activate', 'fetch', 'install', 'notificationclick', 'push']);
  await w.fire('install');
  await w.fire('activate');
  assert.ok(w.self.skipped && w.self.claimed);
});

test('when the server is down, opening the game offers the version without one', async () => {
  const open = async (url, answer, mode = 'navigate', scope = undefined) => {
    const w = worker({ fetch: answer, ...(scope ? { scope } : {}) });
    let given = null;
    w.handlers.fetch({ request: { url, mode }, respondWith: (p) => (given = p) });
    return given && (await given);
  };
  const room = 'https://swipe.example.org/r/lucky-riffle-42';
  const status = (n) => async () => new Response('from the server', { status: n });
  for (const answer of [async () => { throw new TypeError('no network'); }, status(502), status(504), status(521)]) {
    const page = await open(room, answer);
    assert.equal(page.status, 503);
    assert.match(await page.text(), /https:\/\/au12\.github\.io\/swipe\//);
  }
  // Anything the server itself says is passed on untouched.
  for (const n of [200, 404, 500]) assert.equal(await (await open(room, status(n))).text(), 'from the server');
  assert.equal((await open('https://example.org/swipe/', status(502), 'navigate', 'https://example.org/swipe/')).status, 503);
  // Files and the admin page are none of its business.
  assert.equal(await open('https://swipe.example.org/js/app.js', status(502), 'cors'), null);
  assert.equal(await open('https://swipe.example.org/admin', status(502)), null);
});

test('a push becomes a notification that carries where to go', async () => {
  const w = worker();
  await w.fire('push', message({ title: 'Your turn', body: 'Ana played two sevens. 7 or lower, or a ten.', url: 'r/lucky-riffle-42', tag: 'swipe-lucky-riffle-42', kind: 'turn' }));
  // (Round-tripped through JSON: the worker ran in its own context, so its objects are not this file's objects.)
  assert.deepEqual(JSON.parse(JSON.stringify(w.shown)), [
    {
      title: 'Your turn',
      body: 'Ana played two sevens. 7 or lower, or a ten.',
      tag: 'swipe-lucky-riffle-42',
      renotify: true,
      icon: 'icons/icon-192.png',
      badge: 'icons/badge-96.png',
      data: { url: 'r/lucky-riffle-42', kind: 'turn' },
    },
  ]);
});

test('every push shows something, even an empty or garbled one', async () => {
  const w = worker();
  await w.fire('push', { data: null });
  await w.fire('push', { data: { json: () => { throw new Error('not json'); }, text: () => 'plain words' } });
  assert.equal(w.shown.length, 2);
  assert.equal(w.shown[0].title, 'Swipe');
  assert.equal(w.shown[1].body, 'plain words');
});

const tap = (url) => ({ notification: { data: { url }, close() { this.closed = true; } } });

test('tapping it focuses the game if it is already open on that room', async () => {
  const w = worker({ windows: ['https://swipe.example.org/', 'https://swipe.example.org/r/lucky-riffle-42'] });
  const event = tap('r/lucky-riffle-42');
  await w.fire('notificationclick', event);
  assert.ok(event.notification.closed);
  assert.deepEqual(w.focused, ['https://swipe.example.org/r/lucky-riffle-42']);
  assert.deepEqual(w.opened, []);
});

test('otherwise it opens the room', async () => {
  const w = worker({ windows: ['https://swipe.example.org/r/another-room-07'] });
  await w.fire('notificationclick', tap('r/lucky-riffle-42'));
  assert.deepEqual(w.opened, ['https://swipe.example.org/r/lucky-riffle-42']);
  assert.deepEqual(w.focused, []);
});

test('under a sub-path the room link stays inside it', async () => {
  const w = worker({ scope: 'https://example.org/swipe/' });
  await w.fire('notificationclick', tap('r/lucky-riffle-42'));
  assert.deepEqual(w.opened, ['https://example.org/swipe/r/lucky-riffle-42']);
  await w.fire('notificationclick', { notification: { data: null, close() {} } });
  assert.equal(w.opened[1], 'https://example.org/swipe/');
});
