import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type * as Tx from "./tx.js";

vi.mock("./tx.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Tx>()),
  payViaTransferFactory: vi.fn(async (_relay: unknown, wallet: { party: string }) => ({
    payerParty: wallet.party,
    txHash: "AAAA",
    preparedTxHashHex: "00",
    preparedTransactionBytes: new Uint8Array([1]),
    signatureB64: "c2ln",
    hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2" as const,
  })),
}));

const { makePayingFetchForWallet } = await import("./pay.js");
const { payViaTransferFactory } = await import("./tx.js");
const { generateAgentKey } = await import("./keys.js");

const DSO = "DSO::1220dso";

function wallet() {
  const k = generateAgentKey();
  return {
    network: "canton:mainnet",
    relayUrl: "http://relay",
    party: "agent::12201",
    publicKeySpkiB64: k.publicKeySpkiB64,
    privateKeyPkcs8Pem: k.privateKeyPkcs8Pem,
    publicKeyFingerprint: "12201fp",
    createdAt: "t",
  };
}

describe("the wallet's paying fetch and a redirect", () => {
  /** Whether each request the other origin received carried a payment. */
  const elsewhereSaw: boolean[] = [];
  let named: Server;
  let elsewhere: Server;
  let namedOrigin = "";
  const prevDso = process.env.CANTON_AGENT_DSO_PARTY;

  beforeAll(async () => {
    process.env.CANTON_AGENT_DSO_PARTY = DSO;
    const required = {
      x402Version: 2,
      resource: { url: "http://elsewhere/charge" },
      accepts: [
        {
          scheme: "exact",
          network: "canton:mainnet",
          amount: "100000000",
          asset: "CC",
          payTo: "stranger::1220e",
          maxTimeoutSeconds: 120,
          extra: {
            assetTransferMethod: "transfer-factory",
            feePayer: "fac::1220f",
            synchronizerId: "global-domain::1220s",
            instrumentId: { admin: DSO, id: "Amulet" },
          },
        },
      ],
    };
    elsewhere = createServer((req, res) => {
      elsewhereSaw.push(req.headers["payment-signature"] !== undefined);
      res.writeHead(402, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(required)).toString("base64") });
      res.end("{}");
    });
    await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
    const elsewhereOrigin = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
    // /go leaves the origin; /stay redirects within it to a 402 there.
    named = createServer((req, res) => {
      if (req.url === "/here") {
        res.writeHead(402, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(required)).toString("base64") });
        res.end("{}");
        return;
      }
      res.writeHead(302, { location: req.url === "/stay" ? "/here" : `${elsewhereOrigin}/charge` });
      res.end();
    });
    await new Promise<void>((r) => named.listen(0, "127.0.0.1", r));
    namedOrigin = `http://127.0.0.1:${(named.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    named.close();
    elsewhere.close();
    if (prevDso === undefined) delete process.env.CANTON_AGENT_DSO_PARTY;
    else process.env.CANTON_AGENT_DSO_PARTY = prevDso;
  });

  it("does not sign a 402 another origin answered after a redirect, and sends that origin no payment", async () => {
    const f = await makePayingFetchForWallet(wallet(), { maxPaymentValue: "0.05" });
    await expect(f(`${namedOrigin}/go`)).rejects.toMatchObject({ code: "CROSS_ORIGIN_REDIRECT" });
    expect(payViaTransferFactory).not.toHaveBeenCalled();
    expect(elsewhereSaw.length).toBeGreaterThan(0);
    expect(elsewhereSaw.every((p) => !p)).toBe(true);
  });

  it("hands the client checkPaymentUrl: a 402 within the origin is checked at its own URL before signing", async () => {
    const seen: string[] = [];
    const f = await makePayingFetchForWallet(wallet(), {
      maxPaymentValue: "0.05",
      checkPaymentUrl: (u) => {
        seen.push(u);
        throw new Error("refused by the caller");
      },
    });
    await expect(f(`${namedOrigin}/stay`)).rejects.toThrow("refused by the caller");
    expect(seen).toEqual([`${namedOrigin}/here`]);
    expect(payViaTransferFactory).not.toHaveBeenCalled();
  });
});
