import { afterEach, describe, expect, it, vi } from "vitest";
import { X402PaymentError, wrapFetchWithCantonPayment, type X402PaymentRequired } from "@ftptech/x402-canton-client";
import {
  HEADER_PAYMENT_REQUIRED_V2,
  HEADER_PAYMENT_RESPONSE_V2,
  HEADER_PAYMENT_SIGNATURE_V2,
  encodeBase64Json,
} from "@ftptech/x402-canton-core";
import {
  describeCrossChainPayment,
  isNothingPaid,
  makeCrossChainPayer,
  readBaseOffer,
  readSolanaOffer,
  resolveCrossChain,
  takesUsdcElsewhere,
  type CrossChainPayment,
} from "./cross-chain.js";

const SELLER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const NONCE = `0x${"cd".repeat(32)}`;
const HASH = "ab".repeat(32);
const SERVICE = "https://pay.example/crosschain/pay";
const ENTRY = {
  scheme: "exact",
  network: "eip155:8453",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  amount: "5000",
  payTo: SELLER,
  maxTimeoutSeconds: 300,
  extra: { name: "USD Coin", version: "2" },
};
const other = (change: object) => ({ ...ENTRY, ...change });
const required = (accepts: unknown[], extensions?: Record<string, unknown>) =>
  ({ x402Version: 2, resource: { url: "https://seller.example/search" }, accepts, extensions }) as unknown as X402PaymentRequired;

describe("readBaseOffer", () => {
  it("reads a plain USDC offer, whatever the letter case of the addresses", () => {
    const offer = { payTo: SELLER, usdc: 5000n, maxTimeoutSeconds: 300 };
    expect(readBaseOffer(ENTRY)).toEqual(offer);
    expect(readBaseOffer(other({ asset: ENTRY.asset.toLowerCase() }))).toEqual(offer);
    expect(readBaseOffer(other({ extra: { ...ENTRY.extra, assetTransferMethod: "eip3009", paymentFlow: "upfront" } }))).toEqual(offer);
  });

  it("leaves every other entry alone", () => {
    for (const entry of [
      undefined,
      null,
      "exact",
      {},
      other({ scheme: "upto" }),
      other({ network: "eip155:84532" }),
      other({ network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }),
      other({ asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }),
      other({ asset: undefined }),
      other({ extra: undefined }),
      other({ extra: { name: "USDC", version: "2" } }),
      other({ extra: { name: "USD Coin", version: "1" } }),
      other({ extra: { ...ENTRY.extra, assetTransferMethod: "permit2" } }),
      other({ extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x77" } }),
      other({ payTo: "0x1234" }),
      other({ payTo: "seller.base.eth" }),
      other({ amount: "0" }),
      other({ amount: "-1" }),
      other({ amount: "0.005" }),
      other({ amount: "1e3" }),
      other({ amount: "0x10" }),
      other({ amount: 5000 }),
      other({ amount: "9".repeat(30) }),
      other({ maxTimeoutSeconds: "60" }),
      other({ maxTimeoutSeconds: 0 }),
      other({ maxTimeoutSeconds: 1.5 }),
      other({ maxTimeoutSeconds: undefined }),
    ]) {
      expect(readBaseOffer(entry), JSON.stringify(entry)).toBeUndefined();
    }
  });
});

const ON_SOLANA = {
  scheme: "exact",
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  amount: "7000",
  payTo: "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww",
  maxTimeoutSeconds: 60,
  extra: { feePayer: "DeXterR2kQm8AvRHnNPatWkE46TfAcMeBDjb6FySoAb8" },
};

describe("readSolanaOffer", () => {
  const { feePayer } = ON_SOLANA.extra;
  const offer = { payTo: ON_SOLANA.payTo, usdc: 7000n, maxTimeoutSeconds: 60, feePayer };
  const withExtra = (extra: object) => ({ ...ON_SOLANA, extra: { feePayer, ...extra } });

  it("reads an offer that one transfer pays, with the seller's memo", () => {
    expect(readSolanaOffer(ON_SOLANA)).toEqual(offer);
    for (const extra of [{ memo: "" }, { splits: [] }, { transactionVersions: [0] }, { transactionVersions: [1, 0] }, { recentBlockhash: "x" }]) {
      expect(readSolanaOffer(withExtra(extra)), JSON.stringify(extra)).toEqual(offer);
    }
    for (const memo of ["order 7", "x".repeat(256), "\u{1F642}".repeat(64)]) expect(readSolanaOffer(withExtra({ memo }))).toEqual({ ...offer, memo });
  });

  it("leaves every other entry alone", () => {
    for (const entry of [
      ENTRY,
      { ...ON_SOLANA, scheme: "upto" },
      { ...ON_SOLANA, network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" },
      { ...ON_SOLANA, asset: ON_SOLANA.asset.toLowerCase() },
      { ...ON_SOLANA, asset: undefined },
      { ...ON_SOLANA, payTo: SELLER },
      // Base58 has none of these.
      ...["0", "O", "I", "l"].map((c) => ({ ...ON_SOLANA, payTo: `${ON_SOLANA.payTo.slice(0, -1)}${c}` })),
      { ...ON_SOLANA, payTo: "x".repeat(45) },
      { ...ON_SOLANA, payTo: undefined },
      { ...ON_SOLANA, amount: "0" },
      { ...ON_SOLANA, amount: 7000 },
      { ...ON_SOLANA, maxTimeoutSeconds: 0 },
      { ...ON_SOLANA, maxTimeoutSeconds: 1.5 },
      { ...ON_SOLANA, extra: undefined },
      { ...ON_SOLANA, extra: {} },
      withExtra({ feePayer: 5 }),
      withExtra({ feePayer: "0x01" }),
      withExtra({ splits: [{ payTo: feePayer, amount: "1" }] }),
      withExtra({ splits: {} }),
      withExtra({ transactionVersions: [1] }),
      withExtra({ transactionVersions: [] }),
      withExtra({ transactionVersions: ["0", 0] }),
      withExtra({ transactionVersions: [0, 2] }),
      withExtra({ transactionVersions: 0 }),
      withExtra({ memo: "x".repeat(257) }),
      withExtra({ memo: "\u{1F642}".repeat(65) }),
      withExtra({ memo: 7 }),
      withExtra({ memo: null }),
    ]) {
      expect(readSolanaOffer(entry), JSON.stringify(entry)).toBeUndefined();
    }
  });
});

const CANTON_ENTRY = {
  scheme: "exact",
  network: "canton:mainnet",
  asset: "CC",
  amount: "563000000",
  payTo: "service::1220aa",
  maxTimeoutSeconds: 120,
  extra: {
    assetTransferMethod: "transfer-factory",
    instrumentId: { admin: "DSO::1220bb", id: "Amulet" },
    executeBeforeSeconds: 120,
  },
};
const authorization = (change: object = {}) => ({
  from: "0xaa",
  to: SELLER,
  value: "5000",
  validAfter: "0",
  validBefore: "99",
  nonce: NONCE,
  ...change,
});
const ORDER_URL = `https://pay.example/crosschain/orders/${HASH}`;
const PAYMENT: CrossChainPayment = {
  usdc: "0.005",
  network: "Base",
  payTo: SELLER,
  paid: "0.0563 CC",
  updateId: "1220ff",
  until: 99_000,
  orderUrl: ORDER_URL,
};
/** What the service says of the order. But for the time, the wallet does not go by it. */
const ORDER = { url: "https://elsewhere.example", paid: "7", asset: "X", until: "1970-01-01T00:01:39.000Z" };

/** What the service answers, in turn. */
const asking = (entry: object) => () => {
  const needs = { x402Version: 2, resource: { url: SERVICE }, accepts: [entry] };
  return new Response("{}", { status: 402, headers: { [HEADER_PAYMENT_REQUIRED_V2]: encodeBase64Json(needs) } });
};
const unpaid = asking(CANTON_ENTRY);
const RECEIPT = encodeBase64Json({ success: true, transaction: "1220ff", network: "canton:mainnet" });
const giving = (payload: unknown, receipt = RECEIPT) =>
  Response.json({ payload, order: ORDER }, { headers: { [HEADER_PAYMENT_RESPONSE_V2]: receipt } });
const sold = (change: object = {}, receipt = RECEIPT) => giving({ signature: "0x01", authorization: authorization(change) }, receipt);
const cutShort = () =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"payload":'));
        c.error(new TypeError("terminated"));
      },
    })
  );
const lost = (): never => {
  throw new TypeError("fetch failed");
};
const silent = (signal: AbortSignal) =>
  new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)));
const saying = (status: number, body: unknown) => () => Response.json(body, { status });

/** The payer over the real x402 client and a wallet that signs anything. */
function setup(answers: ((signal: AbortSignal) => Response | Promise<Response>)[], opts: { expectedPayTo?: string; rebuys?: number } = {}) {
  const calls: { body: unknown; paid: boolean }[] = [];
  const service = async (_url: unknown, init?: RequestInit) => {
    calls.push({ body: JSON.parse(String(init?.body)), paid: new Headers(init?.headers).has(HEADER_PAYMENT_SIGNATURE_V2) });
    return (answers.shift() ?? lost)(init!.signal!);
  };
  const signTransferFactory = vi.fn(async () => ({
    payerParty: "agent::1220cc",
    preparedTxHash: `1220${HASH}`,
    preparedTransactionBytes: new Uint8Array([1]),
    signatureB64: Buffer.alloc(64).toString("base64"),
    hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
  }));
  const sleep = vi.fn(async (_ms: number) => undefined);
  const onPayment = vi.fn();
  const base = makeCrossChainPayer({
    service: { url: SERVICE },
    payer: "agent::1220cc",
    paying: (transport) => wrapFetchWithCantonPayment(transport, { party: "agent::1220cc", signTransferFactory } as never, { sleep }),
    fetch: service as unknown as typeof fetch,
    onPayment,
    sleep,
    ...opts,
  });
  const buy = (accepts: unknown[] = [ENTRY], signal?: AbortSignal) => base.payElsewhere(required(accepts), signal);
  return { base, buy, calls, sign: signTransferFactory, onPayment, sleep };
}

describe("buying a payment on another network", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows the service the terms alone, and builds the seller's payment on its own entry", async () => {
    const { base, calls, sign, onPayment } = setup([unpaid, sold]);
    const extensions = { bazaar: { info: { a: 1 } } };
    const entry = other({ resource: "https://seller.example/search?q=secret", description: "x", extra: { ...ENTRY.extra, hint: "secret" } });
    const accepts = [other({ scheme: "upto" }), entry, other({ amount: "1" })];
    expect(await base.payElsewhere(required(accepts, extensions), undefined)).toEqual({
      x402Version: 2,
      resource: { url: "https://seller.example/search" },
      accepted: entry,
      payload: { signature: "0x01", authorization: authorization() },
      extensions,
    });
    const body = { accepted: ENTRY, payer: "agent::1220cc" };
    expect(calls).toEqual([
      { body, paid: false },
      { body, paid: true },
    ]);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(onPayment.mock.calls).toEqual([[PAYMENT]]);
  });

  it("names what it signed, in the token it signed", async () => {
    const usdcx = { ...CANTON_ENTRY, amount: "51500000", asset: "reg::1220::USDCx", extra: { ...CANTON_ENTRY.extra, instrumentId: { admin: "reg::1220", id: "USDCx" } } };
    const { buy, onPayment } = setup([asking(usdcx), sold]);
    await buy();
    expect(onPayment.mock.calls).toEqual([[{ ...PAYMENT, paid: "0.00515 USDCx" }]]);
  });

  it("does without a readable receipt", async () => {
    for (const receipt of ["%%%", encodeBase64Json(null), encodeBase64Json({ transaction: 5 })]) {
      const { buy, onPayment } = setup([unpaid, () => sold({}, receipt)]);
      expect(await buy()).toBeDefined();
      expect(onPayment.mock.calls).toEqual([[{ ...PAYMENT, updateId: undefined }]]);
      expect(describeCrossChainPayment(onPayment.mock.calls[0]![0] as CrossChainPayment, true)).toMatch(/^Paid 0\.0563 CC on Canton for 0\.005 USDC/);
    }
  });

  it("gives a seller that takes payment ids one, and keeps what the seller declared", async () => {
    const declared = { info: { required: true }, schema: { type: "object" } };
    const { base } = setup([unpaid, sold]);
    expect(await base.payElsewhere(required([ENTRY], { "payment-identifier": declared, x: 1 }), undefined)).toMatchObject({
      extensions: {
        x: 1,
        "payment-identifier": { info: { required: true, id: expect.stringMatching(/^pay_[0-9a-f]{32}$/) as string }, schema: { type: "object" } },
      },
    });
  });

  it("gives each payment another id, and the same payment the same one", async () => {
    const idOf = async (nonce: string) => {
      const { base } = setup([unpaid, () => sold({ nonce })]);
      const paid = await base.payElsewhere(required([ENTRY], { "payment-identifier": { info: {} } }), undefined);
      return (paid as { extensions: Record<string, { info: { id: string } }> }).extensions["payment-identifier"]!.info.id;
    };
    const ids = [await idOf("0x01"), await idOf("0x01"), await idOf("0x02")];
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("asks nobody about a 402 without a USDC offer on Base or Solana", async () => {
    const { buy, calls } = setup([]);
    expect(await buy([other({ network: "eip155:1" }), { ...ON_SOLANA, extra: {} }, null])).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("buys a payment on Solana with the terms it needs, and nothing else of the entry", async () => {
    const { base, calls, onPayment } = setup([unpaid, () => giving({ transaction: "AgAA" })]);
    const entry = {
      ...ON_SOLANA,
      resource: "https://seller.example/search?q=secret",
      extra: { ...ON_SOLANA.extra, memo: "order 7", recentBlockhash: "x", splits: [], hint: "secret" },
    };
    expect(await base.payElsewhere(required([entry]), undefined)).toEqual({
      x402Version: 2,
      resource: { url: "https://seller.example/search" },
      accepted: entry,
      payload: { transaction: "AgAA" },
      extensions: undefined,
    });
    const accepted = { ...ON_SOLANA, extra: { ...ON_SOLANA.extra, memo: "order 7" } };
    expect(calls.map((c) => c.body)).toEqual(Array(2).fill({ accepted, payer: "agent::1220cc" }));
    expect(onPayment.mock.calls).toEqual([[{ ...PAYMENT, usdc: "0.007", network: "Solana", payTo: ON_SOLANA.payTo }]]);
    // One without a memo is not given an empty one.
    const plain = setup([unpaid, () => giving({ transaction: "AgAA" })]);
    await plain.buy([ON_SOLANA]);
    expect(plain.calls[0]!.body).toEqual({ accepted: ON_SOLANA, payer: "agent::1220cc" });
  });

  it("takes the offer on Base when a seller has both, or the one at the expected address", async () => {
    const accepts = [ON_SOLANA, ENTRY];
    const { base, onPayment } = setup([unpaid, sold]);
    expect(await base.payElsewhere(required(accepts), undefined)).toMatchObject({ accepted: ENTRY });
    expect(onPayment).toHaveBeenCalledWith(expect.objectContaining({ network: "Base", usdc: "0.005" }));

    const pinned = setup([unpaid, () => giving({ transaction: "AgAA" })], { expectedPayTo: ON_SOLANA.payTo });
    expect(await pinned.base.payElsewhere(required(accepts), undefined)).toMatchObject({ accepted: ON_SOLANA });

    // Letter case means something there.
    const wrong = setup([], { expectedPayTo: ON_SOLANA.payTo.toLowerCase() });
    await expect(wrong.buy(accepts)).rejects.toThrow(
      `refusing to pay: the seller is paid at ${ON_SOLANA.payTo} on Solana and ${SELLER} on Base, not at the expected ${ON_SOLANA.payTo.toLowerCase()}`
    );
    expect(wrong.calls).toEqual([]);
  });

  it("tries the seller's other network when the service sells nothing on Base", async () => {
    const refuses = saying(503, { error: "paused", message: "This service is paused. Nothing was charged." });
    // One entry of each network, however many the seller has.
    const accepts = [ON_SOLANA, ENTRY, other({ amount: "6000" }), { ...ON_SOLANA, amount: "8000" }];
    const { base, calls, sign, onPayment } = setup([refuses, unpaid, () => giving({ transaction: "AgAA" })]);
    expect(await base.payElsewhere(required(accepts), undefined)).toMatchObject({ accepted: ON_SOLANA, payload: { transaction: "AgAA" } });
    expect(calls.map((c) => [(c.body as { accepted: object }).accepted, c.paid])).toEqual([[ENTRY, false], [ON_SOLANA, false], [ON_SOLANA, true]]);
    expect([sign.mock.calls.length, onPayment.mock.calls]).toEqual([1, [[{ ...PAYMENT, usdc: "0.007", network: "Solana", payTo: ON_SOLANA.payTo }]]]);

    // Neither: what it says is about the first.
    const none = setup([refuses, saying(503, { message: "Out of USDC." })]);
    const error = await none.buy(accepts).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: "this seller takes USDC on Base, not on Canton, and it could not be paid from Canton: This service is paused. Nothing was charged." });
    expect([isNothingPaid(error), none.calls.length, none.sign.mock.calls.length]).toEqual([true, 2, 0]);
  });

  it("stays on the network it signed a payment for", async () => {
    const accepts = [ENTRY, ON_SOLANA];
    for (const [answers, asked] of [
      [[unpaid, saying(503, { error: "settlement_pending", message: "Not confirmed yet." })], 4],
      [[unpaid, saying(410, { error: "order_closed", message: "Too late.", order: {} })], 2],
      [[lost, lost, lost], 3],
    ] as const) {
      const { buy, calls } = setup([...answers, ...Array<() => Response>(2).fill(answers[1]!)]);
      await expect(buy(accepts)).rejects.toThrow("takes USDC on Base");
      expect(calls).toHaveLength(asked);
    }
    // At the expected address only one of them is paid.
    const pinned = setup([saying(503, { message: "Paused." })], { expectedPayTo: SELLER });
    await expect(pinned.buy(accepts)).rejects.toThrow("takes USDC on Base");
    expect(pinned.calls).toHaveLength(1);
  });

  it("names the network in what it says", async () => {
    for (const [entry, name] of [[ENTRY, "Base"], [ON_SOLANA, "Solana"]] as const) {
      const start = `this seller takes USDC on ${name}, not on Canton, and`;
      const messageOf = (answers: Parameters<typeof setup>[0]) => setup(answers).buy([entry]).then(() => "", (e: Error) => e.message);
      expect(await messageOf([lost, lost, lost])).toBe(`${start} it could not be paid from Canton: it cannot be reached. Nothing was charged`);
      expect(await messageOf([unpaid, saying(410, { message: "No.", order: {} })])).toBe(
        `${start} the service that pays it from Canton did not confirm the payment: No. The seller got nothing. ` +
          `If this wallet was charged, that becomes credit for its next payments there. What became of it: ${ORDER_URL}`
      );
    }
  });

  it("pays only the expected address", async () => {
    const wrong = setup([], { expectedPayTo: "0x0000000000000000000000000000000000000001" });
    await expect(wrong.buy()).rejects.toThrow(/not at the expected 0x0{39}1/);
    expect(wrong.calls).toEqual([]);
    expect(await setup([unpaid, sold], { expectedPayTo: SELLER.toLowerCase() }).buy()).toBeDefined();
  });

  it("asks again for an answer that got lost or was cut short, with the same payment", async () => {
    const { buy, calls, sign } = setup([lost, unpaid, lost, cutShort, sold]);
    expect(await buy()).toBeDefined();
    expect(calls.map((c) => c.paid)).toEqual([false, false, true, true, true]);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("does not wait for ever for an answer", async () => {
    const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const c = new AbortController();
      setTimeout(() => c.abort(new Error("no answer in time")), 5);
      return c.signal;
    });
    const { buy, calls } = setup([unpaid, silent, silent, silent]);
    await expect(buy([ENTRY], new AbortController().signal)).rejects.toMatchObject({ code: "PAYMENT_UNCONFIRMED" });
    expect(calls).toHaveLength(4);
    expect(limit.mock.calls[0]).toEqual([45_000]);
  });

  it("signs once, also when the service refuses the payment", async () => {
    for (const [error, says] of [
      ["payer_limit: At most $10 a day. Nothing was charged.", /payer_limit: At most \$10 a day\. Nothing was charged\.$/],
      ["invalid_exact_canton_insufficient_balance", /insufficient_balance.*Nothing was charged$/],
    ] as const) {
      const { buy, calls, sign } = setup([unpaid, saying(402, { error }), unpaid, sold]);
      const err = await buy().catch((e: unknown) => e);
      expect(isNothingPaid(err)).toBe(true);
      expect(String(err)).toMatch(says);
      expect(calls).toHaveLength(2);
      expect(sign).toHaveBeenCalledTimes(1);
    }
  });

  it("signs another payment at the new price, and says that nothing was paid when it cannot", async () => {
    const moved = saying(402, { error: "price_changed: The payment does not match the price any more. Nothing was charged." });
    const dearer = asking({ ...CANTON_ENTRY, amount: "5630000000" });
    const { buy, sign, onPayment } = setup([unpaid, moved, dearer, sold]);
    expect(await buy()).toBeDefined();
    expect(sign).toHaveBeenCalledTimes(2);
    expect(onPayment).toHaveBeenCalledWith(expect.objectContaining({ paid: "0.563 CC" }));

    const capped = setup([unpaid, moved, dearer]);
    const ok = capped.sign.getMockImplementation()!;
    capped.sign.mockImplementationOnce(ok).mockRejectedValueOnce(new Error("refusing to sign: too much. Nothing was paid"));
    const err = await capped.buy().catch((e: unknown) => e);
    expect(isNothingPaid(err)).toBe(true);
    expect(String(err)).toMatch(/could not be paid from Canton: refusing to sign: too much/);

    const down = setup([unpaid, moved, lost, lost, lost]);
    const gone = await down.buy().catch((e: unknown) => e);
    expect(isNothingPaid(gone)).toBe(true);
    expect(String(gone).match(/could not be paid from Canton/g)).toHaveLength(1);
  });

  it("signs another payment when the coin of the first went into another transaction", async () => {
    const taken = saying(402, { error: "invalid_exact_canton_input_contention" });
    const { buy, calls, sign, onPayment, sleep } = setup([unpaid, taken, unpaid, taken, unpaid, sold]);
    expect(await buy()).toBeDefined();
    expect(calls.map((c) => c.paid)).toEqual([false, true, false, true, false, true]);
    expect(sign).toHaveBeenCalledTimes(3);
    expect(onPayment).toHaveBeenCalledTimes(1);
    // Payments that met once should not meet again.
    expect(sleep).toHaveBeenCalledTimes(2);
    for (const [ms] of sleep.mock.calls) expect(ms >= 1_000 && ms <= 3_000).toBe(true);

    const always = setup(Array.from({ length: 20 }, (_, i) => (i % 2 ? taken : unpaid)));
    const err = await always.buy().catch((e: unknown) => e);
    expect(isNothingPaid(err)).toBe(true);
    expect(String(err)).toMatch(/Canton did not take the payment, most often because another one of this wallet used the same coin\. Try again\. Nothing was charged$/);
    expect(always.sign).toHaveBeenCalledTimes(4);

    const once = setup([unpaid, taken, unpaid, sold], { rebuys: 0 });
    expect(isNothingPaid(await once.buy().catch((e: unknown) => e))).toBe(true);
    expect(once.sign).toHaveBeenCalledTimes(1);

    const gone = setup([unpaid, taken, saying(503, { message: "Out of USDC. Nothing was charged." })]);
    expect(isNothingPaid(await gone.buy().catch((e: unknown) => e))).toBe(true);

    // The second payment reached the service, so it may have been charged.
    const unknown = setup([unpaid, taken, unpaid, lost, lost, lost]);
    await expect(unknown.buy()).rejects.toMatchObject({ code: "PAYMENT_UNCONFIRMED", message: expect.stringContaining(ORDER_URL) as string });

    const caller = new AbortController();
    const left = setup([unpaid, taken, unpaid, sold]);
    left.sleep.mockImplementation(async () => caller.abort(new Error("enough")) as undefined);
    await expect(left.buy([ENTRY], caller.signal)).rejects.toThrow("enough");
    expect(left.calls).toHaveLength(2);

    const later = new AbortController();
    const asked = setup([
      unpaid,
      taken,
      (signal) => {
        setTimeout(() => later.abort(new Error("enough")));
        return silent(signal);
      },
    ]);
    await expect(asked.buy([ENTRY], later.signal)).rejects.toThrow(/^enough$/);
  });

  it("says that nothing was charged when nothing was", async () => {
    for (const [answers, why] of [
      [[saying(400, { error: "over_limit", message: "At most $1. Nothing was charged." })], /could not be paid from Canton: At most \$1\. Nothing was charged\.$/],
      [[saying(502, "html")], /could not be paid from Canton: it answered HTTP 502\. Nothing was charged$/],
      [[lost, lost, lost], /could not be paid from Canton: it cannot be reached\. Nothing was charged$/],
    ] as const) {
      const { buy, sign } = setup([...answers]);
      await expect(buy()).rejects.toMatchObject({ code: "NO_ACCEPTABLE_SCHEME", message: expect.stringMatching(why) as string });
      expect(sign).not.toHaveBeenCalled();
    }
  });

  it("names the order when it is not known whether the service was paid", async () => {
    const pending = saying(503, { error: "settlement_pending" });
    for (const answers of [
      [unpaid, lost, lost, lost],
      [unpaid, cutShort, cutShort, cutShort],
      [unpaid, pending, pending, pending],
      [unpaid, saying(410, { error: "order_closed", message: "The USDC expired.", order: { url: ORDER_URL } })],
      // Whoever answers these, it is not known what the service did.
      ...[204, 400, 403, 404, 409, 429].map((status) => [unpaid, () => new Response(null, { status })]),
    ]) {
      const { buy, onPayment, sign } = setup(answers);
      const err = await buy().catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "PAYMENT_UNCONFIRMED", message: expect.stringContaining(ORDER_URL) as string });
      expect(String(err)).not.toMatch(/nothing was charged/i);
      expect(sign).toHaveBeenCalledTimes(1);
      expect(onPayment).not.toHaveBeenCalled();
    }
  });

  it("names no order when the service has none for a payment that Canton charged", async () => {
    const message = "Canton charged this payment before, and its order is not here. Ask the operator for credit.";
    const err = await setup([unpaid, saying(410, { error: "already_settled", message })]).buy().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "PAYMENT_UNCONFIRMED" });
    expect(String(err)).toMatch(/did not confirm the payment: Canton charged .* Ask the operator for credit\. The seller got nothing\.$/);
  });

  it("does not hand the seller a payment for somebody else, of another amount or none", async () => {
    for (const [answer, entry = ENTRY] of [
      [() => sold({ to: "0x0000000000000000000000000000000000000001" })],
      [() => sold({ value: "5001" })],
      [() => giving({ transaction: "AgAA" })],
      [() => new Response("<html>")],
      [() => Response.json(null)],
      [sold, ON_SOLANA],
      [() => giving(null), ON_SOLANA],
    ] as [() => Response, object?][]) {
      const { base, buy, onPayment } = setup([unpaid, answer]);
      const err = await buy([entry]).catch((e: unknown) => e);
      expect(String(err)).toMatch(/not the one asked for/);
      // The money has left the wallet, and the caller is told.
      expect(onPayment).toHaveBeenCalledTimes(1);
      expect(base.explain(err)).toMatchObject({
        code: "PAYMENT_UNCONFIRMED",
        message: expect.stringContaining(ORDER_URL) as string,
      });
    }
  });

  it("says in one line what was paid, and what becomes of it when it brought nothing", () => {
    const paid = "Paid 0.0563 CC on Canton (update 1220ff) for 0.005 USDC on Base.";
    expect(describeCrossChainPayment(PAYMENT, true)).toBe(`${paid} The order: ${ORDER_URL}`);
    const unserved = (until: number, change: object = {}) => describeCrossChainPayment({ ...PAYMENT, until, ...change }, false);
    expect(unserved(1_798_295_717_000).split("\n")).toEqual([
      `${paid} The seller can take the USDC until 14:35:17 UTC.`,
      "If it does not, the 0.0563 CC become credit about 20 minutes later: the next payments through this service in CC cost less.",
      `What became of it: ${ORDER_URL}`,
    ]);
    expect(unserved(0, { network: "Solana", paid: "1 USDCx" })).toMatch(/USDC on Solana\..*\n.*the 1 USDCx become credit about two minutes later: .* in USDCx cost less\./);
    for (const never of [NaN, Infinity, 9e15]) expect(unserved(never)).toContain("can take the USDC.\n");
  });

  it("names the seller's price when the wallet refuses to sign", async () => {
    const { base, buy, sign } = setup([unpaid]);
    const refusal = new Error("refusing to sign: payment amount 0.0563 exceeds the max payment value 0.01 CC. Nothing was paid");
    sign.mockRejectedValueOnce(refusal);
    const err = await buy().catch((e: unknown) => e);
    expect(err).toMatchObject({ message: `${refusal.message}. The seller asks for 0.005 USDC on Base` });
    expect(base.explain(err)).toBe(err);
  });

  it("adds what became of the money to an error of the seller, and to no other", async () => {
    const { base, buy } = setup([unpaid, sold]);
    const refused = new Error("payment returned 402");
    expect(base.explain(refused)).toBe(refused);
    await buy();
    expect(base.explain(refused)).toMatchObject({
      code: "PAYMENT_UNCONFIRMED",
      message: `payment returned 402.\n${describeCrossChainPayment(PAYMENT, false)}`,
      cause: refused,
    });
    const location = "https://other.example/answer";
    expect(base.explain(new X402PaymentError("redirected", "PAYMENT_UNCONFIRMED", { location }))).toMatchObject({ location });
  });

  it("stops when the caller stops", async () => {
    const reason = new Error("stopped by the caller");
    const caller = new AbortController();
    const { buy, calls } = setup([silent]);
    setTimeout(() => caller.abort(reason), 5);
    await expect(buy([ENTRY], caller.signal)).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
  });
});

describe("switches", () => {
  it("is on for MainNet, at FTP's party alone, unless the environment says otherwise", () => {
    const ftp = {
      url: "https://pay.ftptech.xyz/crosschain/pay",
      party: "ftp-x402-base::12206b4329e2ab4b0a8eaef62d2a0971bdf2d33e655224898d21b6e6e9a2b1e6e455",
    };
    expect(resolveCrossChain({}, "canton:mainnet")).toEqual(ftp);
    expect(resolveCrossChain({ CANTON_AGENT_CROSSCHAIN_PARTY: "me::1220" }, "canton:mainnet")).toEqual({ ...ftp, party: "me::1220" });
    expect(resolveCrossChain({ CANTON_AGENT_CROSSCHAIN_PARTY: "me::1220" }, "canton:devnet")).toBeUndefined();
    expect(resolveCrossChain({}, "canton:devnet")).toBeUndefined();
    expect(resolveCrossChain({}, undefined)).toBeUndefined();
    expect(resolveCrossChain({ CANTON_AGENT_CROSSCHAIN_URL: " OFF " }, "canton:mainnet")).toBeUndefined();
    const own = { CANTON_AGENT_CROSSCHAIN_URL: "http://localhost:1/crosschain/pay" };
    expect(resolveCrossChain(own, "canton:devnet")).toEqual({ url: "http://localhost:1/crosschain/pay" });
    expect(resolveCrossChain({ ...own, CANTON_AGENT_CROSSCHAIN_PARTY: "me::1220" }, "canton:mainnet")).toEqual({
      url: "http://localhost:1/crosschain/pay",
      party: "me::1220",
    });
  });

  it("knows a 402 that takes USDC on Base or Solana", () => {
    const res = (accepts: unknown) =>
      new Response("", { status: 402, headers: { [HEADER_PAYMENT_REQUIRED_V2]: encodeBase64Json({ accepts }) } });
    expect(takesUsdcElsewhere(res([null, ENTRY]))).toBe(true);
    expect(takesUsdcElsewhere(res([ON_SOLANA]))).toBe(true);
    expect(takesUsdcElsewhere(res([other({ scheme: "upto" })]))).toBe(false);
    expect(takesUsdcElsewhere(res("x"))).toBe(false);
    expect(takesUsdcElsewhere(new Response("", { status: 402 }))).toBe(false);
  });
});
