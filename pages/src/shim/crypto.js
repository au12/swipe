// The few things the game takes from node:crypto, for a browser.

export function randomInt(min, max) {
  if (max === undefined) [min, max] = [0, min];
  const range = max - min;
  if (!(range > 0)) throw new RangeError('randomInt needs a range');
  // Draw again when a number falls in the uneven tail, so every result is equally likely.
  const limit = Math.floor(2 ** 32 / range) * range;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf);
  while (buf[0] >= limit);
  return min + (buf[0] % range);
}

const encode = (bytes, as) => {
  if (as === 'hex') return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (as === 'base64url') return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  throw new Error(`No such encoding here: ${as}`);
};

export function randomBytes(n) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return { toString: (as) => encode(bytes, as) };
}

export function randomUUID() {
  const h = randomBytes(16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20)}`;
}

// SHA-256 written out, because the browser's own only answers through a promise.
const PRIMES = [];
for (let n = 2; PRIMES.length < 64; n++) if (PRIMES.every((p) => n % p)) PRIMES.push(n);
const frac = (x) => ((x - Math.floor(x)) * 2 ** 32) >>> 0;
const H0 = PRIMES.slice(0, 8).map((p) => frac(Math.sqrt(p)));
const K = PRIMES.map((p) => frac(Math.cbrt(p)));

function sha256(message) {
  const size = ((message.length + 8) >> 6) + 1;
  const words = new Uint32Array(size * 16);
  message.forEach((b, i) => (words[i >> 2] |= b << (24 - (i % 4) * 8)));
  words[message.length >> 2] |= 0x80 << (24 - (message.length % 4) * 8);
  words[size * 16 - 1] = message.length * 8;
  const h = [...H0];
  const w = new Uint32Array(64);
  const rot = (x, n) => (x >>> n) | (x << (32 - n));
  for (let at = 0; at < words.length; at += 16) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) w[i] = words[at + i];
      else {
        const s0 = rot(w[i - 15], 7) ^ rot(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rot(w[i - 2], 17) ^ rot(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
      }
    }
    let [a, b, c, d, e, f, g, k] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (k + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [k, g, f, e, d, c, b, a] = [g, f, e, (d + t1) | 0, c, b, a, (t1 + t2) | 0];
    }
    [a, b, c, d, e, f, g, k].forEach((v, i) => (h[i] = (h[i] + v) | 0));
  }
  return Uint8Array.from(h.flatMap((v) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]));
}

export function createHash(kind) {
  if (kind !== 'sha256') throw new Error(`No such hash here: ${kind}`);
  let all = '';
  const hash = {
    update: (s) => ((all += s), hash),
    digest: (as) => encode(sha256(new TextEncoder().encode(all)), as),
  };
  return hash;
}
