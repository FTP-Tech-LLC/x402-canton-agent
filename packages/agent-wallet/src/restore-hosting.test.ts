/**
 * `import` of an existing party checks no hosting and signs nothing; creating a new party keeps the strict
 * MainNet check. The key and namespace bindings hold in both.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Enums_ParticipantPermission as Perm } from "@canton-network/core-ledger-proto";
import type * as Keys from "./keys.js";
import { generateAgentKey } from "./keys.js";
import { ensureWallet } from "./onboard.js";
import { loadWallet } from "./store.js";
import { OnboardingTopologyMismatchError } from "./verify-prepared.js";
import { COVALIDATED_HOSTING_MAINNET } from "./covalidators.js";
import { faithfulOnboardingWithHosting, partyToParticipantHostsTx, signingKey, rawPoint, type HostRecord } from "./_topology-fixture.js";

const signSpy = vi.hoisted(() => vi.fn());
vi.mock("./keys.js", async (orig) => {
  const real = (await orig()) as typeof Keys;
  return { ...real, signHashB64: (...a: Parameters<typeof real.signHashB64>) => (signSpy(), real.signHashB64(...a)) };
});

const [NODE2, NJ, QA] = COVALIDATED_HOSTING_MAINNET.hosts;
const OTHER_NODE = "some-validator-3::1220" + "77".repeat(32);
const confirm = (uid: string): HostRecord => ({ uid, permission: Perm.CONFIRMATION });

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "restore-hosting-"));
  process.env.CANTON_AGENT_HOME = home;
  signSpy.mockClear();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.CANTON_AGENT_HOME;
});

function relayHosting(hosts: HostRecord[], threshold: number, keyUsage?: "foreign") {
  let party = "";
  return {
    onboardPrepare: vi.fn().mockImplementation(async (b: { publicKey: { keyData: string } }) => {
      const foreign = generateAgentKey();
      const built = await faithfulOnboardingWithHosting(b.publicKey.keyData, (p) => {
        party = p;
        return partyToParticipantHostsTx(p, hosts, threshold, keyUsage === "foreign" ? [signingKey(rawPoint(foreign.publicKeySpkiB64))] : undefined);
      });
      return { party: built.party, publicKeyFingerprint: built.publicKeyFingerprint, onboardingTransactions: built.onboardingTransactions, hashToSign: built.hashToSign };
    }),
    onboardFinalize: vi.fn().mockImplementation(async () => ({ party })),
    onboardStatus: vi.fn(),
    supported: vi.fn().mockResolvedValue({ kinds: [{ network: "canton:mainnet" }] }),
  };
}

const restore = (relay: ReturnType<typeof relayHosting>, key = generateAgentKey()) =>
  ensureWallet({ relayUrl: "http://relay", network: "canton:mainnet", networkExplicit: true, relay: relay as never, key, restore: true });
const create = (relay: ReturnType<typeof relayHosting>) =>
  ensureWallet({ relayUrl: "http://relay", network: "canton:mainnet", networkExplicit: true, relay: relay as never });

describe("import: the relay's node hosts the party", () => {
  it.each([
    ["a node that is neither node 1 nor node 2", [confirm(OTHER_NODE)], 1],
    ["node 2 alone", [confirm(NODE2 as string)], 1],
    ["the pinned trio at threshold 2", [NODE2, NJ, QA].map((u) => confirm(u as string)), 2],
    ["three other nodes at threshold 2", [OTHER_NODE, NJ, QA].map((u) => confirm(u as string)), 2],
    ["an observing host among confirming ones", [confirm(NODE2 as string), { uid: OTHER_NODE, permission: Perm.OBSERVATION }], 1],
  ])("restores the wallet when %s", async (_n, hosts, threshold) => {
    const relay = relayHosting(hosts as HostRecord[], threshold as number);
    const w = await restore(relay);
    expect(loadWallet()?.party).toBe(w.party);
    expect(relay.onboardFinalize).not.toHaveBeenCalled();
    expect(signSpy).not.toHaveBeenCalled(); // nothing is signed for a party that exists
  });

  it("still refuses a prepare whose keys are not the agent's own", async () => {
    const relay = relayHosting([confirm(OTHER_NODE)], 1, "foreign");
    await expect(restore(relay)).rejects.toThrow(OnboardingTopologyMismatchError);
    expect(loadWallet()).toBeNull();
  });
});

describe("creating a new party keeps the strict check", () => {
  it.each([
    ["a node that is not a pinned one", [confirm(OTHER_NODE)], 1],
    ["three other nodes at threshold 2", [OTHER_NODE, NJ, QA].map((u) => confirm(u as string)), 2],
  ])("refuses %s on MainNet", async (_n, hosts, threshold) => {
    const relay = relayHosting(hosts as HostRecord[], threshold as number);
    await expect(create(relay)).rejects.toThrow(/--network/);
    expect(relay.onboardFinalize).not.toHaveBeenCalled();
    expect(signSpy).not.toHaveBeenCalled();
  });

  it("creating signs; restoring the same key later on the same relay does not", async () => {
    const key = generateAgentKey();
    const relay = relayHosting([confirm(NODE2 as string)], 1);
    await create(relay);
    expect(signSpy).toHaveBeenCalledTimes(1);
    signSpy.mockClear();
    rmSync(join(home, "wallet.json"), { force: true });
    await restore(relay, key);
    expect(signSpy).not.toHaveBeenCalled();
  });
});

describe("the key as the account page exports it", () => {
  it("import takes `party: ...\nnetwork: ...\n\n<PEM>` as it is", async () => {
    const { agentKeyFromPrivatePem } = await import("./keys.js");
    const k = generateAgentKey();
    const text = `party: agent::1220${"ab".repeat(32)}\nnetwork: canton:mainnet\n\n${k.privateKeyPkcs8Pem}`;
    expect(agentKeyFromPrivatePem(text).publicKeySpkiB64).toBe(k.publicKeySpkiB64);
    expect(agentKeyFromPrivatePem(k.privateKeyPkcs8Pem).publicKeySpkiB64).toBe(k.publicKeySpkiB64);
  });
});
