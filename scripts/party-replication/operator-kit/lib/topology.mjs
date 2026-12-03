// The topology pieces the kit reads and writes: a proposal file's SignedTopologyTransaction, the node's
// signatures and the party's signing keys. The kit never decides what is safe to sign, the owner's signer
// does; keys are encoded canonically (usages packed, in the node's order) so that signer reads them back.
import { parseFields, WIRE, encVarintField, encLenField } from "./pb.mjs";

const str = (b) => Buffer.from(b).toString("utf8");

export function decodeSignedTopologyTransaction(bytes) {
  const out = { transaction: undefined, signatures: [], proposal: false, multiSigCount: 0 };
  const seen = new Set();
  for (const f of parseFields(bytes)) {
    if (f.field !== 2 && f.field !== 4 && seen.has(f.field)) throw new Error(`SignedTopologyTransaction carries field ${f.field} more than once`);
    seen.add(f.field);
    if (f.field === 1 && f.wire === WIRE.LEN) out.transaction = Buffer.from(f.value);
    else if (f.field === 2 && f.wire === WIRE.LEN) out.signatures.push(decodeSignature(f.value));
    else if (f.field === 3 && f.wire === WIRE.VARINT) out.proposal = f.value !== 0n;
    else if (f.field === 4) out.multiSigCount++;
    else throw new Error(`unknown field ${f.field} in SignedTopologyTransaction`);
  }
  if (!out.transaction) throw new Error("SignedTopologyTransaction without a transaction");
  return out;
}

//   crypto.v30.Signature { SignatureFormat format = 1; bytes signature = 2; string signed_by = 3;
//                          SigningAlgorithmSpec signing_algorithm_spec = 4; optional SignatureDelegation = 5 }
// A session-key signature carries its delegation (field 5): kept as the raw message, so the proposal file
// and the load lose nothing.
export function decodeSignature(bytes) {
  const s = { format: 0, signature: Buffer.alloc(0), signedBy: "", spec: 0, delegation: undefined };
  for (const f of parseFields(bytes)) {
    if (f.field === 1 && f.wire === WIRE.VARINT) s.format = Number(f.value);
    else if (f.field === 2 && f.wire === WIRE.LEN) s.signature = Buffer.from(f.value);
    else if (f.field === 3 && f.wire === WIRE.LEN) s.signedBy = str(f.value);
    else if (f.field === 4 && f.wire === WIRE.VARINT) s.spec = Number(f.value);
    else if (f.field === 5 && f.wire === WIRE.LEN) s.delegation = Buffer.from(f.value);
  }
  return s;
}

/** Any signature as the target's Authorize returns it (its key may be ECDSA); `delegation` is the raw
 *  SignatureDelegation message, when there is one. */
export function encodeSignatureAny({ format, signature, signedBy, spec, delegation }) {
  return Buffer.concat([
    encVarintField(1, format), encLenField(2, signature), encLenField(3, Buffer.from(signedBy, "utf8")), encVarintField(4, spec),
    ...(delegation && delegation.length > 0 ? [encLenField(5, delegation)] : []),
  ]);
}

//   SignatureDelegation { bytes session_key = 1; SigningKeySpec session_key_spec = 2; int64 validity_period_from_inclusive = 3;
//                         uint32 validity_period_duration_seconds = 4; SignatureFormat format = 5; bytes signature = 6;
//                         SigningAlgorithmSpec signing_algorithm_spec = 7 }
export function encodeDelegation(d) {
  return Buffer.concat([
    ...(d.sessionKey?.length ? [encLenField(1, Buffer.from(d.sessionKey))] : []),
    ...(d.sessionKeySpec ? [encVarintField(2, d.sessionKeySpec)] : []),
    ...(d.validityPeriodFromInclusive ? [encVarintField(3, BigInt(d.validityPeriodFromInclusive))] : []),
    ...(d.validityPeriodDurationSeconds ? [encVarintField(4, d.validityPeriodDurationSeconds)] : []),
    ...(d.format ? [encVarintField(5, d.format)] : []),
    ...(d.signature?.length ? [encLenField(6, Buffer.from(d.signature))] : []),
    ...(d.signingAlgorithmSpec ? [encVarintField(7, d.signingAlgorithmSpec)] : []),
  ]);
}

export function decodeDelegation(bytes) {
  const d = { sessionKey: Buffer.alloc(0), sessionKeySpec: 0, validityPeriodFromInclusive: "0", validityPeriodDurationSeconds: 0, format: 0, signature: Buffer.alloc(0), signingAlgorithmSpec: 0 };
  for (const f of parseFields(bytes)) {
    if (f.field === 1 && f.wire === WIRE.LEN) d.sessionKey = Buffer.from(f.value);
    else if (f.field === 2 && f.wire === WIRE.VARINT) d.sessionKeySpec = Number(f.value);
    else if (f.field === 3 && f.wire === WIRE.VARINT) d.validityPeriodFromInclusive = f.value.toString();
    else if (f.field === 4 && f.wire === WIRE.VARINT) d.validityPeriodDurationSeconds = Number(f.value);
    else if (f.field === 5 && f.wire === WIRE.VARINT) d.format = Number(f.value);
    else if (f.field === 6 && f.wire === WIRE.LEN) d.signature = Buffer.from(f.value);
    else if (f.field === 7 && f.wire === WIRE.VARINT) d.signingAlgorithmSpec = Number(f.value);
  }
  return d;
}

//   SigningKeysWithThreshold { repeated SigningPublicKey keys = 1; uint32 threshold = 2; }
//   SigningPublicKey { reserved 1; CryptoKeyFormat format = 2; bytes public_key = 3;
//                      SigningKeyScheme scheme = 4 [deprecated]; repeated SigningKeyUsage usage = 5;
//                      SigningKeySpec key_spec = 6; }
export const KEY_FORMAT = { CRYPTO_KEY_FORMAT_UNSPECIFIED: 0, CRYPTO_KEY_FORMAT_DER: 2, CRYPTO_KEY_FORMAT_RAW: 3, CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO: 4, CRYPTO_KEY_FORMAT_DER_PKCS8_PRIVATE_KEY_INFO: 5, CRYPTO_KEY_FORMAT_SYMBOLIC: 10000 };
export const KEY_SPEC = { SIGNING_KEY_SPEC_UNSPECIFIED: 0, SIGNING_KEY_SPEC_EC_CURVE25519: 1, SIGNING_KEY_SPEC_EC_P256: 2, SIGNING_KEY_SPEC_EC_P384: 3, SIGNING_KEY_SPEC_EC_SECP256K1: 4 };
export const KEY_USAGE = { SIGNING_KEY_USAGE_UNSPECIFIED: 0, SIGNING_KEY_USAGE_NAMESPACE: 1, SIGNING_KEY_USAGE_IDENTITY_DELEGATION: 2, SIGNING_KEY_USAGE_SEQUENCER_AUTHENTICATION: 3, SIGNING_KEY_USAGE_PROTOCOL: 4, SIGNING_KEY_USAGE_PROOF_OF_OWNERSHIP: 5 };

/** Canonical encoding of SigningKeysWithThreshold: usages packed, in the order given. */
export function encodePartySigningKeys({ threshold, keys }) {
  return Buffer.concat([
    ...keys.map((k) =>
      encLenField(1, Buffer.concat([
        ...(k.format ? [encVarintField(2, k.format)] : []),
        ...(k.publicKey.length > 0 ? [encLenField(3, Buffer.from(k.publicKey))] : []),
        ...(k.scheme ? [encVarintField(4, k.scheme)] : []),
        ...((k.usage ?? []).length > 0 ? [encLenField(5, Buffer.concat(k.usage.map((u) => encVarintField(0, u).subarray(1))))] : []),
        ...(k.keySpec ? [encVarintField(6, k.keySpec)] : []),
      ]))),
    ...(threshold ? [encVarintField(2, threshold)] : []),
  ]);
}
