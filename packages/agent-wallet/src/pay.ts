/**
 * makePayingFetch — a drop-in fetch that auto-pays x402 challenges from the
 * agent's self-custody wallet. Lazily creates the wallet on first use, then
 * wraps fetch so any 402 is paid (relay PREPARES a token-standard
 * TransferFactory_Transfer → verify-before-sign → sign locally → the signed
 * transaction rides INLINE in the payment payload for the facilitator to settle)
 * and the request retried. The agent just "fetches".
 */
import {
  wrapFetchWithCantonPayment,
  peekChosenRequirement,
  peekChosenTransferMethod,
} from "@ftptech/x402-canton-client";
import { assetMatches, type PaymentRequirements } from "@ftptech/x402-canton-core";
import { ensureWallet, type EnsureWalletOpts } from "./onboard.js";
import { makeRelaySigner } from "./relay-signer.js";
import {
  isTrustedRegistryAdmin,
  resolveSwapSymbol,
  resolveTrustedRegistryParties,
} from "./registry-parties.js";
import { makeCrossChainPayer, takesUsdcElsewhere, type CrossChainPayment, type CrossChainService } from "./cross-chain.js";
import { withPayLock } from "./pay-lock.js";
import { walletDir, type AgentWallet } from "./store.js";
import type { HashBindingOptions } from "./verify-prepared.js";

export interface PayOpts extends EnsureWalletOpts {
  /** @deprecated ignored; the relay sets the participant user. */
  userId?: string;
  /**
   * How to bind the relay-returned hash to the validated bytes before signing
   * each autopay transfer. Omitted → the env-resolved default, which is the REAL
   * conformant hash recompute (canton-hash.ts) unless CANTON_AGENT_TRUST_
   * RELAY_HASH opts into the escape hatch. Supply a `recomputeHash` to override.
   * See HashBindingOptions / verify-prepared.ts.
   */
  hashBinding?: HashBindingOptions;
  /** Retries of a network error while building the payment, before it is signed. Default 4. */
  maxPaymentRetries?: number;
  /** Re-sends of the same signed payment when the paid request is answered 5xx
   *  (the client's `paidResends`). Default 2; 0 disables. */
  paidResends?: number;
  /** Optional spend ceiling threaded into the relay signer: the MAX amount the
   *  signer will EVER sign for, as a Canton Coin decimal (e.g. "0.05"; the 402
   *  itself quotes atomic units). When set, the autopay REFUSES (fail closed,
   *  before any relay call) to sign a merchant-quoted
   *  amount above it, so an over-quoting (or MITM'd) merchant can never get the
   *  agent to sign a charge larger than the caller authorized. Omitted → no
   *  ceiling (the published MCP/pay path is unaffected when unset). */
  maxPaymentValue?: string;
  /** Per-instrument ceilings for registry tokens, keyed `"<admin>|<id>"`, in that
   *  token's own ledger Decimal (see makeRelaySigner). `maxPaymentValue` is
   *  denominated in Canton Coin and never caps a token. */
  maxPaymentValueByInstrument?: Readonly<Record<string, string>>;
  /** Optional expected-payee pin threaded into the relay signer: the ONLY
   *  recipient the signer will sign a transfer to. When set, the autopay REFUSES
   *  to sign if the 402's payTo is anything else (MITM'd-merchant defense).
   *  Omitted → no pin (legacy behavior). */
  expectedPayTo?: string;
  /**
   * Pay in the `accepts[]` entry whose asset matches this symbol (e.g.
   * `"USDCx"`, case-insensitive) when a 402 offers several. An explicitly
   * requested asset the 402 does not offer FAILS CLOSED (error naming the
   * offered instruments) — never a silent fallback to the merchant's first
   * entry. Omitted → today's "first compatible" default, unchanged. This
   * chooses which instrument to pay in; it is NOT consent to spend it: a
   * registry token still requires `CANTON_AGENT_PAYABLE_INSTRUMENTS`, and a
   * preferred-but-unconsented asset fails closed with the usual consent error.
   */
  preferAsset?: string;
  /**
   * The asset to pay in when the caller named none: this one when the 402
   * offers it, else the first compatible entry as before. Never fails on its
   * own. The MCP `pay` passes "CC", so an API that lists a token first is paid
   * in Canton Coin instead of refused for a token this wallet may not spend.
   * Ignored when `preferAsset` is set.
   */
  defaultAsset?: string;
  /**
   * Registry instruments this payment MAY be made in, as `"<admin>|<id>"`:
   * the consent `preferAsset` deliberately is not. Forwarded to the relay
   * signer; omitted → `CANTON_AGENT_PAYABLE_INSTRUMENTS` alone decides, as
   * before. Canton Coin needs no entry.
   */
  payableInstruments?: readonly string[];
  /** Forwarded to the relay signer: called for every transfer it signs
   *  (see makeRelaySigner `onSigned`). */
  onSigned?: (signed: { instrument: string; amount: string }) => void;
  /** Forwarded to the client: checks the URL that answered 402 before anything
   *  is signed, and each URL of the same origin the paid request is redirected
   *  to. Throw to refuse. */
  checkPaymentUrl?: (url: string) => void | Promise<void>;
  /** Pay sellers that take only USDC on Base or Solana through this service
   *  (cross-chain.ts). `expectedPayTo` is then the seller's address there.
   *  Omitted: such a 402 is refused. */
  crossChain?: CrossChainService;
  /** Called for every payment on another network that this wallet paid the service for. */
  onCrossChainPayment?: (payment: CrossChainPayment) => void;
}

/**
 * Build the `selectRequirements` tiebreaker for a preferred asset symbol, or
 * `undefined` when none is set (so the client keeps its default "first compatible
 * entry"). Matches by asset symbol (via the x402-ENVELOPE `assetMatches`) or the
 * structured `instrumentId.id`, case-insensitively. An EXPLICITLY requested
 * asset the 402 does not offer FAILS CLOSED with the offered list — silently
 * paying whatever the merchant listed first is exactly the surprise a payer who
 * named an instrument was trying to rule out. Pure + exported for unit testing.
 *
 * @param preferAsset - The asset symbol to prefer, e.g. `"USDCx"`, or undefined.
 * @returns A selector over the compatible candidates, or undefined.
 */
export function buildPreferAssetSelector(
  preferAsset: string | undefined,
  opts: { fallBackToFirst?: boolean } = {}
): ((cands: PaymentRequirements[]) => PaymentRequirements) | undefined {
  if (!preferAsset) return undefined;
  const want = preferAsset.toLowerCase();
  // A symbol this wallet knows is matched on WHAT IS PAID — the structured
  // instrumentId the signer acts on — never on the 402's free-text `asset`
  // label, which a merchant can set to anything. Otherwise `--asset USDCx`
  // (and a USDCx spend cap) could pick an entry labelled "USDCx" that actually
  // pays Canton Coin.
  // The MainNet registrar is baked in; on testnet/devnet the same symbol comes
  // from a registrar trusted through CANTON_AGENT_REGISTRY_TRUSTED_PARTIES, so the
  // instrument id from any TRUSTED registrar matches (an arbitrary admin still
  // does not), and the MainNet registrar's entry wins when both are offered.
  const known = resolveSwapSymbol(preferAsset);
  const exact = (a: PaymentRequirements): boolean => {
    const inst = a.extra?.instrumentId;
    return (
      known.kind === "registry" &&
      inst?.admin === known.instrument.admin &&
      inst?.id === known.instrument.id
    );
  };
  const matches = (a: PaymentRequirements): boolean => {
    const inst = a.extra?.instrumentId;
    if (known.kind === "registry") {
      return (
        inst?.id === known.instrument.id &&
        typeof inst.admin === "string" &&
        isTrustedRegistryAdmin(inst.admin, process.env)
      );
    }
    if (known.kind === "cc") {
      return inst?.id === "Amulet" && resolveTrustedRegistryParties(inst.admin, process.env).size === 0;
    }
    return (
      assetMatches(a.asset, preferAsset) ||
      a.asset.toLowerCase() === want ||
      inst?.id?.toLowerCase() === want
    );
  };
  return (cands: PaymentRequirements[]): PaymentRequirements => {
    const hit = cands.find(exact) ?? cands.find(matches);
    if (hit) return hit;
    // A default, not a choice: without it, the first entry as before.
    if (opts.fallBackToFirst && cands[0]) return cands[0];
    const offered = [
      ...new Set(
        cands.map((a) => {
          const inst = a.extra?.instrumentId;
          const name = inst?.id ?? a.asset;
          // The name asked for, under another issuer, is another token.
          return inst && name.toLowerCase() === want ? `${name} of ${inst.admin}` : name;
        })
      ),
    ].join(", ");
    throw new Error(
      `--asset ${preferAsset}: the 402 does not offer that instrument (offered: ${offered}). ` +
        `Pass one of those, or drop --asset to pay the first offered entry.`
    );
  };
}

/**
 * The accepts[] tiebreaker a paying fetch and a peek share: the preferred
 * asset when set (fails closed when not offered); else the default asset when
 * offered; else none (the first compatible entry).
 */
function assetSelector(
  opts: Pick<PayOpts, "preferAsset" | "defaultAsset">
): ((cands: PaymentRequirements[]) => PaymentRequirements) | undefined {
  return opts.preferAsset !== undefined
    ? buildPreferAssetSelector(opts.preferAsset)
    : buildPreferAssetSelector(opts.defaultAsset, { fallBackToFirst: true });
}

/**
 * What a paying fetch for `wallet` WOULD pay for this 402, without paying: the
 * accepts[] entry the same selection picks (same signer methods, same
 * preferred-asset tiebreaker as `makePayingFetchForWallet`), its payee, its
 * amount in atomic units, and whether it is a registry token.
 *
 * `registryInstrument` is undefined for Canton Coin, decided the way the signer
 * decides it: an admin that is a known registry is a token, anything else is
 * judged as Canton Coin (and its admin is later pinned to the DSO).
 *
 * `undefined` when the response is not a readable 402 or offers nothing this
 * wallet can pay. For a caller about to spend money on the strength of the
 * answer — funding the wallet first, say — that is a reason to stop.
 */
export function peekWalletPayment(
  response: Response,
  wallet: AgentWallet,
  opts: Pick<PayOpts, "preferAsset" | "defaultAsset"> = {}
):
  | {
      payTo: string;
      amountAtomic: string;
      registryInstrument?: { admin: string; id: string };
    }
  | undefined {
  const selectRequirements = assetSelector(opts);
  let chosen: PaymentRequirements | undefined;
  try {
    chosen = peekChosenRequirement(
      response,
      makeRelaySigner(wallet, {}),
      selectRequirements ? { selectRequirements } : {}
    );
  } catch {
    // A preferred asset the 402 does not offer throws in the selector; for a
    // peek that is "nothing payable", not an error to propagate.
    return undefined;
  }
  if (!chosen) return undefined;
  const inst = chosen.extra?.instrumentId;
  const isRegistry =
    inst !== undefined && resolveTrustedRegistryParties(inst.admin, process.env).size > 0;
  return {
    payTo: chosen.payTo,
    amountAtomic: chosen.amount,
    ...(isRegistry ? { registryInstrument: { admin: inst.admin, id: inst.id } } : {}),
  };
}

export async function makePayingFetch(
  opts: PayOpts
): Promise<typeof globalThis.fetch> {
  // `relayUrl` is the relay to pay through. An EXISTING wallet used to keep the
  // relay saved at `create` time and silently ignore this — so pointing a wallet
  // at another facilitator (a cut-over, a staging relay) still paid through the
  // old one. The saved wallet file is not changed; only this fetch uses it.
  const wallet = { ...(await ensureWallet(opts)), relayUrl: opts.relayUrl };
  // The file-backed wallet serializes concurrent pays via a directory mutex in
  // its home (cross-process safe), so pass the home as the lock dir — behavior
  // is identical to before this was extracted.
  return makePayingFetchForWallet(wallet, opts, walletDir());
}

/** The User-Agent a paid request carries when the caller sets none. Node's
 *  `fetch` sends `node`, and some APIs refuse that outright: Tradecraft's API
 *  answers 403 to `node` or to no User-Agent before it ever sends its 402
 *  (measured 2026-11-03). */
export const PAY_USER_AGENT = "canton-agent-wallet";

/** `fetch` that adds PAY_USER_AGENT when the request carries no User-Agent of
 *  its own; a caller's User-Agent is never replaced. */
export function withDefaultUserAgent(base: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (headers.has("user-agent")) return base(input, init);
    headers.set("user-agent", PAY_USER_AGENT);
    return base(input, { ...init, headers });
  };
}

/**
 * Like makePayingFetch but for a wallet OBJECT you already hold — a wallet
 * reconstructed in memory (`ensureWallet({ ephemeral: true })`, or a key a hosted
 * service keeps in its own store) that must be paid from without ever being
 * written to this process's home. `lockHome` is the directory for the per-wallet pay mutex; OMIT it
 * for an ephemeral wallet — a throwaway wallet does exactly one pay, so there is
 * no same-wallet concurrency to serialize and no home directory to lock in.
 */
export async function makePayingFetchForWallet(
  wallet: AgentWallet,
  opts: Pick<
    PayOpts,
    | "apiKey"
    | "hashBinding"
    | "maxPaymentRetries"
    | "paidResends"
    | "maxPaymentValue"
    | "maxPaymentValueByInstrument"
    | "expectedPayTo"
    | "preferAsset"
    | "defaultAsset"
    | "payableInstruments"
    | "onSigned"
    | "checkPaymentUrl"
    | "crossChain"
    | "onCrossChainPayment"
  >,
  lockHome?: string
): Promise<typeof globalThis.fetch> {
  const signerOpts = {
    apiKey: opts.apiKey,
    ...(opts.hashBinding ? { hashBinding: opts.hashBinding } : {}),
    ...(opts.maxPaymentValue !== undefined
      ? { maxPaymentValue: opts.maxPaymentValue }
      : {}),
    ...(opts.maxPaymentValueByInstrument !== undefined
      ? { maxPaymentValueByInstrument: opts.maxPaymentValueByInstrument }
      : {}),
    ...(opts.payableInstruments !== undefined
      ? { payableInstruments: opts.payableInstruments }
      : {}),
    ...(opts.onSigned !== undefined ? { onSigned: opts.onSigned } : {}),
  };
  const signer = makeRelaySigner(wallet, {
    ...signerOpts,
    ...(opts.expectedPayTo !== undefined ? { expectedPayTo: opts.expectedPayTo } : {}),
  });
  const selectRequirements = assetSelector(opts);
  // Both the probe and the paid retry go out with a User-Agent (the retry
  // keeps the caller's headers and goes through this same fetch).
  const fetchUa: typeof globalThis.fetch = (input, init) => withDefaultUserAgent(globalThis.fetch)(input, init);
  const clientOpts = {
    ...(opts.maxPaymentRetries !== undefined
      ? { maxPaymentRetries: opts.maxPaymentRetries }
      : {}),
    ...(opts.paidResends !== undefined ? { paidResends: opts.paidResends } : {}),
    ...(selectRequirements ? { selectRequirements } : {}),
  };
  const payingOpts = {
    ...clientOpts,
    ...(opts.checkPaymentUrl !== undefined ? { checkPaymentUrl: opts.checkPaymentUrl } : {}),
  };
  const { crossChain } = opts;
  let paying = wrapFetchWithCantonPayment(fetchUa, signer, payingOpts);
  if (crossChain !== undefined) {
    const serviceSigner = makeRelaySigner(wallet, {
      ...signerOpts,
      ...(crossChain.party !== undefined ? { expectedPayTo: crossChain.party } : {}),
    });
    paying = async (input, init) => {
      const payer = makeCrossChainPayer({
        service: crossChain,
        payer: wallet.party,
        paying: (transport) => wrapFetchWithCantonPayment(transport, serviceSigner, clientOpts),
        fetch: fetchUa,
        expectedPayTo: opts.expectedPayTo,
        onPayment: opts.onCrossChainPayment,
        rebuys: opts.maxPaymentRetries === 0 ? 0 : crossChain.rebuys,
      });
      try {
        return await wrapFetchWithCantonPayment(fetchUa, signer, { ...payingOpts, payElsewhere: payer.payElsewhere })(input, init);
      } catch (err) {
        throw payer.explain(err);
      }
    };
  }

  // Probe first WITHOUT the lock — only a request that actually challenges 402
  // enters the per-wallet queue, so non-paid traffic is never delayed. An
  // ephemeral wallet has no same-wallet concurrency and no home dir, so it always
  // skips the lock.
  //
  // METHOD-AWARE: the no-nonce transfer-factory path has no same-wallet
  // serialization constraint — each pay signs its OWN relay-prepared transfer
  // over holdings the relay reserves for it, so serializing them only throttles
  // throughput. (A wallet whose free holdings cannot cover both still gets the
  // same holding twice; the ledger refuses one before anything moves.)
  // We therefore peek the method the pay will actually use and SKIP the lock for
  // a recognized (transfer-factory) method; `undefined` ("can't tell" — a
  // non-402-shaped/unparseable challenge) falls through to serialize as a
  // fail-safe.
  return async function payingFetch(input, init) {
    // Probe on a copy of a Request: the probe reads its body, and the pay
    // below must still send it (it failed before signing, measured).
    const probe = await fetchUa(input instanceof Request ? input.clone() : input, init);
    if (probe.status !== 402) return probe;
    if (lockHome === undefined) return paying(input, init);
    // The peek must run the SAME selection as the paying fetch — including the
    // preferred-asset tiebreaker — or the lock decision could be made for one
    // accepts[] entry while a different one is paid. Today every compatible
    // entry is transfer-factory, so a divergence would be inert; pinning the
    // selector here keeps it inert when that stops being true.
    const method = peekChosenTransferMethod(
      probe,
      signer,
      selectRequirements ? { selectRequirements } : {}
    );
    // Only serialize when we cannot determine the method (fail-safe). A
    // recognized no-nonce method (transfer-factory) skips the lock, and so does
    // a payment on another network: what this wallet signs for it is a
    // transfer-factory one.
    const needsSerialization = method === undefined && !(crossChain && takesUsdcElsewhere(probe));
    if (!needsSerialization) return paying(input, init);
    return withPayLock(lockHome, () => paying(input, init));
  };
}

/** A JSON body goes out as JSON unless a content type is set: fetch labels a
 *  string body text/plain, and an API that reads JSON refuses that after the
 *  payment has settled. */
export function withJsonContentType(
  headers: Record<string, string> | undefined,
  body: string | undefined
): Record<string, string> | undefined {
  if (body === undefined) return headers;
  if (headers && Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) return headers;
  try {
    const v: unknown = JSON.parse(body);
    if (typeof v !== "object" || v === null) return headers;
  } catch {
    return headers;
  }
  return { ...headers, "content-type": "application/json" };
}
