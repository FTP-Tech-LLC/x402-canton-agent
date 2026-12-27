/**
 * Paying an x402 seller that takes nothing on Canton, only USDC on Base or
 * Solana. A service signs the USDC payment from its own account there and
 * charges this wallet for it on Canton like any other x402 seller. The wallet
 * then sends the signed payment to the seller itself, so the service never sees
 * what is bought or where.
 */
import { createHash } from "node:crypto";
import { X402PaymentError, readPaymentResponseHeader, type WrapFetchOptions, type X402PaymentRequired } from "@ftptech/x402-canton-client";
import {
  HEADER_PAYMENT_REQUIRED_V2,
  HEADER_PAYMENT_SIGNATURE_V2,
  atomicToDecimalCC,
  decodeBase64Json,
  type PaymentRequirements,
} from "@ftptech/x402-canton-core";

export const BASE_NETWORK = "eip155:8453";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const SOLANA_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** The most FTP's service pays at a time: $1, in units of 10^-6 USDC. */
export const CROSS_CHAIN_MAX_USDC = 1_000_000n;

export interface CrossChainService {
  url: string;
  /** The only party this service may be paid at. */
  party?: string;
  /** How often to sign anew when the service refused a payment, charged nothing, and may take the next one. Default 3. */
  rebuys?: number;
}

const FTP_SERVICE: CrossChainService = {
  url: "https://pay.ftptech.xyz/crosschain/pay",
  party: "ftp-x402-base::12206b4329e2ab4b0a8eaef62d2a0971bdf2d33e655224898d21b6e6e9a2b1e6e455",
};

/** FTP's service on MainNet, unless CANTON_AGENT_CROSSCHAIN_URL names another one
 *  or says `off`. CANTON_AGENT_CROSSCHAIN_PARTY is the only party to pay there. */
export function resolveCrossChain(env: NodeJS.ProcessEnv, network: string | undefined): CrossChainService | undefined {
  const url = env["CANTON_AGENT_CROSSCHAIN_URL"]?.trim();
  if (url?.toLowerCase() === "off" || (!url && network !== "canton:mainnet")) return undefined;
  const party = env["CANTON_AGENT_CROSSCHAIN_PARTY"]?.trim();
  return { ...(url ? { url } : FTP_SERVICE), ...(party ? { party } : {}) };
}

/** What the seller asks for: `usdc` in units of 10^-6. */
export interface UsdcOffer {
  payTo: string;
  usdc: bigint;
  maxTimeoutSeconds: number;
}

export interface SolanaOffer extends UsdcOffer {
  /** Signs the transaction as well, pays its fee and sends it: most often the seller's facilitator. */
  feePayer: string;
  /** What the transaction has to say in its memo. */
  memo?: string;
}

/** Payee, price and time, which every `exact` entry has. */
function readTerms(e: Record<string, unknown>): UsdcOffer | undefined {
  const { payTo, amount, maxTimeoutSeconds } = e;
  if (
    e["scheme"] !== "exact" ||
    typeof payTo !== "string" ||
    typeof amount !== "string" ||
    !/^[1-9]\d{0,17}$/.test(amount) ||
    typeof maxTimeoutSeconds !== "number" ||
    !Number.isInteger(maxTimeoutSeconds) ||
    maxTimeoutSeconds < 1
  ) {
    return undefined;
  }
  return { payTo, usdc: BigInt(amount), maxTimeoutSeconds };
}

/**
 * Read an `accepts` entry that a plain USDC transfer on Base pays: x402 v2
 * `exact` with an EIP-3009 signature. Undefined for every other entry.
 */
export function readBaseOffer(entry: unknown): UsdcOffer | undefined {
  const e = asRecord(entry);
  const extra = asRecord(e["extra"]);
  const terms = readTerms(e);
  if (
    terms === undefined ||
    e["network"] !== BASE_NETWORK ||
    typeof e["asset"] !== "string" ||
    e["asset"].toLowerCase() !== BASE_USDC.toLowerCase() ||
    // The domain of the USDC contract: a signature over any other is worthless.
    extra["name"] !== "USD Coin" ||
    extra["version"] !== "2" ||
    (extra["assetTransferMethod"] ?? "eip3009") !== "eip3009" ||
    !/^0x[0-9a-fA-F]{40}$/.test(terms.payTo)
  ) {
    return undefined;
  }
  return terms;
}

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Read an `accepts` entry that a single USDC transfer on Solana pays: x402 v2
 * `exact` with a transaction of version 0. Undefined for every other entry.
 */
export function readSolanaOffer(entry: unknown): SolanaOffer | undefined {
  const e = asRecord(entry);
  const { feePayer, memo, splits = [], transactionVersions = [0] } = asRecord(e["extra"]);
  const terms = readTerms(e);
  if (
    terms === undefined ||
    e["network"] !== SOLANA_NETWORK ||
    e["asset"] !== SOLANA_USDC ||
    !SOLANA_ADDRESS.test(terms.payTo) ||
    typeof feePayer !== "string" ||
    !SOLANA_ADDRESS.test(feePayer) ||
    // Several payees in one transaction: another payment.
    !Array.isArray(splits) ||
    splits.length > 0 ||
    !Array.isArray(transactionVersions) ||
    !transactionVersions.includes(0) ||
    transactionVersions.some((v) => v !== 0 && v !== 1) ||
    (memo !== undefined && (typeof memo !== "string" || Buffer.byteLength(memo) > 256))
  ) {
    return undefined;
  }
  // The official client takes an empty memo for none.
  return { ...terms, feePayer, ...(memo ? { memo } : {}) };
}

interface Offer extends UsdcOffer {
  /** The seller's network, for people. */
  on: "Base" | "Solana";
  /** The seller's entry, as it has to come back to the seller. */
  accepted: PaymentRequirements;
  /** What the service is told of it: some sellers put the URL into the rest. */
  terms: object;
}

/** The entry this wallet can have paid. Undefined when there is none. */
function readOffer(accepted: PaymentRequirements): Offer | undefined {
  const base = readBaseOffer(accepted);
  const solana = readSolanaOffer(accepted);
  const offer = base ?? solana;
  if (offer === undefined) return undefined;
  const { payTo, usdc, maxTimeoutSeconds } = offer;
  const terms = { scheme: "exact", amount: String(usdc), payTo, maxTimeoutSeconds };
  const { feePayer, memo } = solana ?? {};
  return {
    ...offer,
    accepted,
    ...(base
      ? { on: "Base", terms: { ...terms, network: BASE_NETWORK, asset: BASE_USDC, extra: { name: "USD Coin", version: "2" } } }
      : { on: "Solana", terms: { ...terms, network: SOLANA_NETWORK, asset: SOLANA_USDC, extra: { feePayer, ...(memo ? { memo } : {}) } } }),
  };
}

/** Whether this 402 has an entry that is paid with USDC on Base or Solana. */
export function takesUsdcElsewhere(res: Response): boolean {
  try {
    const { accepts } = decodeBase64Json<X402PaymentRequired>(res.headers.get(HEADER_PAYMENT_REQUIRED_V2) ?? "");
    return accepts.some((a) => readOffer(a) !== undefined);
  } catch {
    return false;
  }
}

/** A USDC payment on another network that this wallet paid for on Canton. */
export interface CrossChainPayment {
  /** What the seller gets, and where. */
  usdc: string;
  network: "Base" | "Solana";
  payTo: string;
  /** What this wallet signed for it, such as "0.0563 CC". */
  paid: string;
  /** The Canton transaction, when the service named it. */
  updateId?: string | undefined;
  /** Until when the seller can take it, in Unix milliseconds. */
  until: number;
  /** Where the service says what became of it. */
  orderUrl: string;
}

/** How long a network takes to make it final that a payment was not taken. */
const CREDIT_AFTER = { Base: "about 20 minutes", Solana: "about two minutes" };

/** `served`: the seller answered with what was bought. If not, also what becomes of the money. */
export function describeCrossChainPayment(p: CrossChainPayment, served: boolean): string {
  const paid = `Paid ${p.paid} on Canton${p.updateId === undefined ? "" : ` (update ${p.updateId})`} for ${p.usdc} USDC on ${p.network}`;
  if (served) return `${paid}. The order: ${p.orderUrl}`;
  const end = new Date(p.until);
  const until = Number.isNaN(end.getTime()) ? "" : ` until ${end.toISOString().slice(11, 19)} UTC`;
  return [
    `${paid}. The seller can take the USDC${until}.`,
    `If it does not, the ${p.paid} become credit ${CREDIT_AFTER[p.network]} later: the next payments through this service in ${p.paid.split(" ")[1]} cost less.`,
    `What became of it: ${p.orderUrl}`,
  ].join("\n");
}

/** The 402 could not be paid, and nothing was charged, also when a payment had been signed for the service. */
export function isNothingPaid(err: unknown): boolean {
  return (err as { code?: unknown } | null | undefined)?.code === "NO_ACCEPTABLE_SCHEME";
}

export interface CrossChainPayer {
  /** For the paying fetch: buys the payment and builds the seller's x402 payload with it. */
  payElsewhere: NonNullable<WrapFetchOptions["payElsewhere"]>;
  /** An error of the paying fetch, with what it means for the money. */
  explain: (err: unknown) => unknown;
}

const RESENDS = 2;
const RESEND_AFTER_MS = 2_000;
const REBUYS = 3;
/** The refused payment can never settle now: most often another transaction of this wallet spent its coin. */
const CONTENTION = "invalid_exact_canton_input_contention";
/** The price was made for a credit that another payment of this wallet used, or CC moved. */
const PRICE_CHANGED = "price_changed:";
/** Of one attempt. The service settles in about 5 s, and an attempt sent again joins the one still running. */
const ATTEMPT_MS = 45_000;

/** For one request that may need a payment on another network. */
export function makeCrossChainPayer(opts: {
  service: CrossChainService;
  /** The wallet's party: what it has in credit at the service lowers the price. */
  payer: string;
  /** Adds the payment on Canton to a fetch, within the limits of the wallet. */
  paying: (transport: typeof globalThis.fetch) => typeof globalThis.fetch;
  fetch: typeof globalThis.fetch;
  /** The only payee: an address on Base or Solana. */
  expectedPayTo?: string | undefined;
  onPayment?: ((p: CrossChainPayment) => void) | undefined;
  /** 0 for a caller that counts on one signature per request. */
  rebuys?: number | undefined;
  sleep?: (ms: number) => Promise<void>;
}): CrossChainPayer {
  const { url } = opts.service;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  /** How every message about this seller begins. */
  let seller = "";
  let sent: Pick<CrossChainPayment, "paid" | "orderUrl"> | undefined;
  let bought: CrossChainPayment | undefined;

  const notPaid = (why: string, cause?: unknown): X402PaymentError => {
    const end = /nothing was charged/i.test(why) ? "" : ". Nothing was charged";
    return new X402PaymentError(`${seller} it could not be paid from Canton: ${why}${end}`, "NO_ACCEPTABLE_SCHEME", { cause });
  };
  const notConfirmed = (why: string, orderUrl: string | undefined, cause?: unknown): X402PaymentError => {
    const then =
      orderUrl === undefined ? "" : ` If this wallet was charged, that becomes credit for its next payments there. What became of it: ${orderUrl}`;
    return new X402PaymentError(
      `${seller} the service that pays it from Canton did not confirm the payment: ${why.replace(/\.$/, "")}. The seller got nothing.${then}`,
      "PAYMENT_UNCONFIRMED",
      { cause }
    );
  };

  /** The service gives one payment one answer however often it is sent, so a lost answer is asked for again. */
  const transport: typeof globalThis.fetch = async (input, init) => {
    const payment = new Headers(init?.headers).get(HEADER_PAYMENT_SIGNATURE_V2);
    if (payment !== null) sent = readSent(url, payment);
    for (let left = RESENDS; ; left--) {
      try {
        const limit = AbortSignal.timeout(ATTEMPT_MS);
        const res = await opts.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
        // Read here to the end, so that an answer cut short is asked for again.
        await res.clone().arrayBuffer();
        return res;
      } catch (err) {
        if (init?.signal?.aborted) throw err;
        if (left === 0) throw payment === null ? notPaid("it cannot be reached", err) : err;
        await sleep(RESEND_AFTER_MS);
      }
    }
  };
  const paying = opts.paying(transport);
  const buy = async (init: RequestInit): Promise<Response> => {
    let refused = false;
    for (let left = opts.rebuys ?? REBUYS; ; left--) {
      try {
        return await paying(url, init);
      } catch (err) {
        if (!(err instanceof X402PaymentError) || err.code !== "PAYMENT_REJECTED") {
          // Nothing was sent since the refusal, and that charged nothing.
          const unpaid = refused && sent === undefined && !init.signal?.aborted && !isNothingPaid(err);
          throw unpaid ? notPaid(messageOf(err)) : err;
        }
        const why = err.reason ?? err.message;
        const contention = why.includes(CONTENTION);
        if (left <= 0 || !(contention || why.startsWith(PRICE_CHANGED))) {
          throw notPaid(contention ? "Canton did not take the payment, most often because another one of this wallet used the same coin. Try again" : why);
        }
        refused = true;
        sent = undefined;
        await sleep(RESEND_AFTER_MS * (0.5 + Math.random()));
        init.signal?.throwIfAborted();
      }
    }
  };

  return {
    async payElsewhere(required, signal) {
      const offers = required.accepts.map(readOffer).filter((o) => o !== undefined);
      if (offers.length === 0) return undefined;
      const { expectedPayTo } = opts;
      const expected = offers.filter((o) => expectedPayTo === undefined || isPayee(o, expectedPayTo));
      if (expected.length === 0) {
        const paidAt = offers.map((o) => `${o.payTo} on ${o.on}`).join(" and ");
        throw new Error(`refusing to pay: the seller is paid at ${paidAt}, not at the expected ${expectedPayTo}`);
      }
      let refused: X402PaymentError | undefined;
      // The seller has minutes to take a payment on Base, and half a minute on Solana.
      for (const on of ["Base", "Solana"] as const) {
        const offer = expected.find((o) => o.on === on);
        if (offer === undefined) continue;
        seller = `this seller takes USDC on ${on}, not on Canton, and`;
        const res = await buy({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accepted: offer.terms, payer: opts.payer }),
          ...(signal ? { signal } : {}),
        }).catch((err: unknown) => {
          if (codeOf(err) === "PAYMENT_UNCONFIRMED") throw notConfirmed(messageOf(err), sent?.orderUrl, err);
          // The signer names the price on Canton only.
          if (/^refusing to sign/.test(messageOf(err))) {
            throw new Error(`${messageOf(err)}. The seller asks for ${formatUsdc(offer.usdc)} USDC on ${on}`);
          }
          throw err;
        });
        const { payload, message, order } = asRecord(await res.json().catch(() => undefined));
        const why = typeof message === "string" ? message : `it answered HTTP ${res.status}`;
        // Only a 402 says that a payment it got was not taken.
        if (sent === undefined) {
          // Nothing was charged: the service may still sell on the seller's other network.
          refused ??= notPaid(why);
          continue;
        }
        // A 410 without an order: Canton charged the payment, and the service has no record of it.
        if (res.status !== 200) throw notConfirmed(why, res.status === 410 && order === undefined ? undefined : sent.orderUrl);
        bought = {
          usdc: formatUsdc(offer.usdc),
          network: on,
          payTo: offer.payTo,
          ...sent,
          updateId: updateIdOf(res),
          until: Date.parse(String(asRecord(order)["until"])),
        };
        opts.onPayment?.(bought);
        if (!isPaymentFor(offer, asRecord(payload))) throw new Error("the service returned a payment that is not the one asked for");
        return {
          x402Version: 2,
          resource: required.resource,
          accepted: offer.accepted,
          payload,
          extensions: withPaymentId(required.extensions, payload),
        };
      }
      throw refused;
    },
    explain(err) {
      if (bought === undefined) return err;
      const location = err instanceof X402PaymentError ? err.location : undefined;
      return new X402PaymentError(`${messageOf(err)}.\n${describeCrossChainPayment(bought, false)}`, "PAYMENT_UNCONFIRMED", {
        cause: err,
        ...(location !== undefined ? { location } : {}),
      });
    },
  };
}

/** Letter case means something in an address on Solana. */
const isPayee = ({ on, payTo }: Offer, address: string): boolean =>
  on === "Base" ? payTo.toLowerCase() === address.toLowerCase() : payTo === address;

/** On Solana the seller has to read it: a transaction is opaque to this wallet. */
function isPaymentFor(offer: Offer, payload: Record<string, unknown>): boolean {
  if (offer.on === "Solana") return typeof payload["transaction"] === "string";
  const { to, value } = asRecord(payload["authorization"]);
  return isPayee(offer, String(to)) && value === String(offer.usdc);
}

/** What this wallet signed, from the payment itself. The service files the order
 *  under the hash of the Canton transaction. */
function readSent(url: string, payment: string): Pick<CrossChainPayment, "paid" | "orderUrl"> {
  const { accepted, payload } = decodeBase64Json<{ accepted: PaymentRequirements; payload: { preparedTxHash: string } }>(payment);
  const token = accepted.extra.instrumentId?.id ?? "Amulet";
  return {
    paid: `${trimZeros(atomicToDecimalCC(accepted.amount))} ${token === "Amulet" ? "CC" : token}`,
    orderUrl: new URL(`orders/${payload.preparedTxHash.slice(-64)}`, url).href,
  };
}

function updateIdOf(res: Response): string | undefined {
  try {
    const transaction = readPaymentResponseHeader<{ transaction?: unknown }>(res)?.transaction;
    return typeof transaction === "string" ? transaction : undefined;
  } catch {
    return undefined;
  }
}

/** The server's extensions, echoed as x402 v2 asks. A seller that takes a
 *  payment id gets one, so that a request sent twice is served once. */
function withPaymentId(extensions: Record<string, unknown> | undefined, payload: unknown): Record<string, unknown> | undefined {
  const declared = asRecord(extensions?.["payment-identifier"]);
  if (declared["info"] === undefined) return extensions;
  const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const info = { ...asRecord(declared["info"]), id: `pay_${hash.slice(0, 32)}` };
  return { ...extensions, "payment-identifier": { ...declared, info } };
}

function codeOf(err: unknown): string | undefined {
  return err instanceof X402PaymentError ? err.code : undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 5000n -> "0.005" */
function formatUsdc(usdc: bigint): string {
  const digits = String(usdc).padStart(7, "0");
  return trimZeros(`${digits.slice(0, -6)}.${digits.slice(-6)}`);
}

const trimZeros = (decimal: string): string => decimal.replace(/\.?0+$/, "");

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}
