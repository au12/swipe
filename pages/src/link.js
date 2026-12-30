// A line between two browsers that behaves like a WebSocket: readyState,
// send(text), close(), onopen, onmessage, onclose.
//
// The guest says "hi" to the table's address; both ends trade public keys, and
// from then on everything they pass through the message servers is encrypted
// with a key only they have. Over that they set up a direct WebRTC connection.
// Where a network won't allow one, the game goes on through the message
// servers instead, still encrypted.

import { createHash, randomBytes } from './shim/crypto.js';

const ICE = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
];
const HI_EVERY = 1_200;
const HI_FOR = 9_000; // no answer from the table in this long: it isn't open
const DIRECT_FOR = 7_000; // how long a direct connection gets before the game goes the long way round
const GAP_FOR = 6_000; // a message lost on the way holds up the rest this long, then the line is redialed
const HEARTBEAT = 5_000;
const HOST_SILENT = 20_000;
const GUEST_SILENT = 90_000; // a browser slows a hidden page's timers to one a minute
const PIECE = 15_000;

/** Where a table is reached. Made from its code, so the code is all a friend needs. */
export const tableAddress = (code) => `swipe-${createHash('sha256').update(`swipe/1/${code}`).digest('hex').slice(0, 32)}`;
export const newId = () => randomBytes(12).toString('hex');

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
    this.via = null; // 'direct' or 'relay', once open
    this.key = null;
    this.outSeq = 0;
    this.inSeq = 0;
    this.waiting = new Map(); // arrived ahead of their turn
    this.chain = Promise.resolve();
    this.pieces = '';
    this.heard = Date.now();
    this.ice = []; // candidates that came before the description they belong to
  }

  // ── through the message servers ──

  /** Encrypts and posts one item. Numbered here, so order survives whatever the encryption takes. */
  post(item) {
    const s = this.outSeq++;
    this.chain = this.chain
      .then(async () => {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.aad(this.guest, s) }, this.key, new TextEncoder().encode(JSON.stringify(item))));
        this.bus.send(this.to, { t: 'x', id: this.id, from: this.bus.address, s, e: b64(iv) + b64(sealed) }, { bulk: item.k === 'm' || item.k === 'hb' });
      })
      .catch(() => this.close());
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
    clearTimeout(this.gap);
    if (this.waiting.size && this.readyState < 2) this.gap = setTimeout(() => this.close(), GAP_FOR);
  }

  // ── the direct connection ──

  peer() {
    const pc = new RTCPeerConnection({ iceServers: ICE, iceTransportPolicy: route() === 'turn' ? 'relay' : 'all' });
    this.pc = pc;
    pc.onicecandidate = (e) => e.candidate && this.readyState < 2 && this.post({ k: 'ice', c: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && this.via === 'direct') this.close();
    };
    return pc;
  }

  channel(dc) {
    this.dc = dc;
    dc.onmessage = (e) => {
      this.heard = Date.now();
      try {
        this.take(JSON.parse(e.data), 'direct');
      } catch (err) {
        console.warn(err);
      }
    };
    dc.onclose = () => this.via === 'direct' && this.close();
  }

  async candidate(c) {
    if (!this.pc) return;
    if (!this.pc.remoteDescription) return this.ice.push(c);
    await this.pc.addIceCandidate(c).catch(() => {});
  }

  async described(d) {
    await this.pc.setRemoteDescription(d);
    for (const c of this.ice.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
  }

  // ── the game's traffic ──

  put(item) {
    if (this.via === 'direct') {
      if (this.dc.readyState === 'open') this.dc.send(JSON.stringify(item));
    } else this.post(item);
  }

  send(text) {
    if (this.readyState !== 1) return;
    for (let i = 0; i < text.length || i === 0; i += PIECE) this.put({ k: 'm', d: text.slice(i, i + PIECE), more: i + PIECE < text.length ? 1 : 0 });
  }

  take(item, via) {
    if (this.readyState > 1) return;
    if (item.k === 'm') {
      this.arrived?.(via);
      if (this.readyState !== 1 || typeof item.d !== 'string') return;
      this.pieces += item.d;
      if (this.pieces.length > 1_000_000) return this.close();
      if (item.more) return;
      const text = this.pieces;
      this.pieces = '';
      this.onmessage?.({ data: text });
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
    for (const t of ['gap', 'patience', 'calling']) clearTimeout(this[t]);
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
    this.to = tableAddress(code);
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
    if (msg.t !== 'yo' || this.answered) return;
    this.answered = true;
    clearInterval(this.calling);
    clearTimeout(this.patience);
    try {
      this.key = await sharedKey(this.keys, msg.pub);
    } catch {
      return this.close();
    }
    const relayOnly = route() === 'relay' || typeof RTCPeerConnection !== 'function';
    this.patience = setTimeout(() => this.open('relay'), relayOnly ? 0 : DIRECT_FOR);
    if (relayOnly) return;
    try {
      const pc = this.peer();
      const dc = pc.createDataChannel('swipe');
      this.channel(dc);
      dc.onopen = () => this.open('direct');
      await pc.setLocalDescription(await pc.createOffer());
      this.post({ k: 'offer', d: { type: 'offer', sdp: pc.localDescription.sdp } });
    } catch {} // the wait above decides
  }

  async setup(item) {
    if (item.k === 'answer') await this.described(item.d);
    else if (item.k === 'ice') await this.candidate(item.c);
  }

  open(via) {
    if (this.readyState !== 0) return;
    clearTimeout(this.patience);
    this.via = via;
    this.readyState = 1;
    if (via === 'relay') this.pc?.close();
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

/** The table's end of one guest's line. It takes whichever way the guest's first message comes. */
export class TableLink extends Link {
  constructor(bus, msg) {
    super(msg.id);
    this.guest = false;
    this.bus = bus;
    this.to = msg.from;
  }

  async greet(theirs) {
    const keys = await newKeys();
    this.key = await sharedKey(keys, theirs);
    this.pub = await publicHalf(keys);
    this.pulse = setInterval(() => Date.now() - this.heard > GUEST_SILENT && this.close(), 10_000);
  }

  yo() {
    if (this.pub) this.bus.send(this.to, { t: 'yo', id: this.id, pub: this.pub });
  }

  async setup(item) {
    if (item.k === 'offer' && !this.pc && typeof RTCPeerConnection === 'function') {
      const pc = this.peer();
      pc.ondatachannel = (e) => this.channel(e.channel);
      await this.described(item.d);
      await pc.setLocalDescription(await pc.createAnswer());
      this.post({ k: 'answer', d: { type: 'answer', sdp: pc.localDescription.sdp } });
    } else if (item.k === 'ice') await this.candidate(item.c);
  }

  arrived(via) {
    if (this.readyState !== 0) return;
    this.via = via;
    this.readyState = 1;
    if (via === 'relay') this.pc?.close();
    this.onopen?.();
  }

  /** Answered from here rather than on a timer: a hidden page's timers are slowed, its messages are not. */
  beat() {
    if (this.readyState === 1) this.put({ k: 'hb' });
  }
}
