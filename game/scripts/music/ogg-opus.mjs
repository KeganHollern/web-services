// Rewrites an Opus file so that it loops cleanly.
//
// A codec needs a few hundredths of a second to settle, so the very first and last samples of a
// normal file are slightly wrong, and played in a loop that can be a faint tick. Here the sound is
// encoded with some of its own end in front and some of its beginning behind. The file header then
// tells every player to skip the extra part ("pre-skip", part of the Opus standard, RFC 7845).
import { Buffer } from 'node:buffer';

const FRAME = 960; // 20 ms at 48 kHz, which is what the encoder writes
export const LEAD = 4 * FRAME;
export const TAIL = 2 * FRAME;

const CRC = new Uint32Array(256).map((_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

function readPackets(bytes) {
  const packets = [];
  let part = [];
  for (let at = 0; at < bytes.length; ) {
    if (bytes.toString('latin1', at, at + 4) !== 'OggS') throw new Error('Not an Ogg page');
    const count = bytes[at + 26];
    let body = at + 27 + count;
    for (let i = 0; i < count; i++) {
      const size = bytes[at + 27 + i];
      part.push(bytes.subarray(body, body + size));
      body += size;
      if (size < 255) {
        packets.push(Buffer.concat(part));
        part = [];
      }
    }
    at = body;
  }
  return packets;
}

function page(packets, { granule, sequence, flags }) {
  const lacing = packets.flatMap((p) => [
    ...Array(Math.floor(p.length / 255)).fill(255),
    p.length % 255,
  ]);
  if (lacing.length > 255) throw new Error('Too much for one page');
  const head = Buffer.alloc(27 + lacing.length);
  head.write('OggS', 0, 'latin1');
  head[5] = flags; // 2 marks the first page, 4 the last
  head.writeBigInt64LE(BigInt(granule), 6);
  head.writeUInt32LE(1, 14);
  head.writeUInt32LE(sequence, 18);
  head[26] = lacing.length;
  head.set(lacing, 27);
  const whole = Buffer.concat([head, ...packets]);
  let crc = 0;
  for (const b of whole) crc = ((crc << 8) ^ CRC[(crc >>> 24) ^ b]) >>> 0;
  whole.writeUInt32LE(crc, 22);
  return whole;
}

const text = (s) => {
  const bytes = Buffer.from(s, 'utf8');
  const size = Buffer.alloc(4);
  size.writeUInt32LE(bytes.length);
  return Buffer.concat([size, bytes]);
};

/** `bytes` holds LEAD + length + TAIL samples. The result plays exactly `length`. */
export function seamless(bytes, length, tags) {
  const [head, , ...sound] = readPackets(bytes);
  const skip = head.readUInt16LE(10) + LEAD;
  const first = Buffer.from(head);
  first.writeUInt16LE(skip, 10);
  const list = Object.entries(tags).map(([k, v]) => text(`${k.toUpperCase()}=${v}`));
  const count = Buffer.alloc(4);
  count.writeUInt32LE(list.length);
  const comments = Buffer.concat([Buffer.from('OpusTags'), text('libopus'), count, ...list]);

  const keep = Math.ceil((skip + length) / FRAME);
  if (keep > sound.length) throw new Error('The encoded sound is too short');
  const pages = [
    page([first], { granule: 0, sequence: 0, flags: 2 }),
    page([comments], { granule: 0, sequence: 1, flags: 0 }),
  ];
  for (let i = 0; i < keep; i += 50) {
    const end = Math.min(keep, i + 50);
    const last = end === keep;
    pages.push(
      page(sound.slice(i, end), {
        granule: last ? skip + length : end * FRAME,
        sequence: pages.length,
        flags: last ? 4 : 0,
      }),
    );
  }
  return Buffer.concat(pages);
}
