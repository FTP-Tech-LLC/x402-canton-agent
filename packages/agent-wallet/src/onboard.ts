/**
 * ensureWallet — lazy, idempotent self-custody onboarding.
 *
 * If a wallet already exists, return it (the agent reuses the same one forever).
 * Otherwise generate a key, onboard the external party through the relay
 * (generate-topology → sign the multiHash locally → allocate), persist, return.
 * This is the flow proven by the Phase 0 live spike.
 */
import { ED25519_WIRE_CONSTANTS } from "@ftptech/x402-canton-ledger";
import { generateAgentKey, readSignerFromWallet, signHashB64, type AgentKeyMaterial } from "./keys.js";
import { loadWalletRaw, saveWallet, type AgentWallet, type PendingOnboarding } from "./store.js";
import { RelayClient, RelayHttpError } from "./relay-client.js";
import { COVALIDATION_CAPABILITY } from "./covalidators.js";
import {
  assertOnboardingTopologyBindsKey,
  OnboardingTopologyMismatchError,
} from "./verify-prepared.js";
import { recomputeTopologyMultiHash, fingerprintHex } from "./canton-hash.js";
import {
  acceptStarterGrant,
  type StarterGrant,
  type StarterGrantResult,
} from "./starter-grant.js";

export interface EnsureWalletOpts {
  relayUrl: string;
  network: string;
  apiKey?: string | undefined;
  partyHint?: string;
  /** Injectable for tests; defaults to a real RelayClient. */
  relay?: RelayClient;
  /** Restore from an existing key (the `import` command) instead of generating a
   *  fresh one. The party namespace is this key's fingerprint, so the party is
   *  already on-ledger from the original `create`. */
  key?: AgentKeyMaterial;
  /** Restore mode (`import`): SKIP onboard/finalize because the external party is
   *  already allocated (a second allocate returns HTTP 400). prepare + the
   *  verify-before-sign legs still run; we persist the verified prep.party. */
  restore?: boolean;
  /** Ephemeral mode: mint a FRESH wallet on every call and NEVER touch the
   *  on-disk store — skip `loadWallet` (always onboard a new key) and skip
   *  `saveWallet` (the full key material is returned in the wallet object for the
   *  caller to hand off; nothing is persisted by us). For a caller that keeps
   *  keys in its own store (a hosted wallet service) rather than in this
   *  process's home. Every verify-before-sign leg still runs — only the file I/O
   *  is skipped. Independent of `restore`. */
  ephemeral?: boolean;
  /**
   * The relay may pay every newly created wallet a starter grant; it says so
   * in its onboard/finalize answer, and the grant lands shortly after as a
   * pending transfer only this wallet can accept.
   *   "wait" (default): accept it before returning (up to
   *     `starterGrantTimeoutMs`), so the wallet comes back funded.
   *   "background": return at once and accept it in the background; for a
   *     long-lived process that cannot hold a caller for another half minute.
   *   "leave": leave the offer pending; `claim` accepts it later.
   * An existing or restored wallet gets no grant; none of this runs for it.
   */
  starterGrant?: "wait" | "background" | "leave";
  /** How long "wait" / "background" watch for the grant. Default 90 s. */
  starterGrantTimeoutMs?: number;
  /** Poll interval while watching for the grant. Default 3 s. */
  starterGrantPollMs?: number;
  /** Where a signed-but-unconfirmed onboarding is kept (default: the wallet
   *  file; none when `ephemeral`). A hosted service passes its own. */
  pendingStore?: PendingOnboardingStore;
  /** The caller named `network` itself (CLI `--network` / CANTON_AGENT_NETWORK, or
   *  an MCP's configured network), not the default. Only an explicit network other
   *  than MainNet loosens the hosting check; a relay never does. Default false. */
  networkExplicit?: boolean;
  /** Waits between finalize retries on covalidation_pending (tests inject). */
  finalizeSleep?: (ms: number) => Promise<void>;
  /** Told how the starter grant ended, once it has. */
  onStarterGrant?: (r: StarterGrantResult) => void;
}

/** Most times a finalize is sent while the relay says covalidation_pending. */
const FINALIZE_PENDING_TRIES = 6;
const FINALIZE_DEFAULT_WAIT_S = 5;
const FINALIZE_MAX_WAIT_S = 30;
const sleepMs = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));

/** Where a signed-but-unconfirmed onboarding is kept. On disk by default; a
 *  hosted service passes its own (sealed, per user). */
export interface PendingOnboardingStore {
  /** The stored wallet that carries `pendingOnboarding`, if any. */
  load(): Promise<AgentWallet | undefined>;
  save(w: AgentWallet): Promise<void>;
}

const diskPendingStore: PendingOnboardingStore = {
  load: async () => {
    const w = loadWalletRaw();
    return w?.pendingOnboarding ? w : undefined;
  },
  save: async (w) => saveWallet(w),
};

/** The relay did not confirm co-validated hosting although the wallet asked for it. */
export class OnboardingNotConfirmedError extends Error {
  constructor(party: string) {
    super(
      `the relay finished the onboarding of ${party} without confirming the co-validated hosting ` +
        "(an older relay?). The wallet is NOT saved as ready; its key is kept and a later `create` resumes it."
    );
    this.name = "OnboardingNotConfirmedError";
  }
}

/** The relay's participant has this party, but it lives on another participant. */
export class OnboardingHostedElsewhereError extends Error {
  constructor(party: string) {
    super(
      `the relay's participant sees the party ${party}, but does not host it yet. ` +
        "The key is kept and the onboarding stays pending: if this wallet was created just now, run any command " +
        "in a few minutes to finish it; if this key already has a wallet on another relay, use that relay."
    );
    this.name = "OnboardingHostedElsewhereError";
  }
}

const isHostedElsewhere = (err: unknown): boolean =>
  err instanceof RelayHttpError && err.status === 409 && (err.body as { error?: unknown } | undefined)?.error === "party_hosted_elsewhere";

const isPendingAnswer = (err: unknown): err is RelayHttpError =>
  err instanceof RelayHttpError &&
  err.status === 503 &&
  (err.body as { error?: unknown } | undefined)?.error === "covalidation_pending";

/** 409 covalidation_unknown_bundle (the relay forgot the bundle) or
 *  covalidation_disabled (co-validation was switched off): either way the bundle
 *  must be prepared again; a relay without co-validation then answers a
 *  single-host bundle. */
const needsFreshBundle = (err: unknown): boolean =>
  err instanceof RelayHttpError &&
  err.status === 409 &&
  ["covalidation_unknown_bundle", "covalidation_disabled"].includes(
    String((err.body as { error?: unknown } | undefined)?.error)
  );

/**
 * Send a finalize, tolerating what a co-validating relay may answer on the way:
 * 503 covalidation_pending (and a 429 after one) is waited out per Retry-After,
 * at most 6 sends, and before each repeat the party's status is asked, because
 * the first send may have worked; 409 covalidation_unknown_bundle or
 * covalidation_disabled asks `reprepare` for a fresh bundle, once. Anything
 * else ends it. `alreadyActive` is returned instead of a finalize answer when
 * the status says the party is active.
 */
async function finalizeWithRetry<T>(
  partyForMessage: () => string,
  send: () => Promise<T>,
  reprepare: () => Promise<void>,
  isActive: () => Promise<boolean>,
  sleep: (ms: number) => Promise<void>
): Promise<{ fin: T } | { alreadyActive: true }> {
  let sawPending = false;
  let reprepared = false;
  for (let attempt = 1; ; attempt++) {
    try {
      return { fin: await send() };
    } catch (err) {
      if (isHostedElsewhere(err)) throw new OnboardingHostedElsewhereError(partyForMessage());
      if (needsFreshBundle(err) && !reprepared && attempt < FINALIZE_PENDING_TRIES) {
        reprepared = true;
        await reprepare();
        continue;
      }
      const retryable = isPendingAnswer(err) || (sawPending && err instanceof RelayHttpError && err.status === 429);
      if (!retryable || attempt >= FINALIZE_PENDING_TRIES) throw err;
      if (isPendingAnswer(err)) sawPending = true;
      const waitS = Math.min(
        (err as RelayHttpError).retryAfterSeconds ?? FINALIZE_DEFAULT_WAIT_S,
        FINALIZE_MAX_WAIT_S
      );
      await sleep(waitS * 1000);
      if (await isActive()) return { alreadyActive: true };
    }
  }
}

/** How strictly the hosting is checked, decided by the caller (never the relay). */
interface HostingPolicy {
  /** "canton:mainnet" unless the caller explicitly named another network. */
  hostingNetwork: string;
  networkExplicit: boolean;
  callerNetwork: string;
  /** `import`: the party exists; who hosts it is not checked and nothing is signed. */
  restore?: boolean;
}

/** A prepared, verified and signed onboarding bundle. */
interface SignedBundle {
  party: string;
  publicKeyFingerprint: string;
  onboardingTransactions: string[];
  /** Absent for a restore: nothing is signed there. */
  signature?: PendingOnboarding["multiHashSignatures"][number];
  covalidated: boolean;
}

/**
 * VERIFY-BEFORE-SIGN (onboarding) — TWO complementary, fail-closed legs:
 *  (1) STRUCTURAL: decode the topology transactions and prove they onboard the
 *      agent's OWN key into the agent's OWN namespace (authoritative mappings
 *      bind exactly the agent's key, threshold 1, no foreign co-holders).
 *  (2) HASH RECOMPUTE: recompute the multiHash + fingerprint locally and sign
 *      the RECOMPUTED value, so the signature is bound to the exact bytes we
 *      structurally verified.
 * Either a relay that binds a different key/party (custody hijack, caught by 1)
 * or one that pairs honest-looking topology with the hash of a different bundle
 * (caught by 2) is refused. See verify-prepared.ts / canton-hash.ts.
 */
async function prepareVerifySign(
  relay: RelayClient,
  key: AgentKeyMaterial,
  expectedHint: string,
  policy: HostingPolicy
): Promise<SignedBundle> {
  const prep = await relay.onboardPrepare({
    publicKey: {
      format: ED25519_WIRE_CONSTANTS.publicKeyFormat,
      keyData: key.publicKeySpkiB64,
      keySpec: ED25519_WIRE_CONSTANTS.keySpec,
    },
    partyHint: expectedHint,
    // This wallet can check the co-validated hosting for exactly this host set
    // (covalidators.ts); a relay configured with the same set then builds it,
    // any other relay answers the normal single-host topology.
    capabilities: [COVALIDATION_CAPABILITY],
  });

  // The hosting check is MainNet-strict unless the CALLER named another network.
  // What the relay says about its network never loosens it; when the caller did
  // name one and the relay says a different one, nothing is signed.
  if (policy.networkExplicit) {
    let relayNetwork: string | undefined;
    try {
      const sup = await relay.supported();
      relayNetwork = sup?.kinds?.find((k) => typeof k?.network === "string" && k.network.length > 0)?.network;
    } catch {
      /* /supported unavailable: nothing to compare */
    }
    // A non-MainNet network the caller named must be confirmed by the relay: with no
    // answer the strict check would be dropped on nobody's word.
    if (relayNetwork === undefined && policy.hostingNetwork !== "canton:mainnet") {
      throw new OnboardingTopologyMismatchError(
        `cannot confirm the relay's network (/supported did not answer) for ${policy.callerNetwork} - refusing to sign`
      );
    }
    if (relayNetwork !== undefined && relayNetwork !== policy.callerNetwork) {
      throw new OnboardingTopologyMismatchError(
        `the relay settles on ${relayNetwork} but ${policy.callerNetwork} was asked for - refusing to sign`
      );
    }
  }
  const { covalidated } = assertOnboardingTopologyBindsKey(prep.onboardingTransactions, {
    publicKeySpkiB64: key.publicKeySpkiB64,
    party: prep.party,
    publicKeyFingerprint: prep.publicKeyFingerprint,
    network: policy.hostingNetwork,
    restore: policy.restore === true,
  });

  // HASH RECOMPUTE (onboarding): the relay's `hashToSign` is the combined
  // multiHash over the onboarding transactions; recompute it locally EXACTLY as
  // the participant does on `allocate`, compare, and sign the RECOMPUTED value.
  const recomputedMultiHash = await recomputeTopologyMultiHash(prep.onboardingTransactions);
  if (recomputedMultiHash !== prep.hashToSign) {
    throw new OnboardingTopologyMismatchError(
      `relay-returned onboarding hashToSign does NOT match the multiHash recomputed ` +
        `from the onboarding transactions — refusing to sign (possible tampered/` +
        `compromised relay supplying the hash of a different topology bundle)`
    );
  }
  // LOCAL FINGERPRINT assert: derive the fingerprint from the agent's OWN key
  // bytes and compare with the relay's (closes the relay-vs-relay trust gap).
  await assertLocalFingerprintMatches(key.publicKeySpkiB64, prep.publicKeyFingerprint);
  // NAME PIN: the party is `<hint>::<fingerprint>`.
  if (prep.party !== `${expectedHint}::${prep.publicKeyFingerprint}`) {
    throw new OnboardingTopologyMismatchError(
      `relay returned party ${JSON.stringify(prep.party)}, not ${JSON.stringify(
        `${expectedHint}::${prep.publicKeyFingerprint}`
      )} — refusing to save a party under a name we did not ask for`
    );
  }
  // A restore signs nothing: the party exists, its hosting is not ours to approve.
  if (policy.restore) {
    return { party: prep.party, publicKeyFingerprint: prep.publicKeyFingerprint, onboardingTransactions: prep.onboardingTransactions, covalidated: false };
  }
  return {
    party: prep.party,
    publicKeyFingerprint: prep.publicKeyFingerprint,
    onboardingTransactions: prep.onboardingTransactions,
    covalidated,
    signature: {
      format: ED25519_WIRE_CONSTANTS.signatureFormat,
      signature: signHashB64(recomputedMultiHash, key.privateKeyPkcs8Pem),
      signingAlgorithmSpec: ED25519_WIRE_CONSTANTS.signingAlgorithmSpec,
      signedBy: prep.publicKeyFingerprint,
    },
  };
}

export async function ensureWallet(opts: EnsureWalletOpts): Promise<AgentWallet> {
  // Ephemeral mode skips the on-disk store entirely: never reuse an existing
  // wallet (always mint fresh) and never persist (below). Every verify-before-
  // sign leg still runs — only the file I/O changes.
  if (!opts.ephemeral) {
    const existing = loadWalletRaw();
    if (existing && !existing.pendingOnboarding) return existing;
  }
  const pendingStore = opts.pendingStore ?? (opts.ephemeral ? undefined : diskPendingStore);
  const resumed = opts.restore ? undefined : await pendingStore?.load();

  const key: AgentKeyMaterial = resumed
    ? { publicKeySpkiB64: resumed.publicKeySpkiB64, privateKeyPkcs8Pem: resumed.privateKeyPkcs8Pem }
    : (opts.key ?? generateAgentKey());
  const relay =
    opts.relay ?? new RelayClient({ relayUrl: opts.relayUrl, apiKey: opts.apiKey });
  const expectedHint = resumed?.pendingOnboarding?.partyHint ?? opts.partyHint ?? "agent";
  // Decided once by the caller and kept in the pending record: a resume and a
  // fresh prepare check exactly as the first prepare did.
  const stored = resumed?.pendingOnboarding;
  const networkExplicit = stored ? stored.networkExplicit === true : opts.networkExplicit === true;
  const callerNetwork = stored ? resumed!.network : opts.network;
  const policy: HostingPolicy = {
    restore: opts.restore === true,
    networkExplicit,
    callerNetwork,
    hostingNetwork: stored
      ? (stored.hostingNetwork ?? "canton:mainnet")
      : networkExplicit && opts.network !== "canton:mainnet"
        ? opts.network
        : "canton:mainnet",
  };

  // Not yet confirmed by the relay: kept (key included) from before the finalize
  // is sent until it answers, so a lost answer never strands the party.
  const savePending = async (b: SignedBundle): Promise<void> => {
    await pendingStore?.save({
      network: opts.network,
      relayUrl: opts.relayUrl,
      party: b.party,
      publicKeySpkiB64: key.publicKeySpkiB64,
      privateKeyPkcs8Pem: key.privateKeyPkcs8Pem,
      publicKeyFingerprint: b.publicKeyFingerprint,
      createdAt: resumed?.createdAt ?? new Date().toISOString(),
      pendingOnboarding: {
        onboardingTransactions: b.onboardingTransactions,
        multiHashSignatures: [b.signature as NonNullable<SignedBundle["signature"]>],
        covalidated: b.covalidated,
        partyHint: expectedHint,
        hostingNetwork: policy.hostingNetwork,
        networkExplicit: policy.networkExplicit,
        createdAt: new Date().toISOString(),
      },
    });
  };

  let bundle: SignedBundle;
  if (resumed?.pendingOnboarding) {
    const p = resumed.pendingOnboarding;
    bundle = {
      party: resumed.party,
      publicKeyFingerprint: resumed.publicKeyFingerprint,
      onboardingTransactions: p.onboardingTransactions,
      signature: p.multiHashSignatures[0]!,
      covalidated: p.covalidated,
    };
  } else {
    bundle = await prepareVerifySign(relay, key, expectedHint, policy);
  }

  // FINALIZE (create) vs SKIP (restore/import). A first-time onboard submits the
  // signed multiHash so the participant ALLOCATES the external party. On `import`
  // the party is ALREADY allocated, so we skip finalize and persist the party
  // that prepare+verify just proved binds our key.
  let party = bundle.party;
  let grant: StarterGrant | undefined;
  if (!opts.restore) {
    if (!resumed) await savePending(bundle);

    // A resumed onboarding may already have finished (the answer was lost).
    let alreadyActive = false;
    if (resumed) {
      try {
        alreadyActive = (await relay.onboardStatus(bundle.party)).active === true;
      } catch {
        alreadyActive = false; // an older relay has no status route: finalize decides
      }
    }
    if (!alreadyActive) {
      const reprepare = async (): Promise<void> => {
        const fresh = await prepareVerifySign(relay, key, expectedHint, policy);
        if (fresh.party !== bundle.party) {
          throw new OnboardingTopologyMismatchError(
            `a fresh prepare named ${JSON.stringify(fresh.party)}, not the pending ${JSON.stringify(bundle.party)} - refusing to continue`
          );
        }
        bundle = fresh;
        await savePending(bundle);
      };
      const result = await finalizeWithRetry(
        () => bundle.party,
        () =>
          relay.onboardFinalize({
            onboardingTransactions: bundle.onboardingTransactions,
            multiHashSignatures: [bundle.signature as NonNullable<SignedBundle["signature"]>],
            // Only when the verified hosting IS the pinned trio.
            ...(bundle.covalidated ? { covalidation: true as const } : {}),
          }),
        reprepare,
        async () => {
          try {
            return (await relay.onboardStatus(bundle.party)).active === true;
          } catch {
            return false; // an older relay has no status route
          }
        },
        opts.finalizeSleep ?? sleepMs
      );
      // The relay must say it did what the wallet signed for. An older relay
      // (after an image rollback) would 200 without hosting on the co-hosts.
      // Not asked when the status already showed the party active.
      const fin: { party?: string; starterGrant?: { status?: string; amountCc?: string } } =
        "fin" in result ? result.fin : { party: bundle.party };
      if ("fin" in result && bundle.covalidated && (result.fin as { covalidation?: boolean }).covalidation !== true) {
        throw new OnboardingNotConfirmedError(bundle.party);
      }

      // The party we PERSIST (and will later act_as) must be the one we proved
      // lives in the agent key's namespace; a different one from finalize must
      // STILL be in that namespace and carry the asked name. Fail-closed.
      if (fin.starterGrant?.status === "scheduled" && typeof fin.starterGrant.amountCc === "string") {
        grant = { amountCc: fin.starterGrant.amountCc };
      }
      party = fin.party || bundle.party;
      if (party !== bundle.party) {
        const sep = party.lastIndexOf("::");
        const ns = sep > 0 ? party.slice(sep + 2) : "";
        if (ns !== bundle.publicKeyFingerprint) {
          throw new OnboardingTopologyMismatchError(
            `onboard/finalize returned party ${JSON.stringify(party)} whose namespace does not match ` +
              `the verified key fingerprint ${JSON.stringify(bundle.publicKeyFingerprint)} — refusing to ` +
              `persist a wallet for a party outside the agent key's own namespace`
          );
        }
        if (party.slice(0, sep) !== expectedHint) {
          throw new OnboardingTopologyMismatchError(
            `onboard/finalize returned party ${JSON.stringify(party)}, not named ${JSON.stringify(
              expectedHint
            )} — refusing to save a party under a name we did not ask for`
          );
        }
      }
    }
  }
  const prep = { publicKeyFingerprint: bundle.publicKeyFingerprint };

  // Resolve wallet.network from the relay's /supported (AUTHORITATIVE — the relay
  // knows which Canton network it settles on) so a wrong client-side default
  // (e.g. the testnet default when paying a mainnet facilitator) can't be
  // persisted. wallet.network keys the out-of-band DSO pin used by withdraw /
  // cip56 transfers; a mismatched network leaves the DSO unpinned and the
  // foreign-party backstop refuses to sign. Fall back to opts.network if
  // /supported is unavailable or shapeless.
  let resolvedNetwork = opts.network;
  try {
    const sup = await relay.supported();
    const net = sup?.kinds?.find(
      (k) => typeof k?.network === "string" && k.network.length > 0
    )?.network;
    if (net) resolvedNetwork = net;
  } catch {
    /* relay /supported unavailable — keep the caller-provided network */
  }

  const wallet: AgentWallet = {
    network: resolvedNetwork,
    relayUrl: opts.relayUrl,
    party,
    publicKeySpkiB64: key.publicKeySpkiB64,
    privateKeyPkcs8Pem: key.privateKeyPkcs8Pem,
    publicKeyFingerprint: prep.publicKeyFingerprint,
    createdAt: new Date().toISOString(),
    // Known only for a party this run onboarded (not restored): the hosting it was signed for.
    ...(opts.restore ? {} : { hostingKind: bundle.covalidated ? ("covalidated" as const) : ("single" as const) }),
  };
  // Ephemeral wallets are returned to the caller (with full key material) but
  // NEVER written to disk — the caller decides where the key lives.
  if (!opts.ephemeral) saveWallet(wallet);

  const mode = opts.starterGrant ?? "wait";
  if (grant && mode !== "leave") {
    // The wallet exists now: its own reads (the pending poll) carry a proof.
    const readRelay =
      opts.relay ??
      new RelayClient({
        relayUrl: opts.relayUrl,
        apiKey: opts.apiKey,
        readSigner: readSignerFromWallet(wallet),
      });
    const settled = acceptStarterGrant(readRelay, wallet, grant, {
      ...(opts.starterGrantTimeoutMs !== undefined ? { timeoutMs: opts.starterGrantTimeoutMs } : {}),
      ...(opts.starterGrantPollMs !== undefined ? { pollMs: opts.starterGrantPollMs } : {}),
    }).then((r) => {
      try {
        opts.onStarterGrant?.(r);
      } catch {
        /* a throwing observer must not fail the wallet it is observing */
      }
    });
    if (mode === "wait") await settled;
  }
  return wallet;
}

/** The bare 32-byte Ed25519 public-key point from an SPKI/DER base64 (the point
 *  is the trailing 32 bytes of the SPKI encoding). */
function rawEd25519Point(spkiB64: string): Buffer {
  const der = Buffer.from(spkiB64, "base64");
  return der.subarray(Math.max(0, der.length - 32));
}

/** Normalize a Canton fingerprint hex for comparison: lowercase; tolerate an
 *  optional `1220` (0x12 0x20 multihash sha2-256) prefix on either side so a
 *  framed-vs-unframed representation still compares equal. */
function normalizeFingerprint(fp: string): string {
  const lower = fp.trim().toLowerCase();
  return lower.startsWith("1220") ? lower.slice(4) : lower;
}

/**
 * Derive the public-key fingerprint LOCALLY from the agent's own key bytes and
 * assert it equals the relay-returned `publicKeyFingerprint`. Fail-closed.
 *
 * WHICH KEY-BYTE FORM: Canton's fingerprint preimage is `HashPurpose 12 ||
 * <key bytes>`, but whether `<key bytes>` is the SPKI/DER the agent sent or the
 * bare 32-byte Ed25519 point is not pinned offline (spec B.5 flags this as
 * needing a live `generate-topology` vector to confirm). We compute BOTH
 * candidate fingerprints and accept iff the relay's value equals EITHER. This is
 * still a real binding against the attack we care about — a relay returning the
 * fingerprint of a FOREIGN key matches NEITHER candidate and is refused — while
 * tolerating the spec ambiguity until a live vector pins the exact form. The
 * conformance test (`canton-hash.conformance.test.ts`) records, once a live
 * topology vector is dropped in, which form Canton actually uses.
 */
async function assertLocalFingerprintMatches(
  publicKeySpkiB64: string,
  relayFingerprint: string
): Promise<void> {
  if (typeof relayFingerprint !== "string" || relayFingerprint.length === 0) {
    throw new OnboardingTopologyMismatchError(
      "relay returned an empty publicKeyFingerprint — refusing to sign the onboarding " +
        "topology (cannot bind the party namespace to the agent's key)"
    );
  }
  const derBytes = Buffer.from(publicKeySpkiB64, "base64");
  const pointBytes = rawEd25519Point(publicKeySpkiB64);
  const [fpFromDer, fpFromPoint] = await Promise.all([
    fingerprintHex(derBytes),
    fingerprintHex(pointBytes),
  ]);
  const want = normalizeFingerprint(relayFingerprint);
  const candidates = [fpFromDer, fpFromPoint].map(normalizeFingerprint);
  if (!candidates.includes(want)) {
    throw new OnboardingTopologyMismatchError(
      `relay-returned publicKeyFingerprint ${JSON.stringify(relayFingerprint)} does not ` +
        `equal the fingerprint derived locally from the agent's own public key ` +
        `(neither the SPKI/DER nor the bare-point preimage matched) — refusing to sign ` +
        `the onboarding topology (possible tampered/compromised relay claiming a foreign ` +
        `key's fingerprint as the agent's namespace)`
    );
  }
}
