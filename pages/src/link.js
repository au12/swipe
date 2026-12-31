// A line between two browsers that behaves like a WebSocket: readyState,
// send(text), close(), onopen, onmessage, onclose.
//
// The guest says "hi" to the table's address; both ends trade public keys, and
// from then on everything they pass through the message servers is encrypted
// with a key only they have. The line opens over the message servers at once,
// so the game starts without waiting, and a direct WebRTC connection is set up
// behind it. When that is ready the game moves onto it; if it drops, the game
// carries on over the message servers and a new one is tried, so a phone that
// changes networks or hiccups doesn't lose the table.
//
// Messages through the message servers are numbered. One that goes missing is
// asked for again, so a second or two offline costs nothing.

import { createHash, randomBytes } from './shim/crypto.js';

const ICE = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
];
const HI_EVERY = 1_200;
const HI_FOR = 9_000; // no answer from the table in this long: it isn't open
const DIRECT_TRY = 10_000; // a direct connection not up in this long is given up, for now
const DIRECT_AGAIN = [4_000, 20_000, 60_000]; // after a direct connection fails or drops, the next tries
const NACK_AFTER = 700; // a gap in the numbering this old: ask for what is missing
const GAP_FOR = 8_000; // and if it never comes, the line is redialed
const KEEP = 300; // messages kept for sending again
const HEARTBEAT = 5_000;
const HOST_SILENT = 12_000;
const GUEST_SILENT = 90_000; // a browser slows a hidden page's timers to one a minute
const PIECE = 15_000;

/** Where a table is reached. Made from its code, so the code is all a friend needs. */
export const tableAddress = (code) => `swipe-${createHash('sha256').update(`swipe/1/${code}`).digest('hex').slice(0, 32)}`;
export const newId = () => randomBytes(12).toString('hex');

/**
 * The newest table this browser knows of for each room. When the table moves
 * to another player's browser it counts up, and an answer from an older one
 * (the first host's browser, back before it has noticed) is not taken.
 */
export const epochs = new Map();
export const noteEpoch = (code, epoch) => Number.isInteger(epoch) && epoch > (epochs.get(code) ?? -1) && epochs.set(code, epoch);

/** For tests, sw.route in storage: 'relay' keeps the game to the message servers, 'turn' to a TURN server. */
const route = () => {
  try {
    return localStorage.getItem('sw.route');
  } catch {
    return null;
  }
};

const b64 = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const EC = { name: 'ECDH', namedCurve: 'P-256' };
export const newKeys = () => crypto.subtle.generateKey(EC, false, ['deriveBits']);
export const publicHalf = async (keys) => b64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
async function sharedKey(keys, theirs) {
  const pub = await crypto.subtle.importKey('raw', unb64(theirs), EC, false, []);
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, keys.privateKey, 256);
  return crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', bits), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** What the two ends have in common. */
class Link {
  constructor(id) {
    this.id = id;
    this.readyState = 0;
    this.key = null;
    this.outSeq = 0;
    this.inSeq = 0;
    this.waiting = new Map(); // arrived ahead of their turn
    this.kept = new Map(); // what was posted, by number, in case it has to go again
    this.chain = Promise.resolve();
    this.pieces = { direct: '', relay: '' };
    this.heard = Date.now();
    this.ice = []; // candidates that came before the description they belong to
    // The direct connection. Each attempt has a number (gen). The far end moves
    // onto it once a marker for that attempt has come through the message
    // servers behind everything sent before it, so nothing overtakes.
    this.gen = 0;
    this.pc = null;
    this.out = null; // the channel this end sends on, once it has moved
    this.ready = 0; // the newest attempt the far end has moved onto
    this.early = []; // [gen, item] that came direct before their marker
  }

  /** How the game is travelling: 'direct' or 'relay', once open. */
  get via() {
    if (this.readyState !== 1) return null;
    return this.out?.readyState === 'open' ? 'direct' : 'relay';
  }

  // ── through the message servers ──

  /** Encrypts and posts one item. Numbered here, so order survives whatever the encryption takes. */
  post(item) {
    const s = this.outSeq++;
    this.chain = this.chain
      .then(async () => {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.aad(this.guest, s) }, this.key, new TextEncoder().encode(JSON.stringify(item))));
        const msg = { t: 'x', id: this.id, from: this.bus.address, s, e: b64(iv) + b64(sealed) };
        this.kept.set(s, msg);
        this.kept.delete(s - KEEP);
        this.bus.send(this.to, msg, { bulk: item.k === 'm' || item.k === 'hb' });
      })
      .catch(() => this.close());
  }

  /** The far end is missing messages from number `s` on: they go again, as they were. */
  resend(s) {
    if (!Number.isInteger(s) || this.readyState > 1) return;
    for (let i = Math.max(s, this.outSeq - KEEP), n = 0; i < this.outSeq && n < 120; i++, n++) {
      const msg = this.kept.get(i);
      if (msg) this.bus.send(this.to, msg, { bulk: true });
    }
  }

  /** Ties a sealed message to its sender and its place in the order, so one can't be replayed as another. */
  aad(fromGuest, s) {
    return new TextEncoder().encode(`${fromGuest ? 'g' : 'h'}${this.id}:${s}`);
  }

  /** A sealed message arrived; several message servers may each bring a copy. */
  async sealed(msg) {
    if (!this.key || this.readyState > 1 || !Number.isInteger(msg.s) || msg.s < this.inSeq || this.waiting.has(msg.s) || typeof msg.e !== 'string') return;
    if (msg.s > this.inSeq + 500) return;
    let item;
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(msg.e.slice(0, 16)), additionalData: this.aad(!this.guest, msg.s) }, this.key, unb64(msg.e.slice(16)));
      item = JSON.parse(new TextDecoder().decode(plain));
    } catch {
      return;
    }
    if (msg.s < this.inSeq || this.waiting.has(msg.s)) return;
    this.heard = Date.now();
    this.waiting.set(msg.s, item);
    while (this.waiting.has(this.inSeq)) {
      const next = this.waiting.get(this.inSeq);
      this.waiting.delete(this.inSeq++);
      this.take(next, 'relay');
    }
    this.watchGap();
  }

  /** Something is missing: ask for it again, and give up on the line if it never comes. */
  watchGap() {
    if (!this.waiting.size) {
      clearTimeout(this.gap);
      clearTimeout(this.nacking);
      this.gap = this.nacking = null;
      return;
    }
    if (this.readyState > 1) return;
    this.gap ??= setTimeout(() => this.close(), GAP_FOR);
    if (!this.nacking) {
      const ask = () => {
        if (!this.waiting.size || this.readyState > 1) return (this.nacking = null);
        this.bus.send(this.to, { t: 'nack', id: this.id, from: this.bus.address, s: this.inSeq }, { bulk: true });
        this.nacking = setTimeout(ask, 1_500);
      };
      this.nacking = setTimeout(ask, NACK_AFTER);
    }
  }

  // ── the direct connection ──

  peer(gen) {
    const pc = new RTCPeerConnection({ iceServers: ICE, iceTransportPolicy: route() === 'turn' ? 'relay' : 'all' });
    this.pc = pc;
    pc.onicecandidate = (e) => e.candidate && this.readyState === 1 && this.gen === gen && this.post({ k: 'ice', g: gen, c: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => ['failed', 'closed'].includes(pc.connectionState) && this.lost(gen);
    return pc;
  }

  channel(dc, gen) {
    dc.onopen = () => {
      if (gen !== this.gen || this.readyState !== 1) return;
      this.post({ k: 'via', g: gen }); // everything sent until now went the other way; this marks the end of it
      this.out = dc;
      this.failures = 0;
      clearTimeout(this.trying);
    };
    dc.onmessage = (e) => {
      this.heard = Date.now();
      let item;
      try {
        item = JSON.parse(e.data);
      } catch {
        return;
      }
      if (this.ready < gen) this.early.push([gen, item]);
      else this.take(item, 'direct');
    };
    dc.onclose = () => this.lost(gen);
  }

  /** The direct connection didn't come up, or went: the message servers carry the game. */
  lost(gen) {
    if (gen !== this.gen || this.readyState > 1) return;
    this.gen++; // whatever is still on its way for the old one is ignored
    clearTimeout(this.trying);
    this.out = null;
    this.pieces.direct = '';
    this.early = [];
    try {
      this.pc?.close();
    } catch {}
    this.pc = null;
    this.again?.();
  }

  async candidate(gen, c) {
    if (!this.pc || gen !== this.gen) return;
    if (!this.pc.remoteDescription) return this.ice.push(c);
    await this.pc.addIceCandidate(c).catch(() => {});
  }

  async described(d) {
    await this.pc.setRemoteDescription(d);
    for (const c of this.ice.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
  }

  // ── the game's traffic ──

  put(item) {
    if (this.out?.readyState === 'open') {
      try {
        return this.out.send(JSON.stringify(item));
      } catch {}
    }
    this.post(item);
  }

  send(text) {
    if (this.readyState !== 1) return;
    for (let i = 0; i < text.length || i === 0; i += PIECE) this.put({ k: 'm', d: text.slice(i, i + PIECE), more: i + PIECE < text.length ? 1 : 0 });
  }

  take(item, via) {
    if (this.readyState > 1) return;
    if (item.k === 'm') {
      this.arrived?.();
      if (this.readyState !== 1 || typeof item.d !== 'string') return;
      this.pieces[via] += item.d;
      if (this.pieces[via].length > 1_000_000) return this.close();
      if (item.more) return;
      const text = this.pieces[via];
      this.pieces[via] = '';
      this.onmessage?.({ data: text });
    } else if (item.k === 'via' && Number.isInteger(item.g)) {
      // The far end has moved onto the direct connection: what it sent there can go through now.
      this.ready = Math.max(this.ready, item.g);
      const early = this.early.splice(0);
      for (const [gen, it] of early) if (gen === this.ready) this.take(it, 'direct');
    } else if (item.k === 'hb') this.beat?.();
    else if (item.k === 'bye') this.close({ tell: false });
    else this.setup(item).catch(() => {});
  }

  close({ tell = true } = {}) {
    if (this.readyState > 1) return;
    const was = this.readyState;
    if (tell && this.key) {
      try {
        if (was === 1) this.put({ k: 'bye' });
        else this.post({ k: 'bye' });
      } catch {}
    }
    this.readyState = 3;
    for (const t of ['gap', 'nacking', 'patience', 'trying', 'retry']) clearTimeout(this[t]);
    clearInterval(this.calling);
    clearInterval(this.pulse);
    this.ended?.();
    // Time for a last word ("you were removed") to get out before the line is cut.
    setTimeout(() => this.pc?.close(), 800);
    queueMicrotask(() => this.onclose?.());
  }
}

/** The guest's end. */
export class GuestLink extends Link {
  constructor(bus, code) {
    super(newId());
    this.guest = true;
    this.bus = bus;
    this.code = code;
    this.to = tableAddress(code);
    this.failures = 0;
    this.start().catch(() => this.close());
  }

  async start() {
    this.keys = await newKeys();
    const pub = await publicHalf(this.keys);
    const hi = () => this.bus.send(this.to, { t: 'hi', id: this.id, from: this.bus.address, pub });
    if (this.readyState > 1) return;
    hi();
    this.calling = setInterval(hi, HI_EVERY);
    this.patience = setTimeout(() => this.close(), HI_FOR);
  }

  /** Something from the table for this line. */
  async receive(msg) {
    if (msg.t === 'gone') return this.close({ tell: false });
    if (msg.t === 'x') return this.sealed(msg);
    if (msg.t === 'nack') return this.resend(msg.s);
    if (msg.t !== 'yo' || this.answered) return;
    // A table older than one this browser has already seen is out of date: keep asking.
    const epoch = Number.isInteger(msg.epoch) ? msg.epoch : 0;
    if (epoch < (epochs.get(this.code) ?? 0)) return;
    this.answered = true;
    noteEpoch(this.code, epoch);
    clearInterval(this.calling);
    clearTimeout(this.patience);
    try {
      this.key = await sharedKey(this.keys, msg.pub);
    } catch {
      return this.close();
    }
    this.open();
    this.direct();
  }

  /** Tries for a direct connection behind the one through the message servers. */
  direct() {
    if (this.readyState !== 1 || route() === 'relay' || typeof RTCPeerConnection !== 'function') return;
    const gen = ++this.gen;
    try {
      const pc = this.peer(gen);
      this.channel(pc.createDataChannel('swipe'), gen);
      this.trying = setTimeout(() => this.lost(gen), DIRECT_TRY);
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => gen === this.gen && this.post({ k: 'offer', g: gen, d: { type: 'offer', sdp: pc.localDescription.sdp } }))
        .catch(() => this.lost(gen));
    } catch {
      this.lost(gen);
    }
  }

  /** A little later, another go. After a few failures in a row it stops: the message servers are enough. */
  again() {
    if (this.readyState !== 1 || this.failures >= DIRECT_AGAIN.length) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.direct(), DIRECT_AGAIN[this.failures++]);
  }

  async setup(item) {
    if (item.k === 'answer' && item.g === this.gen && this.pc) await this.described(item.d);
    else if (item.k === 'ice') await this.candidate(item.g, item.c);
  }

  open() {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.heard = Date.now();
    this.pulse = setInterval(() => {
      if (Date.now() - this.heard > HOST_SILENT && Date.now() - this.pulsed < HEARTBEAT * 2) return this.close();
      this.pulsed = Date.now();
      this.put({ k: 'hb' });
    }, HEARTBEAT);
    this.pulsed = Date.now();
    this.onopen?.();
  }
}

/** The table's end of one guest's line. */
export class TableLink extends Link {
  constructor(bus, msg, epoch = 0) {
    super(msg.id);
    this.guest = false;
    this.bus = bus;
    this.to = msg.from;
    this.epoch = epoch;
  }

  async greet(theirs) {
    const keys = await newKeys();
    this.key = await sharedKey(keys, theirs);
    this.pub = await publicHalf(keys);
    this.pulse = setInterval(() => Date.now() - this.heard > GUEST_SILENT && this.close(), 10_000);
  }

  yo() {
    if (this.pub) this.bus.send(this.to, { t: 'yo', id: this.id, pub: this.pub, epoch: this.epoch });
  }

  async setup(item) {
    if (item.k === 'offer' && Number.isInteger(item.g) && item.g > this.gen && typeof RTCPeerConnection === 'function') {
      // A fresh attempt from the guest replaces any earlier one.
      try {
        this.pc?.close();
      } catch {}
      this.out = null;
      this.gen = item.g;
      this.ice = [];
      const gen = item.g;
      const pc = this.peer(gen);
      pc.ondatachannel = (e) => this.channel(e.channel, gen);
      await this.described(item.d);
      await pc.setLocalDescription(await pc.createAnswer());
      if (gen === this.gen) this.post({ k: 'answer', g: gen, d: { type: 'answer', sdp: pc.localDescription.sdp } });
    } else if (item.k === 'ice') await this.candidate(item.g, item.c);
  }

  /** The line is open as soon as the guest says anything, whichever way it came. */
  arrived() {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.onopen?.();
  }

  /** Answered from here rather than on a timer: a hidden page's timers are slowed, its messages are not. */
  beat() {
    if (this.readyState === 1) this.put({ k: 'hb' });
  }
}
