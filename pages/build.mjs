// Builds the version of Swipe that needs no server, for GitHub Pages:
//
//   node pages/build.mjs [folder]      (dist/ if none is given)
//
// It is the same client and the same rules and room code as the server
// version. This only copies files, points a few imports at stand-ins for
// Node's modules, and fills in index.html. Nothing is bundled or minified.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] ?? path.join(root, 'dist'));
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const write = (name, text) => {
  fs.mkdirSync(path.dirname(path.join(out, name)), { recursive: true });
  fs.writeFileSync(path.join(out, name), text);
};
/** Replaces text that has to be there: a build that silently missed it would ship the wrong words. */
const swap = (text, from, to) => {
  if (!(from instanceof RegExp ? from.test(text) : text.includes(from))) throw new Error(`Not found while building: ${from}`);
  return text.replace(from, () => to);
};

fs.rmSync(out, { recursive: true, force: true });

// The client, without the admin page.
fs.cpSync(path.join(root, 'public'), out, { recursive: true, filter: (f) => path.relative(path.join(root, 'public'), f).split(path.sep)[0] !== 'admin' });

// The server's rooms and rules, and what stands in for the rest of the server.
for (const name of ['game.js', 'rooms.js', 'names.js', 'session.js']) {
  const js = read('server', name)
    .replace(/from 'node:(crypto|fs|path)'/g, "from '../shim/$1.js'")
    .replaceAll("from '../public/js/", "from '../../");
  if (/from 'node:|process\.env/.test(js)) throw new Error(`server/${name} uses something of Node's that has no stand-in in pages/src/shim`);
  write(`js/p2p/server/${name}`, js);
}
fs.cpSync(path.join(root, 'pages/src'), path.join(out, 'js/p2p'), { recursive: true });
fs.rmSync(path.join(out, 'js/p2p/sw.js'));
fs.rmSync(path.join(out, 'js/p2p/backend.js'));
write('js/backend.js', read('pages/src/backend.js').replace(/from '\.\//g, "from './p2p/"));

// The page.
let html = read('public/index.html');
html = swap(html, '{{BASE}}', './');
html = swap(html, '{{CONFIG}}', JSON.stringify({ siteName: 'Swipe', needsPassword: false, pushKey: 'local' }));
html = html.replaceAll('{{SITE_NAME}}', 'Swipe');
html = swap(
  html,
  'For 2 to 24 players, no accounts. Share the room link and play from your phones.',
  'For 2 to 24 players, with no accounts and no server: the table runs in the browser of whoever creates it, and moves to another player’s if that one goes. Share the link and play from your phones, or add computer players and play alone.',
);
html = swap(
  html,
  /<p>Swipe can tell you when it’s your turn, or when someone sends a chat message[\s\S]*?<\/p>/,
  `<p>Swipe can tell you when it’s your turn, or when someone sends a chat message, while it is open in the background. Turn it on under <strong>Room settings</strong>. On an iPhone or iPad this only works once Swipe is on your Home Screen: tap Share, then <em>Add to Home Screen</em>, and open it from there.</p>
      <h3>Who runs the table</h3>
      <p>There is no server here. The browser that created the room deals the cards and keeps the score, and everyone else connects to it. Two other players’ browsers keep a copy as it goes, so if that page closes or its phone is locked, one of them carries the game on after a few seconds and everybody follows with their cards. The host stays the host: when they come back they pick up where they left off.</p>
      <p>Those browsers hold the whole deck, as any dealer does, so play with people you trust.</p>`,
);
write('index.html', html);

// Addresses like the server version's (/r/<code>) still lead to the room.
write(
  '404.html',
  `<!doctype html><meta charset="utf-8"><title>Swipe</title><script>
  var m = /^(.*?\\/)r\\/([^/]+)\\/?$/.exec(location.pathname);
  location.replace(m ? m[1] + '?room=' + m[2] : /^\\/[^/]+\\/./.test(location.pathname) ? location.pathname.replace(/^(\\/[^/]+\\/).*/, '$1') : '/');
</script>`,
);
write('.nojekyll', '');

// The service worker keeps every file, under a name that changes when any of them does.
const files = fs
  .readdirSync(out, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => path.relative(out, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join('/'))
  .filter((f) => !['sw.js', '404.html', '.nojekyll'].includes(f) && !f.endsWith('.txt'))
  .sort();
const hash = createHash('sha256');
for (const f of files) hash.update(f).update(fs.readFileSync(path.join(out, f)));
const sw = read('pages/src/sw.js')
  .replace('{{BUILD}}', hash.digest('hex').slice(0, 12))
  .replace('{{FILES}}', JSON.stringify(files.map((f) => (f === 'index.html' ? './' : f))));
write('sw.js', sw);

console.log(`Built ${files.length + 3} files in ${out}`);
