// The table itself, in the browser of whoever made it. This is the server's
// own code (rooms.js, game.js, session.js) with other browsers on the line
// instead of WebSockets.
//
// It also keeps two other players' browsers up to date with a copy of the
// whole table (the standbys). If this browser goes, the first of them carries
// the game on from its copy, and everyone else follows it there. Each move of
// the table counts up its epoch; a table that hears of a newer one stands down,
// so there is never more than one for long.

import { Rooms } from './server/rooms.js';
import { config } from './server/config.js';
import { createSession } from './server/session.js';
import { roomCode } from './server/names.js';
import fs from './shim/fs.js';
import { Bus } from './bus.js';
import { TableLink, newId, tableAddress } from './link.js';

const MAX_LINKS = 64;
const BUDGET = 40; // messages one line may send every five seconds
const STANDBYS = 2;
const ANNOUNCE_AT = [800, 2_500, 6_000, 15_000]; // when a table tells any other table of the same room that it is here
const ANNOUNCE_EVERY = 20_000; // and after that: one short message, so a table that was cut off finds out it was replaced
const dirFor = (code) => `table/${code}`;
const fileFor = (code) => `${dirFor(code)}/rooms.json`;

/** Whether this browser is the one that runs a table. */
export function owns(code) {
  try {
    fs.readFileSync(fileFor(code));
    return true;
  } catch {
    return false;
  }
}

/** Sets out a new table and saves it. It opens when its page does. */
export function createTable() {
  tidy();
  config.dataDir = dirFor('new');
  const rooms = new Rooms();
  let code = roomCode();
  while (owns(code)) code = roomCode();
  rooms.freshCode = () => code;
  const room = rooms.create({ quiet: true });
  room.expiry = 'never'; // tidy() decides, by when it was last open
  clearTimeout(rooms.saveTimer);
  rooms.file = fileFor(room.code);
  rooms.save();
  if (rooms.saveError) throw new Error('This browser won’t let Swipe save anything, so it can’t run a table. Try outside a private window.');
  return room.code;
}

/** What this browser has saved of a table: its epoch, and whether anyone else plays there. */
export function tableInfo(code) {
  try {
    const room = JSON.parse(fs.readFileSync(fileFor(code))).rooms.find((r) => r.code === code);
    return { epoch: room.epoch ?? 0, others: room.players.filter((p) => !p.bot).length > 1 };
  } catch {
    return null;
  }
}

/** Sets out a table from the copy another browser sent this one, to carry on where it left off. */
export function takeOver(code, copy, epoch) {
  fs.writeFileSync(fileFor(code), JSON.stringify({ version: 1, savedAt: Date.now(), rooms: [{ ...copy, code, epoch }] }));
}

/** This browser's saved table is out of date: another has carried on from it. */
export function forget(code) {
  fs.rmSync(fileFor(code));
}

/** Forgets tables past their time. */
function tidy() {
  for (const name of fs.list()) {
    try {
      const { savedAt } = JSON.parse(fs.readFileSync(name));
      if (Date.now() - savedAt < config.roomTtlHours * 3600_000) continue;
    } catch {}
    fs.rmSync(name);
  }
}

/** This page's own line to the table it runs: no network in between. */
function localPair() {
  const make = () => ({ readyState: 0, onopen: null, onmessage: null, onclose: null });
  const page = make();
  const table = make();
  const join = (a, b) => {
    a.send = (text) => queueMicrotask(() => b.readyState === 1 && b.onmessage?.({ data: text }));
    a.close = () => {
      if (a.readyState > 1) return;
      queueMicrotask(() => {
        for (const end of [a, b]) {
          if (end.readyState > 1) continue;
          end.readyState = 3;
          end.onclose?.();
        }
      });
    };
  };
  join(page, table);
  join(table, page);
  return { page, table };
}

export class Table {
  constructor(code) {
    this.code = code;
    this.links = new Map();
    this.knocks = 0;
    this.own = null; // the player at this browser
    config.dataDir = dirFor(code);
    this.rooms = new Rooms();
    this.rooms.load();
    const room = this.rooms.get(code);
    if (!room) throw new Error('This table could not be opened again.');
    this.epoch = room.epoch ?? 0;
    this.tid = newId(); // tells two tables at the same epoch apart
    this.closed = false;
    this.onRetire = null;
    this.standbys = new Map(); // player id -> [line, what was last sent on it]
    this.copySeq = 0;
    const broadcast = this.rooms.broadcast.bind(this.rooms);
    this.rooms.broadcast = (r) => {
      broadcast(r);
      this.copySoon();
    };
    // Notifications go over the game's own lines, to a browser that is still open but not being looked at.
    this.rooms.notify = (room, player, message, { tag = `swipe-${room.code}` } = {}) => {
      const text = JSON.stringify({ t: 'notify', p: { ...message, tag, url: `?room=${room.code}` } });
      for (const s of player.sockets) if (s.readyState === 1) s.send(text);
    };

    const secret = (() => {
      const key = `sw.table-key:${code}`;
      const kept = localStorage.getItem(key) ?? newId();
      localStorage.setItem(key, kept);
      return kept;
    })();
    this.bus = new Bus(tableAddress(code), { secret, onMessage: (m) => this.hear(m) });

    this.timers = [
      setInterval(() => {
        this.knocks = 0;
        for (const l of this.links.values()) l.budget = BUDGET;
      }, 5_000),
      setInterval(() => this.rooms.sweep(), 60_000),
      setInterval(() => this.announce(), ANNOUNCE_EVERY),
      ...ANNOUNCE_AT.map((ms) => setTimeout(() => this.announce(), ms)),
    ];
    this.bus.onUp = () => this.announce(); // back online after a while away: is this still the table?
    this.onPagehide = () => {
      if (this.closed) return;
      this.rooms.save();
      for (const l of this.links.values()) l.close(); // so the others know at once, and a standby takes over
    };
    this.onHidden = () => document.hidden && !this.closed && this.rooms.save();
    addEventListener('pagehide', this.onPagehide);
    document.addEventListener('visibilitychange', this.onHidden);
  }

  /** Tells any other table for this room, on its address, that this one is here. */
  announce() {
    if (!this.closed) this.bus.send(this.bus.address, { t: 'here', id: 'table', from: this.bus.address, table: true, epoch: this.epoch, tid: this.tid });
  }

  /** Another table for this room is running. The older one stands down. */
  rival(msg) {
    if (msg.tid === this.tid || !Number.isInteger(msg.epoch) || typeof msg.tid !== 'string') return;
    if (msg.epoch > this.epoch || (msg.epoch === this.epoch && msg.tid > this.tid)) return this.retire();
    if (Date.now() - (this.rebutted ?? 0) > 3_000) {
      this.rebutted = Date.now();
      this.announce(); // so the other one hears of this one, and stands down
    }
  }

  /** Stands down for a newer table: everyone here goes over to it, this page included. */
  retire() {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    clearTimeout(this.copyTimer);
    clearTimeout(this.rooms.saveTimer);
    this.rooms.save = () => {};
    for (const room of this.rooms.rooms.values()) {
      clearTimeout(room.timer);
      clearTimeout(room.botTimer);
    }
    removeEventListener('pagehide', this.onPagehide);
    document.removeEventListener('visibilitychange', this.onHidden);
    try {
      forget(this.code);
    } catch {}
    for (const l of [...this.links.values()]) l.close();
    this.bus.close();
    this.onRetire?.();
    this.local?.close(); // this page reconnects, as a guest of the newer table
  }

  // ── the standbys ──

  copySoon() {
    if (this.closed || this.copyTimer) return;
    this.copyTimer = setTimeout(() => {
      this.copyTimer = null;
      this.copy();
    }, 60);
  }

  /**
   * Sends the whole table to the two players who have been here longest and
   * have it on screen, and tells anyone who no longer is one to throw theirs away.
   */
  copy() {
    const room = this.rooms.get(this.code);
    if (!room || this.closed) return;
    const picks = [...room.players.values()]
      .filter((p) => !p.bot && p.online)
      .map((p) => [p, [...p.sockets].find((s) => s instanceof TableLink && s.readyState === 1 && s.visible !== false)])
      .filter(([, line]) => line)
      .sort(([a], [b]) => a.joinedAt - b.joinedAt)
      .slice(0, STANDBYS);
    const next = new Map();
    let body = null;
    picks.forEach(([p, line], i) => {
      body ??= JSON.stringify(this.rooms.serialize().find((r) => r.code === this.code));
      const [was, sent] = this.standbys.get(p.id) ?? [];
      const what = `${i}:${body}`;
      if (was !== line || sent !== what) line.send(`{"t":"replica","code":${JSON.stringify(this.code)},"epoch":${this.epoch},"tid":"${this.tid}","seq":${++this.copySeq},"rank":${i + 1},"room":${body}}`);
      next.set(p.id, [line, what]);
    });
    for (const [id, [line]] of this.standbys) {
      if (next.get(id)?.[0] !== line && line.readyState === 1) line.send('{"t":"replica","drop":true}');
    }
    this.standbys = next;
  }

  /** How many other browsers are connected. */
  get guests() {
    return [...this.links.values()].filter((l) => l.readyState === 1).length;
  }

  seat(socket, { own = false } = {}) {
    const session = createSession({
      rooms: this.rooms,
      socket,
      refuse: (msg) => (msg.a === 'kick' && this.own && msg.id === this.own.id ? 'The table runs in their browser, so they can’t be removed.' : null),
    });
    socket.budget = BUDGET;
    socket.onmessage = (e) => {
      if (!own && (socket.budget -= 1) < 0) return socket.send(JSON.stringify({ t: 'err', m: 'Slow down a little.' }));
      session.receive(e.data);
      if (own && session.player) this.own = session.player;
    };
    socket.onclose = () => {
      this.links.delete(socket.id);
      session.end();
    };
  }

  /** The line for the page this table is running in. */
  localSocket() {
    const { page, table } = localPair();
    this.local = page;
    this.seat(table, { own: true });
    queueMicrotask(() => {
      if (page.readyState !== 0) return;
      page.readyState = table.readyState = 1;
      page.onopen?.();
    });
    return page;
  }

  /** Something from another browser. */
  async hear(msg) {
    const { t, id, from } = msg;
    if (this.closed) return;
    if (typeof id !== 'string' || id.length > 64 || typeof from !== 'string' || !/^swipe-[0-9a-z-]{8,64}$/.test(from)) return;
    const link = this.links.get(id);
    if (t === 'x') return link ? link.sealed(msg) : this.bus.send(from, { t: 'gone', id });
    if (t === 'nack') return link?.resend(msg.s);
    if (t === 'here' && msg.table) return this.rival(msg);
    if (t === 'who') {
      if (++this.knocks > 200) return;
      const room = this.rooms.get(this.code);
      return this.bus.send(from, { t: 'here', id, players: room.players.size, locked: room.locked, epoch: this.epoch, tid: this.tid });
    }
    if (t !== 'hi' || typeof msg.pub !== 'string') return;
    if (link) return link.yo(); // asked again: the answer was lost, or came by another server too
    if (this.links.size >= MAX_LINKS || ++this.knocks > 200) return;
    const fresh = new TableLink(this.bus, msg, this.epoch);
    this.links.set(id, fresh);
    this.seat(fresh);
    try {
      await fresh.greet(msg.pub);
      fresh.yo();
    } catch {
      this.links.delete(id);
    }
  }
}
