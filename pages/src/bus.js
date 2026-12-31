// How two browsers find each other. A browser can't be called up directly:
// both ends first meet at a public message server and swap the details of a
// direct connection there. Several are used at once, so no single one being
// down matters:
//
//   the PeerJS cloud server   made for exactly this; on port 443, so it gets
//                             through strict networks
//   public MQTT brokers       general message servers, reached over WebSockets
//
// A Bus has an address. send(to, obj) reaches whoever holds the address `to`,
// possibly more than once (once per message server) or not at all: link.js
// copes with both. What is sent is encrypted there too.

const DEFAULTS = {
  peerjs: ['wss://0.peerjs.com/peerjs'],
  mqtt: ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'],
};

/** The message servers in use. `sw.brokers` in storage replaces them (tests, or a server of your own). */
export function brokers() {
  try {
    const own = JSON.parse(localStorage.getItem('sw.brokers') ?? 'null');
    if (own) return { peerjs: own.peerjs ?? [], mqtt: own.mqtt ?? [] };
  } catch {}
  return DEFAULTS;
}

/** A socket that comes back by itself. */
class Line {
  constructor(bus, url, kind) {
    this.bus = bus;
    this.url = url;
    this.kind = kind;
    this.up = false;
    this.tries = 0;
    this.dial();
  }

  dial() {
    if (this.bus.closed) return;
    clearTimeout(this.retry);
    let ws;
    try {
      ws = this.make();
    } catch {
      return this.again();
    }
    this.ws = ws;
    const patience = setTimeout(() => !this.up && ws.close(), 10_000);
    ws.onopen = () => this.opened();
    ws.onmessage = (e) => {
      try {
        this.got(e.data);
      } catch {}
    };
    ws.onclose = () => {
      clearTimeout(patience);
      clearInterval(this.beat);
      if (this.ws !== ws) return;
      this.set(false);
      this.again();
    };
  }

  again() {
    if (this.bus.closed) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.dial(), Math.min(20_000, 700 * 2 ** this.tries++) * (0.8 + Math.random() * 0.4));
  }

  set(up) {
    if (up) this.tries = 0;
    const was = this.up;
    this.up = up;
    if (up && !was) this.bus.onUp?.();
  }

  close() {
    clearTimeout(this.retry);
    clearInterval(this.beat);
    this.up = false;
    try {
      this.ws?.close();
    } catch {}
  }
}

/** The PeerJS server's protocol: JSON messages with a type, a destination and a payload it doesn't look at. */
class PeerLine extends Line {
  make() {
    const q = new URLSearchParams({ key: 'peerjs', id: this.bus.address, token: this.bus.secret, version: '1.5.4' });
    return new WebSocket(`${this.url}?${q}`);
  }

  opened() {
    this.beat = setInterval(() => this.ws.readyState === 1 && this.ws.send('{"type":"HEARTBEAT"}'), 5000);
  }

  got(data) {
    const m = JSON.parse(data);
    if (m.type === 'OPEN') this.set(true);
    else if (m.type === 'ID-TAKEN') this.ws.close(); // our own last visit, not cleared away yet
    else if (m.type === 'CANDIDATE' && m.payload) this.bus.arrived(m.payload.swipe);
  }

  send(to, text) {
    this.ws.send(JSON.stringify({ type: 'CANDIDATE', dst: to, payload: { swipe: text } }));
  }
}

const utf8 = (s) => new TextEncoder().encode(s);
const TOPIC = 'swipe-p2p/1/';

/** Just enough MQTT 3.1.1: connect, subscribe to one topic, publish without receipts. */
class MqttLine extends Line {
  make() {
    const ws = new WebSocket(this.url, 'mqtt');
    ws.binaryType = 'arraybuffer';
    this.rest = new Uint8Array(0);
    return ws;
  }

  packet(head, ...parts) {
    const size = parts.reduce((n, p) => n + p.length, 0);
    const out = [head];
    let left = size;
    do {
      const byte = left % 128;
      left = Math.floor(left / 128);
      out.push(left ? byte | 128 : byte);
    } while (left);
    const all = new Uint8Array(out.length + size);
    all.set(out);
    let at = out.length;
    for (const p of parts) {
      all.set(p, at);
      at += p.length;
    }
    if (this.ws.readyState === 1) this.ws.send(all);
  }

  static text(s) {
    const b = utf8(s);
    return Uint8Array.of(b.length >> 8, b.length & 255, ...b);
  }

  opened() {
    const id = `sw${[...crypto.getRandomValues(new Uint8Array(10))].map((b) => (b % 36).toString(36)).join('')}`;
    this.packet(0x10, MqttLine.text('MQTT'), Uint8Array.of(4, 2, 0, 60), MqttLine.text(id)); // clean session, 60 s keep-alive
    this.beat = setInterval(() => this.packet(0xc0), 25_000);
  }

  got(data) {
    const more = new Uint8Array(data);
    const buf = new Uint8Array(this.rest.length + more.length);
    buf.set(this.rest);
    buf.set(more, this.rest.length);
    let at = 0;
    for (;;) {
      let size = 0;
      let i = at + 1;
      let shift = 1;
      let whole = false;
      for (; i < buf.length && i < at + 5; i++) {
        size += (buf[i] & 127) * shift;
        shift *= 128;
        if (!(buf[i] & 128)) {
          whole = true;
          i++;
          break;
        }
      }
      if (!whole || i + size > buf.length) break;
      this.handle(buf[at], buf.subarray(i, i + size));
      at = i + size;
    }
    this.rest = buf.slice(at);
  }

  handle(head, body) {
    const type = head >> 4;
    if (type === 2) {
      if (body[1] !== 0) return this.ws.close();
      this.packet(0x82, Uint8Array.of(0, 1), MqttLine.text(TOPIC + this.bus.address), Uint8Array.of(0));
    } else if (type === 9) {
      if (body[2] === 0x80) return this.ws.close();
      this.set(true);
    } else if (type === 3) {
      const topic = (body[0] << 8) | body[1];
      const skip = 2 + topic + (head & 6 ? 2 : 0);
      this.bus.arrived(new TextDecoder().decode(body.subarray(skip)));
    }
  }

  send(to, text) {
    this.packet(0x30, MqttLine.text(TOPIC + to), utf8(text));
  }
}

export class Bus {
  constructor(address, { secret = address, onMessage }) {
    this.address = address;
    this.secret = secret;
    this.onMessage = onMessage;
    this.closed = false;
    this.lines = [];
    const use = brokers();
    for (const url of use.peerjs) this.lines.push(new PeerLine(this, url, 'peerjs'));
    for (const url of use.mqtt) this.lines.push(new MqttLine(this, url, 'mqtt'));
    // A phone waking up: don't sit out the wait.
    this.wake = () => {
      if (document.visibilityState !== 'visible') return;
      for (const line of this.lines) {
        if (line.up || line.ws?.readyState === 0) continue;
        line.tries = 0;
        line.dial();
      }
    };
    document.addEventListener('visibilitychange', this.wake);
    addEventListener('online', this.wake);
  }

  /** How many message servers are connected. */
  get up() {
    return this.lines.filter((l) => l.up).length;
  }

  arrived(text) {
    if (this.closed || typeof text !== 'string' || text.length > 200_000) return;
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      return;
    }
    if (obj && typeof obj === 'object') this.onMessage(obj);
  }

  /** `bulk` is game traffic: it stays off the PeerJS server, which is only for introductions, if there is another way. */
  send(to, obj, { bulk = false } = {}) {
    const text = JSON.stringify(obj);
    let lines = this.lines.filter((l) => l.up);
    if (bulk && lines.some((l) => l.kind === 'mqtt')) lines = lines.filter((l) => l.kind === 'mqtt');
    for (const line of lines) {
      try {
        line.send(to, text);
      } catch {}
    }
    return lines.length > 0;
  }

  close() {
    this.closed = true;
    document.removeEventListener('visibilitychange', this.wake);
    removeEventListener('online', this.wake);
    for (const line of this.lines) line.close();
  }
}
