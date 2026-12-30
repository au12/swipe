// One connection to a room: what each message from a browser means. The
// server gives it a WebSocket; the GitHub Pages version (see pages/) gives it
// a line to another player's browser. No sockets are opened here, and nothing
// here needs Node, so both run this same file.

import { log } from './config.js';
import { normalizeCode, text } from './names.js';

/**
 * @param socket   anything with readyState (1 = open), send(text) and close(code, reason)
 * @param meta     { origin, ip, ua } of the browser at the other end
 * @param mayClaim () => boolean: false when seat codes are being tried too often
 * @param refuse   (msg, player, room) => an error string to turn an action down, or null
 */
export function createSession({ rooms, socket, meta = {}, mayClaim = () => true, refuse = () => null }) {
  let room = null;
  let player = null;
  const reply = (obj) => socket.readyState === 1 && socket.send(JSON.stringify(obj));

  function handle(msg) {
    if (msg.t === 'hello') {
      if (player) return;
      const found = rooms.get(normalizeCode(msg.room));
      if (!found) return reply({ t: 'fatal', code: 'no-room', m: 'That room does not exist (or it expired).' });
      const token = text(msg.token);
      if (token.length < 16 || token.length > 128) return reply({ t: 'fatal', code: 'bad-token', m: 'Bad session.' });
      const claim = text(msg.claim) && mayClaim() ? text(msg.claim) : null;
      const result = rooms.connect(found, { token, name: msg.name, claim, ...meta }, socket);
      if (msg.claim) reply({ t: 'claim', ok: Boolean(result.claimed) });
      if (result.error) return reply({ t: 'fatal', code: result.code, m: result.error });
      room = found;
      player = result.player;
      rooms.broadcast(room);
      return;
    }

    // The page was hidden or shown: decides whether a turn needs a notification.
    if (msg.t === 'vis' && player && room) {
      if (room.players.has(player.id)) rooms.setVisible(room, player, socket, msg.v);
      return;
    }
    // A code that moves this seat to another browser. Sent to this socket only.
    if (msg.t === 'seat' && player && room) {
      if (room.players.has(player.id) && player.sockets.has(socket)) reply({ t: 'seat', ...rooms.seatCode(room, player, { forLink: Boolean(msg.link) }) });
      return;
    }

    if (msg.t === 'ping') return reply({ t: 'pong', now: Date.now() });
    if (room?.gone) return; // the room was closed while this message was on its way

    if (msg.t === 'a' && player && room) {
      if (!room.players.has(player.id)) return; // kicked
      let err;
      try {
        err = refuse(msg, player, room) ?? rooms.act(room, player, msg);
      } catch (e) {
        log.warn(`Action "${msg.a}" failed in ${room.code}: ${e.stack ?? e}`);
        err = 'Something went wrong on the server.';
      }
      // Clients may number their requests ("n") to get a definite answer.
      if (err) reply({ t: 'err', m: err, n: msg.n });
      else if (msg.n != null) reply({ t: 'ack', n: msg.n });
    }
  }

  return {
    get player() {
      return player;
    },
    /** One message, as the text that arrived. Never throws. */
    receive(raw) {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      try {
        handle(msg);
      } catch (err) {
        log.warn(`Message "${text(msg.t)}" failed: ${err.stack ?? err}`);
      }
    },
    /** The connection is gone. */
    end() {
      if (room && player && room.players.has(player.id)) rooms.disconnect(room, player, socket);
    },
  };
}
