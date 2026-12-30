// No server, no Web Push. A player who turned notifications on is sent the
// message over the game's own connection (see host.js) and shows it themselves.
export const cleanSubscription = (raw) => (raw?.local === true ? { local: true } : null);
export const send = async () => 'sent';
