// Where rooms live in the GitHub Pages version: in the browser of whoever
// made them. Offers the same things as public/js/backend.js, which it replaces.

import { createHash } from './shim/crypto.js';
import { Bus } from './bus.js';
import { GuestLink, newId, tableAddress } from './link.js';
import { Table, createTable, owns } from './host.js';

let table = null; // the table this page runs, if it does
let bus = null; // this page's own address, for reaching other people's tables
let toast = () => {};
const lines = new Map(); // link id -> the link, or whoever asked a question

function ownBus() {
  bus ??= new Bus(`swipe-g-${newId()}`, {
    onMessage: (msg) => lines.get(msg.id)?.receive(msg),
  });
  return bus;
}

/**
 * Only one page may run a table, and a second tab on it is a guest like any
 * other. The browser holds the lock for as long as the page lives.
 */
function claimTable(code) {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    navigator.locks
      .request(`swipe-table-${code}`, { ifAvailable: true }, (lock) => {
        resolve(Boolean(lock));
        return lock ? new Promise(() => {}) : undefined;
      })
      .catch(() => resolve(true));
  });
}

/** Keeps a phone or laptop that runs a table from dozing off while it is on screen. */
function stayAwake() {
  const ask = () => document.visibilityState === 'visible' && navigator.wakeLock?.request('screen').catch(() => {});
  ask();
  document.addEventListener('visibilitychange', ask);
}

async function runTable(code) {
  if (table) return table.code === code;
  if (!owns(code) || !(await claimTable(code))) return false;
  table = new Table(code);
  setTimeout(() => {
    if (table.bus.up) return;
    toast('Couldn’t get online, so nobody else can join yet. Computer players still work, and Swipe keeps trying.', { error: true });
  }, 15_000);
  stayAwake();
  addEventListener('beforeunload', (event) => {
    if (table.guests) event.preventDefault(); // closing this page closes the table for everyone
  });
  return true;
}

/** Looks like a socket straight away; the real one is found behind it. */
class Dialing {
  constructor(code) {
    this.readyState = 0;
    this.dial(code).catch((err) => {
      console.warn(err);
      this.end();
    });
  }

  async dial(code) {
    if (await runTable(code)) return this.become(table.localSocket());
    const link = new GuestLink(ownBus(), code);
    lines.set(link.id, link);
    link.ended = () => lines.delete(link.id);
    this.become(link);
  }

  become(real) {
    this.real = real;
    real.onopen = () => {
      this.readyState = 1;
      this.onopen?.();
    };
    real.onmessage = (e) => this.onmessage?.(e);
    real.onclose = () => this.end();
    if (this.readyState > 1) real.close();
  }

  end() {
    this.readyState = 3;
    if (this.over) return;
    this.over = true;
    this.onclose?.();
  }

  /** How the game is travelling: 'local', 'direct' or 'relay'. */
  get via() {
    return this.real?.via ?? 'local';
  }

  send(text) {
    this.real?.send(text);
  }

  close() {
    if (this.real) this.real.close();
    else this.readyState = 3;
  }
}

/** Asks whether a table is open: true, false (no answer) or null (no way to ask). */
function ask(code) {
  const id = newId();
  const line = ownBus();
  return new Promise((resolve) => {
    const done = (answer) => {
      clearInterval(again);
      clearTimeout(patience);
      lines.delete(id);
      resolve(answer);
    };
    const who = () => line.send(tableAddress(code), { t: 'who', id, from: line.address });
    lines.set(id, { receive: (msg) => msg.t === 'here' && done(true) });
    who();
    const again = setInterval(who, 1_000);
    const patience = setTimeout(() => done(line.up ? false : null), 8_000);
  });
}

export const backend = {
  p2p: true,
  init: (tools) => ({ toast } = tools),

  roomUrl: (code) => new URL(`?room=${encodeURIComponent(code)}`, document.baseURI).toString(),
  currentRoom: () => new URLSearchParams(location.search).get('room')?.toLowerCase().replace(/[^a-z0-9-]/g, '') || null,
  create: async () => createTable(),
  exists: async (code) => owns(code) || ask(code),
  open: (code) => new Dialing(code),
  /** Whether this page is the one running the table. */
  running: () => Boolean(table),
  // A table is somebody else's browser, so each gets a secret of its own: one
  // host can't use it to sit in your seat at another table.
  token: (own, code) => createHash('sha256').update(`${own}/${code}`).digest('hex'),

  notFound: (there) =>
    there === null
      ? 'Swipe couldn’t reach the servers that introduce players to each other. Check your connection and try again.'
      : 'A table here is only open while the person who made it has it on their screen. Ask them to open it, and check the code. If it opens, you’ll be let in.',
};

// For tests, and for anyone curious about how they are connected.
globalThis.swipe = {
  get table() {
    return table;
  },
  get bus() {
    return bus;
  },
  get lines() {
    return lines;
  },
};
