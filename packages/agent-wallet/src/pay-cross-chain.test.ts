import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrossChainPayment } from "./cross-chain.js";
import type * as Tx from "./tx.js";

const signed: { receiver: string; amount: string }[] = [];

// Only what reaches the signer matters here; tx.test.ts covers the signing.
vi.mock("./tx.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Tx>()),
  payViaTransferFactory: vi.fn(async (_relay: unknown, wallet: { party: string }, o: { amount: string; receiver: string }) => {
    signed.push({ receiver: o.receiver, amount: o.amount });
    return {
      payerParty: wallet.party,
      txHash: "AAAA",
      preparedTxHashHex: "ab".repeat(32),
      preparedTransactionBytes: new Uint8Array([1]),
      signatureB64: "c2ln",
      hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2" as const,
    };
  }),
}));

const { makePayingFetchForWallet } = await import("./pay.js");
const { generateAgentKey } = await import("./keys.js");
const { KNOWN_INSTRUMENTS } = await import("./registry-parties.js");

const SELLER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SERVICE = { url: "https://pay.example/crosschain/pay", party: "service::1220aa" };
const usdcx = KNOWN_INSTRUMENTS["USDCx"]!;
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64");

/** A seller on Base, and the service that asks 0.05 USDCx for it, to be paid at `askedBy`. */
function world(askedBy = SERVICE.party, seller = () => new Response("sunny"), refusal?: string): void {
  const offer = {
    scheme: "exact",
    network: "eip155:8453",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    amount: "5000",
    payTo: SELLER,
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
  };
  const price = {
    scheme: "exact",
    network: "canton:mainnet",
    amount: "500000000",
    asset: "USDCx",
    payTo: askedBy,
    maxTimeoutSeconds: 120,
    extra: { assetTransferMethod: "transfer-factory", feePayer: "fac::1220ff", synchronizerId: "sync::122000", instrumentId: usdcx },
  };
  const authorization = { from: "0xaa", to: SELLER, value: "5000", validAfter: "0", validBefore: "99", nonce: `0x${"07".repeat(32)}` };
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const service = String(input) === SERVICE.url;
    if (!new Headers(init?.headers).has("payment-signature")) {
      const required = { x402Version: 2, resource: { url: "https://api.example/x" }, accepts: [service ? price : offer] };
      return new Response("{}", { status: 402, headers: { "payment-required": b64(required) } });
    }
    if (!service) return seller();
    if (refusal) return Response.json({ error: refusal }, { status: 402 });
    return Response.json(
      { payload: { signature: "0x01", authorization } },
      { headers: { "payment-response": b64({ success: true, transaction: "1220ee" }) } }
    );
  });
}

const KEY = `${usdcx.admin}|${usdcx.id}`;
const consent = { payableInstruments: [KEY], maxPaymentValueByInstrument: { [KEY]: "0.05" }, crossChain: SERVICE };
type Options = Parameters<typeof makePayingFetchForWallet>[1];
async function call(opts: Partial<Options>): Promise<Response> {
  const wallet = { ...generateAgentKey(), network: "canton:mainnet", relayUrl: "https://relay.example", party: "agent::1220bb", createdAt: "t" };
  return (await makePayingFetchForWallet(wallet, opts as Options))("https://api.example/x");
}

describe("the paying fetch of a wallet, for a seller on another network", () => {
  beforeEach(() => void (signed.length = 0));
  afterEach(() => vi.unstubAllGlobals());

  it("pays the service once and tells what was paid", async () => {
    world();
    const paid: CrossChainPayment[] = [];
    const res = await call({ ...consent, onCrossChainPayment: (p) => paid.push(p) });
    expect(await res.text()).toBe("sunny");
    expect(signed).toEqual([{ receiver: SERVICE.party, amount: "0.0500000000" }]);
    expect(paid).toEqual([expect.objectContaining({ usdc: "0.005", payTo: SELLER, paid: "0.05 USDCx", updateId: "1220ee" })]);
  });

  it("signs nothing above the cap, without consent, for another party or for another seller", async () => {
    world();
    await expect(call({ ...consent, maxPaymentValueByInstrument: { [KEY]: "0.0499" } })).rejects.toThrow(
      "payment amount 0.05 exceeds the max payment value 0.0499 USDCx. Nothing was paid. The seller asks for 0.005 USDC on Base"
    );
    await expect(call({ crossChain: SERVICE })).rejects.toThrow(/not configured to spend/);
    await expect(call({ ...consent, preferAsset: "CC" })).rejects.toThrow(/CC/);
    await expect(call({ ...consent, expectedPayTo: `0x${"01".repeat(20)}` })).rejects.toThrow(/not at the expected/);
    world("somebody::1220cc");
    await expect(call(consent)).rejects.toThrow(SERVICE.party);
    expect(signed).toEqual([]);
  });

  it("says what was paid when the seller then fails", async () => {
    world(SERVICE.party, () => new Response("", { status: 402 }));
    await expect(call(consent)).rejects.toMatchObject({
      code: "PAYMENT_UNCONFIRMED",
      message: expect.stringContaining("Paid 0.05 USDCx on Canton (update 1220ee) for 0.005 USDC") as string,
    });
    expect(signed).toHaveLength(1);
  });

  it("signs one payment when the caller counts on one, whatever the service answers", async () => {
    world(SERVICE.party, undefined, "invalid_exact_canton_input_contention");
    for (const one of [{ maxPaymentRetries: 0 }, { crossChain: { ...SERVICE, rebuys: 0 } }]) {
      signed.length = 0;
      await expect(call({ ...consent, ...one })).rejects.toThrow(/used the same coin\. Try again\. Nothing was charged$/);
      expect(signed).toHaveLength(1);
    }
  });

  it("pays no such seller when the service is off", async () => {
    world();
    await expect(call({ payableInstruments: [KEY] })).rejects.toThrow(/takes no payment on Canton, only on eip155:8453\. Nothing was paid/);
    expect(signed).toEqual([]);
  });
});
