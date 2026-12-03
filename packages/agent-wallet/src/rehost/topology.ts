/**
 * Read and write the Canton topology messages party replication signs
 * (PartyToParticipant), for protocol.v30 (PV 34-36) and protocol.v31 (PV 37):
 *
 *   SignedTopologyTransaction { bytes transaction = 1; repeated Signature signatures = 2;
 *                               bool proposal = 3; repeated MultiTransactionSignatures = 4 }
 *   UntypedVersionedMessage   { bytes data = 1; int32 version = 2 }     (what `transaction` holds)
 *   TopologyTransaction       { TopologyChangeOp operation = 1; uint32 serial = 2; TopologyMapping mapping = 3 }
 *   TopologyMapping           { oneof mapping { ...; PartyToParticipant party_to_participant = 9; ... } }
 *   v30 PartyToParticipant    { string party = 1; uint32 threshold = 2; repeated HostingParticipant participants = 3;
 *                               optional SigningKeysWithThreshold party_signing_keys = 6 }
 *   v30 HostingParticipant    { string participant_uid = 1; ParticipantPermission permission = 2; Onboarding onboarding = 3 }
 *   v31 PartyToParticipant    { ...same, party_signing_keys = 4 }
 *   v31 HostingParticipant    { string participant_uid = 1; ParticipantPermission permission = 2; HostingState state = 3 }
 *   crypto.v30.Signature      { SignatureFormat format = 1; bytes signature = 2; string signed_by = 3;
 *                               SigningAlgorithmSpec signing_algorithm_spec = 4; optional SignatureDelegation = 5 }
 *
 * Strict: a transaction is accepted only when its bytes are the canonical re-encoding of the message decoded
 * from them, so a signature approves exactly what the node reads. A duplicate singular field (a protobuf
 * reader keeps the last), an unknown field, an explicit default, a reordered field or an over-long varint
 * makes the re-encoding differ, and the read throws.
 */
import { createHash } from "node:crypto";
import { parseFields, WIRE, encVarintField, encLenField, encStringField, type PbField } from "./pb.js";

export const OP: Record<number, string> = { 1: "ADD_REPLACE", 2: "REMOVE" };
export const PERMISSION: Record<number, string> = { 1: "SUBMISSION", 2: "CONFIRMATION", 3: "OBSERVATION" };
export const HOSTING_STATE: Record<number, string> = { 1: "NOMINATED", 2: "FREEZING", 3: "ONBOARDING", 4: "ACTIVE" };
export const SIGNATURE_FORMAT_CONCAT = 3;
export const SIGNING_ALGORITHM_SPEC_ED25519 = 1;
export const HASH_PURPOSE_TOPOLOGY_TRANSACTION_SIGNATURE = 11;
/** The protocol.v30 layout (PV 34-36) and the protocol.v31 layout (PV 37). */
export type TopologyVersion = 30 | 31;
export const SUPPORTED_VERSIONS: readonly number[] = [30, 31];
const HOSTING_STATE_ONBOARDING = 3;
const HOSTING_STATE_ACTIVE = 4;

const str = (b: Uint8Array): string => Buffer.from(b).toString("utf8");

/** Canton hash: multihash(sha256) over a 4-byte big-endian purpose + data. */
export function cantonHash(purpose: number, data: Uint8Array): Buffer {
  const p = Buffer.alloc(4);
  p.writeUInt32BE(purpose);
  const digest = createHash("sha256").update(p).update(data).digest();
  return Buffer.concat([Buffer.from([0x12, 0x20]), digest]);
}

// ---------------------------------------------------------------- strict message reader

interface FieldSpec {
  /** Accepted wire types. */
  wire: readonly number[];
  repeated?: boolean;
}

/** Group a message's fields by number, refusing unknown fields, wrong wire
 *  types and a repeated singular field. */
function readMessage(bytes: Uint8Array, schema: Record<number, FieldSpec>, what: string): Map<number, PbField[]> {
  const out = new Map<number, PbField[]>();
  for (const f of parseFields(bytes)) {
    const spec = schema[f.field];
    if (!spec) throw new Error(`unknown field ${f.field} in ${what}`);
    if (!spec.wire.includes(f.wire)) throw new Error(`field ${f.field} of ${what} has wire type ${f.wire}`);
    const list = out.get(f.field) ?? [];
    if (list.length > 0 && !spec.repeated) throw new Error(`${what} carries field ${f.field} more than once`);
    list.push(f);
    out.set(f.field, list);
  }
  return out;
}

const u32 = (f: PbField | undefined, what: string): number => {
  if (f === undefined) return 0;
  if (f.wire !== WIRE.VARINT) throw new Error(`${what} is not a varint`);
  if (f.value > 0xffffffffn) throw new Error(`${what} does not fit in 32 bits`);
  return Number(f.value);
};
const bytesOf = (f: PbField | undefined): Buffer => (f && f.wire === WIRE.LEN ? Buffer.from(f.value) : Buffer.alloc(0));

// ---------------------------------------------------------------- signatures

export interface TopologySignature {
  format: number;
  signature: Buffer;
  signedBy: string;
  spec: number;
}

export interface SignedTopologyTransaction {
  /** The exact bytes the signatures cover. */
  transaction: Buffer;
  signatures: TopologySignature[];
  proposal: boolean;
  multiSigCount: number;
}

export function decodeSignedTopologyTransaction(bytes: Uint8Array): SignedTopologyTransaction {
  const m = readMessage(
    bytes,
    { 1: { wire: [WIRE.LEN] }, 2: { wire: [WIRE.LEN], repeated: true }, 3: { wire: [WIRE.VARINT] }, 4: { wire: [WIRE.LEN], repeated: true } },
    "SignedTopologyTransaction"
  );
  const tx = m.get(1)?.[0];
  if (!tx || tx.wire !== WIRE.LEN) throw new Error("SignedTopologyTransaction without a transaction");
  return {
    transaction: Buffer.from(tx.value),
    signatures: (m.get(2) ?? []).map((f) => decodeSignature(f.value as Buffer)),
    proposal: u32(m.get(3)?.[0], "proposal") !== 0,
    multiSigCount: (m.get(4) ?? []).length,
  };
}

export function decodeSignature(bytes: Uint8Array): TopologySignature {
  // Field 5 (a signature delegation) is read past: the signer never makes one and signs only the transaction bytes.
  const m = readMessage(
    bytes,
    { 1: { wire: [WIRE.VARINT] }, 2: { wire: [WIRE.LEN] }, 3: { wire: [WIRE.LEN] }, 4: { wire: [WIRE.VARINT] }, 5: { wire: [WIRE.LEN] } },
    "Signature"
  );
  return {
    format: u32(m.get(1)?.[0], "signature format"),
    signature: bytesOf(m.get(2)?.[0]),
    signedBy: str(bytesOf(m.get(3)?.[0])),
    spec: u32(m.get(4)?.[0], "signing algorithm spec"),
  };
}

export function encodeSignature(s: { signature: Uint8Array; signedBy: string }): Buffer {
  return Buffer.concat([
    encVarintField(1, SIGNATURE_FORMAT_CONCAT),
    encLenField(2, s.signature),
    encStringField(3, s.signedBy),
    encVarintField(4, SIGNING_ALGORITHM_SPEC_ED25519),
  ]);
}

/** Any signature as the target's Authorize returns it (its key may be ECDSA). */
export function encodeSignatureAny(s: { format: number; signature: Uint8Array; signedBy: string; spec: number }): Buffer {
  return Buffer.concat([encVarintField(1, s.format), encLenField(2, s.signature), encStringField(3, s.signedBy), encVarintField(4, s.spec)]);
}

/** A repeated field may be appended anywhere: adding a signature leaves every existing byte (and the hash) intact. */
export function appendSignature(signedTxBytes: Uint8Array, signature: { signature: Uint8Array; signedBy: string }): Buffer {
  return Buffer.concat([Buffer.from(signedTxBytes), encLenField(2, encodeSignature(signature))]);
}

// ---------------------------------------------------------------- party signing keys

//   SigningKeysWithThreshold { repeated SigningPublicKey keys = 1; uint32 threshold = 2; }
//   SigningPublicKey { reserved 1; CryptoKeyFormat format = 2; bytes public_key = 3;
//                      SigningKeyScheme scheme = 4 [deprecated]; repeated SigningKeyUsage usage = 5;
//                      SigningKeySpec key_spec = 6; }          (crypto/v30/crypto.proto)
export const KEY_FORMAT = { CRYPTO_KEY_FORMAT_UNSPECIFIED: 0, CRYPTO_KEY_FORMAT_DER: 2, CRYPTO_KEY_FORMAT_RAW: 3, CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO: 4, CRYPTO_KEY_FORMAT_DER_PKCS8_PRIVATE_KEY_INFO: 5, CRYPTO_KEY_FORMAT_SYMBOLIC: 10000 } as const;
export const KEY_SPEC = { SIGNING_KEY_SPEC_UNSPECIFIED: 0, SIGNING_KEY_SPEC_EC_CURVE25519: 1, SIGNING_KEY_SPEC_EC_P256: 2, SIGNING_KEY_SPEC_EC_P384: 3, SIGNING_KEY_SPEC_EC_SECP256K1: 4 } as const;
export const KEY_USAGE = { SIGNING_KEY_USAGE_UNSPECIFIED: 0, SIGNING_KEY_USAGE_NAMESPACE: 1, SIGNING_KEY_USAGE_IDENTITY_DELEGATION: 2, SIGNING_KEY_USAGE_SEQUENCER_AUTHENTICATION: 3, SIGNING_KEY_USAGE_PROTOCOL: 4, SIGNING_KEY_USAGE_PROOF_OF_OWNERSHIP: 5 } as const;
export const KEY_SCHEME = { SIGNING_KEY_SCHEME_UNSPECIFIED: 0, SIGNING_KEY_SCHEME_ED25519: 1, SIGNING_KEY_SCHEME_EC_DSA_P256: 2, SIGNING_KEY_SCHEME_EC_DSA_P384: 3 } as const;

export interface SigningKey {
  format: number;
  publicKey: Buffer;
  scheme: number;
  /** In the order the message carries them (a set; the order is only kept so the re-encoding matches). */
  usage: number[];
  keySpec: number;
}

export interface PartySigningKeys {
  keys: SigningKey[];
  threshold: number;
}

function decodeSigningPublicKey(bytes: Uint8Array): SigningKey {
  const m = readMessage(
    bytes,
    { 2: { wire: [WIRE.VARINT] }, 3: { wire: [WIRE.LEN] }, 4: { wire: [WIRE.VARINT] }, 5: { wire: [WIRE.VARINT, WIRE.LEN], repeated: true }, 6: { wire: [WIRE.VARINT] } },
    "SigningPublicKey"
  );
  const usage: number[] = [];
  for (const f of m.get(5) ?? []) {
    if (f.wire === WIRE.VARINT) usage.push(u32(f, "key usage"));
    else {
      // packed repeated enum
      const buf = f.value as Buffer;
      let pos = 0;
      while (pos < buf.length) {
        let v = 0;
        let shift = 0;
        let b: number;
        do {
          if (pos >= buf.length) throw new Error("truncated packed key usage");
          b = buf[pos++] as number;
          v += (b & 0x7f) * 2 ** shift;
          shift += 7;
        } while (b & 0x80);
        usage.push(v);
      }
    }
  }
  return {
    format: u32(m.get(2)?.[0], "key format"),
    publicKey: bytesOf(m.get(3)?.[0]),
    scheme: u32(m.get(4)?.[0], "key scheme"),
    usage,
    keySpec: u32(m.get(6)?.[0], "key spec"),
  };
}

export function decodePartySigningKeys(bytes: Uint8Array): PartySigningKeys {
  const m = readMessage(bytes, { 1: { wire: [WIRE.LEN], repeated: true }, 2: { wire: [WIRE.VARINT] } }, "SigningKeysWithThreshold");
  return { keys: (m.get(1) ?? []).map((f) => decodeSigningPublicKey(f.value as Buffer)), threshold: u32(m.get(2)?.[0], "key threshold") };
}

function encodeSigningKey(k: { format?: number; publicKey: Uint8Array; scheme?: number; usage?: readonly number[]; keySpec?: number }): Buffer {
  const usage = k.usage ?? [];
  return Buffer.concat([
    ...(k.format ? [encVarintField(2, k.format)] : []),
    ...(k.publicKey.length > 0 ? [encLenField(3, k.publicKey)] : []),
    ...(k.scheme ? [encVarintField(4, k.scheme)] : []),
    // proto3 packs a repeated enum: one length-delimited field, the values in order
    ...(usage.length > 0 ? [encLenField(5, Buffer.concat(usage.map((u) => encVarintField(0, u).subarray(1))))] : []),
    ...(k.keySpec ? [encVarintField(6, k.keySpec)] : []),
  ]);
}

/** Canonical encoding of SigningKeysWithThreshold (usages packed, in the order given). */
export function encodePartySigningKeys(p: { threshold: number; keys: ReadonlyArray<{ format?: number; publicKey: Uint8Array; scheme?: number; usage?: readonly number[]; keySpec?: number }> }): Buffer {
  return Buffer.concat([...p.keys.map((k) => encLenField(1, encodeSigningKey(k))), ...(p.threshold ? [encVarintField(2, p.threshold)] : [])]);
}

/** Same keys over the whole encoding: threshold, and per key the full public key bytes (never just the
 *  trailing 32), format, usages (a set), spec and the deprecated scheme. */
export function sameSigningKeys(a: PartySigningKeys, b: PartySigningKeys): boolean {
  if (a.threshold !== b.threshold || a.keys.length !== b.keys.length) return false;
  const norm = (k: SigningKey): string =>
    [k.publicKey.toString("hex"), k.format, [...k.usage].sort((x, y) => x - y).join(","), k.keySpec, k.scheme].join("|");
  const x = a.keys.map(norm).sort();
  const y = b.keys.map(norm).sort();
  return x.every((v, i) => v === y[i]);
}

/** Canton fingerprint of a public key: multihash sha256 over the 4-byte
 *  purpose (12) and the key bytes. */
export function keyFingerprint(keyBytes: Uint8Array): string {
  const purpose = Buffer.alloc(4);
  purpose.writeUInt32BE(12);
  return "1220" + createHash("sha256").update(purpose).update(keyBytes).digest("hex");
}

// ---------------------------------------------------------------- hosting, mapping, transaction

export interface Hosting {
  uid: string;
  permission: number;
  /** v30: the onboarding flag. v31: state ONBOARDING. */
  onboarding: boolean;
  /** Hosting fully active: v30 without the flag, v31 state ACTIVE. */
  active: boolean;
  /** v31 hosting state as sent (undefined in v30). */
  state?: number;
}

export interface PartyToParticipant {
  kind: "PartyToParticipant";
  party: string;
  threshold: number;
  participants: Hosting[];
  /** Present (possibly empty) when the message carries party_signing_keys. */
  partySigningKeys: PartySigningKeys | undefined;
}

export type Mapping = PartyToParticipant | { kind: string };

export interface TopologyTransaction {
  /** The UntypedVersionedMessage version; undefined for a bare transaction (read as v30). */
  version: number | undefined;
  /** The layout the content was read with. */
  layout: TopologyVersion;
  operation: number;
  serial: number;
  mapping: Mapping | undefined;
}

const PTP_FIELD = 9;
const keysField = (v: TopologyVersion): number => (v === 31 ? 4 : 6);

function decodeHosting(bytes: Uint8Array, v: TopologyVersion): Hosting {
  if (v === 31) {
    const m = readMessage(bytes, { 1: { wire: [WIRE.LEN] }, 2: { wire: [WIRE.VARINT] }, 3: { wire: [WIRE.VARINT] } }, "HostingParticipant");
    const state = u32(m.get(3)?.[0], "hosting state");
    return {
      uid: str(bytesOf(m.get(1)?.[0])),
      permission: u32(m.get(2)?.[0], "permission"),
      onboarding: state === HOSTING_STATE_ONBOARDING,
      active: state === HOSTING_STATE_ACTIVE,
      state,
    };
  }
  const m = readMessage(bytes, { 1: { wire: [WIRE.LEN] }, 2: { wire: [WIRE.VARINT] }, 3: { wire: [WIRE.LEN] } }, "HostingParticipant");
  const flag = m.get(3)?.[0];
  // Onboarding is an empty message in v30; anything inside it is unknown.
  if (flag && (flag.value as Buffer).length !== 0) throw new Error("unknown content in the Onboarding message");
  return { uid: str(bytesOf(m.get(1)?.[0])), permission: u32(m.get(2)?.[0], "permission"), onboarding: flag !== undefined, active: flag === undefined };
}

function decodePartyToParticipant(bytes: Uint8Array, v: TopologyVersion): PartyToParticipant {
  const m = readMessage(
    bytes,
    { 1: { wire: [WIRE.LEN] }, 2: { wire: [WIRE.VARINT] }, 3: { wire: [WIRE.LEN], repeated: true }, [keysField(v)]: { wire: [WIRE.LEN] } },
    "PartyToParticipant"
  );
  const keys = m.get(keysField(v))?.[0];
  return {
    kind: "PartyToParticipant",
    party: str(bytesOf(m.get(1)?.[0])),
    threshold: u32(m.get(2)?.[0], "threshold"),
    participants: (m.get(3) ?? []).map((f) => decodeHosting(f.value as Buffer, v)),
    partySigningKeys: keys ? decodePartySigningKeys(keys.value as Buffer) : undefined,
  };
}

function decodeMapping(bytes: Uint8Array, v: TopologyVersion): Mapping {
  const fields = parseFields(bytes);
  if (fields.length === 0) return { kind: "empty" };
  if (fields.length !== 1) throw new Error(`TopologyMapping carries ${fields.length} fields, a oneof carries one`);
  const f = fields[0] as PbField;
  if (f.field !== PTP_FIELD || f.wire !== WIRE.LEN) return { kind: `mapping field ${f.field}` };
  return decodePartyToParticipant(f.value, v);
}

/** The inner `data` and the version of a topology transaction's bytes: either a
 *  bare TopologyTransaction or wrapped in UntypedVersionedMessage. A bare
 *  transaction's field 1 is a varint (the operation); the wrapper's is bytes. */
export function unwrapTopologyTransaction(bytes: Uint8Array): { data: Buffer; version: number | undefined } {
  const fields = parseFields(bytes);
  const first = fields.find((f) => f.field === 1);
  if (first && first.wire === WIRE.LEN) {
    const m = readMessage(bytes, { 1: { wire: [WIRE.LEN] }, 2: { wire: [WIRE.VARINT] } }, "UntypedVersionedMessage");
    const data = Buffer.from((m.get(1)?.[0] as PbField).value as Buffer);
    const version = m.get(2)?.[0] ? u32(m.get(2)?.[0], "version") : undefined;
    const again = Buffer.concat([encLenField(1, data), ...(version ? [encVarintField(2, version)] : [])]);
    if (!again.equals(Buffer.from(bytes))) throw new Error("UntypedVersionedMessage is not canonically encoded");
    return { data, version };
  }
  return { data: Buffer.from(bytes), version: undefined };
}

/** Encode a mapping's PartyToParticipant (canonical, field order, defaults omitted). */
export function encodePartyToParticipant(p: { party: string; threshold: number; participants: ReadonlyArray<{ uid: string; permission: number; onboarding?: boolean; state?: number }>; partySigningKeys?: { threshold: number; keys: ReadonlyArray<Parameters<typeof encodeSigningKey>[0]> } | Uint8Array | undefined }, v: TopologyVersion = 30): Buffer {
  const keys =
    p.partySigningKeys === undefined
      ? []
      : [encLenField(keysField(v), p.partySigningKeys instanceof Uint8Array ? p.partySigningKeys : encodePartySigningKeys(p.partySigningKeys))];
  return Buffer.concat([
    ...(p.party ? [encStringField(1, p.party)] : []),
    ...(p.threshold ? [encVarintField(2, p.threshold)] : []),
    ...p.participants.map((h) => encLenField(3, encodeHosting(h, v))),
    ...keys,
  ]);
}

export function encodeHosting(h: { uid: string; permission: number; onboarding?: boolean; state?: number }, v: TopologyVersion = 30): Buffer {
  if (v === 31) {
    const state = h.state ?? (h.onboarding ? HOSTING_STATE_ONBOARDING : HOSTING_STATE_ACTIVE);
    return Buffer.concat([...(h.uid ? [encStringField(1, h.uid)] : []), ...(h.permission ? [encVarintField(2, h.permission)] : []), ...(state ? [encVarintField(3, state)] : [])]);
  }
  return Buffer.concat([
    ...(h.uid ? [encStringField(1, h.uid)] : []),
    ...(h.permission ? [encVarintField(2, h.permission)] : []),
    ...(h.onboarding ? [encLenField(3, Buffer.alloc(0))] : []),
  ]);
}

function encodeTransactionData(tx: { operation: number; serial: number; mapping: PartyToParticipant }, v: TopologyVersion): Buffer {
  return Buffer.concat([
    ...(tx.operation ? [encVarintField(1, tx.operation)] : []),
    ...(tx.serial ? [encVarintField(2, tx.serial)] : []),
    encLenField(3, encLenField(PTP_FIELD, encodePartyToParticipant(tx.mapping, v))),
  ]);
}

/** Decode a topology transaction, refusing anything that is not the canonical encoding of what was decoded. */
export function decodeTopologyTransaction(bytes: Uint8Array): TopologyTransaction {
  const { data, version } = unwrapTopologyTransaction(bytes);
  // The same bare bytes can mean something else in the other layout; a node always wraps them with the version.
  if (version === undefined) {
    throw new Error("the transaction has no version (a bare TopologyTransaction, not wrapped in an UntypedVersionedMessage)");
  }
  if (!SUPPORTED_VERSIONS.includes(version)) {
    throw new Error(`topology transaction version ${version}, this signer reads ${SUPPORTED_VERSIONS.join(" and ")}`);
  }
  const layout: TopologyVersion = version === 31 ? 31 : 30;
  const m = readMessage(data, { 1: { wire: [WIRE.VARINT] }, 2: { wire: [WIRE.VARINT] }, 3: { wire: [WIRE.LEN] } }, "TopologyTransaction");
  const mappingField = m.get(3)?.[0];
  const tx: TopologyTransaction = {
    version,
    layout,
    operation: u32(m.get(1)?.[0], "operation"),
    serial: u32(m.get(2)?.[0], "serial"),
    mapping: mappingField ? decodeMapping(mappingField.value as Buffer, layout) : undefined,
  };
  if (tx.mapping?.kind === "PartyToParticipant") {
    const again = encodeTransactionData({ operation: tx.operation, serial: tx.serial, mapping: tx.mapping as PartyToParticipant }, layout);
    if (!again.equals(data)) throw new Error("the transaction is not the canonical encoding of what it decodes to (a duplicate, reordered or default field?)");
  }
  return tx;
}

/** Wrap transaction bytes the way a node does: UntypedVersionedMessage { data = 1; version = 2 }. */
export function wrapVersioned(tx: Uint8Array, version: TopologyVersion = 30): Buffer {
  return Buffer.concat([encLenField(1, tx), encVarintField(2, version)]);
}

/** A uid in the one form Canton compares: `<name>::1220<64 lowercase hex>`, no `PAR::` prefix. */
export const CANONICAL_UID = /^[A-Za-z0-9_.-]+::1220[0-9a-f]{64}$/;

// Encoders for the tests.
type KeyInput = Buffer | Parameters<typeof encodeSigningKey>[0];

/** A bare TopologyTransaction carrying one PartyToParticipant. `partySigningKeys.keys`
 *  may be raw 32-byte keys (given the usages of an external party). */
export function encodePartyToParticipantTx(o: {
  serial: number;
  party: string;
  threshold: number;
  participants: ReadonlyArray<{ uid: string; permission: number; onboarding?: boolean; state?: number }>;
  operation?: number;
  partySigningKeys?: { threshold: number; keys: ReadonlyArray<KeyInput> } | undefined;
  version?: TopologyVersion;
}): Buffer {
  const keys = o.partySigningKeys
    ? {
        threshold: o.partySigningKeys.threshold,
        keys: o.partySigningKeys.keys.map((k) =>
          Buffer.isBuffer(k) ? { format: KEY_FORMAT.CRYPTO_KEY_FORMAT_RAW, publicKey: k, usage: [1, 4, 5], keySpec: 1 } : k
        ),
      }
    : undefined;
  return encodeTransactionData(
    { operation: o.operation ?? 1, serial: o.serial, mapping: { kind: "PartyToParticipant", party: o.party, threshold: o.threshold, participants: o.participants as Hosting[], partySigningKeys: keys as unknown as PartySigningKeys | undefined } },
    o.version ?? 30
  );
}
