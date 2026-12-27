/**
 * Circle's USDC through every function that signs: pay, send, merge, claim,
 * reclaim and the wallet's own preapproval. The bytes and hashes are what a
 * participant prepared for Circle's released package on a local ledger (see
 * __fixtures__/README.md). Hashing scheme V2 cannot cover them, so the wallet
 * recomputes V3 and names V3 wherever it hands its signature on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { ExactCantonScheme } from "@ftptech/x402-canton-client";
import { decimalToAtomicCC, decodeInlinePaymentPayload } from "@ftptech/x402-canton-core";
import { recomputeHash } from "./canton-hash.js";
import { generateAgentKey } from "./keys.js";
import { REGISTRY_TRUSTED_PARTIES_ENV } from "./registry-parties.js";
import { makeRelaySigner } from "./relay-signer.js";
import type { AgentWallet } from "./store.js";
import { claimAll, reclaimExpiredOffers, selfProvisionRegistryPreapproval, transfer } from "./tx.js";
import { decodePrepared, extractTransfer } from "./verify-prepared.js";

const read = (f: string): string => readFileSync(new URL(`./__fixtures__/${f}`, import.meta.url), "utf8").trim();
const FX = JSON.parse(read("circle-usdc.json")) as {
  admin: string;
  payer: string;
  merchant: string;
  stranger: string;
  files: Record<string, { hash: string; preparationTimeMs: number }>;
};
const USDC = { admin: FX.admin, id: "USDC" };
const V3 = "HASHING_SCHEME_VERSION_V3";
const hashOf = (name: string): string => FX.files[name]!.hash;
const bytesOf = (name: string): string => read(`circle-usdc-${name}.b64`);
/** The exercise the wallet submits: the one interface choice in the capture. */
const root = (name: string) =>
  decodePrepared(bytesOf(name)).exercises.find((e) => /^Transfer(Factory|Instruction)_/.test(e.choiceId))!;
const WRONG_HASH = /hash does NOT match/;

const key = generateAgentKey();
const walletOf = (party: string): AgentWallet => ({
  network: "canton:mainnet",
  relayUrl: "http://relay",
  party,
  publicKeySpkiB64: key.publicKeySpkiB64,
  privateKeyPkcs8Pem: key.privateKeyPkcs8Pem,
  publicKeyFingerprint: "fp",
  createdAt: "t",
});
const signs = (signature: string, name: string): boolean =>
  verify(
    null,
    Buffer.from(hashOf(name), "base64"),
    createPublicKey({ key: Buffer.from(key.publicKeySpkiB64, "base64"), format: "der", type: "spki" }),
    Buffer.from(signature, "base64")
  );

interface Submitted {
  hashingSchemeVersion: string;
  preparedTransaction: string;
  partySignatures: { signatures: Array<{ signatures: Array<{ signature: string }> }> };
}

/** A relay that answers every prepare with the capture `name` and `hash`. */
function relayWith(name: string, hash: string) {
  const submitted: Submitted[] = [];
  const prepare = async () => ({ preparedTransaction: bytesOf(name), hash });
  const submit = async (body: Submitted) => {
    submitted.push(body);
    return { updateId: "u1" };
  };
  const context = async () => ({ choiceContextData: { values: {} }, disclosedContracts: [] });
  const row = { cid: root(name)?.contractId, instrumentId: USDC };
  const relay = {
    submitPrepare: prepare,
    submitExecute: submit,
    preapprovalRegistrySelfPrepare: prepare,
    preapprovalSelfCommit: submit,
    resolveAccept: context,
    resolveWithdraw: context,
    resolveTransferFactory: async () => ({
      factoryId: row.cid,
      transferKind: "direct",
      transferFactoryTemplateId: "#x:TransferFactory",
      instrumentId: USDC,
      ...(await context()),
    }),
    pending: async () => ({ pending: [row] }),
    outgoing: async () => ({ outgoing: [{ ...row, executeBefore: "2026-01-01T00:00:00Z" }] }),
  };
  return { relay: relay as never, submitted };
}

const send = (name: string) => (relay: never) => {
  const t = extractTransfer(root(name).chosenValue);
  return transfer(relay, walletOf(t.sender), {
    receiver: t.receiver,
    amount: t.amount,
    registryInstrument: true,
    expectInstrumentAdmin: USDC.admin,
    expectInstrumentId: USDC.id,
    inputHoldingCids: t.inputHoldingCids,
    trustedRegistryParties: new Set([USDC.admin]),
    hashBinding: { recomputeHash },
    allowRegistryOffer: name === "offer",
    ...(name === "direct" ? { meta: { "x402.memo": "order-1" } } : {}),
  });
};
const preapprove = (relay: never) =>
  selfProvisionRegistryPreapproval(relay, walletOf(FX.merchant), { instrumentId: USDC });

beforeEach(() => {
  vi.stubEnv(REGISTRY_TRUSTED_PARTIES_ENV, JSON.stringify({ [USDC.admin]: [USDC.admin] }));
  vi.stubEnv("CANTON_AGENT_PAYABLE_INSTRUMENTS", `${USDC.admin}|USDC`);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
/** Half a second after the capture was prepared; for the withdraw, once the
 *  wallet's minute past the offer's deadline is over too. */
const at = (name: string) =>
  vi
    .spyOn(Date, "now")
    .mockReturnValue(FX.files[name]!.preparationTimeMs + (name === "withdraw-expired" ? 60_000 : 500));

describe.each<[string, string, (relay: never) => Promise<unknown>]>([
  ["a send to a party with a preapproval", "direct", send("direct")],
  ["a send of a whole holding", "direct-exact", send("direct-exact")],
  ["an offer to a party without one", "offer", send("offer")],
  ["a merge", "self", send("self")],
  ["a merge without a preapproval", "self-no-preapproval", send("self-no-preapproval")],
  ["claiming an offer", "accept", (r) => claimAll(r, walletOf(FX.stranger))],
  ["taking back an expired offer", "withdraw-expired", (r) => reclaimExpiredOffers(r, walletOf(FX.payer))],
  ["the wallet's own preapproval", "preapproval-create", preapprove],
  ["a preapproval that exists", "preapproval-exists", preapprove],
])("%s", (_, name, run) => {
  it("signs the participant's hash and names V3", async () => {
    at(name);
    const { relay, submitted } = relayWith(name, hashOf(name));
    await run(relay);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ hashingSchemeVersion: V3, preparedTransaction: bytesOf(name) });
    expect(signs(submitted[0]!.partySignatures.signatures[0]!.signatures[0]!.signature, name)).toBe(true);
  });

  it("signs nothing when the relay's hash is another transaction's", async () => {
    at(name);
    const { relay, submitted } = relayWith(name, hashOf(name === "direct" ? "offer" : "direct"));
    await expect(run(relay)).rejects.toThrow(WRONG_HASH);
    expect(submitted).toEqual([]);
  });
});

describe("paying in USDC", () => {
  const { amount } = extractTransfer(root("direct").chosenValue);
  const pay = (txHash = hashOf("direct")) => {
    at("direct");
    vi.stubGlobal("fetch", async (url: string) => {
      if (!String(url).endsWith("/v1/wallet/pay/prepare")) throw new Error(`unexpected relay call: ${String(url)}`);
      return Response.json({ preparedTransaction: bytesOf("direct"), txHash });
    });
    const signer = makeRelaySigner(walletOf(FX.payer), { inline: true });
    return new ExactCantonScheme(signer).createPaymentPayload({
      scheme: "exact",
      network: "canton:mainnet",
      amount: decimalToAtomicCC(amount),
      asset: "USDC",
      payTo: FX.merchant,
      maxTimeoutSeconds: 60,
      extra: {
        assetTransferMethod: "transfer-factory",
        feePayer: "ftp_facilitator::1220" + "ff".repeat(32),
        instrumentId: USDC,
        executeBeforeSeconds: 60,
      },
    } as never);
  };

  it("carries the bytes, the participant's hash and V3 in a payload the facilitator decodes", async () => {
    const payload = (await pay()).payload as { hashingSchemeVersion: string; signature: string };
    expect(payload.hashingSchemeVersion).toBe(V3);
    expect(signs(payload.signature, "direct")).toBe(true);
    const decoded = decodeInlinePaymentPayload(payload);
    expect(decoded.preparedTransactionBytes.toString("base64")).toBe(bytesOf("direct"));
    expect(decoded.claimedPreparedTxHash).toBe(Buffer.from(hashOf("direct"), "base64").toString("hex"));
  });

  it("refuses another transaction's hash", async () => {
    await expect(pay(hashOf("offer"))).rejects.toThrow(WRONG_HASH);
  });

  it("refuses until the owner allows the wallet to spend it", async () => {
    vi.stubEnv("CANTON_AGENT_PAYABLE_INSTRUMENTS", "");
    await expect(pay()).rejects.toThrow(/not configured to spend/);
  });
});
