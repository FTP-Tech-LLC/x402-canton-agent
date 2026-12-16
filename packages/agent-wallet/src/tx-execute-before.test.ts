/**
 * transfer() with `executeBeforeMs` (design §9.5, I2, C1-11): the deadline the
 * caller wrote down before submitting is the one in the command, and the
 * verifier holds the signed bytes to it in microseconds. Without the new
 * options, the relay sees exactly today's requests and the verifier today's
 * expectation.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { generateAgentKey, verifyHashB64 } from "./keys.js";
import type { AgentWallet } from "./store.js";
import type { HashBindingOptions, PreparedTransferExpectation } from "./verify-prepared.js";
import {
  buildPrepared,
  transferTail,
  vContractId,
  vList,
  vRecord,
  vTextMap,
  vTimestamp,
} from "./_prepared-fixture.js";

const seenExpect = vi.fn();
vi.mock("./verify-prepared.js", async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const check = real["assertPreparedTransferMatches"] as (b64: string, e: PreparedTransferExpectation) => void;
  return {
    ...real,
    assertPreparedTransferMatches: (b64: string, e: PreparedTransferExpectation) => {
      seenExpect(e);
      check(b64, e);
    },
  };
});

const { transfer } = await import("./tx.js");
const { RelayClient } = await import("./relay-client.js");
const { PreparedTransferMismatchError } = await import("./verify-prepared.js");

function RECOMPUTE(b64: string): string {
  return createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64");
}
const BOUND: HashBindingOptions = { recomputeHash: RECOMPUTE };

const DSO = "DSO::1220cafe";
const PARTY = "agent::1220abcd";
const MERCHANT = "merchant.payments::1220beef";
const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const E_MS = NOW + 600_000;

function wallet(): AgentWallet {
  const k = generateAgentKey();
  return {
    network: "canton:testnet",
    relayUrl: "http://relay",
    party: PARTY,
    publicKeySpkiB64: k.publicKeySpkiB64,
    privateKeyPkcs8Pem: k.privateKeyPkcs8Pem,
    publicKeyFingerprint: "agentfp",
    createdAt: "t",
  };
}

interface Seen {
  method: string;
  url: string;
  body: string | undefined;
}
type Tail = Parameters<typeof transferTail>[0];

/** A relay over fetch that records every request. `prepared` builds the bytes
 *  from the command's transfer (default: an honest echo of it). */
function stubRelay(prepared?: (t: Tail & { sender: string; receiver: string; amount: string }, cid: string) => string) {
  const seen: Seen[] = [];
  const fetchMock = vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
    seen.push({ method: init.method ?? "GET", url, body: init.body });
    if (url.endsWith("/balance")) {
      return new Response(
        JSON.stringify({ party: PARTY, amulet: 1, cc: "10.0", holdings: [{ cid: "h1", amount: "10.0" }] }),
        { status: 200 }
      );
    }
    if (url.endsWith("/v1/wallet/resolve/transfer-factory")) {
      return new Response(
        JSON.stringify({
          factoryId: "fc1",
          transferKind: "direct",
          transferFactoryTemplateId: "#pkg:Mod:TransferFactory",
          instrumentId: { admin: DSO, id: "Amulet" },
          choiceContextData: { values: {} },
          disclosedContracts: [],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/v1/wallet/submit/prepare")) {
      const b = JSON.parse(init.body ?? "{}");
      const cmd = b.commands[0].ExerciseCommand;
      const t = cmd.choiceArgument.transfer;
      const bytes = prepared
        ? prepared(t, cmd.contractId)
        : buildPrepared({
            sender: t.sender,
            receiver: t.receiver,
            amount: t.amount,
            admin: DSO,
            id: "Amulet",
            contractId: cmd.contractId,
            transferExtra: transferTail(t),
          });
      return new Response(JSON.stringify({ preparedTransaction: bytes, hash: RECOMPUTE(bytes) }), { status: 200 });
    }
    if (url.endsWith("/v1/wallet/submit/execute")) {
      return new Response(JSON.stringify({ updateId: "u1" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { seen, fetchMock };
}

/** The honest bytes, except that the deadline is `deltaUs` microseconds off. */
const movedDeadline =
  (deltaUs: number) =>
  (t: Tail & { sender: string; receiver: string; amount: string }, cid: string): string =>
    buildPrepared({
      sender: t.sender,
      receiver: t.receiver,
      amount: t.amount,
      admin: DSO,
      id: "Amulet",
      contractId: cid,
      transferExtra: [
        { label: "requestedAt", value: vTimestamp(Date.parse(t.requestedAt) * 1000) },
        { label: "executeBefore", value: vTimestamp(Date.parse(t.executeBefore) * 1000 + deltaUs) },
        { label: "inputHoldingCids", value: vList(t.inputHoldingCids.map(vContractId)) },
        { label: "meta", value: vRecord([{ label: "values", value: vTextMap(t.meta.values) }]) },
      ],
    });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  seenExpect.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const rid = (prefix: string) => `${prefix}-${NOW}-${(0.5).toString(36).slice(2, 8)}`;

/** Today's prepare body for a CC transfer of 1 CC to MERCHANT, key order included. */
function todaysPrepareBody(executeBefore: string): string {
  return JSON.stringify({
    userId: "agent",
    commandId: rid("agent"),
    actAs: [PARTY],
    commands: [
      {
        ExerciseCommand: {
          templateId: "#pkg:Mod:TransferFactory",
          contractId: "fc1",
          choice: "TransferFactory_Transfer",
          choiceArgument: {
            expectedAdmin: DSO,
            transfer: {
              sender: PARTY,
              receiver: MERCHANT,
              amount: "1.0000000000",
              instrumentId: { admin: DSO, id: "Amulet" },
              requestedAt: new Date(NOW - 2000).toISOString(),
              executeBefore,
              inputHoldingCids: ["h1"],
              meta: { values: {} },
            },
            extraArgs: { context: { values: {} }, meta: { values: {} } },
          },
        },
      },
    ],
    disclosedContracts: [],
    packageIdSelectionPreference: [],
    verboseHashing: false,
  });
}

describe("transfer() without the new options: today's requests and today's expectation", () => {
  it("sends the relay exactly what it sent before", async () => {
    const { seen } = stubRelay();
    const w = wallet();
    expect(await transfer(new RelayClient({ relayUrl: "http://relay" }), w, { receiver: MERCHANT, amount: "1.0000000000", hashBinding: BOUND })).toBe("u1");

    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET http://relay/v1/wallet/agent%3A%3A1220abcd/balance",
      "POST http://relay/v1/wallet/resolve/transfer-factory",
      "POST http://relay/v1/wallet/submit/prepare",
      "POST http://relay/v1/wallet/submit/execute",
    ]);
    expect(seen[0]!.body).toBeUndefined();
    expect(seen[1]!.body).toBe(
      JSON.stringify({ sender: PARTY, receiver: MERCHANT, amount: "1.0000000000", inputHoldingCids: ["h1"] })
    );
    expect(seen[2]!.body).toBe(todaysPrepareBody(new Date(NOW + 600_000).toISOString()));

    const exec = JSON.parse(seen[3]!.body!) as {
      preparedTransaction: string;
      partySignatures: { signatures: Array<{ signatures: Array<{ signature: string }> }> };
    };
    const sig = exec.partySignatures.signatures[0]!.signatures[0]!.signature;
    expect(verifyHashB64(RECOMPUTE(exec.preparedTransaction), sig, w.publicKeySpkiB64)).toBe(true);
    expect(seen[3]!.body).toBe(
      JSON.stringify({
        submissionId: rid("agent-exec"),
        preparedTransaction: exec.preparedTransaction,
        hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2",
        partySignatures: {
          signatures: [
            {
              party: PARTY,
              signatures: [
                {
                  format: "SIGNATURE_FORMAT_CONCAT",
                  signature: sig,
                  signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
                  signedBy: "agentfp",
                },
              ],
            },
          ],
        },
        deduplicationPeriod: { Empty: {} },
      })
    );
  });

  it("hands the verifier exactly today's expectation, with no new key", async () => {
    stubRelay();
    await transfer(new RelayClient({ relayUrl: "http://relay" }), wallet(), { receiver: MERCHANT, amount: "1.0000000000", hashBinding: BOUND });
    expect(seenExpect).toHaveBeenCalledTimes(1);
    expect(seenExpect.mock.calls[0]![0]).toStrictEqual({
      sender: PARTY,
      receiver: MERCHANT,
      amount: "1.0000000000",
      instrumentId: "Amulet",
      expectedContractId: "fc1",
      templateQualifiedName: "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules",
      meta: {},
      executeBeforeMaxMs: NOW + 600_000 + 60_000,
      nowMs: NOW,
    });
  });

  it("with both options set to undefined, still today's requests and expectation", async () => {
    const { seen } = stubRelay();
    await transfer(new RelayClient({ relayUrl: "http://relay" }), wallet(), {
      receiver: MERCHANT,
      amount: "1.0000000000",
      hashBinding: BOUND,
      executeBeforeMs: undefined,
      expectDirect: undefined,
    });
    expect(seen[2]!.body).toBe(todaysPrepareBody(new Date(NOW + 600_000).toISOString()));
    const e = seenExpect.mock.calls[0]![0] as Record<string, unknown>;
    expect("executeBeforeExactUs" in e).toBe(false);
    expect("requireDirect" in e).toBe(false);
  });
});

describe("transfer() with executeBeforeMs: the exact deadline", () => {
  it("writes that instant into the command and pins it in microseconds", async () => {
    const { seen } = stubRelay();
    await transfer(new RelayClient({ relayUrl: "http://relay" }), wallet(), {
      receiver: MERCHANT,
      amount: "1.0000000000",
      hashBinding: BOUND,
      executeBeforeMs: E_MS + 123,
    });
    expect(seen[2]!.body).toBe(todaysPrepareBody(new Date(E_MS + 123).toISOString()));
    expect(seenExpect.mock.calls[0]![0]).toStrictEqual({
      sender: PARTY,
      receiver: MERCHANT,
      amount: "1.0000000000",
      instrumentId: "Amulet",
      expectedContractId: "fc1",
      templateQualifiedName: "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules",
      meta: {},
      executeBeforeMaxMs: E_MS + 123 + 60_000,
      executeBeforeExactUs: BigInt(E_MS + 123) * 1000n,
      nowMs: NOW,
    });
    expect(seen.at(-1)!.url).toMatch(/\/submit\/execute$/);
  });

  it("refuses bytes whose deadline is 1 µs earlier or later, and executes nothing", async () => {
    for (const delta of [-1, 1]) {
      const { seen } = stubRelay(movedDeadline(delta));
      await expect(
        transfer(new RelayClient({ relayUrl: "http://relay" }), wallet(), {
          receiver: MERCHANT,
          amount: "1.0000000000",
          hashBinding: BOUND,
          executeBeforeMs: E_MS,
        })
      ).rejects.toBeInstanceOf(PreparedTransferMismatchError);
      expect(seen.some((s) => s.url.endsWith("/submit/execute"))).toBe(false);
    }
  });

  it("the same 1 µs moves pass without the option (today's minute of slack)", async () => {
    for (const delta of [-1, 1]) {
      stubRelay(movedDeadline(delta));
      await expect(
        transfer(new RelayClient({ relayUrl: "http://relay" }), wallet(), { receiver: MERCHANT, amount: "1.0000000000", hashBinding: BOUND })
      ).resolves.toBe("u1");
    }
  });

  it("refuses a deadline that is not after now, more than 24 h ahead or not a whole ms, before any relay call", async () => {
    for (const bad of [NOW, NOW - 1, NOW + 86_400_000 + 1, E_MS + 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { fetchMock } = stubRelay();
      await expect(
        transfer(new RelayClient({ relayUrl: "http://relay" }), wallet(), {
          receiver: MERCHANT,
          amount: "1.0000000000",
          hashBinding: BOUND,
          executeBeforeMs: bad,
        })
      ).rejects.toThrow(/executeBeforeMs/);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it("accepts the edges: 1 ms after now and exactly 24 h ahead", async () => {
    for (const edge of [NOW + 1, NOW + 86_400_000]) {
      const { seen } = stubRelay();
      await transfer(new RelayClient({ relayUrl: "http://relay" }), wallet(), {
        receiver: MERCHANT,
        amount: "1.0000000000",
        hashBinding: BOUND,
        executeBeforeMs: edge,
      });
      expect(JSON.parse(seen[2]!.body!).commands[0].ExerciseCommand.choiceArgument.transfer.executeBefore).toBe(
        new Date(edge).toISOString()
      );
    }
  });
});
