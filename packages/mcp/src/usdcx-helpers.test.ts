import { describe, it, expect } from "vitest";
import { KNOWN_INSTRUMENTS } from "@ftptech/canton-agent-wallet";
import { USDCX_INSTRUMENT_KEY, payTokenKey, readPayTokenHolding } from "./usdcx.js";

const U = KNOWN_INSTRUMENTS.USDCx!;
const C = KNOWN_INSTRUMENTS.USDC!;
const relay = (h: unknown) =>
  ({
    holdings: async () => {
      if (h instanceof Error) throw h;
      return h;
    },
  }) as never;

describe("USDCx helpers", () => {
  it("key the MainNet tokens the way the signer does", () => {
    expect(USDCX_INSTRUMENT_KEY).toBe(`${U.admin}|USDCx`);
    expect(payTokenKey("USDC")).toBe(`${C.admin}|USDC`);
    expect(C.admin).toBe("usdc-admin::1220c1db488129c2daccd3c272d176a80a5b4b06e0079d6c0f2c4068bbba53019b75");
  });

  it("read the total of the token asked for, and nothing they cannot vouch for", async () => {
    const inst = { admin: U.admin, id: "USDCx", total: "2.5000000000", holdings: [] };
    expect(await readPayTokenHolding(relay({ party: "p", complete: true, instruments: [inst] }), "p", "USDCx")).toBe(2.5);
    expect(await readPayTokenHolding(relay({ party: "p", complete: true, instruments: [] }), "p", "USDCx")).toBe(0);
    // An older relay lists everything; only USDCx counts.
    const cc = { admin: "DSO::1220", id: "Amulet", total: "99", holdings: [] };
    expect(await readPayTokenHolding(relay({ party: "p", complete: true, instruments: [cc, inst] }), "p", "USDCx")).toBe(2.5);
    const usdc = { admin: C.admin, id: "USDC", total: "7.250000", holdings: [] };
    const fake = { ...usdc, admin: "usdc-admin::1220ffff", total: "100.000000" };
    expect(await readPayTokenHolding(relay({ party: "p", complete: true, instruments: [inst, fake, usdc] }), "p", "USDC")).toBe(7.25);
    expect(await readPayTokenHolding(relay({ party: "p", complete: true, instruments: [inst, usdc] }), "p", "USDCx")).toBe(2.5);
    expect(await readPayTokenHolding(relay({ party: "p", complete: false, instruments: [inst] }), "p", "USDCx")).toBeUndefined();
    expect(await readPayTokenHolding(relay(new Error("413")), "p", "USDCx")).toBeUndefined();
  });
});
