// The server's settings, for a table that runs in a browser. The names are
// the ones in server/config.js.
export const config = {
  dataDir: '',
  persist: true,
  roomTtlHours: 24 * 30, // a table nobody has opened for a month is forgotten
  maxRooms: 1,
  maxPlayers: 32,
  dealMs: 8400,
  botDelayMs: 1000,
  push: true,
  pushRemindMs: 20000,
};

export const log = {
  info() {},
  debug() {},
  warn: (...a) => console.warn('[table]', ...a),
};
