// Where rooms live. Here: on the server this page came from. The GitHub Pages
// version has no server and swaps this file for pages/src/backend.js, which
// offers the same things with one player's browser running the table.

const api = (path) => new URL(path, document.baseURI).toString();

export const backend = {
  p2p: false,

  /** The address of a room, to go to or to send to a friend. */
  roomUrl: (code) => api(`r/${encodeURIComponent(code)}`),

  /** The room this page was opened on, or null. */
  currentRoom() {
    const base = new URL(document.baseURI).pathname;
    const rel = location.pathname.startsWith(base) ? location.pathname.slice(base.length) : location.pathname.replace(/^\//, '');
    const m = /^r\/([^/]+)\/?$/.exec(rel);
    return m ? decodeURIComponent(m[1]).toLowerCase() : null;
  },

  /** Makes a room. Resolves with its code, or rejects with a message for the player. */
  async create({ password = null } = {}) {
    const body = password === null ? {} : { password };
    const res = await fetch(api('api/rooms'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not create a room.');
    return data.code;
  },

  /** true: the room is there. false: it isn't. null: couldn't find out. */
  async exists(code) {
    const res = await fetch(api(`api/rooms/${encodeURIComponent(code)}`)).catch(() => null);
    if (!res) return null;
    return res.ok ? true : res.status === 404 ? false : null;
  },

  /** A connection to a room: a WebSocket, or something that behaves like one. */
  open() {
    const u = new URL('ws', document.baseURI);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return new WebSocket(u.toString());
  },

  /** The secret that marks this browser's seat in a room. */
  token: (own) => own,
};
