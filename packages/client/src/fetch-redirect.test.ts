import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { HEADER_PAYMENT_REQUIRED_V2, encodeBase64Json, type PaymentRequirements } from "@ftptech/x402-canton-core";
import { peekChosenRequirement, wrapFetchWithCantonPayment, X402PaymentError } from "./fetch.js";
import type { CantonSigner } from "./signer.js";

const PAYER = "agent::1220abc";
const FACILITATOR = "ftp_facilitator::1220fff";

const accepts: PaymentRequirements[] = [
  {
    scheme: "exact",
    network: "canton:devnet",
    amount: "1000000000",
    asset: `${FACILITATOR}::TestToken`,
    payTo: "merchant::1220e",
    maxTimeoutSeconds: 60,
    extra: {
      assetTransferMethod: "transfer-factory",
      feePayer: FACILITATOR,
      synchronizerId: "global-domain::1220xyz",
      instrumentId: { admin: FACILITATOR, id: "TestToken" },
    },
  },
];
const PAYMENT_REQUIRED = encodeBase64Json({ x402Version: 2, resource: { url: "http://merchant/" }, accepts });

function signer(): CantonSigner {
  return {
    party: PAYER,
    signTransferFactory: vi.fn().mockResolvedValue({
      payerParty: PAYER,
      preparedTxHash: "ab".repeat(32),
      preparedTransactionBytes: new Uint8Array([1, 2, 3, 4]),
      signatureB64: Buffer.alloc(64, 7).toString("base64"),
    }),
  };
}

interface Seen {
  path: string;
  method: string;
  payment: string | undefined;
  type: string | undefined;
  body: string;
}

/** A server that records each request and answers it with `route`. */
async function serve(seen: Seen[], route: (s: Seen) => { status: number; headers?: Record<string, string>; body?: string }) {
  const server: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const s: Seen = {
        path: req.url ?? "",
        method: req.method ?? "",
        payment: req.headers["payment-signature"] as string | undefined,
        type: req.headers["content-type"],
        body: Buffer.concat(chunks).toString(),
      };
      seen.push(s);
      const out = route(s);
      res.writeHead(out.status, out.headers);
      res.end(out.body ?? "");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const ask = { status: 402, headers: { [HEADER_PAYMENT_REQUIRED_V2]: PAYMENT_REQUIRED }, body: "{}" };

describe("redirects and the payment", () => {
  const here: Seen[] = [];
  const there: Seen[] = [];
  let a: Server;
  let b: Server;
  let A = "";
  let B = "";

  beforeAll(async () => {
    ({ server: b, origin: B } = await serve(there, (s) => (s.path === "/free" ? { status: 200, body: "free" } : ask)));
    ({ server: a, origin: A } = await serve(here, (s) => {
      const paid = s.payment !== undefined;
      const to = (status: number, location: string) => ({ status, headers: { location } });
      switch (s.path) {
        case "/to-402":
          return to(302, `${B}/charge`);
        case "/to-free":
          return to(302, `${B}/free`);
        case "/hop":
          return to(302, "/charge-here");
        case "/charge-here":
          return paid ? { status: 200, body: "here" } : ask;
        case "/dir":
          return paid ? to(301, "/dir/") : ask;
        case "/dir/":
          return paid ? { status: 200, body: "<h1>dir</h1>" } : ask;
        case "/form":
          return paid ? to(303, "/done") : ask;
        case "/keep":
          return paid ? to(307, "/kept") : ask;
        case "/done":
        case "/kept":
          return { status: 200, body: `${s.method} ${s.body}` };
        case "/paid-moves":
          return paid ? to(307, `${B}/charge`) : ask;
        case "/refused-hop":
          return paid ? to(302, "/secret") : ask;
        case "/loop":
          return paid ? to(302, "/loop") : ask;
        case "/bad-location":
          return paid ? to(302, "http://[::1") : ask;
        default:
          return { status: 404 };
      }
    }));
  });
  afterAll(() => {
    a.close();
    b.close();
  });
  const reset = () => {
    here.length = 0;
    there.length = 0;
  };

  it("a 402 reached through a redirect to another origin is not paid: nothing is signed", async () => {
    reset();
    const s = signer();
    const err = await wrapFetchWithCantonPayment(fetch, s)(`${A}/to-402`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(X402PaymentError);
    expect((err as X402PaymentError).code).toBe("CROSS_ORIGIN_REDIRECT");
    expect((err as Error).message).toContain(`the 402 came from ${B}/charge after a redirect from ${A}`);
    expect(s.signTransferFactory).not.toHaveBeenCalled();
    expect(there.map((t) => t.payment)).toEqual([undefined]);
  });

  it("a 402 reached through a redirect within the origin is paid there, once checkPaymentUrl passed its URL", async () => {
    reset();
    const s = signer();
    const order: string[] = [];
    const sign = s.signTransferFactory!;
    s.signTransferFactory = async (i) => (order.push("sign"), sign(i));
    const checkPaymentUrl = vi.fn((u: string) => void order.push(u));
    const res = await wrapFetchWithCantonPayment(fetch, s, { checkPaymentUrl })(`${A}/hop`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("here");
    expect(order.slice(0, 2)).toEqual([`${A}/charge-here`, "sign"]);
    const paid = here.filter((h) => h.payment !== undefined);
    expect(paid.map((h) => h.path)).toEqual(["/hop", "/charge-here"]);
    expect(new Set(paid.map((h) => h.payment)).size).toBe(1);
  });

  it("checkPaymentUrl refusing the 402's URL signs nothing", async () => {
    reset();
    const s = signer();
    const refused = new Error("not a URL this wallet pays");
    const err = await wrapFetchWithCantonPayment(fetch, s, {
      checkPaymentUrl: () => {
        throw refused;
      },
    })(`${A}/hop`).catch((e: unknown) => e);
    expect(err).toBe(refused);
    expect(s.signTransferFactory).not.toHaveBeenCalled();
    expect(here.every((h) => h.payment === undefined)).toBe(true);
  });

  it("the paid request follows a redirect within the origin with the same payment (express.static's slash)", async () => {
    reset();
    const res = await wrapFetchWithCantonPayment(fetch, signer())(`${A}/dir`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<h1>dir</h1>");
    const paid = here.filter((h) => h.payment !== undefined);
    expect(paid.map((h) => h.path)).toEqual(["/dir", "/dir/"]);
    expect(paid[0]!.payment).toBe(paid[1]!.payment);
  });

  it("follows fetch's method rules: 303 after a POST is a GET with no body, 307 keeps the POST and its body", async () => {
    reset();
    const pay = wrapFetchWithCantonPayment(fetch, signer());
    const form = await pay(`${A}/form`, { method: "POST", body: "x=1", headers: { "content-type": "text/plain" } });
    expect(await form.text()).toBe("GET ");
    expect(here.find((h) => h.path === "/done")).toMatchObject({ method: "GET", type: undefined });
    const kept = await pay(`${A}/keep`, { method: "POST", body: "y=2", headers: { "content-type": "text/plain" } });
    expect(await kept.text()).toBe("POST y=2");
    expect(here.find((h) => h.path === "/kept")).toMatchObject({ method: "POST", type: "text/plain" });
    const request = await pay(new Request(`${A}/keep`, { method: "POST", body: "z=3" }));
    expect(await request.text()).toBe("POST z=3");
  });

  it("a paid request redirected to another origin is PAYMENT_UNCONFIRMED, and the payment is not sent there", async () => {
    reset();
    const s = signer();
    const err = await wrapFetchWithCantonPayment(fetch, s)(`${A}/paid-moves`, { method: "POST", body: "{}" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(X402PaymentError);
    expect((err as X402PaymentError).code).toBe("PAYMENT_UNCONFIRMED");
    expect((err as X402PaymentError).location).toBe(`${B}/charge`);
    expect(s.signTransferFactory).toHaveBeenCalledTimes(1);
    expect(there).toEqual([]);
  });

  it("checkPaymentUrl refusing a redirect of the paid request stops it there", async () => {
    reset();
    const refused = new Error("not a URL this wallet pays");
    const err = await wrapFetchWithCantonPayment(fetch, signer(), {
      checkPaymentUrl: (u) => {
        if (u.endsWith("/secret")) throw refused;
      },
    })(`${A}/refused-hop`).catch((e: unknown) => e);
    expect((err as X402PaymentError).code).toBe("PAYMENT_UNCONFIRMED");
    expect((err as X402PaymentError).cause).toBe(refused);
    expect((err as X402PaymentError).location).toBe(`${A}/secret`);
    expect(here.some((h) => h.path === "/secret")).toBe(false);
  });

  it("follows at most 20 redirects of the paid request, as fetch does", async () => {
    reset();
    const err = await wrapFetchWithCantonPayment(fetch, signer())(`${A}/loop`).catch((e: unknown) => e);
    expect((err as X402PaymentError).code).toBe("PAYMENT_UNCONFIRMED");
    expect((err as Error).message).toContain("redirected 20 times");
    expect(here.filter((h) => h.payment !== undefined)).toHaveLength(21);
  });

  it("a Location that is not a URL, after the payment went out, is PAYMENT_UNCONFIRMED", async () => {
    reset();
    const err = await wrapFetchWithCantonPayment(fetch, signer())(`${A}/bad-location`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(X402PaymentError);
    expect((err as X402PaymentError).code).toBe("PAYMENT_UNCONFIRMED");
  });

  it("a request that is not charged still follows its redirects", async () => {
    reset();
    const res = await wrapFetchWithCantonPayment(fetch, signer())(`${A}/to-free`);
    expect(res.status).toBe(200);
    expect(res.redirected).toBe(true);
    expect(await res.text()).toBe("free");
  });

  it("the peek cannot tell for a 402 reached through a redirect", async () => {
    const res = await fetch(`${A}/to-402`);
    expect(res.status).toBe(402);
    expect(peekChosenRequirement(res, signer())).toBeUndefined();
  });
});
