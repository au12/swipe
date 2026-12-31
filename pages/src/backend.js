// Where rooms live in the GitHub Pages version: in the browser of whoever
// made them. Offers the same things as public/js/backend.js, which it replaces.

import { createHash } from './shim/crypto.js';
import { Bus } from './bus.js';
import { GuestLink, epochs, newId, noteEpoch, tableAddress } from './link.js';
import { Table, createTable, forget, owns, tableInfo, takeOver } from './host.js';

let table = null; // the table this page runs, if it does
let bus = null; // this page's own address, for reaching other people's tables
let toast = () => {};
const lines = new Map(); // link id -> the link, or whoever asked a question

// While this browser is one of a table's standbys: the copy of it that the table
// keeps sending. { code, epoch, seq, rank, room }
let copy = null;
// How long a standby gives the table to come back before carrying the game on
// itself. The second waits longer, so the first goes first if it can.
const STANDBY_WAIT = [5_000, 9_000];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A copy of the table arrived, or word to throw it away. */
function keep(text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.drop) return void (copy = null);
  if (typeof msg.code !== 'string' || !msg.room || !Number.isInteger(msg.epoch) || !Number.isInteger(msg.seq)) return;
  // Older than the copy already here: from a table that has since moved, or arriving out of order.
  if (copy?.code === msg.code && (msg.epoch < copy.epoch || (msg.epoch === copy.epoch && msg.tid === copy.tid && msg.seq <= copy.seq))) return;
  noteEpoch(msg.code, msg.epoch);
  copy = msg;
}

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
function claimTable(code, { wait = 0 } = {}) {
  const free = () => {};
  if (!navigator.locks) return Promise.resolve(free);
  return new Promise((resolve) => {
    // A tab that is closing can hold on for a moment: `wait` gives it time to let go.
    const options = wait ? { signal: AbortSignal.timeout(wait) } : { ifAvailable: true };
    navigator.locks
      .request(`swipe-table-${code}`, options, (lock) => {
        if (!lock) return resolve(null);
        return new Promise((release) => resolve(release)); // held until the table stands down, or the page goes
      })
      .catch((err) => resolve(err?.name === 'TimeoutError' || err?.name === 'AbortError' ? null : free));
  });
}

/** Keeps a phone or laptop that runs a table from dozing off while it is on screen. */
function stayAwake() {
  const ask = () => document.visibilityState === 'visible' && navigator.wakeLock?.request('screen').catch(() => {});
  ask();
  document.addEventListener('visibilitychange', ask);
}

let settled = false;

/**
 * Runs the table here, if this browser has one saved for the room. A browser
 * coming back to a table that others play at first asks whether it has moved
 * on without it: then what it saved is out of date, and it joins as a guest.
 */
async function runTable(code, { checked = false } = {}) {
  if (table) return table.code === code;
  if (!owns(code)) return false;
  const release = await claimTable(code, { wait: checked ? 4_000 : 1_500 });
  if (!release) return false;
  if (!checked && tableInfo(code)?.others) {
    const there = await probe(code, 1_500);
    if (there && (there.epoch ?? 0) > (tableInfo(code)?.epoch ?? 0)) {
      forget(code);
      release();
      return false;
    }
  }
  if (table) {
    release();
    return table.code === code;
  }
  table = new Table(code);
  if (copy?.code === code) copy = null; // this browser is the table now
  table.onRetire = () => {
    table = null;
    release();
  };
  const mine = table;
  setTimeout(() => {
    if (table !== mine || mine.bus.up) return;
    toast('Couldn’t get online, so nobody else can join yet. Computer players still work, and Swipe keeps trying.', { error: true });
  }, 15_000);
  if (!settled) {
    settled = true;
    stayAwake();
    addEventListener('beforeunload', (event) => {
      if (table?.guests) event.preventDefault(); // closing this page holds the game up for a few seconds
    });
  }
  return true;
}

/**
 * The table went quiet and this browser holds a copy of it. If the table
 * doesn't answer within a few seconds, and this browser can reach the message
 * servers (so the silence is the table's and not ours), the game carries on here.
 */
async function promote(code) {
  const mine = copy;
  if (!mine || mine.code !== code) return false;
  const there = await probe(code, STANDBY_WAIT[mine.rank - 1] ?? STANDBY_WAIT.at(-1));
  if (there !== false || copy !== mine) return false;
  copy = null;
  takeOver(code, mine.room, Math.max(mine.epoch, epochs.get(code) ?? 0) + 1);
  if (await runTable(code, { checked: true })) {
    toast('The host’s browser dropped out, so the table moved to yours. Keep this page open while you play.', { hold: 9000 });
    return true;
  }
  forget(code);
  return false;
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
    if (copy?.code === code && (await promote(code))) return this.become(table.localSocket());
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
    real.onmessage = (e) => {
      // A copy of the whole table, for this browser to carry on from if the table goes.
      if (typeof e.data === 'string' && e.data.startsWith('{"t":"replica"')) return keep(e.data);
      this.onmessage?.(e);
    };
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

/**
 * Asks once the message servers are reachable, for `ms`, whether a table is
 * open for the room: its answer, false (no answer), or null (no way to ask).
 */
async function probe(code, ms) {
  const line = ownBus();
  for (let i = 0; i < 25 && !line.up; i++) await wait(200);
  if (!line.up) return null;
  const id = newId();
  return new Promise((resolve) => {
    const done = (answer) => {
      clearInterval(again);
      clearTimeout(patience);
      lines.delete(id);
      resolve(answer);
    };
    const who = () => line.send(tableAddress(code), { t: 'who', id, from: line.address });
    lines.set(id, {
      receive: (msg) => {
        if (msg.t !== 'here') return;
        noteEpoch(code, msg.epoch);
        done(msg);
      },
    });
    who();
    const again = setInterval(who, 700);
    const patience = setTimeout(() => done(line.up ? false : null), ms);
  });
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
    lines.set(id, { receive: (msg) => msg.t === 'here' && (noteEpoch(code, msg.epoch), done(true)) });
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
  /** Whether the table came to this page from another browser that dropped out. */
  movedHere: () => Boolean(table && table.epoch > 0),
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
  get copy() {
    return copy;
  },
};
