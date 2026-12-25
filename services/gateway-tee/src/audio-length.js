// How long a recording for dictation plays, counted from its own packets before it is sent on. No duration that the file states
// about itself is believed: in WebM and Ogg every Opus packet says by its first bytes how long it plays, in MP4 the AAC frames are
// counted. Only what the recorders of browsers write is read (one audio track, one stream, nothing beside it); whatever else a file
// holds, and any damage a decoder might read differently, is "not readable", and the caller refuses it. Pure, linear in the size.
//
//   audioLength(bytes, type) → { seconds, sure } or null
//     sure: false for AAC. One stored frame may hide several that a decoder plays after each other; that cannot be seen without
//     decoding, so the caller must not take the length of such a file as proven.

/** Elements, pages and packets, or boxes: two minutes in the shortest packets browsers write are 12,000. More would only be work for us. */
const PARTS_MAX = 40_000;
const counter = () => { let n = 0; return () => need(++n <= PARTS_MAX); };
const need = (ok) => { if (!ok) throw new Error('unreadable'); };

/** How long one Opus packet plays, in samples at 48 kHz (RFC 6716 section 3): its first byte, and the second where that has the count. */
function opusSamples(b, at, size) {
  need(size > 0);
  const toc = b[at];
  const config = toc >> 3;
  const frame = config < 12 ? [480, 960, 1920, 2880][config & 3] : config < 16 ? [480, 960][config & 1] : [120, 240, 480, 960][config & 3];
  const code = toc & 3;
  need(code !== 3 || size > 1);
  const samples = frame * (code === 0 ? 1 : code < 3 ? 2 : b[at + 1] & 63);
  need(samples > 0 && samples <= 5760); // 120 ms, the most the format allows
  return samples;
}
/** OpusHead (RFC 7845): one or two channels in one stream. With more, a packet's first byte would speak for a part of it only. */
const opusHead = (b, at, size) => size >= 19 && b.toString('latin1', at, at + 8) === 'OpusHead' && b[at + 8] < 16 && (b[at + 9] === 1 || b[at + 9] === 2) && b[at + 18] === 0;

// ---- WebM ---------------------------------------------------------------------------------------------------------
const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, CLUSTER: 0x1f43b675, TRACKS: 0x1654ae6b, TRACK: 0xae, INFO: 0x1549a966, SCALE: 0x2ad7b1, NUMBER: 0xd7, KIND: 0x83, CODEC: 0x86, PRIVATE: 0x63a2, ENCODINGS: 0x6d80, TIME: 0xe7, SIMPLE: 0xa3, GROUP: 0xa0, BLOCK: 0xa1, VOID: 0xec, CRC: 0xbf };
const BESIDE = new Set([0x114d9b74, 0x1c53bb6b, 0x1254c367, ID.VOID, ID.CRC]); // SeekHead, Cues, Tags: in a segment, without sound
const IN_CLUSTER = new Set([0xa7, 0xab, ID.VOID, ID.CRC]); // Position, PrevSize
const IN_GROUP = new Set([0x9b, 0xfb, 0x75a2, ID.VOID]); // BlockDuration, ReferenceBlock, DiscardPadding

function webm(b) {
  const part = counter();
  let p = 0;
  /** The element at p: { id, at, end }, end null for "size unknown"; p then stands at its content. It ends within `limit`. */
  const element = (limit) => {
    part();
    const number = (most, id) => {
      need(p < limit && b[p] !== 0);
      const n = Math.clz32(b[p]) - 23;
      need(n <= most && p + n <= limit);
      let v = id ? b[p] : b[p] & (0xff >> n);
      let ones = (b[p] & (0xff >> n)) === 0xff >> n;
      for (let i = 1; i < n; i++) { v = v * 256 + b[p + i]; ones &&= b[p + i] === 0xff; }
      p += n;
      return ones && !id ? null : v;
    };
    const id = number(4, true);
    const size = number(8, false);
    need(size === null || size <= limit - p);
    return { id, at: p, end: size === null ? null : p + size };
  };
  const uint = (e) => {
    need(e.end !== null && e.end > e.at && e.end - e.at <= 6);
    return b.readUIntBE(e.at, e.end - e.at);
  };
  /** Every child of an element with a known size, in order. */
  const children = (e, each) => {
    need(e.end !== null);
    p = e.at;
    while (p < e.end) {
      const c = element(e.end);
      need(c.end !== null);
      each(c);
      p = c.end;
    }
  };
  let track = null;
  let scale = 1_000_000;
  let clusterTime = 0;
  let samples = 0;
  let first = null;
  let last = 0;
  const block = (e) => {
    p = e.at;
    need(track !== null && e.end - e.at > 4 && b[p] === 0x80 + track); // the one track, its number in one byte
    need((b[p + 3] & 0x06) === 0); // no lacing: recorders write a packet a block
    const time = clusterTime + b.readInt16BE(p + 1);
    const n = opusSamples(b, p + 4, e.end - p - 4);
    samples += n;
    first ??= time;
    last = Math.max(last, ((time - first) * scale) / 1e9 + n / 48_000);
  };
  const head = element(b.length);
  need(head.id === ID.EBML && head.end !== null);
  p = head.end;
  const segment = element(b.length);
  need(segment.id === ID.SEGMENT && (segment.end === null || segment.end === b.length)); // nothing after it
  let cluster = null; // the open one
  while (p < b.length) {
    if (cluster && p === cluster.end) cluster = null;
    const e = element(cluster?.end ?? b.length);
    const inside = cluster && (IN_CLUSTER.has(e.id) || [ID.TIME, ID.SIMPLE, ID.GROUP].includes(e.id));
    if (e.id === ID.CLUSTER && (!cluster || cluster.end === null)) { // the next one ends one of unknown size
      cluster = e;
      clusterTime = 0;
      continue;
    }
    need(e.end !== null);
    if (inside) {
      if (e.id === ID.TIME) clusterTime = uint(e);
      else if (e.id === ID.SIMPLE) block(e);
      else if (e.id === ID.GROUP) children(e, (c) => { if (c.id === ID.BLOCK) block(c); else need(IN_GROUP.has(c.id)); });
    } else {
      need(!cluster || cluster.end === null);
      cluster = null;
      if (e.id === ID.INFO) children(e, (c) => { if (c.id === ID.SCALE) need((scale = uint(c)) > 0); });
      else if (e.id === ID.TRACKS) {
        children(e, (t) => {
          if (t.id === ID.VOID || t.id === ID.CRC) return;
          need(t.id === ID.TRACK && track === null);
          const said = {};
          children(t, (c) => {
            need(c.id !== ID.ENCODINGS); // packed or encrypted blocks
            if (c.id === ID.NUMBER) track = uint(c);
            else if (c.id === ID.KIND) said.kind = uint(c);
            else if (c.id === ID.CODEC) said.codec = b.toString('latin1', c.at, c.end);
            else if (c.id === ID.PRIVATE) said.head = opusHead(b, c.at, c.end - c.at);
          });
          need(track > 0 && track < 127 && said.kind === 2 && said.codec === 'A_OPUS' && said.head);
        });
      } else need(BESIDE.has(e.id));
    }
    p = e.end;
  }
  return { seconds: Math.max(samples / 48_000, last), sure: true };
}

// ---- Ogg ----------------------------------------------------------------------------------------------------------
const CRC = new Uint32Array(256).map((_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r;
});
/** A page with a wrong checksum is searched by a decoder for another one inside it: so it has to be right. */
function crcOk(b, at, end) {
  let r = 0;
  for (let i = at; i < end; i++) r = (r << 8) ^ CRC[(r >>> 24) ^ (i >= at + 22 && i < at + 26 ? 0 : b[i])];
  return r >>> 0 === b.readUInt32LE(at + 22);
}

function ogg(b) {
  const part = counter();
  let packets = 0;
  let samples = 0;
  let start = null; // of the packet that is open, and its size
  let size = 0;
  let split = false;
  let granule = 0;
  const packet = () => {
    part();
    if (packets === 0) need(opusHead(b, start, size));
    else if (packets === 1) need(size >= 8 && b.toString('latin1', start, start + 8) === 'OpusTags');
    else samples += opusSamples(b, start, size);
    packets++;
    start = null;
    size = 0;
  };
  for (let p = 0; p < b.length;) {
    part();
    need(p + 27 <= b.length && b.toString('latin1', p, p + 4) === 'OggS' && b[p + 4] === 0);
    const flags = b[p + 5];
    const table = p + 27;
    let at = table + b[p + 26];
    need(at <= b.length && (flags & 2) !== 0 === (p === 0) && b.readUInt32LE(p + 14) === b.readUInt32LE(14)); // one stream, begun once
    let end = at;
    for (let i = table; i < at; i++) end += b[i];
    need(end <= b.length && crcOk(b, p, end));
    need((flags & 1) !== 0 === split);
    const played = b.readBigInt64LE(p + 6);
    if (played >= 0n) granule = Math.max(granule, Number(played));
    for (let i = table, stop = at; i < stop; i++) {
      start ??= at; // its first part is on this page: 255 bytes of it, or all
      size += b[i];
      at += b[i];
      if (b[i] < 255) packet();
    }
    split = start !== null;
    p = end;
  }
  need(!split);
  return { seconds: Math.max(samples, granule) / 48_000, sure: true };
}

// ---- MP4 ----------------------------------------------------------------------------------------------------------
/** Boxes that have to do with how much is played. One of them where it is not read here (a decoder may look there): refused. */
const TELLING = ['moov', 'moof', 'trak', 'traf', 'trun', 'mdia', 'minf', 'stbl', 'stsd', 'stsz', 'stz2', 'stts', 'elst', 'esds', 'cmov'];
const RATES = [96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000, 7_350];

/** The AAC core rate an `esds` box states (ISO 14496-1 and -3): what a decoder goes by. 1,024 samples a frame. */
function aacRate(b, at, end) {
  let p = at + 4;
  const descriptor = (tag) => {
    need(p < end && b[p++] === tag);
    let size = 0;
    for (let i = 0; ; i++) {
      need(p < end && i < 4);
      size = size * 128 + (b[p] & 127);
      if (b[p++] < 128) break;
    }
    need(p + size <= end);
    return size;
  };
  descriptor(3);
  need(p + 3 <= end && b[p + 2] >> 5 === 0);
  p += 3;
  descriptor(4);
  need(p + 13 <= end && (b[p] === 0x40 || b[p] === 0x67));
  p += 13;
  const config = descriptor(5);
  need(p + 5 <= b.length && config >= 2);
  const bits = b.readUIntBE(p, 5);
  const kind = Math.floor(bits / 2 ** 35);
  const rate = Math.floor(bits / 2 ** 31) & 15;
  need(kind === 2 || kind === 5 || kind === 29);
  need(rate !== 15 || config >= 5);
  const hz = rate === 15 ? Math.floor(bits / 2 ** 7) & 0xffffff : RATES[rate];
  need(hz >= 7_350);
  return hz;
}

function mp4(b) {
  const part = counter();
  let frames = 0;
  let rate = null;
  const seen = {};
  const once = (type) => { need(!seen[type]); seen[type] = true; };
  const boxes = (from, to, known) => {
    for (let p = from; p < to;) {
      part();
      need(p + 8 <= to);
      const type = b.toString('latin1', p + 4, p + 8);
      let size = b.readUInt32BE(p);
      let at = p + 8;
      if (size === 1) {
        need(p + 16 <= to && b.readUInt32BE(p + 8) === 0);
        size = b.readUInt32BE(p + 12);
        at = p + 16;
      } else if (size === 0) {
        need(type === 'mdat' && to === b.length);
        size = to - p;
      }
      const end = p + size;
      need(end >= at && end <= to);
      if (Object.hasOwn(known, type)) known[type](at, end);
      else {
        need(!TELLING.includes(type));
        if (end - at > 3) for (const t of TELLING) need(b.subarray(at, end).indexOf(t, 0, 'latin1') < 0);
      }
      p = end;
    }
  };
  const u32 = (at, end) => { need(at + 4 <= end); return b.readUInt32BE(at); };
  const inside = (known, single) => (at, end) => { if (single) once(single); boxes(at, end, known); };
  const stbl = {
    stsd(at, end) {
      once('stsd');
      need(at + 44 <= end && u32(at + 4, end) === 1 && b.toString('latin1', at + 12, at + 16) === 'mp4a' && at + 8 + u32(at + 8, end) === end);
      const version = b.readUInt16BE(at + 24);
      need(version < 2);
      boxes(at + 44 + 16 * version, end, { esds(x, y) { once('esds'); rate = aacRate(b, x, y); } });
    },
    stsz(at, end) { once('stsz'); frames += u32(at + 8, end); },
    stts() {},
  };
  boxes(0, b.length, {
    mdat() {},
    moov: inside({
      trak: inside({
        edts: inside({
          elst(at, end) { // one stretch of the sound, after a pause (media time -1) or not: a second one could play a part again
            once('elst');
            const size = b[at] === 1 ? 20 : 12;
            const n = u32(at + 4, end);
            need(n <= 2 && at + 8 + n * size <= end);
            for (let i = 0, sound = 0; i < n; i++) need(b.readInt32BE(at + 8 + i * size + (size === 20 ? 8 : 4)) === -1 || ++sound === 1);
          },
        }),
        mdia: inside({
          hdlr(at, end) { once('hdlr'); need(at + 12 <= end && b.toString('latin1', at + 8, at + 12) === 'soun'); },
          minf: inside({ stbl: inside(stbl, 'stbl') }, 'minf'),
        }, 'mdia'),
      }, 'trak'),
    }, 'moov'),
    moof: inside({ traf: inside({ trun(at, end) { frames += u32(at + 4, end); } }) }),
  });
  need(rate !== null && seen.hdlr);
  return { seconds: (frames * 1024) / rate, sure: false };
}

const READ = { 'audio/webm': webm, 'audio/ogg': ogg, 'audio/mp4': mp4 };

export function audioLength(bytes, type) {
  try {
    const found = READ[type](bytes);
    return found.seconds > 0 && Number.isFinite(found.seconds) ? found : null;
  } catch {
    return null; // not what is read here, or a read past the end: the file is cut or damaged
  }
}
