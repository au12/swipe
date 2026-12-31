// Who hosts while the host is away: nobody loses hosting for dropping out for a
// while, it passes on only between games and after five minutes, and it goes
// back to them when they return.

import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PERSIST = 'false';
process.env.LOG_LEVEL = 'silent';
process.env.DEAL_MS = '0';
const { Rooms } = await import('../server/rooms.js');

const MINUTE = 60_000;

function tab() {
  const sent = [];
  return { readyState: 1, sent, send: (raw) => sent.push(JSON.parse(raw)), close() {} };
}

function setup(names) {
  const rooms = new Rooms();
  rooms.sendPush = async () => 'sent';
  const room = rooms.create();
  const people = names.map((name, i) => {
    const socket = tab();
    const { player } = rooms.connect(room, { token: `token-for-${name}-0123456789`, name }, socket);
    player.joinedAt = Date.now() - (names.length - i) * 1000; // joined in the order given
    return { name, socket, player };
  });
  return { rooms, room, people };
}

const away = (rooms, room, who, minutes) => {
  rooms.disconnect(room, who.player, who.socket);
  who.player.seenAt = Date.now() - minutes * MINUTE;
};
const back = (rooms, room, who) => {
  who.socket = tab();
  rooms.connect(room, { token: `token-for-${who.name}-0123456789`, name: who.name }, who.socket);
};
const lastState = (who) => who.socket.sent.filter((m) => m.t === 'state').at(-1)?.s;

test('a host who drops out briefly is still the host', () => {
  const { rooms, room, people } = setup(['Ana', 'Bo', 'Cy']);
  const [ana] = people;
  away(rooms, room, ana, 2);
  rooms.sweep();
  assert.equal(room.hostId, ana.player.id);
  assert.equal(room.homeHostId, null);
});

test('during a game, an away host keeps hosting however long they are gone', () => {
  const { rooms, room, people } = setup(['Ana', 'Bo', 'Cy']);
  const [ana] = people;
  assert.equal(rooms.act(room, ana.player, { a: 'start' }), null);
  away(rooms, room, ana, 30);
  rooms.sweep();
  assert.equal(room.hostId, ana.player.id);
});

test('between games, hosting passes on after five minutes, and comes back when the host returns', () => {
  const { rooms, room, people } = setup(['Ana', 'Bo', 'Cy']);
  const [ana, bo, cy] = people;
  away(rooms, room, ana, 6);
  rooms.sweep();
  assert.equal(room.hostId, bo.player.id, 'whoever has been in the room longest');
  assert.equal(room.homeHostId, ana.player.id);
  assert.equal(lastState(cy).awayHost, ana.player.id, 'everyone can see whose it is');

  back(rooms, room, ana);
  assert.equal(room.hostId, ana.player.id);
  assert.equal(room.homeHostId, null);
});

test('a game ending is when an away host’s time is checked', () => {
  const { rooms, room, people } = setup(['Ana', 'Bo']);
  const [ana, bo] = people;
  assert.equal(rooms.act(room, ana.player, { a: 'start' }), null);
  away(rooms, room, ana, 10);
  rooms.sweep();
  assert.equal(room.hostId, ana.player.id, 'not mid-game');
  room.round.phase = 'over';
  room.round.reason = 'abandoned';
  rooms.afterChange(room);
  assert.equal(room.hostId, bo.player.id);
  assert.equal(room.homeHostId, ana.player.id);
});

test('hosting that was handed over on purpose stays handed over', () => {
  const { rooms, room, people } = setup(['Ana', 'Bo', 'Cy']);
  const [ana, bo, cy] = people;
  away(rooms, room, ana, 6);
  rooms.sweep();
  assert.equal(room.hostId, bo.player.id);
  assert.equal(rooms.act(room, bo.player, { a: 'giveHost', id: cy.player.id }), null);
  assert.equal(room.homeHostId, null);
  back(rooms, room, ana);
  assert.equal(room.hostId, cy.player.id);
});

test('the stand-in host leaving and coming back changes nothing for the real host', () => {
  const { rooms, room, people } = setup(['Ana', 'Bo', 'Cy']);
  const [ana, bo, cy] = people;
  away(rooms, room, ana, 6);
  rooms.sweep();
  away(rooms, room, bo, 7);
  rooms.sweep();
  assert.equal(room.hostId, cy.player.id);
  assert.equal(room.homeHostId, ana.player.id, 'still remembered as Ana’s');
  back(rooms, room, bo);
  assert.equal(room.hostId, cy.player.id);
  back(rooms, room, ana);
  assert.equal(room.hostId, ana.player.id);
});
