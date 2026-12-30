// A stand-in for the public message servers, for tests: the PeerJS server's
// protocol at /peerjs and just enough of an MQTT broker at /mqtt.

import http from 'node:http';
import { WebSocketServer } from 'ws';

export async function startBroker(port = 0) {
  const server = http.createServer((_, res) => res.end('ok'));
  const peers = new Map();
  const mqtt = new Set();
  const seen = []; // everything that passed through, as text
  const peerWss = new WebSocketServer({ noServer: true });
  const mqttWss = new WebSocketServer({ noServer: true, handleProtocols: () => 'mqtt' });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const wss = url.pathname === '/peerjs' ? peerWss : mqttWss;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, url));
  });

  peerWss.on('connection', (ws, url) => {
    const id = url.searchParams.get('id');
    const token = url.searchParams.get('token');
    const old = peers.get(id);
    if (old && old.token !== token) {
      ws.send('{"type":"ID-TAKEN","payload":{"msg":"ID is taken"}}');
      return ws.close();
    }
    peers.set(id, { ws, token });
    ws.send('{"type":"OPEN"}');
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'HEARTBEAT') return;
      seen.push(String(raw));
      peers.get(m.dst)?.ws.send(JSON.stringify({ ...m, src: id }));
    });
    ws.on('close', () => peers.get(id)?.ws === ws && peers.delete(id));
  });

  mqttWss.on('connection', (ws) => {
    const topics = new Set();
    const client = { ws, topics };
    mqtt.add(client);
    ws.on('close', () => mqtt.delete(client));
    ws.on('message', (raw) => {
      let i = 1;
      while (raw[i] & 128) i++;
      const body = raw.subarray(i + 1);
      const type = raw[0] >> 4;
      if (type === 1) ws.send(Buffer.from([0x20, 2, 0, 0]));
      else if (type === 8) {
        topics.add(body.subarray(4, 4 + body.readUInt16BE(2)).toString());
        ws.send(Buffer.from([0x90, 3, body[0], body[1], 0]));
      } else if (type === 12) ws.send(Buffer.from([0xd0, 0]));
      else if (type === 3) {
        const topic = body.subarray(2, 2 + body.readUInt16BE(0)).toString();
        seen.push(body.toString());
        // Split across two frames now and then, as real ones may.
        for (const c of mqtt) {
          if (!c.topics.has(topic)) continue;
          c.ws.send(raw.subarray(0, 5));
          c.ws.send(raw.subarray(5));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const at = `ws://127.0.0.1:${server.address().port}`;
  return { peerjs: `${at}/peerjs`, mqtt: `${at}/mqtt`, seen, peers, mqttClients: mqtt, close: () => (server.closeAllConnections(), server.close()) };
}
