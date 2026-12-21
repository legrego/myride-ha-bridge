/**
 * A minimal MQTT 3.1.1 broker for startup.test.js: accepts any connection, acks
 * subscriptions and pings, and records every PUBLISH it receives so a test can
 * check what the bridge told Home Assistant. It forwards nothing. The bridge
 * publishes at QoS 0; QoS 1 is acked in case that changes.
 */

"use strict";

const net = require("node:net");

/** Split complete MQTT packets off the front of `buf`; returns [packets, rest]. */
function readPackets(buf) {
  const packets = [];
  for (;;) {
    if (buf.length < 2) break;
    // Remaining length: 1–4 bytes of 7 bits, low first.
    let length = 0;
    let multiplier = 1;
    let i = 1;
    let byte;
    do {
      if (i >= buf.length) return [packets, buf];
      byte = buf[i++];
      length += (byte & 0x7f) * multiplier;
      multiplier *= 128;
    } while (byte & 0x80);
    if (buf.length < i + length) break;
    packets.push({ type: buf[0] >> 4, flags: buf[0] & 0x0f, body: buf.subarray(i, i + length) });
    buf = buf.subarray(i + length);
  }
  return [packets, buf];
}

/**
 * Start the broker on a free local port.
 * @returns {Promise<{ port: number, published: {topic: string, payload: string, retain: boolean}[],
 *   close: () => Promise<void> }>}
 */
function startFakeBroker() {
  const published = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      let packets;
      [packets, pending] = readPackets(Buffer.concat([pending, chunk]));
      for (const { type, flags, body } of packets) {
        if (type === 1) {
          socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00])); // CONNECT → CONNACK, accepted
        } else if (type === 3) {
          const topicLength = body.readUInt16BE(0);
          const topic = body.subarray(2, 2 + topicLength).toString();
          const qos = (flags >> 1) & 0x03;
          const idAt = 2 + topicLength;
          published.push({
            topic,
            payload: body.subarray(idAt + (qos ? 2 : 0)).toString(),
            retain: Boolean(flags & 0x01),
          });
          if (qos === 1) socket.write(Buffer.from([0x40, 0x02, body[idAt], body[idAt + 1]])); // PUBACK
        } else if (type === 8) {
          // SUBSCRIBE → SUBACK granting QoS 0 to each topic filter.
          let filters = 0;
          for (let at = 2; at < body.length; at += 2 + body.readUInt16BE(at) + 1) filters++;
          socket.write(Buffer.from([0x90, 2 + filters, body[0], body[1], ...Array(filters).fill(0)]));
        } else if (type === 12) {
          socket.write(Buffer.from([0xd0, 0x00])); // PINGREQ → PINGRESP
        }
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        published,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

module.exports = { startFakeBroker };
