/**
 * Minimal protobuf wire-format reader/writer: just enough to read and write the
 * few Canton topology messages the rehost signer handles. Dependency-free on
 * purpose: the signing path is small enough to audit.
 */

export const WIRE = { VARINT: 0, I64: 1, LEN: 2, I32: 5 } as const;

export type PbField =
  | { field: number; wire: 0; value: bigint }
  | { field: number; wire: 1 | 5 | 2; value: Buffer };

export function readVarint(buf: Uint8Array, start: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  let pos = start;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated varint");
    const b = buf[pos++] as number;
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result, pos];
    shift += 7n;
    if (shift > 63n) throw new Error("varint too long");
  }
}

/** Parse a message into fields in wire order. LEN, I32 and I64 values are
 *  Buffers (sub-slices); VARINT values are BigInts. Throws on malformed input. */
export function parseFields(input: Uint8Array): PbField[] {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const out: PbField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const [key, p1] = readVarint(buf, pos);
    pos = p1;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (field === 0) throw new Error("field number 0");
    if (wire === WIRE.VARINT) {
      const [v, p2] = readVarint(buf, pos);
      out.push({ field, wire: 0, value: v });
      pos = p2;
    } else if (wire === WIRE.LEN) {
      const [len, p2] = readVarint(buf, pos);
      const end = p2 + Number(len);
      if (end > buf.length) throw new Error("truncated length-delimited field");
      out.push({ field, wire: 2, value: buf.subarray(p2, end) });
      pos = end;
    } else if (wire === WIRE.I64) {
      if (pos + 8 > buf.length) throw new Error("truncated fixed64");
      out.push({ field, wire: 1, value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wire === WIRE.I32) {
      if (pos + 4 > buf.length) throw new Error("truncated fixed32");
      out.push({ field, wire: 5, value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

export function writeVarint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const bytes: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

export function encVarintField(field: number, n: number | bigint): Buffer {
  return Buffer.concat([writeVarint((BigInt(field) << 3n) | 0n), writeVarint(n)]);
}

export function encLenField(field: number, bytes: Uint8Array): Buffer {
  const b = Buffer.from(bytes);
  return Buffer.concat([writeVarint((BigInt(field) << 3n) | 2n), writeVarint(b.length), b]);
}

export const encStringField = (field: number, s: string): Buffer => encLenField(field, Buffer.from(s, "utf8"));
