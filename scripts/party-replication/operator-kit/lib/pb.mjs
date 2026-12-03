// Minimal protobuf wire-format reader/writer: just enough to decode and extend the few Canton
// topology messages the kit handles. Dependency-free, so it stays small enough to audit.

export const WIRE = { VARINT: 0, I64: 1, LEN: 2, I32: 5 };

export function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated varint");
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result, pos];
    shift += 7n;
    if (shift > 63n) throw new Error("varint too long");
  }
}

/** Parse a message into [{field, wire, value}] in wire order. LEN values are
 *  Buffers (sub-slices); VARINT values are BigInts. Throws on malformed input. */
export function parseFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const [key, p1] = readVarint(buf, pos);
    pos = p1;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (field === 0) throw new Error("field number 0");
    if (wire === WIRE.VARINT) {
      const [v, p2] = readVarint(buf, pos);
      out.push({ field, wire, value: v });
      pos = p2;
    } else if (wire === WIRE.LEN) {
      const [len, p2] = readVarint(buf, pos);
      const end = p2 + Number(len);
      if (end > buf.length) throw new Error("truncated length-delimited field");
      out.push({ field, wire, value: buf.subarray(p2, end) });
      pos = end;
    } else if (wire === WIRE.I64) {
      if (pos + 8 > buf.length) throw new Error("truncated fixed64");
      out.push({ field, wire, value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wire === WIRE.I32) {
      if (pos + 4 > buf.length) throw new Error("truncated fixed32");
      out.push({ field, wire, value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

export function writeVarint(n) {
  let v = BigInt(n);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

export function encVarintField(field, n) {
  return Buffer.concat([writeVarint((BigInt(field) << 3n) | 0n), writeVarint(n)]);
}

export function encLenField(field, bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([writeVarint((BigInt(field) << 3n) | 2n), writeVarint(b.length), b]);
}

export const encStringField = (field, s) => encLenField(field, Buffer.from(s, "utf8"));

/** `bytes` of a message with varint field `field` set to `value`, every other field kept byte for byte
 *  (including the ones this code does not know). A zero value leaves the field out, as proto3 does. */
export function replaceVarintField(bytes, field, value) {
  const buf = Buffer.from(bytes);
  const kept = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const [key, p1] = readVarint(buf, pos);
    const f = Number(key >> 3n);
    const wire = Number(key & 7n);
    let end;
    if (wire === WIRE.VARINT) end = readVarint(buf, p1)[1];
    else if (wire === WIRE.LEN) {
      const [len, p2] = readVarint(buf, p1);
      end = p2 + Number(len);
    } else if (wire === WIRE.I64) end = p1 + 8;
    else if (wire === WIRE.I32) end = p1 + 4;
    else throw new Error(`unsupported wire type ${wire}`);
    if (end > buf.length) throw new Error("truncated message");
    if (f !== field) kept.push(buf.subarray(start, end));
    pos = end;
  }
  return Buffer.concat([...kept, ...(value ? [encVarintField(field, value)] : [])]);
}

/** The first string field `field` of a message, or undefined. */
export function stringField(bytes, field) {
  const f = parseFields(bytes).find((x) => x.field === field && x.wire === WIRE.LEN);
  return f ? Buffer.from(f.value).toString("utf8") : undefined;
}

/** The varint field `field` of a message (0 when absent). */
export function varintField(bytes, field) {
  const f = parseFields(bytes).find((x) => x.field === field && x.wire === WIRE.VARINT);
  return f ? Number(f.value) : 0;
}
