/**
 * Onboarding verify-before-sign for the co-validated hosting: the party on
 * exactly the pinned trio (COVALIDATED_HOSTING_MAINNET), threshold 2, every host
 * only CONFIRMING, no onboarding flag. Everything else with threshold > 1 stays
 * refused; threshold 1 with several hosts (the single co-host form) is accepted
 * exactly as before. Hosting records are hand-built: the typed encoder cannot
 * write field 3.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Enums_ParticipantPermission as Perm } from "@canton-network/core-ledger-proto";
import { generateAgentKey } from "./keys.js";
import { assertOnboardingTopologyBindsKey, OnboardingTopologyMismatchError } from "./verify-prepared.js";
import { COVALIDATED_HOSTING_MAINNET, COVALIDATION_CAPABILITY } from "./covalidators.js";
import {
  faithfulOnboardingWithHosting,
  partyToParticipantHostsTx,
  versionedTx,
  type HostRecord,
} from "./_topology-fixture.js";
import { ensureWallet, OnboardingHostedElsewhereError, OnboardingNotConfirmedError, type PendingOnboardingStore } from "./onboard.js";
import { RelayHttpError } from "./relay-client.js";
import { loadWallet, loadWalletRaw, PendingOnboardingError, type AgentWallet } from "./store.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { covalidationCapability, MAINNET_SINGLE_HOST } from "./covalidators.js";

const KEY = generateAgentKey();
const [FTP, NJ, QA] = COVALIDATED_HOSTING_MAINNET.hosts;
const FOREIGN = "evil-validator::1220" + "ee".repeat(32);
const confirm = (uid: string, extra: Partial<HostRecord> = {}): HostRecord => ({
  uid,
  permission: Perm.CONFIRMATION,
  ...extra,
});
const TRIO = [FTP, NJ, QA].map((u) => confirm(u));

async function bundle(hosts: HostRecord[], threshold: number, enveloped = false) {
  return faithfulOnboardingWithHosting(KEY.publicKeySpkiB64, (party) => {
    const tx = partyToParticipantHostsTx(party, hosts, threshold);
    return enveloped ? versionedTx(tx) : tx;
  });
}
const check = (ob: Awaited<ReturnType<typeof bundle>>) =>
  assertOnboardingTopologyBindsKey(ob.onboardingTransactions, {
    publicKeySpkiB64: KEY.publicKeySpkiB64,
    party: ob.party,
    publicKeyFingerprint: ob.publicKeyFingerprint,
  });

describe("co-validated hosting: what the wallet accepts", () => {
  it("the pinned trio at threshold 2, every host confirming", async () => {
    expect(check(await bundle(TRIO, 2))).toEqual({ covalidated: true });
  });

  it("the same, in Canton's versioned envelope, in any host order", async () => {
    expect(check(await bundle([TRIO[2]!, TRIO[0]!, TRIO[1]!], 2, true))).toEqual({ covalidated: true });
  });

  it("threshold 1 with several hosts is still accepted, and is not the co-validated form", async () => {
    const hosts = [FTP, NJ].map((u) => ({ uid: u, permission: Perm.CONFIRMATION }));
    expect(check(await bundle(hosts, 1))).toEqual({ covalidated: false });
    expect(check(await bundle(TRIO, 1))).toEqual({ covalidated: false });
  });

  it("a single-host bundle answers covalidated: false", async () => {
    expect(check(await bundle([confirm(FTP)], 1))).toEqual({ covalidated: false });
  });
});

describe("co-validated hosting: what the wallet refuses", () => {
  const refused = async (hosts: HostRecord[], threshold: number, re?: RegExp) => {
    const ob = await bundle(hosts, threshold);
    expect(() => check(ob)).toThrow(OnboardingTopologyMismatchError);
    if (re) expect(() => check(ob)).toThrow(re);
  };

  it("threshold 3", () => refused(TRIO, 3, /threshold 3/));
  it("a foreign host in place of one of the trio", () =>
    refused([confirm(FTP), confirm(NJ), confirm(FOREIGN)], 2, /threshold 2/));
  it("a fourth, foreign host on top of the trio", () => refused([...TRIO, confirm(FOREIGN)], 2));
  it("an Observation permission on one host", () =>
    refused([confirm(FTP), confirm(NJ), { uid: QA, permission: Perm.OBSERVATION }], 2));
  it("a Submission permission on one host", () =>
    refused([confirm(FTP), confirm(NJ), { uid: QA, permission: Perm.SUBMISSION }], 2));
  it("the onboarding flag set on one host", () =>
    refused([confirm(FTP), confirm(NJ), confirm(QA, { onboarding: true })], 2));
  it("a host listed twice in place of the third", () =>
    refused([confirm(FTP), confirm(NJ), confirm(NJ)], 2));
  it("only 2 of the 3", () => refused([confirm(FTP), confirm(NJ)], 2));
  it("a missing permission (unspecified)", () =>
    refused([confirm(FTP), confirm(NJ), { uid: QA, permission: 0 }], 2));

  it("two different PartyToParticipant hostings in one bundle", async () => {
    const trio = await bundle(TRIO, 2);
    const single = await bundle([confirm(FTP)], 1);
    const mixed = {
      ...trio,
      onboardingTransactions: [...trio.onboardingTransactions, single.onboardingTransactions[2]!],
    };
    expect(() => check(mixed)).toThrow(/two different PartyToParticipant/);
  });

  it("the trio with a foreign key in party_signing_keys (key checks unchanged)", async () => {
    const foreign = generateAgentKey();
    const { signingKey, rawPoint } = await import("./_topology-fixture.js");
    const ob = await faithfulOnboardingWithHosting(KEY.publicKeySpkiB64, (party) =>
      partyToParticipantHostsTx(party, TRIO, 2, [signingKey(rawPoint(foreign.publicKeySpkiB64))])
    );
    expect(() => check(ob)).toThrow(/NOT the agent's own key/);
  });
});

describe("the capability names the host set", () => {
  it("is the literal the relay computes for the same set", () => {
    expect(COVALIDATION_CAPABILITY).toBe("covalidation-v1:bfd4b44bac42770b");
    expect(covalidationCapability([...COVALIDATED_HOSTING_MAINNET.hosts].reverse(), 2)).toBe(COVALIDATION_CAPABILITY);
    expect(covalidationCapability(COVALIDATED_HOSTING_MAINNET.hosts, 1)).not.toBe(COVALIDATION_CAPABILITY);
  });
});

describe("MainNet: only the pinned trio or the relay's own single participant", () => {
  const MAINNET = "canton:mainnet";
  const run = (ob: Awaited<ReturnType<typeof bundle>>, network?: string) =>
    assertOnboardingTopologyBindsKey(ob.onboardingTransactions, {
      publicKeySpkiB64: KEY.publicKeySpkiB64,
      party: ob.party,
      publicKeyFingerprint: ob.publicKeyFingerprint,
      network,
    });
  const single = (uid: string, permission = Perm.CONFIRMATION, extra: Partial<HostRecord> = {}) =>
    bundle([{ uid, permission, ...extra }], 1);

  it("accepts the real single-host answer the relay gives today", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const sample = JSON.parse(readFileSync(join(here, "__fixtures__/single-host-prepare-sample.json"), "utf8")) as {
      party: string;
      publicKeyFingerprint: string;
      onboardingTransactions: string[];
    };
    // The throwaway key's point, as it sits in the sample's party_signing_keys.
    const point = Buffer.from("858642bbdc1bfe2c0423e7f73b9873309037d9938039b9454e432ffcb6cb55e4", "hex");
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), point]).toString("base64");
    const expectation = { publicKeySpkiB64: spki, party: sample.party, publicKeyFingerprint: sample.publicKeyFingerprint };
    expect(assertOnboardingTopologyBindsKey(sample.onboardingTransactions, { ...expectation, network: MAINNET })).toEqual({
      covalidated: false,
    });
    expect(assertOnboardingTopologyBindsKey(sample.onboardingTransactions, expectation)).toEqual({ covalidated: false });
  });

  it("accepts the single host in the shape the fixture builds, and the trio", async () => {
    expect(run(await single(MAINNET_SINGLE_HOST.uid), MAINNET)).toEqual({ covalidated: false });
    expect(run(await bundle(TRIO, 2), MAINNET)).toEqual({ covalidated: true });
  });

  it.each([
    ["another single host", () => single(FOREIGN)],
    ["a pinned co-host alone", () => single(NJ)],
    ["the single host with Submission permission", () => single(FTP, Perm.SUBMISSION)],
    ["the single host with Observation permission", () => single(FTP, Perm.OBSERVATION)],
    ["the single host with the onboarding flag", () => single(FTP, Perm.CONFIRMATION, { onboarding: true })],
    ["two hosts at threshold 1 (the old co-host form)", () => bundle([confirm(FTP), confirm(NJ)], 1)],
    ["the trio at threshold 1", () => bundle(TRIO, 1)],
    ["the single host listed twice", () => bundle([confirm(FTP), confirm(FTP)], 1)],
  ])("refuses %s", async (_n, make) => {
    const ob = await make();
    expect(() => run(ob, MAINNET)).toThrow(OnboardingTopologyMismatchError);
    // ...while other networks keep today's behaviour (the host checks do not apply).
    if (_n.startsWith("another") || _n.includes("Submission") || _n.includes("old co-host") || _n.includes("a pinned co-host")) {
      expect(() => run(ob, "canton:testnet")).not.toThrow();
    }
  });
});

describe("ensureWallet: co-validated onboarding, persisted before finalize, resumable", () => {
  const tmp = mkdtempSync(join(tmpdir(), "covalidation-"));
  beforeEach(() => {
    process.env.CANTON_AGENT_HOME = join(tmp, String(Math.random()));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  type Relay = ReturnType<typeof relayFor>;
  function relayFor(hosts: HostRecord[], threshold: number, echo = true) {
    let built: Awaited<ReturnType<typeof bundle>> | undefined;
    return {
      onboardPrepare: vi.fn().mockImplementation(async (b: { publicKey: { keyData: string } }) => {
        built = await faithfulOnboardingWithHosting(b.publicKey.keyData, (party) =>
          partyToParticipantHostsTx(party, hosts, threshold)
        );
        return {
          party: built.party,
          publicKeyFingerprint: built.publicKeyFingerprint,
          onboardingTransactions: built.onboardingTransactions,
          hashToSign: built.hashToSign,
        };
      }),
      onboardFinalize: vi
        .fn()
        .mockImplementation(async () => ({ party: built!.party, ...(echo && threshold === 2 ? { covalidation: true } : {}) })),
      onboardStatus: vi.fn().mockResolvedValue({ party: "x", active: false }),
      supported: vi.fn().mockResolvedValue({ kinds: [{ network: "canton:mainnet" }] }),
      built: () => built!,
    };
  }
  const slept: number[] = [];
  const run = (relay: Relay, extra: Record<string, unknown> = {}) =>
    ensureWallet({
      relayUrl: "http://relay",
      network: "canton:mainnet",
      relay: relay as never,
      finalizeSleep: async (ms) => {
        slept.push(ms);
      },
      ...extra,
    });
  beforeEach(() => {
    slept.length = 0;
  });
  const http = (status: number, body?: unknown, retryAfter?: number) =>
    new RelayHttpError(`relay -> ${status}`, status, body, false, retryAfter);
  const pending = (retryAfter?: number) => http(503, { error: "covalidation_pending" }, retryAfter);

  it("asks for the capability of the pinned set, and says covalidation: true for the trio", async () => {
    const relay = relayFor(TRIO, 2);
    const w = await run(relay);
    expect(relay.onboardPrepare.mock.calls[0]![0].capabilities).toEqual([COVALIDATION_CAPABILITY]);
    expect(relay.onboardFinalize.mock.calls[0]![0].covalidation).toBe(true);
    expect(loadWallet()?.party).toBe(w.party);
    expect(loadWalletRaw()?.pendingOnboarding).toBeUndefined();
  });

  it("records how the party is hosted, for `rehost sign` to warn about", async () => {
    const trio = relayFor(TRIO, 2);
    await run(trio);
    expect(loadWallet()?.hostingKind).toBe("covalidated");
    process.env.CANTON_AGENT_HOME = join(tmp, String(Math.random()));
    const single = relayFor([confirm(FTP)], 1);
    await run(single);
    expect(loadWallet()?.hostingKind).toBe("single");
    process.env.CANTON_AGENT_HOME = join(tmp, String(Math.random()));
    await run(relayFor([confirm(FTP)], 1), { restore: true, key: generateAgentKey() });
    expect(loadWallet()?.hostingKind).toBeUndefined();
  });

  it("sends no covalidation flag for the relay's single host, which needs no echo", async () => {
    const relay = relayFor([confirm(FTP)], 1);
    await run(relay);
    expect(relay.onboardFinalize.mock.calls[0]![0]).not.toHaveProperty("covalidation");
    expect(loadWallet()).not.toBeNull();
  });

  it("refuses a foreign host set: nothing is signed, nothing is saved", async () => {
    const relay = relayFor([confirm(FTP), confirm(NJ), confirm(FOREIGN)], 2);
    await expect(run(relay)).rejects.toThrow(OnboardingTopologyMismatchError);
    expect(relay.onboardFinalize).not.toHaveBeenCalled();
    expect(loadWalletRaw()).toBeNull();
  });

  it("W1: the key, party and signed bundle are on disk BEFORE finalize is sent, and cleared after", async () => {
    const relay = relayFor(TRIO, 2);
    let seen: AgentWallet | null = null;
    relay.onboardFinalize.mockImplementationOnce(async () => {
      seen = loadWalletRaw();
      return { party: relay.built().party, covalidation: true };
    });
    await run(relay);
    expect(seen).not.toBeNull();
    expect(seen!.privateKeyPkcs8Pem).toContain("BEGIN PRIVATE KEY");
    expect(seen!.party).toBe(relay.built().party);
    expect(seen!.pendingOnboarding).toMatchObject({ covalidated: true, partyHint: "agent" });
    expect(seen!.pendingOnboarding!.onboardingTransactions).toEqual(relay.built().onboardingTransactions);
    expect(seen!.pendingOnboarding!.multiHashSignatures).toHaveLength(1);
    expect(loadWalletRaw()!.pendingOnboarding).toBeUndefined();
  });

  it("a finalize that fails keeps the key; the wallet is not ready, no command uses it", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValue(http(500, { error: "boom" }));
    await expect(run(relay)).rejects.toBeInstanceOf(RelayHttpError);
    const raw = loadWalletRaw()!;
    expect(raw.pendingOnboarding).toBeDefined();
    expect(raw.privateKeyPkcs8Pem).toContain("BEGIN PRIVATE KEY");
    expect(() => loadWallet()).toThrow(PendingOnboardingError);
  });

  it("resume: the party is already active (the answer was lost): done, no second finalize", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValueOnce(http(500, {}));
    await expect(run(relay)).rejects.toBeInstanceOf(RelayHttpError);
    const before = loadWalletRaw()!;
    relay.onboardStatus.mockResolvedValue({ party: before.party, active: true });
    const w = await run(relay);
    expect(w.party).toBe(before.party);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(1);
    expect(relay.onboardPrepare).toHaveBeenCalledTimes(1);
    expect(relay.onboardStatus).toHaveBeenCalledWith(before.party);
    expect(loadWallet()!.privateKeyPkcs8Pem).toBe(before.privateKeyPkcs8Pem);
  });

  it("resume: not active yet: the STORED bundle is finalized again, with the same key", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValueOnce(http(500, {}));
    await expect(run(relay)).rejects.toBeInstanceOf(RelayHttpError);
    const first = JSON.stringify(relay.onboardFinalize.mock.calls[0]![0]);
    const w = await run(relay);
    expect(relay.onboardPrepare).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(relay.onboardFinalize.mock.calls[1]![0])).toBe(first);
    expect(loadWallet()!.party).toBe(w.party);
  });

  it("resume without a status route (an older relay) still finalizes", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValueOnce(http(500, {}));
    await expect(run(relay)).rejects.toBeInstanceOf(RelayHttpError);
    relay.onboardStatus.mockRejectedValue(http(404, {}));
    await run(relay);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(2);
  });

  it("409 unknown_bundle: prepares again with the same key and hint, same party, and finalizes that", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValueOnce(http(409, { error: "covalidation_unknown_bundle" }));
    const w = await run(relay);
    expect(relay.onboardPrepare).toHaveBeenCalledTimes(2);
    expect(relay.onboardPrepare.mock.calls[1]![0].publicKey).toEqual(relay.onboardPrepare.mock.calls[0]![0].publicKey);
    expect(relay.onboardPrepare.mock.calls[1]![0].partyHint).toBe("agent");
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(2);
    expect(loadWallet()!.party).toBe(w.party);
  });

  it("409 unknown_bundle at most once: a second one ends it", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValue(http(409, { error: "covalidation_unknown_bundle" }));
    await expect(run(relay)).rejects.toBeInstanceOf(RelayHttpError);
    expect(relay.onboardPrepare).toHaveBeenCalledTimes(2);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(2);
  });

  it("a fresh prepare that names another party is refused", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValueOnce(http(409, { error: "covalidation_unknown_bundle" }));
    const prepare = relay.onboardPrepare.getMockImplementation()!;
    relay.onboardPrepare.mockImplementationOnce(prepare).mockImplementationOnce(async () => ({
      ...(await prepare({ publicKey: { keyData: generateAgentKey().publicKeySpkiB64 } })),
    }));
    await expect(run(relay)).rejects.toThrow(OnboardingTopologyMismatchError);
  });

  it("W2: waits out 503 pending per Retry-After, and a 429 that follows one", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize
      .mockRejectedValueOnce(pending(3))
      .mockRejectedValueOnce(http(429, {}, 7))
      .mockImplementation(async () => ({ party: relay.built().party, covalidation: true }));
    await run(relay);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(3);
    expect(slept).toEqual([3000, 7000]);
  });

  it("a 429 with no 503 before it ends the finalize", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValue(http(429, {}, 2));
    await expect(run(relay)).rejects.toBeInstanceOf(RelayHttpError);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(1);
  });

  it("gives up after 6 sends, waits at most 30 s, and keeps the wallet pending", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValue(pending(999));
    await expect(run(relay)).rejects.toBeInstanceOf(RelayHttpError);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(6);
    expect(slept).toEqual([30_000, 30_000, 30_000, 30_000, 30_000]);
    expect(loadWalletRaw()!.pendingOnboarding).toBeDefined();
  });

  it("does not retry any other refusal", async () => {
    for (const err of [http(503, { error: "other" }), http(502, undefined), http(409, { error: "something_else" })]) {
      const relay = relayFor(TRIO, 2);
      relay.onboardFinalize.mockRejectedValue(err);
      process.env.CANTON_AGENT_HOME = join(tmp, String(Math.random()));
      await expect(run(relay)).rejects.toBe(err);
      expect(relay.onboardFinalize).toHaveBeenCalledTimes(1);
    }
  });

  it("W3: asked for co-validation, the relay must echo it; without the echo the wallet is not saved as ready", async () => {
    const relay = relayFor(TRIO, 2, false);
    await expect(run(relay)).rejects.toBeInstanceOf(OnboardingNotConfirmedError);
    expect(() => loadWallet()).toThrow(PendingOnboardingError);
    expect(loadWalletRaw()!.pendingOnboarding).toBeDefined();
  });

  it("hosted: a pendingStore holds the key before finalize and sees it again on the next call", async () => {
    let stored: AgentWallet | undefined;
    const store: PendingOnboardingStore = {
      load: async () => stored,
      save: async (w) => {
        stored = w;
      },
    };
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValueOnce(http(500, {}));
    await expect(run(relay, { ephemeral: true, pendingStore: store })).rejects.toBeInstanceOf(RelayHttpError);
    expect(stored?.pendingOnboarding).toBeDefined();
    expect(loadWalletRaw()).toBeNull(); // nothing on disk in ephemeral mode
    const keyBefore = stored!.privateKeyPkcs8Pem;
    relay.onboardStatus.mockResolvedValue({ party: stored!.party, active: true });
    const w = await run(relay, { ephemeral: true, pendingStore: store });
    expect(w.privateKeyPkcs8Pem).toBe(keyBefore);
    expect(w.pendingOnboarding).toBeUndefined();
  });

  const NODE1 = "FTP-validator-1::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9";

  it("node 1 is the second allowed MainNet single host", async () => {
    const relay = relayFor([confirm(NODE1)], 1);
    const w = await run(relay);
    expect(w.party).toBe(relay.built().party);
  });

  describe("the relay never loosens the hosting check", () => {
    const foreignSingle = () => relayFor([confirm(FOREIGN)], 1);
    const sayTestnet = (relay: Relay) => relay.supported.mockResolvedValue({ kinds: [{ network: "canton:testnet" }] });

    it("the relay says testnet, the caller named nothing: a foreign host is refused, with the --network hint", async () => {
      const relay = foreignSingle();
      sayTestnet(relay);
      await expect(run(relay, { network: "canton:testnet" })).rejects.toThrow(/--network/);
      expect(relay.onboardFinalize).not.toHaveBeenCalled();
      expect(loadWalletRaw()).toBeNull();
    });

    it("the same on resume: the stored decision decides, not what the relay says now", async () => {
      const relay = relayFor(TRIO, 2);
      relay.onboardFinalize.mockRejectedValueOnce(http(500, {}));
      await expect(run(relay)).rejects.toBeInstanceOf(RelayHttpError);
      expect(loadWalletRaw()!.pendingOnboarding).toMatchObject({ hostingNetwork: "canton:mainnet", networkExplicit: false });
      // 409 -> re-prepare now returns a foreign host, and the relay claims testnet
      const prepare = relay.onboardPrepare.getMockImplementation()!;
      relay.onboardPrepare.mockImplementation(async (b: { publicKey: { keyData: string } }) => {
        const real = await prepare(b);
        const foreign = await faithfulOnboardingWithHosting(b.publicKey.keyData, (party) =>
          partyToParticipantHostsTx(party, [confirm(FOREIGN)], 1)
        );
        return { ...real, onboardingTransactions: foreign.onboardingTransactions, hashToSign: foreign.hashToSign };
      });
      sayTestnet(relay);
      relay.onboardFinalize.mockRejectedValueOnce(http(409, { error: "covalidation_unknown_bundle" }));
      await expect(run(relay, { network: "canton:testnet" })).rejects.toThrow(OnboardingTopologyMismatchError);
    });

    it("the caller named testnet explicitly: another host is accepted there", async () => {
      const relay = foreignSingle();
      sayTestnet(relay);
      const w = await run(relay, { network: "canton:testnet", networkExplicit: true });
      expect(w.party).toBe(relay.built().party);
    });

    it("the caller named testnet, the relay says mainnet: refused before signing", async () => {
      const relay = foreignSingle();
      await expect(run(relay, { network: "canton:testnet", networkExplicit: true })).rejects.toThrow(/mainnet but canton:testnet/);
      expect(relay.onboardFinalize).not.toHaveBeenCalled();
    });

    it("the caller named mainnet explicitly: strict, whatever the relay says", async () => {
      const relay = foreignSingle();
      sayTestnet(relay);
      await expect(run(relay, { network: "canton:mainnet", networkExplicit: true })).rejects.toThrow(OnboardingTopologyMismatchError);
    });
  });

  describe("co-validation switched off (the kill switch)", () => {
    it("409 covalidation_disabled: prepares again once, finalizes the single-host bundle with no flag and no echo", async () => {
      const relay = relayFor(TRIO, 2);
      const prepare = relay.onboardPrepare.getMockImplementation()!;
      let calls = 0;
      relay.onboardPrepare.mockImplementation(async (b: { publicKey: { keyData: string } }) => {
        calls += 1;
        if (calls === 1) return prepare(b);
        const single = await faithfulOnboardingWithHosting(b.publicKey.keyData, (party) =>
          partyToParticipantHostsTx(party, [confirm(FTP)], 1)
        );
        return {
          party: single.party,
          publicKeyFingerprint: single.publicKeyFingerprint,
          onboardingTransactions: single.onboardingTransactions,
          hashToSign: single.hashToSign,
        };
      });
      relay.onboardFinalize
        .mockRejectedValueOnce(http(409, { error: "covalidation_disabled" }))
        .mockImplementation(async () => ({ party: relay.built().party }));
      const w = await run(relay);
      expect(relay.onboardPrepare).toHaveBeenCalledTimes(2);
      expect(relay.onboardFinalize.mock.calls[1]![0]).not.toHaveProperty("covalidation");
      expect(loadWallet()!.party).toBe(w.party);
    });

    it("a fresh prepare for another party is refused", async () => {
      const relay = relayFor(TRIO, 2);
      relay.onboardFinalize.mockRejectedValueOnce(http(409, { error: "covalidation_disabled" }));
      const prepare = relay.onboardPrepare.getMockImplementation()!;
      relay.onboardPrepare.mockImplementationOnce(prepare).mockImplementationOnce(() =>
        prepare({ publicKey: { keyData: generateAgentKey().publicKeySpkiB64 } })
      );
      await expect(run(relay)).rejects.toThrow(OnboardingTopologyMismatchError);
    });
  });

  it("before every finalize retry the status is asked: active means done, no more sends", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValueOnce(pending(1));
    relay.onboardStatus.mockResolvedValue({ party: "x", active: true });
    const w = await run(relay);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(1);
    expect(relay.onboardStatus).toHaveBeenCalledTimes(1);
    expect(w.party).toBe(relay.built().party);
    expect(loadWalletRaw()!.pendingOnboarding).toBeUndefined();
  });

  it("a status route that fails does not stop the retry", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValueOnce(pending(1)).mockRejectedValueOnce(http(429, {}, 1));
    relay.onboardFinalize.mockImplementation(async () => ({ party: relay.built().party, covalidation: true }));
    relay.onboardStatus.mockRejectedValue(http(404, {}));
    await run(relay);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(3);
  });

  it("409 party_hosted_elsewhere is final, with a plain message, and the key is kept", async () => {
    const relay = relayFor(TRIO, 2);
    relay.onboardFinalize.mockRejectedValue(http(409, { error: "party_hosted_elsewhere" }));
    const err = await run(relay).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OnboardingHostedElsewhereError);
    // It may be our own party after a relay restart: retry later, never "make a new wallet".
    expect((err as Error).message).toMatch(/does not host it yet/);
    expect((err as Error).message).toMatch(/run any command in a few minutes/);
    expect((err as Error).message).not.toMatch(/create a new wallet/);
    expect(relay.onboardFinalize).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
    expect(loadWalletRaw()!.privateKeyPkcs8Pem).toContain("PRIVATE KEY");
    expect(loadWalletRaw()!.pendingOnboarding).toBeDefined();
  });

  it("a caller-named non-MainNet network the relay cannot confirm is refused before signing", async () => {
    const relay = relayFor([confirm(FOREIGN)], 1);
    relay.supported.mockRejectedValue(http(500, {}));
    await expect(run(relay, { network: "canton:testnet", networkExplicit: true })).rejects.toThrow(/cannot confirm the relay's network/);
    expect(relay.onboardFinalize).not.toHaveBeenCalled();
    expect(loadWalletRaw()).toBeNull();
  });

  it("an explicit MainNet with /supported unreadable still goes by the strict check", async () => {
    const relay = relayFor([confirm(FTP)], 1);
    relay.supported.mockRejectedValue(http(500, {}));
    const w = await run(relay, { network: "canton:mainnet", networkExplicit: true });
    expect(w.party).toBe(relay.built().party);
  });
});
