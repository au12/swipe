// Plays the GitHub Pages version in real browsers, several players at once.
//
//   node pages/check.mjs                        a fresh build, with a stand-in message server on this machine
//   node pages/check.mjs --public               the same build, with the real public message servers
//   node pages/check.mjs https://…/swipe/       the published site, with the real public ones
//
// Needs Playwright, which is not one of Swipe's dependencies: npm i --no-save playwright

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ?? import.meta.url)('playwright');
const live = process.argv[2]?.startsWith('http') ? process.argv[2] : null;
const open = Boolean(live) || process.argv.includes('--public'); // over the real internet
const shots = process.env.SHOTS ?? null;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let site = live;
let broker = null;
let web = null;
if (!live) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipe-pages-'));
  execFileSync(process.execPath, [fileURLToPath(new URL('./build.mjs', import.meta.url)), dir]);
  const { startBroker } = await import('../test/support/broker.js');
  if (!open) broker = await startBroker();
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
  web = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/swipe\//, '') || 'index.html';
    const file = path.join(dir, name);
    const there = fs.existsSync(file) && fs.statSync(file).isFile();
    res.writeHead(there ? 200 : 404, { 'Content-Type': types[path.extname(there ? file : 'x.html')] ?? 'text/plain' });
    res.end(fs.readFileSync(there ? file : path.join(dir, '404.html')));
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  site = `http://127.0.0.1:${web.address().port}/swipe/`;
}

let passed = 0;
let failed = 0;
const errors = [];
const check = (ok, what, extra = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? '✓' : '✗'} ${what}${extra === '' ? '' : ` (${typeof extra === 'string' ? extra : JSON.stringify(extra)})`}`);
};

const browser = await chromium.launch({ channel: process.env.CHANNEL || undefined, args: ['--no-sandbox', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
async function player(name, { route = null, brokers = null, phone = false } = {}) {
  const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, reducedMotion: 'reduce', colorScheme: 'dark' });
  await context.addInitScript(
    ([name, route, brokers]) => {
      if (name) localStorage.setItem('sw.name', localStorage.getItem('sw.name') ?? name);
      if (route) localStorage.setItem('sw.route', route);
      if (brokers) localStorage.setItem('sw.brokers', JSON.stringify(brokers));
    },
    [name, route, brokers ?? (broker ? { peerjs: [broker.peerjs], mqtt: [broker.mqtt] } : null)],
  );
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && !/ERR_|WebSocket|404/.test(m.text()) && errors.push(`${name}: ${m.text()}`));
  page.on('dialog', (d) => d.accept());
  return page;
}
const names = (p) => p.evaluate(() => [...document.querySelectorAll('.seat .seat-name')].map((e) => e.textContent.trim()).join(' '));
const has = (p, text, sel = 'body', timeout = 25_000) =>
  p.waitForFunction(([t, s]) => document.querySelector(s)?.textContent.includes(t), [text, sel], { timeout }).then(() => true, () => false);
const via = (p) => p.evaluate(() => [...swipe.lines.values()].map((l) => l.via).filter(Boolean).join());
/** The game starts over the message servers and moves to a direct connection when one is up. */
const goesDirect = (p) => p.waitForFunction(() => [...swipe.lines.values()].some((l) => l.via === 'direct'), null, { timeout: 20_000 }).then(() => true, () => false);
const connected = (p) => p.waitForFunction(() => document.querySelector('#conn-banner').hidden && !document.querySelector('#room').hidden, null, { timeout: 40_000 }).then(() => true, () => false);

/** Taps the way a player would, in the page, until told to stop. */
const autoplay = (p) =>
  p.evaluate(() => {
    clearInterval(window.auto);
    const visible = (e) => e && e.offsetParent !== null;
    window.auto = setInterval(() => {
      const go = document.querySelector('#blind-confirm');
      if (document.querySelector('#dlg-blind[open]')) return go.click();
      if (!/your turn/i.test(document.querySelector('.turn-name')?.textContent ?? '')) return;
      const play = document.querySelector('[data-act="play"]');
      if (visible(play) && !play.disabled) return play.click();
      const cards = [...document.querySelectorAll('#hand .card.can-pick, #tablezone .card.can-pick')];
      if (cards.length) return cards[Math.floor(Math.random() * cards.length)].click();
      document.querySelector('#tablezone [data-act="blind"]')?.click();
    }, 120);
  });
const stopAuto = (p) => p.evaluate(() => clearInterval(window.auto));

try {
  const phase = (t) => console.log(`\n${t}`);

  phase('Making a table and joining it');
  const ana = await player('Ana');
  await ana.goto(site);
  await ana.click('#create-form button');
  await ana.waitForSelector('#lobby:not([hidden]) .seat');
  const url = ana.url();
  check(/\?room=[a-z]+-[a-z]+-\d\d$/.test(url), 'creating a room opens it', url.split('/').pop());
  check(await has(ana, 'runs in your browser', '#lobby'), 'its maker is told the table runs here');
  const began = Date.now();
  const bo = await player('Bo', { phone: true });
  await bo.goto(url);
  check(await has(ana, 'Bo', '#lobby', 45_000), 'a second browser joins by the link', `${((Date.now() - began) / 1000).toFixed(1)} s`);
  check(await goesDirect(bo), 'and moves onto a direct connection', await via(bo));
  const cy = await player('Cy', { route: 'relay' });
  await cy.goto(url);
  check(await has(ana, 'Cy', '#lobby', 45_000), 'a third joins where direct connections are blocked');
  check((await via(cy)) === 'relay', 'by way of the message servers', await via(cy));
  if (open) {
    console.log('  message servers reached:', await ana.evaluate(() => swipe.table.bus.lines.map((l) => `${new URL(l.url).host} ${l.up ? 'yes' : 'NO'}`).join(', ')));
    const tu = await player('Tu', { route: 'turn' });
    await tu.goto(url);
    check((await has(ana, 'Tu', '#lobby', 45_000)) && (await goesDirect(tu)), 'a fourth joins through a TURN server, as on some mobile networks', await via(tu));
    await tu.evaluate(() => document.querySelector('[data-act="stand"]').click());
    await wait(1500);
    await tu.close();
    await ana.evaluate(() => {
      const t = swipe.table;
      const room = t.rooms.get(t.code);
      for (const p of [...room.players.values()]) if (p.name === 'Tu') t.rooms.kick(room, p);
      t.rooms.broadcast(room);
    });
    await wait(1500);
  }
  check((await names(bo)) === (await names(cy)), 'everyone sees the same table', await names(bo));
  if (shots) await bo.screenshot({ path: `${shots}/lobby-phone.png` });

  phase('Talking and dealing');
  await bo.evaluate(() => {
    const i = document.querySelector('#chat-input');
    i.value = 'hello from the phone 👋';
    document.querySelector('#chat-form').requestSubmit();
  });
  check(await has(cy, 'hello from the phone 👋', '#chat-list'), 'chat reaches the others');
  await ana.click('[data-act="start"]:visible');
  for (const p of [ana, bo, cy]) await p.waitForFunction(() => document.querySelectorAll('#hand .card').length === 12 && /turn/i.test(document.querySelector('.turn-name')?.textContent ?? ''), null, { timeout: 30_000 });
  check(true, 'all three are dealt twelve cards');
  if (shots) {
    await ana.screenshot({ path: `${shots}/game-desktop.png` });
    await bo.screenshot({ path: `${shots}/game-phone.png` });
  }

  phase('The host’s page is reloaded in the middle of a game');
  const mine = (p) => p.evaluate(() => (document.querySelector('[data-act="toggle-cards"]')?.textContent.includes('mine') && document.querySelector('[data-act="toggle-cards"]').click(), [...document.querySelectorAll('#hand .card')].map((c) => c.dataset.cid).sort().join()));
  await mine(bo);
  const before = await mine(bo);
  await ana.reload();
  check(await has(bo, 'Reconnecting', '#conn-banner:not([hidden])', 25_000), 'the others are told the table is gone for a moment');
  check(await connected(bo), 'the phone gets back in by itself');
  check(await connected(cy), 'so does the browser on the message servers');
  await wait(800);
  check(before.length > 20 && (await mine(bo)) === before, 'with the same cards');
  check(await ana.evaluate(() => swipe.table !== null), 'and the table is back in the host’s browser');

  phase('A whole game');
  for (const p of [ana, bo, cy]) await autoplay(p);
  const t0 = Date.now();
  const over = await ana.waitForFunction(() => !document.querySelector('#results').hidden && document.querySelector('#results').textContent.length > 20, null, { timeout: 420_000 }).then(() => true, () => false);
  for (const p of [ana, bo, cy]) await stopAuto(p);
  check(over, 'played to the end', `${Math.round((Date.now() - t0) / 1000)} s`);
  check(await bo.waitForSelector('#results:not([hidden])', { timeout: 10_000 }).then(() => true, () => false), 'the result reaches everyone');
  const totals = (p) => p.evaluate(() => [...document.querySelectorAll('#results .score-total')].map((e) => e.textContent).join());
  await wait(2500);
  check((await totals(ana)) === (await totals(cy)) && (await totals(ana)).length > 2, 'with the same scores', await totals(cy));
  await cy.evaluate(() => document.querySelector('[data-act="stats"]').click());
  check(await has(cy, 'Ana', '#stats-body'), 'and it is in the all-time stats');

  phase('Seats, tabs and the host’s controls');
  await cy.reload();
  check(await connected(cy), 'a guest who reloads gets their seat back');
  const count = await ana.evaluate(() => swipe.table.rooms.get(swipe.table.code).players.size);
  check(count === 3, 'and nobody is there twice', count);
  const second = await ana.context().newPage();
  await second.goto(url);
  check((await connected(second)) && (await second.evaluate(() => swipe.table === null)), 'a second tab in the host’s browser joins the first');
  await ana.close();
  check(await second.waitForFunction(() => swipe.table !== null, null, { timeout: 40_000 }).then(() => true, () => false), 'and takes the table over when the first is closed');
  check(await connected(bo), 'the others follow');
  await second.evaluate(() => {
    const t = swipe.table;
    const room = t.rooms.get(t.code);
    const p = [...room.players.values()].find((x) => x.name === 'Bo');
    t.rooms.kick(room, p);
    t.rooms.broadcast(room);
  });
  check(await has(bo, 'removed you', '#notice'), 'someone who is removed is told so');

  phase('When there is no table');
  const di = await player('Di');
  await di.goto(`${site}?room=nobody-here-99`);
  check(await has(di, 'isn’t open right now', '#notice', 30_000), 'a link to a table that isn’t open says so');
  await di.goto(`${site}r/${new URL(url).searchParams.get('room')}`);
  check(await connected(di), 'an address in the server’s style still finds the room');

  phase('Without a connection');
  const solo = await player('Solo', { brokers: { peerjs: [], mqtt: [] } });
  await solo.goto(site);
  await solo.evaluate(() => navigator.serviceWorker.ready);
  await wait(live ? 4000 : 1500);
  await solo.context().setOffline(true);
  await solo.goto(site).catch(() => {});
  await solo.click('#create-form button', { timeout: 8000 });
  await solo.waitForSelector('#lobby:not([hidden]) .seat');
  await solo.click('[data-act="add-bot"]');
  await solo.click('[data-act="start"]:visible');
  check(await solo.waitForFunction(() => document.querySelectorAll('#hand .card').length === 12, null, { timeout: 30_000 }).then(() => true, () => false), 'it opens offline and deals a game against the computer');

  phase('The host’s browser goes away in the middle of a game');
  const host = second;
  await host.click('[data-act="start"]:visible');
  for (const p of [host, cy]) await p.waitForFunction(() => document.querySelectorAll('#hand .card').length >= 12 && /turn/i.test(document.querySelector('.turn-name')?.textContent ?? ''), null, { timeout: 40_000 });
  const code = new URL(url).searchParams.get('room');
  const standby = await cy.waitForFunction(() => swipe.copy?.rank === 1, null, { timeout: 15_000 }).then(() => true, () => false);
  check(standby, 'another player’s browser keeps a copy of the table');
  const roomOf = (p) => p.evaluate(() => {
    const room = swipe.table?.rooms.get(swipe.table.code);
    if (!room) return null;
    const ana = [...room.players.values()].find((x) => x.name === 'Ana');
    return { host: room.hostId === ana?.id, anaOnline: ana?.online, seq: room.round?.last?.seq ?? 0, turnName: room.players.get(room.round?.order[room.round.turn])?.name, epoch: room.epoch ?? 0 };
  });
  const cards = await mine(cy);
  const t1 = Date.now();
  await host.close();
  check(await cy.waitForFunction(() => swipe.table !== null, null, { timeout: 30_000 }).then(() => true, () => false), 'it carries the game on when the host’s browser closes', `${((Date.now() - t1) / 1000).toFixed(1)} s`);
  check(await has(cy, 'moved to yours'), 'and says so on that screen');
  check(await connected(di), 'the others follow it there');
  check(await connected(cy), 'and that player is still in the game');
  check((await mine(cy)) === cards, 'with the same cards');
  const moved = await roomOf(cy);
  check(moved?.host && !moved.anaOnline, 'Ana is still the host while she is away', moved);
  check(moved?.epoch === 1, 'the table counts the move', moved?.epoch);
  if (moved?.turnName && moved.turnName !== 'Ana') {
    for (const p of [cy, di]) await autoplay(p);
    check(await cy.waitForFunction((seq) => swipe.table.rooms.get(swipe.table.code).round.last.seq > seq, moved.seq, { timeout: 20_000 }).then(() => true, () => false), 'turns go on without her');
    for (const p of [cy, di]) await stopAuto(p);
  }

  phase('The host comes back');
  const back = await ana.context().newPage();
  back.on('pageerror', (e) => errors.push(`Ana again: ${e.message}`));
  await back.goto(url);
  check(await connected(back), 'she gets back in');
  check(await back.evaluate(() => swipe.table === null), 'as a guest of the table where it now is, not a second table');
  await cy.waitForFunction(() => [...swipe.table.rooms.get(swipe.table.code).players.values()].some((p) => p.name === 'Ana' && p.online), null, { timeout: 30_000 }).catch(() => {});
  const after = await roomOf(cy);
  check(after?.host && after.anaOnline, 'and she is still the host', after);
  await back.click('header [data-act="settings"], [data-act="settings"]:visible');
  check(await back.waitForFunction(() => document.querySelector('#settings-body [data-act="end-game"]') && !document.querySelector('#settings-body .readonly-note'), null, { timeout: 10_000 }).then(() => true, () => false), 'with the host’s controls on her screen');
  await back.keyboard.press('Escape');
  check(await cy.evaluate((c) => localStorage.getItem(`sw.file:table/${c}/rooms.json`) !== null, code), 'the table is saved where it runs now');
  check(await back.evaluate((c) => localStorage.getItem(`sw.file:table/${c}/rooms.json`) === null, code), 'and her out-of-date copy is gone');

  if (broker) {
    phase('What the message servers could read');
    const all = broker.seen.join('\n');
    check(broker.seen.length > 50, 'plenty went through them', broker.seen.length);
    check(!/"hand"|"blind"|"name"|hello from|"token"/.test(all), 'none of it cards, names, chat or secrets');
  }
} catch (err) {
  failed++;
  console.log(`✗ stopped: ${err.stack}`);
}
check(errors.length === 0, 'no errors in any page', errors.slice(0, 6));
console.log(`\n${passed} passed, ${failed} failed`);
await browser.close();
broker?.close();
web?.close();
process.exit(failed ? 1 : 0);
