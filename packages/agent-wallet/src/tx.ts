/**
 * Transfer primitives for the agent's self-custody wallet, all routed through
 * the relay: resolve the factory / accept context (the agent has no Scan
 * access), build the choice, sign the prepared-tx hash LOCALLY with the agent's
 * key, execute via the relay. The relay only prepares + forwards; it can never
 * sign, so it can never move the agent's funds.
 */
import { preparedHashingScheme, type PreparedHashingScheme } from "@ftptech/x402-canton-ledger";
import { signHashB64 } from "./keys.js";
import { resolveHashBinding } from "./hash-binding.js";
import { RelayHttpError, type OutgoingResult, type PendingResult, type RelayClient } from "./relay-client.js";
import type { AgentWallet } from "./store.js";
import {
  assertHashBinding,
  assertPreparedTransferMatches,
  assertPreparedSelfPreapproval,
  assertPreparedRegistrySelfPreapproval,
  PreparedTransferMismatchError,
  assertPreparedAcceptMatches,
  assertPreparedWithdrawMatches,
  assertPreparedTcCreateBatcher,
  assertPreparedTcCreateAllocation,
  assertPreparedTcFundAllocation,
  assertPreparedTcCreateOrders,
  assertPreparedTcCancelOrder,
  assertPreparedTcWithdrawalRequest,
  type TcCreateBatcherExpectation,
  type TcCreateAllocationExpectation,
  type TcFundAllocationExpectation,
  type TcCreateOrdersExpectation,
  type TcCancelOrderExpectation,
  type TcWithdrawalRequestExpectation,
  type HashBindingOptions,
  type PreparedTransferExpectation,
  type PreparedAcceptExpectation,
  type PreparedWithdrawExpectation,
  PreparedDecodeError,
  PreparedHashUnavailableError,
} from "./verify-prepared.js";
import { isTrustedRegistryAdmin, resolveTrustedRegistryParties } from "./registry-parties.js";
import { resolveTrustedDsoParty } from "./trusted-dso.js";

const TI_IFACE =
  "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction";

/**
 * The instrument id the agent's self-custody wallet pays in: Canton Coin is the
 * Splice "Amulet" instrument. This is CALLER INTENT — a fixed value the agent
 * knows independently of the relay — so it can be used as a trust anchor when
 * verifying the relay-prepared transfer. We deliberately do NOT anchor on the
 * relay-resolved instrument ADMIN (the DSO party), because trusting a
 * relay-supplied party as a whitelist is exactly the trust-boundary inversion a
 * compromised relay would exploit. The recipient is pinned to caller intent and
 * the instrument id to this constant; the admin is validated only positionally.
 */
const EXPECTED_INSTRUMENT_ID = "Amulet";

/**
 * The template the root `TransferFactory_Transfer` runs on, by family: also
 * CALLER INTENT. The choice is an interface choice, so its name says nothing
 * about the code that runs. Read off the MainNet captures in src/__fixtures__:
 * Canton Coin roots on the DSO's ExternalPartyAmuletRules; a DA Registry
 * Utility token on the receiver's TransferPreapproval when it settles direct,
 * on the AllocationFactory for an offer to a pool or a self-merge; Circle's USDC
 * on its transfer factory (a local ledger with their package). A look-alike
 * package can reuse these names, which is why core also binds what the
 * delivery consequence pays to the root.
 */
const AMULET_FACTORY_TEMPLATE = "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules";
const REGISTRY_FACTORY_TEMPLATES: readonly string[] = [
  "Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval",
  "Utility.Registry.App.V0.Service.AllocationFactory:AllocationFactory",
  "Circle.Stablecoin.Transfer.Factory:CircleStablecoinTransferFactory",
];

function factoryTemplates(registryInstrument: boolean | undefined): string | readonly string[] {
  return registryInstrument === true ? REGISTRY_FACTORY_TEMPLATES : AMULET_FACTORY_TEMPLATE;
}

/** Core's `dsoParty`: on the Canton Coin path the admin this wallet pins IS
 *  its trusted DSO (relay-signer's trustedDso, withdraw's and merge's
 *  resolveTrustedDsoParty), so core pins the root to it. A registry token is
 *  not Canton Coin even when its id is "Amulet". */
function cantonCoinDso(
  registryInstrument: boolean | undefined,
  admin: string | undefined
): { dsoParty: string } | Record<string, never> {
  return registryInstrument !== true && admin !== undefined ? { dsoParty: admin } : {};
}

/** Slack on the deadline transfer() writes into its own command. An honest
 *  relay forwards it unchanged; up to a minute later only extends how long an
 *  input nobody takes stays locked. */
const EXECUTE_BEFORE_SLACK_MS = 60_000;

/** The furthest ahead a caller may set transfer()'s deadline: until then a
 *  transfer the ledger never takes keeps its inputs locked. */
const EXECUTE_BEFORE_MAX_AHEAD_MS = 86_400_000;

/** The furthest ahead an honest relay sets a payment's deadline (its ceiling is
 *  at most an hour). Until then whoever holds the signed payment can execute it,
 *  also after the payer gave up on it. */
const PAY_EXECUTE_BEFORE_MAX_AHEAD_MS = 3_600_000;

function checkedExecuteBefore(ms: number, nowMs: number): number {
  if (!Number.isSafeInteger(ms) || ms <= nowMs || ms > nowMs + EXECUTE_BEFORE_MAX_AHEAD_MS) {
    throw new Error(
      `transfer(): executeBeforeMs must be a whole millisecond after now and at most 24 h ahead ` +
        `(got ${String(ms)}, now ${nowMs})`
    );
  }
  return ms;
}

function rid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * verify-before-sign spec for `prepareSignExecute`: a discriminated union so the
 * SAME prepare→sign→execute helper structurally validates the token-standard
 * `TransferFactory_Transfer` AND the `TransferInstruction_Accept` (claim)
 * prepared bytes — each with its own rigorous, fail-closed assertion. EVERY path
 * supplies a spec: even the claim path (funds-in) must structurally prove the
 * prepared transaction is an inbound accept (not a relay-injected outbound drain)
 * and bind the signed hash to those bytes, so a malicious relay can never get the
 * agent to blind-sign.
 */
type VerifySpec =
  | {
      kind: "cip56";
      expect: PreparedTransferExpectation;
      /** A registry-token transfer that did not opt into the offer shape (a
       *  plain withdraw): a refusal is re-checked as an offer, see
       *  RegistryOfferRefusedError. */
      registryOfferExplainable?: boolean;
    }
  | { kind: "accept"; expect: PreparedAcceptExpectation }
  | { kind: "withdraw"; expect: PreparedWithdrawExpectation }
  | TradecraftVerifySpec;

/** The Tradecraft queued-mode shapes (see core prepared-transfer.ts). */
export type TradecraftVerifySpec =
  | { kind: "tcBatcher"; expect: TcCreateBatcherExpectation }
  | { kind: "tcAllocation"; expect: TcCreateAllocationExpectation }
  | { kind: "tcFund"; expect: TcFundAllocationExpectation }
  | { kind: "tcOrders"; expect: TcCreateOrdersExpectation }
  | { kind: "tcCancel"; expect: TcCancelOrderExpectation }
  | { kind: "tcWithdrawal"; expect: TcWithdrawalRequestExpectation };

/**
 * prepare (relay) → VERIFY → sign hash (local key) → execute (relay) → updateId.
 *
 * When `verify` is supplied (any command that MOVES the agent's funds), the
 * EXACT `preparedTransaction` bytes that will be submitted to `execute` are
 * structurally decoded and checked to encode exactly the intended
 * sender/receiver/amount/(instrument|delegate) BEFORE the agent signs its hash,
 * and the hash is bound to those same bytes. This is the self-custody guarantee:
 * a compromised relay cannot get the agent to sign a command it did not author —
 * any tamper either fails structural validation here, or (since the participant
 * recomputes the hash from the submitted bytes on execute) produces a signature
 * that the participant rejects. We fail closed: if validation or hash binding
 * does not pass, we never sign. See `verify-prepared.ts`.
 *
 * SECURITY: `verify` is REQUIRED for EVERY path — no caller can reach
 * `signHashB64` without a structural gate. The claim path (accepting incoming
 * transfers) is NOT exempt: it passes `kind: "accept"`, which structurally
 * proves the prepared transaction is a single `TransferInstruction_Accept`
 * submitted by the agent and NOT a relay-injected outbound drain. `hashBinding`
 * is likewise threaded on every path and enforced fail-closed.
 */
async function prepareSignExecute(
  relay: RelayClient,
  wallet: AgentWallet,
  commands: unknown[],
  disclosedContracts: unknown[],
  verify: VerifySpec,
  hashBinding?: HashBindingOptions,
  /** Caller-intent synchronizer id to PREPARE on. When supplied we send it in
   *  the prepare body so the relay cannot silently fill its own — and the verify
   *  arm pins the SIGNED Metadata.synchronizer_id to it. Omitted for the claim
   *  (funds-in) path, whose accept carries no caller-intent domain. */
  synchronizerId?: string
): Promise<string> {
  const prep = await relay.submitPrepare({
    userId: "agent", // relay overrides with the participant (m2m) user
    commandId: rid("agent"),
    actAs: [wallet.party],
    commands,
    disclosedContracts,
    packageIdSelectionPreference: [],
    verboseHashing: false,
    // Pin the synchronizer to caller intent so the relay cannot prepare on (and
    // sign the agent onto) a domain of its choosing. The verify arm additionally
    // asserts the SIGNED Metadata.synchronizer_id equals this.
    ...(synchronizerId !== undefined ? { synchronizerId } : {}),
  });
  // Bind to the EXACT bytes we will submit (single source `prep`, no TOCTOU).
  const preparedTransaction = prep.preparedTransaction;
  // VERIFY-BEFORE-SIGN: never sign a relay-prepared command we didn't author.
  // `verify` is required on EVERY path (transfer/accept), so there is no branch
  // that reaches signHashB64 ungated.
  switch (verify.kind) {
    case "cip56":
      try {
        assertPreparedTransferMatches(preparedTransaction, verify.expect);
      } catch (e) {
        throw verify.registryOfferExplainable === true
          ? classifyRegistryOfferRefusal(e, preparedTransaction, verify.expect)
          : e;
      }
      break;
    case "accept":
      // claim path: structurally prove the prepared tx is a single inbound
      // TransferInstruction_Accept by the agent, not an outbound drain.
      assertPreparedAcceptMatches(preparedTransaction, verify.expect);
      break;
    case "withdraw":
      // reclaim path: the agent withdrawing its own registry offer, the value
      // coming back to it — never anything else under its signature.
      assertPreparedWithdrawMatches(preparedTransaction, verify.expect);
      break;
    case "tcBatcher":
      assertPreparedTcCreateBatcher(preparedTransaction, verify.expect);
      break;
    case "tcAllocation":
      assertPreparedTcCreateAllocation(preparedTransaction, verify.expect);
      break;
    case "tcFund":
      assertPreparedTcFundAllocation(preparedTransaction, verify.expect);
      break;
    case "tcOrders":
      assertPreparedTcCreateOrders(preparedTransaction, verify.expect);
      break;
    case "tcCancel":
      assertPreparedTcCancelOrder(preparedTransaction, verify.expect);
      break;
    case "tcWithdrawal":
      assertPreparedTcWithdrawalRequest(preparedTransaction, verify.expect);
      break;
    default: {
      // Exhaustive: a new VerifySpec arm without a check here must not compile.
      const never: never = verify;
      throw new PreparedTransferMismatchError(`unknown verify kind ${JSON.stringify(never)}`);
    }
  }
  // Hash binding: prove the hash we are about to sign is the hash OF THE BYTES
  // we just validated, not an opaque relay-chosen value. Without this a
  // compromised relay can return honest bytes + the hash of a tampered tx and
  // swap the bytes on the way to the participant. Fail closed: if the binding
  // cannot be established (no recompute available and no explicit opt-in to
  // trust the relay hash) we never sign. See verify-prepared.ts.
  await assertHashBinding(preparedTransaction, prep.hash, hashBinding ?? {});
  const signature = signHashB64(prep.hash, wallet.privateKeyPkcs8Pem);
  const exec = await relay.submitExecute({
    submissionId: rid("agent-exec"),
    preparedTransaction,
    hashingSchemeVersion: preparedHashingScheme(preparedTransaction),
    partySignatures: {
      signatures: [
        {
          party: wallet.party,
          signatures: [
            {
              format: "SIGNATURE_FORMAT_CONCAT",
              signature,
              signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
              signedBy: wallet.publicKeyFingerprint,
            },
          ],
        },
      ],
    },
    deduplicationPeriod: { Empty: {} },
  });
  return exec.updateId;
}

/**
 * prepare → verify → sign → execute for a Tradecraft queued-mode command. The
 * same gate as every other path: the relay-prepared bytes must pass the
 * shape's core assertion, and the signed hash must be bound to them, or
 * nothing is signed. Returns the updateId.
 */
export function executeTradecraftCommand(
  relay: RelayClient,
  wallet: AgentWallet,
  commands: unknown[],
  disclosedContracts: unknown[],
  verify: TradecraftVerifySpec,
  hashBinding?: HashBindingOptions,
  synchronizerId?: string
): Promise<string> {
  return prepareSignExecute(relay, wallet, commands, disclosedContracts, verify, hashBinding, synchronizerId);
}

/**
 * A registry-token transfer the relay prepared as a pending offer although the
 * caller did not opt into that shape (a plain withdraw). Thrown before signing,
 * and only when the same bytes pass the offer-shape check, whose root names the
 * intended sender, receiver, amount, inputs and instrument: the shape a receiver
 * without a TransferPreapproval for the token gets. Bytes that fail that check
 * too keep their original refusal: it may be evidence about the relay. `cause`
 * holds the strict refusal.
 */
export class RegistryOfferRefusedError extends PreparedTransferMismatchError {
  readonly receiver: string;
  readonly instrumentId: string;
  readonly instrumentAdmin: string | undefined;
  constructor(receiver: string, instrumentId: string, instrumentAdmin: string | undefined, cause: unknown) {
    super(
      `the relay prepared this ${instrumentId} transfer to ${receiver} as a pending offer, the shape a ` +
        `receiver without a ${instrumentId} TransferPreapproval gets. This transfer goes only as a direct ` +
        `transfer, so nothing was signed. If the receiver has no ${instrumentId} TransferPreapproval, it ` +
        `needs one` +
        (instrumentAdmin !== undefined
          ? ` (with canton-agent-wallet: preapproval --admin ${instrumentAdmin} --id ${instrumentId})`
          : "")
    );
    this.name = "RegistryOfferRefusedError";
    this.receiver = receiver;
    this.instrumentId = instrumentId;
    this.instrumentAdmin = instrumentAdmin;
    Object.defineProperty(this, "cause", { value: cause, enumerable: false, writable: true, configurable: true });
  }
}

/** Pure: re-runs the verifier on the same bytes with the offer shape admitted.
 *  See RegistryOfferRefusedError. */
function classifyRegistryOfferRefusal(
  e: unknown,
  preparedTransaction: string,
  expect: PreparedTransferExpectation
): unknown {
  if (!(e instanceof PreparedTransferMismatchError) || expect.allowRegistryOffer === true) return e;
  try {
    assertPreparedTransferMatches(preparedTransaction, { ...expect, allowRegistryOffer: true });
  } catch {
    return e;
  }
  return new RegistryOfferRefusedError(expect.receiver, expect.instrumentId, expect.instrumentAdmin, e);
}

/**
 * Send CC from the agent to `receiver`. Returns the ledger updateId.
 *
 * `opts.expectInstrumentId` overrides the asset the verifier pins the prepared
 * transfer to (defaults to Canton Coin / "Amulet"). It is CALLER INTENT, never
 * taken from the relay.
 */
export async function transfer(
  relay: RelayClient,
  wallet: AgentWallet,
  opts: {
    receiver: string;
    amount: string;
    meta?: Record<string, string>;
    expectInstrumentId?: string;
    /** Optional, caller-intent synchronizer id to PREPARE on and to pin the
     *  SIGNED Metadata.synchronizer_id to. When supplied, the relay cannot land
     *  the agent's signature on a domain of its choosing. */
    expectSynchronizerId?: string;
    /** Optional, independently-trusted instrument admin (DSO) to pin. When
     *  supplied it closes the unpinned-admin neutralization fully (the admin can
     *  no longer be aliased to an attacker and smuggled in as a consequence
     *  recipient). Omitted by default — the agent has no out-of-band DSO. */
    expectInstrumentAdmin?: string;
    /**
     * How to bind the relay-returned hash to the validated bytes before signing.
     * Defaults (when omitted) to fail-closed: a value-moving transfer refuses to
     * sign unless a `recomputeHash` is supplied or `trustRelayHash` is explicitly
     * set. See HashBindingOptions / verify-prepared.ts.
     */
    hashBinding?: HashBindingOptions;
    /**
     * EXPLICIT set of input holding cids to spend (caller intent). When omitted
     * (the default, e.g. a normal pay/withdraw) the full balance is read from the
     * relay and used. Supplied by `merge`, which self-transfers a SPECIFIC batch
     * of dust amulets — and whose whale wallets cannot be balance-enumerated
     * (that read is exactly what 413s), so it MUST bypass the relay.balance() read
     * here. The receiver is still pinned to caller intent by verify-before-sign,
     * so this only narrows which of the agent's OWN holdings fund the transfer.
     */
    inputHoldingCids?: string[];
    /** OUT-OF-BAND-trusted registry infra parties (operator / bridge) for a
     *  non-Amulet registry token — admitted by the foreign-party backstop. See
     *  registry-parties.ts. Empty/undefined for Amulet. */
    trustedRegistryParties?: ReadonlySet<string>;
    /** NON-Amulet registry instrument: only then is `instrumentId {admin,id}`
     *  sent to the relay's resolve (which rejects a non-registry admin like the
     *  DSO). For Amulet leave false — the relay resolves the DSO itself, and
     *  `expectInstrumentAdmin` still pins it in verify-before-sign. */
    registryInstrument?: boolean;
    /** Opt into the registry two-step transfer-offer shape (receiver has no
     *  preapproval) — threaded to verify-before-sign. Only a caller that means to
     *  send a registry token to a non-preapproved receiver (a swap to a pool) sets
     *  this. See PreparedTransferExpectation.allowRegistryOffer. */
    allowRegistryOffer?: boolean;
    /** The deadline to write into the command, in whole milliseconds: after now
     *  and at most 24 h ahead, else this throws before any relay call. The
     *  signed deadline must then equal it to the microsecond. Absent: now + 10
     *  minutes, with a minute of slack. */
    executeBeforeMs?: number | undefined;
    /** Sign only a one-step Canton Coin delivery through the receiver's
     *  TransferPreapproval: a tree that would leave a pending instruction, an
     *  offer or a lock is refused. For a receiver whose pending list nobody
     *  here can read or accept. */
    expectDirect?: boolean | undefined;
  }
): Promise<string> {
  // `/balance` enumerates AMULET holdings only (its filter names
  // Splice.Amulet:Amulet), so the default below can only ever produce Canton
  // Coin contract ids. Handing those to a registry token's factory is the same
  // shape of mistake as sending it an empty list — the registry is asked to
  // spend inputs that are not its instrument — and it is worse than an error
  // because nothing here says so. This entry point is exported from the
  // published package, so a caller has no way to know.
  //
  // Selecting registry inputs is the relay's job (it reads the HoldingV1
  // interface view for the instrument); this helper cannot do it. So it refuses
  // rather than guesses: name the holdings explicitly, or use the pay path that
  // resolves them properly.
  if (opts.registryInstrument === true && opts.inputHoldingCids === undefined) {
    throw new Error(
      "transfer(): registryInstrument needs explicit inputHoldingCids — the " +
        "default comes from /balance, which enumerates Amulet holdings only, " +
        "so it would hand a registry factory Canton Coin contract ids"
    );
  }
  const exactExecuteBeforeMs =
    opts.executeBeforeMs === undefined ? undefined : checkedExecuteBefore(opts.executeBeforeMs, Date.now());
  const inputHoldingCids =
    opts.inputHoldingCids ?? (await relay.balance(wallet.party)).holdings.map((h) => h.cid);
  const f = await relay.resolveTransferFactory({
    sender: wallet.party,
    receiver: opts.receiver,
    amount: opts.amount,
    // The registry needs to see the inputs to resolve the kind; the SV Scan
    // ignores them. Sent always: harmless for Amulet, required for a token.
    inputHoldingCids,
    ...(opts.meta ? { meta: opts.meta } : {}),
    // Non-Amulet CIP-56 ONLY: name the instrument so the relay resolves it on the
    // right registry. Amulet omits it (the relay rejects a non-registry admin like
    // the DSO); the DSO is still pinned in verify-before-sign via
    // `expectInstrumentAdmin`.
    ...(opts.registryInstrument &&
    opts.expectInstrumentId &&
    opts.expectInstrumentAdmin
      ? {
          instrumentId: {
            admin: opts.expectInstrumentAdmin,
            id: opts.expectInstrumentId,
          },
        }
      : {}),
  });
  const now = Date.now();
  const executeBeforeMs = exactExecuteBeforeMs ?? now + 600_000;
  const meta = opts.meta ?? {};
  const ex = {
    ExerciseCommand: {
      templateId: f.transferFactoryTemplateId,
      contractId: f.factoryId,
      choice: "TransferFactory_Transfer",
      choiceArgument: {
        expectedAdmin: f.instrumentId.admin,
        transfer: {
          sender: wallet.party,
          receiver: opts.receiver,
          amount: opts.amount,
          instrumentId: f.instrumentId,
          requestedAt: new Date(now - 2000).toISOString(),
          executeBefore: new Date(executeBeforeMs).toISOString(),
          inputHoldingCids,
          meta: { values: meta },
        },
        extraArgs: { context: f.choiceContextData, meta: { values: {} } },
      },
    },
  };
  return prepareSignExecute(
    relay,
    wallet,
    [ex],
    f.disclosedContracts,
    {
      kind: "cip56",
      ...(opts.registryInstrument === true && opts.allowRegistryOffer !== true
        ? { registryOfferExplainable: true }
        : {}),
      expect: {
        // Trust anchors are CALLER INTENT only — never the relay's resolve response:
        sender: wallet.party,
        receiver: opts.receiver,
        amount: opts.amount,
        instrumentId: opts.expectInstrumentId ?? EXPECTED_INSTRUMENT_ID,
        // Pin the exercise's target to the SAME factory cid we built the command
        // against, so a relay cannot resolve one factory to us then prepare the
        // exercise against another (resolve→prepare TOCTOU). Defense-in-depth on
        // top of the all-nodes party backstop.
        expectedContractId: f.factoryId,
        // That contract's template: the cid is the relay's answer, the
        // template family is ours.
        templateQualifiedName: factoryTemplates(opts.registryInstrument),
        ...cantonCoinDso(opts.registryInstrument, opts.expectInstrumentAdmin),
        // The rest of the command is ours too: the meta a swap's venue reads
        // its terms from (floor, buy token) and the deadline we set.
        meta,
        executeBeforeMaxMs: executeBeforeMs + EXECUTE_BEFORE_SLACK_MS,
        ...(exactExecuteBeforeMs !== undefined
          ? { executeBeforeExactUs: BigInt(exactExecuteBeforeMs) * 1000n }
          : {}),
        // Holdings the caller named, with an exact deadline (the send engine's
        // sends): it tells from those holdings whether the send landed, so the
        // transfer must spend exactly them.
        ...(exactExecuteBeforeMs !== undefined && opts.inputHoldingCids !== undefined
          ? { inputHoldingCidsExact: opts.inputHoldingCids }
          : {}),
        // Anything but an explicit false asks for it: a caller that meant
        // "direct" must never get a two-step transfer from a typo.
        ...(opts.expectDirect !== undefined && opts.expectDirect !== false ? { requireDirect: true } : {}),
        // Optional caller-intent pins (off by default — the agent has no out-of-
        // band DSO/domain in the base CC flow): the SIGNED synchronizer_id and
        // the instrument admin (DSO). When supplied they close the relay-chosen-
        // domain and unpinned-admin neutralization fully; always sanity-bound the
        // SIGNED timing metadata via nowMs.
        ...(opts.expectSynchronizerId !== undefined
          ? { synchronizerId: opts.expectSynchronizerId }
          : {}),
        ...(opts.expectInstrumentAdmin !== undefined
          ? { instrumentAdmin: opts.expectInstrumentAdmin }
          : {}),
        ...(opts.trustedRegistryParties !== undefined
          ? { trustedRegistryParties: opts.trustedRegistryParties }
          : {}),
        ...(opts.allowRegistryOffer === true ? { allowRegistryOffer: true } : {}),
        nowMs: Date.now(),
      },
    },
    opts.hashBinding,
    opts.expectSynchronizerId
  );
}

/**
 * transfer-factory ("V3") pay: PREPARE + VERIFY-BEFORE-SIGN + SIGN a relay-built
 * `TransferFactory_Transfer` to the merchant, and return the signed bytes for the
 * INLINE carriage — the x402 payment payload carries them, so any facilitator can
 * relay them at /settle. The relay stores nothing.
 *
 * Same security recipe as `prepareSignExecute` — `assertPreparedTransferMatches`
 * pins the relay-built transfer to CALLER INTENT (sender = self, receiver =
 * payTo, amount, instrument), then `assertHashBinding` proves the signed hash is
 * the hash of those validated bytes. It does not execute: the facilitator (not
 * the payer) is the submitter, and it does so later from the inline payload.
 */
export async function payViaTransferFactory(
  relay: RelayClient,
  wallet: AgentWallet,
  opts: {
    receiver: string;
    amount: string;
    executeBeforeSeconds?: number;
    /** Caller-intent instrument id to pin (default "Amulet"). */
    expectInstrumentId?: string;
    /** Optional independently-trusted instrument admin (DSO) to pin. */
    expectInstrumentAdmin?: string;
    hashBinding?: HashBindingOptions;
    /** Merchant-required memo (PaymentRequirements.extra.memo) to stamp into the
     *  relay-prepared transfer's `x402.memo` meta. Advisory / NOT money-critical:
     *  verify-before-sign deliberately does NOT pin the transfer meta (see the
     *  payPrepare call below), so a relay that alters/drops the memo can only make
     *  the merchant's /verify reject the payment — it can never redirect funds. */
    memo?: string;
    /** Venue-attribution meta to stamp into the relay-prepared transfer's meta
     *  alongside `x402.memo` (e.g. `{ "ftp/venue": "ftp/agentic-wallet" }`). Set by
     *  the signer for a registry-token payment (on by default, see venue.ts);
     *  advisory, forwarded to the relay's pay/prepare. Omitted → no venue tag. */
    venueMeta?: Record<string, string>;
    /** OUT-OF-BAND-trusted registry infra parties (operator / bridge) for a
     *  non-Amulet registry token — admitted by the foreign-party backstop. See
     *  registry-parties.ts. Empty/undefined for Amulet. */
    trustedRegistryParties?: ReadonlySet<string>;
    /** Whether this is a NON-Amulet registry instrument. Only then is
     *  `instrumentId {admin,id}` sent to the relay's pay/prepare so it resolves on
     *  that registry — the relay rejects a supplied admin that is not a configured
     *  registry (Amulet's DSO admin is not one). For Amulet leave false/undefined:
     *  the relay resolves the DSO itself, and `expectInstrumentAdmin` still pins
     *  the DSO in verify-before-sign (the two uses are deliberately decoupled). */
    registryInstrument?: boolean;
  }
): Promise<{
  payerParty: string;
  txHash: string;
  /** `txHash` re-encoded as the scheme's hex wire form. */
  preparedTxHashHex: string;
  /** The signed prepared transaction bytes the payment payload carries inline. */
  preparedTransactionBytes: Uint8Array;
  signatureB64: string;
  hashingSchemeVersion: PreparedHashingScheme;
}> {
  const prep = await relay.payPrepare({
    party: wallet.party,
    receiver: opts.receiver,
    amount: opts.amount,
    ...(opts.executeBeforeSeconds !== undefined
      ? { executeBeforeSeconds: opts.executeBeforeSeconds }
      : {}),
    ...(opts.memo !== undefined ? { memo: opts.memo } : {}),
    ...(opts.venueMeta && Object.keys(opts.venueMeta).length > 0
      ? { venueMeta: opts.venueMeta }
      : {}),
    // Non-Amulet CIP-56 ONLY: name the instrument so the relay resolves it on the
    // token's registry (needs both halves). For Amulet this is omitted — the relay
    // rejects a supplied admin that is not a configured registry (the DSO is not
    // one), and the DSO is still pinned in verify-before-sign via
    // `expectInstrumentAdmin` below.
    ...(opts.registryInstrument &&
    opts.expectInstrumentId &&
    opts.expectInstrumentAdmin
      ? {
          instrumentId: {
            admin: opts.expectInstrumentAdmin,
            id: opts.expectInstrumentId,
          },
        }
      : {}),
  });
  const preparedTransaction = prep.preparedTransaction;
  // VERIFY-BEFORE-SIGN: never sign a relay-prepared transfer we didn't intend.
  assertPreparedTransferMatches(preparedTransaction, {
    sender: wallet.party,
    receiver: opts.receiver,
    amount: opts.amount,
    instrumentId: opts.expectInstrumentId ?? EXPECTED_INSTRUMENT_ID,
    // The root's template by family; core binds the delivery to the root.
    templateQualifiedName: factoryTemplates(opts.registryInstrument),
    ...cantonCoinDso(opts.registryInstrument, opts.expectInstrumentAdmin),
    ...(opts.expectInstrumentAdmin !== undefined
      ? { instrumentAdmin: opts.expectInstrumentAdmin }
      : {}),
    ...(opts.trustedRegistryParties !== undefined
      ? { trustedRegistryParties: opts.trustedRegistryParties }
      : {}),
    executeBeforeMaxMs: Date.now() + PAY_EXECUTE_BEFORE_MAX_AHEAD_MS + EXECUTE_BEFORE_SLACK_MS,
    nowMs: Date.now(),
  });
  // Hash binding: the hash we sign MUST be the hash of the validated bytes.
  await assertHashBinding(preparedTransaction, prep.txHash, opts.hashBinding ?? {});
  const signature = signHashB64(prep.txHash, wallet.privateKeyPkcs8Pem);

  // Hand the caller the signed bytes. Nothing is sent back to the relay — it
  // stored nothing, and the payment payload carries the transaction. Both legs
  // of verify-before-sign already ran above, so what is returned here is bytes
  // this wallet validated and a signature over the hash OF those bytes.
  return {
    payerParty: wallet.party,
    txHash: prep.txHash,
    preparedTransactionBytes: Buffer.from(preparedTransaction, "base64"),
    // Canton hands us the hash BASE64; the scheme's wire form is hex. The
    // conversion is explicit here rather than guessed by the encoder, because
    // a value that is valid in both alphabets must never be auto-detected.
    preparedTxHashHex: Buffer.from(prep.txHash, "base64").toString("hex"),
    signatureB64: signature,
    hashingSchemeVersion: preparedHashingScheme(preparedTransaction),
  };
}

/**
 * True when a relay prepare/execute failure is a STALE input-holding rejection:
 * the participant reports the chosen input contract already archived
 * (`UNKNOWN_CONTRACT_SYNCHRONIZERS` / "have been archived") OR unresolvable
 * (`CONTRACT_NOT_FOUND` / "Contract could not be found"). This is TRANSIENT: the
 * caller's cid list (relay `/balance` ACS read, or a lagging Scan snapshot) named
 * a holding the ledger no longer has, e.g.
 *   - a prior allocate whose execute timed out but still committed (archived), or
 *   - a `merge` REPEAT run whose whale pass re-enumerates the SAME daily Scan
 *     snapshot (refreshed ~12:00Z) and so references cids a PREVIOUS run already
 *     consumed. Those cids resolve to nothing at
 *     `/v2/interactive-submission/prepare`, which the relay surfaces as a 502
 *     whose detail carries `HTTP 404 [CONTRACT_NOT_FOUND: Contract could not be
 *     found with id 005e…]`.
 * The caller re-reads/skips + continues rather than failing the whole run. Walks
 * the error + `cause` chain (the relay wraps the participant 4xx as a 502 with the
 * detail in the message/cause; RelayHttpError's message string carries it too).
 * @internal
 */
export function isStaleInputHoldingError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur && depth < 6; depth++) {
    const e = cur as { message?: unknown; detail?: unknown; cause?: unknown };
    const hay = `${typeof e.message === "string" ? e.message : ""} ${
      typeof e.detail === "string" ? e.detail : ""
    }`;
    if (
      /UNKNOWN_CONTRACT_SYNCHRONIZERS|have been archived|CONTRACT_NOT_FOUND|Contract could not be found|INACTIVE_CONTRACTS|inactive contract/i.test(
        hay
      )
    )
      return true;
    cur = e.cause;
  }
  return false;
}

/** What `claimAll` does with one pending row. */
export type PendingVerdict =
  | { kind: "expired" }
  | { kind: "untrusted"; admin: string }
  | { kind: "claimable"; registryAdmin?: string };

/**
 * How `claimAll` treats a pending row, exported so a caller can say what a
 * claim would accept without running one.
 *
 * Expired: the relay reports executeBefore and it has passed; the ledger would
 * refuse the accept.
 *
 * Canton Coin is recognised by the LOCAL DSO anchor (`trustedDso`), not by the
 * row's own label: a registrar that names a token "Amulet" is still a
 * registrar. Without a known DSO for this network the id is all there is to go
 * on. /pending names the instrument on every row (for Canton Coin it is the
 * DSO + "Amulet"), and a registry instruction's accept context lives on ITS
 * registry, so `registryAdmin` is set only for a registry token.
 *
 * Untrusted: the trust anchor for a registry claim is LOCAL (the baked-in
 * table or the operator's env), never the relay's row. A registrar this wallet
 * has no anchor for cannot be verified — the honest accept names the registry
 * operator and bridge, which verify would rightly call foreign — so the row is
 * skipped instead of being prepared and refused (a refusal is treated as
 * evidence about the relay and stops the loop).
 */
export function classifyPending(
  p: PendingResult["pending"][number],
  trustedDso: string | undefined,
  nowMs: number,
  env: NodeJS.ProcessEnv = process.env
): PendingVerdict {
  if (p.executeBefore !== undefined && Date.parse(p.executeBefore) <= nowMs) {
    return { kind: "expired" };
  }
  const isCantonCoin =
    p.instrumentId === undefined ||
    (p.instrumentId.id === "Amulet" &&
      (trustedDso === undefined || p.instrumentId.admin === trustedDso));
  if (isCantonCoin) return { kind: "claimable" };
  const admin = p.instrumentId!.admin;
  if (!isTrustedRegistryAdmin(admin, env)) return { kind: "untrusted", admin };
  return { kind: "claimable", registryAdmin: admin };
}

/**
 * Accept every pending incoming transfer (e.g. the agent's initial funding).
 *
 * SECURITY: even though this path is funds-IN, it is NOT exempt from
 * verify-before-sign. A malicious relay returning an OUTBOUND drain
 * (CreateTransferCommand / TransferFactory_Transfer sending the agent's balance
 * to an attacker) instead of the accept the agent built would otherwise be
 * blind-signed. We pass `kind: "accept"`, which structurally proves the prepared
 * transaction is a single `TransferInstruction_Accept` submitted by the agent —
 * any outbound leg is rejected — and we bind the signed hash to those bytes
 * (fail-closed by default, exactly like the other paths). `opts.hashBinding`
 * lets a programmatic caller supply a participant-conformant recompute; the CLI
 * resolves it from the environment (default fail-closed).
 */
export async function claimAll(
  relay: RelayClient,
  wallet: AgentWallet,
  opts: {
    hashBinding?: HashBindingOptions | undefined;
    /** Asked about each row when the loop reaches it, so a row that became
     *  someone else's to accept while earlier rows were claimed is still seen.
     *  Only an answer of `false` lets the row be claimed: anything else, a
     *  throw included, leaves it pending and is counted in skippedByCaller.
     *  The accept of a row it lets through is held to that row: its cid,
     *  sender, amount and executeBefore (to the microsecond), or nothing is
     *  signed. A row that does not name all three, or a Canton Coin row on a
     *  network with no trusted DSO, is not accepted and is listed in `failed`. */
    skip?: ((p: PendingResult["pending"][number]) => Promise<boolean>) | undefined;
  } = {}
): Promise<{
  claimed: number;
  updateIds: string[];
  /** Instructions left alone because their executeBefore has passed; the
   *  ledger would refuse the accept, so attempting it only burns a prepare. */
  skippedExpired: number;
  /** Instructions whose accept failed, or (with `skip`) that could not be held
   *  to their row; the others were still attempted. */
  failed: Array<{ cid: string; error: string }>;
  /** Offers of a token whose registrar this wallet has no trust anchor for
   *  (KNOWN_REGISTRY_TRUSTED_PARTIES / CANTON_AGENT_REGISTRY_TRUSTED_PARTIES).
   *  The agent cannot refuse to be SENT a token, but it refuses to ACT on one
   *  it cannot verify: such a row is left alone, named here, and never
   *  reaches prepare — so an honest-but-unanchored offer cannot trip
   *  verify-before-sign and stop the Canton Coin rows behind it. */
  skippedUntrusted: Array<{ cid: string; admin: string }>;
  /** Rows `opts.skip` kept back; 0 without it. */
  skippedByCaller: number;
}> {
  const hashBinding = opts.hashBinding ?? resolveHashBinding();
  const { pending } = await relay.pending(wallet.party);
  const updateIds: string[] = [];
  const failed: Array<{ cid: string; error: string }> = [];
  const skippedUntrusted: Array<{ cid: string; admin: string }> = [];
  const trustedDso = resolveTrustedDsoParty(process.env, wallet.network);
  let skippedExpired = 0;
  let skippedByCaller = 0;
  const nowMs = Date.now();
  for (const p of pending) {
    if (opts.skip !== undefined && !(await callerLetsClaim(opts.skip, p))) {
      skippedByCaller += 1;
      continue;
    }
    // ONE BAD INSTRUCTION MUST NOT BLOCK THE REST. This loop used to throw on
    // the first failure, and pending is ordered oldest-first — so a single
    // expired offer (the ledger answers deadline-exceeded to its accept) made
    // every newer, perfectly claimable one unreachable. Measured live: three
    // expired USDCx offers ahead of one live one, claim failed, balance stayed
    // 0. Expired and unanchored rows are skipped up front (classifyPending);
    // anything else that fails is recorded and the loop goes on.
    const verdict = classifyPending(p, trustedDso, nowMs);
    if (verdict.kind === "expired") {
      skippedExpired += 1;
      continue;
    }
    if (verdict.kind === "untrusted") {
      skippedUntrusted.push({ cid: p.cid, admin: verdict.admin });
      continue;
    }
    const { registryAdmin } = verdict;
    // With `skip` the accept is held to the row it judged (ruling OD30): the
    // relay that listed the row also prepares the accept, and could otherwise
    // hand back the accept of an instruction the skip kept back.
    const pin = opts.skip !== undefined ? rowPin(p, registryAdmin, trustedDso) : undefined;
    if (typeof pin === "string") {
      failed.push({ cid: p.cid, error: pin });
      continue;
    }
    try {
    const ctx = await relay.resolveAccept({
      instructionCid: p.cid,
      ...(registryAdmin !== undefined ? { instrumentAdmin: registryAdmin } : {}),
    });
    const ex = {
      ExerciseCommand: {
        templateId: TI_IFACE,
        contractId: p.cid,
        choice: "TransferInstruction_Accept",
        choiceArgument: {
          extraArgs: { context: ctx.choiceContextData, meta: { values: {} } },
        },
      },
    };
    updateIds.push(
      await prepareSignExecute(
        relay,
        wallet,
        [ex],
        ctx.disclosedContracts,
        // VERIFY-before-sign: the prepared tx MUST be a single inbound accept by
        // the agent — never a relay-injected outbound drain.
        {
          kind: "accept",
          expect: {
            selfParty: wallet.party,
            nowMs: Date.now(),
            // A registry claim DECLARES its token: that is what admits the
            // registry two-step accept node, and the offer and the created
            // holding are then held to the registrar. A Canton Coin claim keeps
            // the Amulet-only whitelist and, when the network's DSO is known,
            // is held to it (the instruction the DSO signed must pay the agent).
            ...(registryAdmin !== undefined
              ? {
                  instrumentAdmin: registryAdmin,
                  trustedRegistryParties: resolveTrustedRegistryParties(registryAdmin, process.env),
                }
              : trustedDso !== undefined
                ? { dsoParty: trustedDso }
                : {}),
            ...(pin !== undefined ? pin : {}),
          },
        },
        hashBinding
      )
    );
    } catch (err) {
      // NOT EVERY FAILURE IS ONE ROW'S PROBLEM. prepareSignExecute runs
      // submitPrepare → verify-before-sign → hash-binding → sign → execute.
      // A refusal from the VERIFY step means the relay handed back bytes that
      // are not the accept we asked for — a drain, a tampered hash, an
      // unbindable binding. That is evidence about the RELAY, not about this
      // instruction, and the next row would be prepared by the same relay. It
      // must stop the whole claim, exactly as before; the security suites pin
      // that ("REJECTS an OUTBOUND DRAIN", "REFUSES with NO binding"). Only a
      // failure AFTER an honest transaction was signed — the ledger refusing
      // it, a transport error — is isolated to its row.
      if (
        err instanceof PreparedTransferMismatchError ||
        err instanceof PreparedDecodeError ||
        err instanceof PreparedHashUnavailableError
      ) {
        throw err;
      }
      failed.push({ cid: p.cid, error: err instanceof Error ? err.message : String(err) });
    }
  }
  // `claimed` is what actually landed, not what was pending — the old value
  // reported every row as claimed even when the call had thrown.
  return { claimed: updateIds.length, updateIds, skippedExpired, failed, skippedUntrusted, skippedByCaller };
}

async function callerLetsClaim(
  skip: (p: PendingResult["pending"][number]) => Promise<boolean>,
  p: PendingResult["pending"][number]
): Promise<boolean> {
  try {
    return (await skip(p)) === false;
  } catch {
    return false;
  }
}

/** A Daml Time as the relay lists it (ISO 8601 in UTC, up to microseconds:
 *  "2026-08-23T13:06:39.281843Z"), in microseconds; undefined for any other
 *  form, so a deadline that cannot be read exactly is never guessed. */
function isoInstantMicros(iso: string): bigint | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/.exec(iso);
  if (m === null) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  // Date.UTC rolls an impossible date over (February 30 is March 2): refuse it.
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== iso.slice(0, 19)) return undefined;
  return BigInt(ms) * 1000n + BigInt((m[7] ?? "").padEnd(6, "0"));
}

/** What claimAll with `skip` holds an accept to: the row the skip judged. A
 *  string says why the row cannot be held to it, so it is not accepted. */
function rowPin(
  p: PendingResult["pending"][number],
  registryAdmin: string | undefined,
  trustedDso: string | undefined
): { instructionCid: string; expectTransfer: { sender: string; amount: string; executeBeforeUs: bigint } } | string {
  const executeBeforeUs = typeof p.executeBefore === "string" ? isoInstantMicros(p.executeBefore) : undefined;
  if (typeof p.sender !== "string" || p.sender === "" || typeof p.amount !== "string" || p.amount === "" || executeBeforeUs === undefined) {
    return "not accepted: the pending row does not name the sender, amount and executeBefore to hold the accept to";
  }
  // A Canton Coin instruction is read, and so held to the row, only with the DSO.
  if (registryAdmin === undefined && trustedDso === undefined) {
    return "not accepted: no trusted DSO for this network to hold the accept to (set CANTON_AGENT_DSO_PARTY)";
  }
  return { instructionCid: p.cid, expectTransfer: { sender: p.sender, amount: p.amount, executeBeforeUs } };
}

/** The instruction named to acceptTransferInstruction is not in this wallet's
 *  pending list: taken, withdrawn, expired or never there. */
export class InstructionNotPendingError extends Error {
  constructor(readonly cid: string) {
    super(`transfer instruction ${cid} is not pending for this wallet, so there is nothing to accept`);
    this.name = "InstructionNotPendingError";
  }
}

/**
 * Accept ONE named Canton Coin transfer instruction. Before signing, the accept
 * is held to that instruction, to the sender, amount and deadline (to the
 * microsecond) the caller expects of it, to this wallet as its receiver and to
 * the network's DSO. The instruction must be in the pending list first: absent,
 * nothing is resolved or prepared. Relay errors propagate as they are, so a
 * 503's body keeps the submission id this call sent.
 */
export async function acceptTransferInstruction(
  relay: RelayClient,
  wallet: AgentWallet,
  instructionCid: string,
  opts: {
    expect: { sender: string; amount: string; executeBeforeUs: bigint };
    hashBinding?: HashBindingOptions | undefined;
  }
): Promise<{ updateId: string }> {
  const dsoParty = resolveTrustedDsoParty(process.env, wallet.network);
  if (dsoParty === undefined) {
    throw new PreparedTransferMismatchError(
      `accept: no trusted DSO party for network ${JSON.stringify(wallet.network)} — set ` +
        `CANTON_AGENT_DSO_PARTY; the instruction cannot be held to the DSO without it, so nothing is signed`
    );
  }
  // Core compares the deadline only when one is given: without this a caller
  // passing no bigint would lose the microsecond pin without noticing.
  if (typeof opts.expect.executeBeforeUs !== "bigint") {
    throw new TypeError("acceptTransferInstruction(): expect.executeBeforeUs must be a bigint, in microseconds");
  }
  const { pending } = await relay.pending(wallet.party);
  if (!pending.some((p) => p.cid === instructionCid)) throw new InstructionNotPendingError(instructionCid);
  const ctx = await relay.resolveAccept({ instructionCid });
  const ex = {
    ExerciseCommand: {
      templateId: TI_IFACE,
      contractId: instructionCid,
      choice: "TransferInstruction_Accept",
      choiceArgument: {
        extraArgs: { context: ctx.choiceContextData, meta: { values: {} } },
      },
    },
  };
  const updateId = await prepareSignExecute(
    relay,
    wallet,
    [ex],
    ctx.disclosedContracts,
    {
      kind: "accept",
      expect: {
        selfParty: wallet.party,
        nowMs: Date.now(),
        dsoParty,
        instructionCid,
        expectTransfer: {
          sender: opts.expect.sender,
          amount: opts.expect.amount,
          executeBeforeUs: opts.expect.executeBeforeUs,
        },
      },
    },
    opts.hashBinding ?? resolveHashBinding()
  );
  return { updateId };
}

/** The status of a registry offer still waiting on its receiver. */
const PENDING_RECEIVER_ACCEPTANCE = "TransferPendingReceiverAcceptance";
/** How long past executeBefore an offer must be before it is withdrawn, so a
 *  clock a little ahead of the ledger's never races a receiver's last accept. */
const RECLAIM_MARGIN_MS = 60_000;

/**
 * Withdraw this wallet's own registry offers that the receiver never took and
 * can no longer take (executeBefore has passed). Until withdrawn, such an offer
 * keeps its input locked: a swap venue that left a token sell untaken (MainNet,
 * 24.10) stranded the input there, visible in the balance and unspendable.
 *
 * Only offers a minute past their executeBefore are withdrawn, so the receiver
 * cannot be racing to accept one. The relay's row only nominates: each withdraw
 * is verified before signing (`kind: "withdraw"`) against the signed bytes —
 * the offer is the registrar's, sent by the agent, its executeBefore past, and
 * the value comes back to the agent. A verify refusal stops the run (evidence
 * about the relay, as in claimAll); a ledger failure is recorded and the
 * others still go.
 *
 * A relay that predates `/outgoing` answers 404: `supported: false`, nothing done.
 */
export async function reclaimExpiredOffers(
  relay: RelayClient,
  wallet: AgentWallet,
  opts: { hashBinding?: HashBindingOptions; nowMs?: number } = {}
): Promise<{
  supported: boolean;
  reclaimed: Array<{ cid: string; amount?: string; instrument: string; updateId: string }>;
  /** Offers still inside their window: the receiver may yet take them. */
  waiting: Array<{ cid: string; amount?: string; instrument: string; executeBefore?: string }>;
  failed: Array<{ cid: string; error: string }>;
  /** Offers of a token whose registrar this wallet has no trust anchor for:
   *  their withdraw cannot be verified, so they are left alone. */
  skippedUntrusted: Array<{ cid: string; admin: string }>;
}> {
  const hashBinding = opts.hashBinding ?? resolveHashBinding();
  const result = {
    supported: true,
    reclaimed: [] as Array<{ cid: string; amount?: string; instrument: string; updateId: string }>,
    waiting: [] as Array<{ cid: string; amount?: string; instrument: string; executeBefore?: string }>,
    failed: [] as Array<{ cid: string; error: string }>,
    skippedUntrusted: [] as Array<{ cid: string; admin: string }>,
  };
  let rows: OutgoingResult["outgoing"];
  try {
    rows = (await relay.outgoing(wallet.party)).outgoing;
  } catch (err) {
    if (err instanceof RelayHttpError && err.status === 404) return { ...result, supported: false };
    throw err;
  }
  const nowMs = opts.nowMs ?? Date.now();
  for (const o of rows) {
    if (o.status !== undefined && o.status !== PENDING_RECEIVER_ACCEPTANCE) continue;
    const instrument = o.instrumentId.id;
    const amount = o.amount !== undefined ? { amount: o.amount } : {};
    // An unreadable deadline is not "expired": it waits, never withdrawn on a NaN.
    const deadline = o.executeBefore === undefined ? NaN : Date.parse(o.executeBefore);
    if (!Number.isFinite(deadline) || deadline + RECLAIM_MARGIN_MS > nowMs) {
      result.waiting.push({ cid: o.cid, instrument, ...amount, ...(o.executeBefore ? { executeBefore: o.executeBefore } : {}) });
      continue;
    }
    const admin = o.instrumentId.admin;
    if (!isTrustedRegistryAdmin(admin, process.env)) {
      result.skippedUntrusted.push({ cid: o.cid, admin });
      continue;
    }
    try {
      const ctx = await relay.resolveWithdraw({ instructionCid: o.cid, instrumentAdmin: admin });
      const ex = {
        ExerciseCommand: {
          templateId: TI_IFACE,
          contractId: o.cid,
          choice: "TransferInstruction_Withdraw",
          choiceArgument: {
            extraArgs: { context: ctx.choiceContextData, meta: { values: {} } },
          },
        },
      };
      const updateId = await prepareSignExecute(
        relay,
        wallet,
        [ex],
        ctx.disclosedContracts,
        {
          kind: "withdraw",
          expect: {
            selfParty: wallet.party,
            instructionCid: o.cid,
            instrumentAdmin: admin,
            trustedRegistryParties: resolveTrustedRegistryParties(admin, process.env),
            // The SIGNED executeBefore, not the relay's row, decides.
            onlyIfExpiredAt: nowMs - RECLAIM_MARGIN_MS,
            nowMs: Date.now(),
          },
        },
        hashBinding
      );
      result.reclaimed.push({ cid: o.cid, instrument, ...amount, updateId });
    } catch (err) {
      if (
        err instanceof PreparedTransferMismatchError ||
        err instanceof PreparedDecodeError ||
        err instanceof PreparedHashUnavailableError
      ) {
        throw err;
      }
      result.failed.push({ cid: o.cid, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/**
 * SELF-PROVISION a merchant TransferPreapproval so this wallet's incoming
 * transfer-factory ("V3") payments settle DIRECT (1-tx) instead of Pending.
 * The merchant is BOTH provider and receiver (single controller), so it signs
 * with its OWN key — no facilitator CanActAs delegation, no operator token.
 *
 * The wallet must already hold a little CC (the choice burns a small fee from
 * the merchant's own Amulet). VERIFY-BEFORE-SIGN: the relay-prepared transaction
 * is refused unless it is exactly a single-root self-preapproval (see
 * assertPreparedSelfPreapproval).
 */
/** Backoff for the self-provision stale-input retry (same shape as the pay
 *  path's withStaleInputRetry). Bounded — bubbles up after the last attempt. */
const SELF_PREAPPROVAL_STALE_BACKOFF_MS = [1000, 2000, 4000, 8000, 12000];

export async function selfProvisionPreapproval(
  relay: RelayClient,
  wallet: AgentWallet,
  opts?: {
    expiresAt?: string;
    hashBinding?: HashBindingOptions;
    /** The network's DSO, out of band. Defaults to resolveTrustedDsoParty for
     *  the wallet's network; without one the relay-built tree cannot be
     *  verified and nothing is signed. */
    dso?: string;
  },
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms))
): Promise<{ updateId: string }> {
  // ONE attempt: relay builds the CreateTransferPreapproval over the merchant's
  // CURRENT fee-input Amulet cids (prepare), the merchant signs, the relay
  // executes (commit).
  const dso = opts?.dso ?? resolveTrustedDsoParty(process.env, wallet.network);
  if (dso === undefined) {
    throw new PreparedTransferMismatchError(
      `self-preapproval: no trusted DSO party for network ${JSON.stringify(wallet.network)} — ` +
        `set CANTON_AGENT_DSO_PARTY (or pass --admin <DSO>); the relay-built transaction cannot ` +
        `be verified without it, so nothing is signed`
    );
  }
  const attempt = async (): Promise<{ updateId: string }> => {
    const prep = await relay.preapprovalSelfPrepare(wallet.party, opts?.expiresAt);
    // Never sign a relay tx that does anything other than create OUR preapproval.
    // `prep.expiresAt` is the relay's OWN statement of the horizon it built.
    // Passing it back binds the bytes to that statement: a relay that says 90
    // days and encodes ten years is caught, and a caller who asked for a
    // specific date gets it checked below.
    assertPreparedSelfPreapproval(prep.preparedTransaction, {
      party: wallet.party,
      dso,
      expectedExpiresAt: prep.expiresAt,
    });
    if (opts?.expiresAt !== undefined && prep.expiresAt !== opts.expiresAt) {
      throw new PreparedTransferMismatchError(
        `self-preapproval: asked for expiresAt ${JSON.stringify(opts.expiresAt)} but the relay ` +
          `built ${JSON.stringify(prep.expiresAt)} — refusing to sign`
      );
    }
    // ...and never sign a hash that is not the hash OF THOSE BYTES.
    //
    // Validating the bytes and then signing the relay's `txHash` is two
    // unconnected acts: a lying relay sends honest bytes — which pass the
    // assertion above — together with the hash of a completely different
    // transaction, and the wallet signs that other transaction. Every other
    // signing path in this file binds the two (lines 120 and 336); this was
    // the one that did not, which made the structural check above decorative
    // on exactly the path where the wallet signs with its own key and no
    // facilitator delegation stands in the way.
    // `?? resolveHashBinding()`, NOT `?? {}`. The `{}` form is correct only for
    // the INNER helpers (prepareSignExecute, the transfer-factory pay path),
    // whose public entry points — claimAll, makeRelaySigner, withdraw — have
    // already resolved a real recompute before calling down. This function IS a
    // public entry point: every caller (the `preapproval` CLI command and all
    // the e2e drivers) passes no hashBinding, so `{}` here means "no recompute
    // available" and the binding assert fails closed on the honest path —
    // turning a silent blind-sign into a hard-broken command. resolveHashBinding
    // supplies the participant-conformant V2 recompute by default.
    await assertHashBinding(
      prep.preparedTransaction,
      prep.txHash,
      opts?.hashBinding ?? resolveHashBinding()
    );
    const signature = signHashB64(prep.txHash, wallet.privateKeyPkcs8Pem);
    return relay.preapprovalSelfCommit({
      party: wallet.party,
      preparedTransaction: prep.preparedTransaction,
      hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
      partySignatures: {
        signatures: [
          {
            party: wallet.party,
            signatures: [
              {
                format: "SIGNATURE_FORMAT_CONCAT",
                signature,
                signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
                signedBy: wallet.publicKeyFingerprint,
              },
            ],
          },
        ],
      },
    });
  };
  // Re-prepare + re-sign + re-commit on a stale-input rejection: the relay pins
  // the fee-input Amulet cids at PREPARE time, and a mining-round roll (or a
  // concurrent claim) in the prepare→commit window archives them, giving
  // LOCAL_VERDICT_INACTIVE_CONTRACTS at execute. Each retry re-reads fresh
  // holdings. Mirrors the pay path's withStaleInputRetry.
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (
        i < SELF_PREAPPROVAL_STALE_BACKOFF_MS.length &&
        isStaleInputHoldingError(err)
      ) {
        await sleep(SELF_PREAPPROVAL_STALE_BACKOFF_MS[i]!);
        continue;
      }
      throw err;
    }
  }
}

/**
 * SELF-PROVISION a registry (non-Amulet CIP-56, e.g. USDCx) TransferPreapproval so
 * this wallet can RECEIVE that token one-shot (direct). The registry analogue of
 * {@link selfProvisionPreapproval}: the relay fetches the registry operator and
 * builds the plain CREATE of the wallet's own
 * `Utility.Registry.App.V0.Model.TransferPreapproval` (no fee, no mining rounds;
 * for Circle's USDC the call of Circle's preapproval factory instead),
 * the wallet VERIFY-BEFORE-SIGNs it (assertPreparedRegistrySelfPreapproval — the
 * only parties allowed are the wallet, the instrument admin, and the out-of-band
 * trusted registry infra), signs with its OWN key, and commits via the shared
 * self/commit route. The instrument admin must be a configured registry on the
 * relay AND a known/configured trusted registry on the client (so the operator is
 * an out-of-band-trusted party, never blind-trusted from the relay).
 */
export async function selfProvisionRegistryPreapproval(
  relay: RelayClient,
  wallet: AgentWallet,
  opts: {
    instrumentId: { admin: string; id: string };
    hashBinding?: HashBindingOptions;
  }
): Promise<{ updateId: string }> {
  const { admin, id } = opts.instrumentId;
  const trustedRegistryParties = resolveTrustedRegistryParties(admin, process.env);
  if (trustedRegistryParties.size === 0) {
    throw new PreparedTransferMismatchError(
      `registry self-preapproval: instrument admin ${JSON.stringify(admin)} has no out-of-band ` +
        `trusted registry parties (set CANTON_AGENT_REGISTRY_TRUSTED_PARTIES or use a known ` +
        `registry) — refusing to sign a relay-built create with no trust anchor`
    );
  }
  const prep = await relay.preapprovalRegistrySelfPrepare(wallet.party, { admin, id });
  // Never sign a relay tx that does anything other than create OUR registry
  // preapproval, or that names any party beyond {us, admin, trusted registry infra}.
  assertPreparedRegistrySelfPreapproval(prep.preparedTransaction, {
    party: wallet.party,
    admin,
    instrumentId: id,
    trustedRegistryParties,
  });
  // ...and never sign a hash that is not the hash OF THOSE BYTES (real recompute
  // by default; this is a public entry point, like selfProvisionPreapproval).
  await assertHashBinding(
    prep.preparedTransaction,
    prep.hash,
    opts.hashBinding ?? resolveHashBinding()
  );
  const signature = signHashB64(prep.hash, wallet.privateKeyPkcs8Pem);
  return relay.preapprovalSelfCommit({
    party: wallet.party,
    preparedTransaction: prep.preparedTransaction,
    hashingSchemeVersion: preparedHashingScheme(prep.preparedTransaction),
    partySignatures: {
      signatures: [
        {
          party: wallet.party,
          signatures: [
            {
              format: "SIGNATURE_FORMAT_CONCAT",
              signature,
              signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
              signedBy: wallet.publicKeyFingerprint,
            },
          ],
        },
      ],
    },
  });
}
