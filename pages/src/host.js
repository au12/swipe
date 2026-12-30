// The table itself, in the browser of whoever made it. This is the server's
// own code (rooms.js, game.js, session.js) with other browsers on the line
// instead of WebSockets.

import { Rooms } from './server/rooms.js';
import { config } from './server/config.js';
import { createSession } from './server/session.js';
import { roomCode } from './server/names.js';
import fs from './shim/fs.js';
import { Bus } from './bus.js';
import { TableLink, newId, tableAddress } from './link.js';

const MAX_LINKS = 64;
const BUDGET = 40; // messages one line may send every five seconds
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
    if (!this.rooms.get(code)) throw new Error('This table could not be opened again.');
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

    setInterval(() => {
      this.knocks = 0;
      for (const l of this.links.values()) l.budget = BUDGET;
    }, 5_000);
    setInterval(() => this.rooms.sweep(), 60_000);
    addEventListener('pagehide', () => {
      this.rooms.save();
      for (const l of this.links.values()) l.close(); // so the others know at once
    });
    document.addEventListener('visibilitychange', () => document.hidden && this.rooms.save());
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
    if (typeof id !== 'string' || id.length > 64 || typeof from !== 'string' || !/^swipe-[0-9a-z-]{8,64}$/.test(from)) return;
    const link = this.links.get(id);
    if (t === 'x') return link ? link.sealed(msg) : this.bus.send(from, { t: 'gone', id });
    if (t === 'who') {
      if (++this.knocks > 200) return;
      const room = this.rooms.get(this.code);
      return this.bus.send(from, { t: 'here', id, players: room.players.size, locked: room.locked });
    }
    if (t !== 'hi' || typeof msg.pub !== 'string') return;
    if (link) return link.yo(); // asked again: the answer was lost, or came by another server too
    if (this.links.size >= MAX_LINKS || ++this.knocks > 200) return;
    const fresh = new TableLink(this.bus, msg);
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
