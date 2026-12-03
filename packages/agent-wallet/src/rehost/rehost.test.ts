/**
 * `canton-agent-wallet rehost sign` as a command. The core's own cases (every refusal, v30 and v31) are in
 * scripts/party-replication/sign-recovery.test.mjs, which runs the same code.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { generateKeyPairSync, randomBytes, verify as edVerify, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rehostCommand } from "./command.js";
import { encodePartyToParticipantTx, keyFingerprint, cantonHash, appendSignature, decodeSignedTopologyTransaction, wrapVersioned } from "./topology.js";
import { encLenField, encVarintField } from "./pb.js";
import { saveWallet } from "../store.js";

const uid = (n: string, c: string): string => `${n}::1220${c.repeat(64)}`;
const S = uid("FTP-validator-2", "a");
const NJ = uid("nodejumper-main-1", "c");
const QS = uid("qasara-validator-1", "d");
const T = uid("FTP-validator-1", "b");
const CONF = 2;
const OBS = 3;
const h = (u: string, permission: number, onboarding = false) => ({ uid: u, permission, ...(onboarding ? { onboarding: true } : {}) });

let dir: string;
let home: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rehost-"));
  home = join(dir, "home");
  process.env.CANTON_AGENT_HOME = home;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.CANTON_AGENT_HOME;
});

interface Party {
  party: string;
  pub: KeyObject;
  pem: string;
  raw: Buffer;
}
function newParty(): Party {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const raw = Buffer.from(spki.subarray(-32));
  return { party: `coval3::${keyFingerprint(raw)}`, pub: publicKey, pem: privateKey.export({ type: "pkcs8", format: "pem" }) as string, raw };
}
const nodeSig = { signature: randomBytes(64), signedBy: "1220" + "b".repeat(64) };
const proposalOf = (tx: Buffer): Buffer => appendSignature(Buffer.concat([encLenField(1, wrapVersioned(tx)), encVarintField(3, 1)]), nodeSig);
const keys = (p: Party) => ({ threshold: 1, keys: [p.raw] });
const CUR = [h(S, CONF), h(NJ, CONF), h(QS, CONF)];

function files(p: Party, over: Record<string, unknown> = {}) {
  const current = encodePartyToParticipantTx({ serial: 4, party: p.party, threshold: 2, participants: CUR, partySigningKeys: keys(p) });
  const tx = encodePartyToParticipantTx({ serial: 5, party: p.party, threshold: 2, participants: [...CUR, h(T, OBS, true)], partySigningKeys: keys(p), ...over });
  const w = (name: string, b: Buffer): string => {
    const f = join(dir, name);
    writeFileSync(f, b.toString("base64") + "\n");
    return f;
  };
  return { tx, current, proposal: w("p.proposal.b64", proposalOf(tx)), readA: w("a.current.b64", wrapVersioned(current)), readB: w("b.current.b64", wrapVersioned(current)) };
}
const addArgs = (f: ReturnType<typeof files>, extra: string[] = []): string[] => [
  "sign", "--shape", "add", "--in", f.proposal, "--out", join(dir, "p.signed.b64"),
  "--current", f.readA, "--current", f.readB, "--serial", "4", "--add-uid", T,
  "--hosts", `${S}:CONFIRMATION,${NJ}:CONFIRMATION,${QS}:CONFIRMATION`, "--threshold", "2", ...extra,
];
const save = (p: Party): void =>
  saveWallet({ network: "canton:mainnet", relayUrl: "http://r", party: p.party, publicKeySpkiB64: "x", privateKeyPkcs8Pem: p.pem, publicKeyFingerprint: p.party.split("::")[1] as string, createdAt: "2026-12-01T00:00:00.000Z" });

describe("rehost sign --shape add", () => {
  it("signs with the wallet.json key: prints the diff and the hash, writes the signed file", async () => {
    const p = newParty();
    save(p);
    const f = files(p);
    const lines = await rehostCommand(addArgs(f));
    const text = lines.join("\n");
    expect(text).toContain("serial: 4 -> 5");
    expect(text).toMatch(new RegExp(`host   \\+ ${T}:OBSERVATION\\+onboarding`));
    expect(text).toContain("threshold: 2 -> 2");
    expect(text).toMatch(/party keys: unchanged/);
    expect(text).toContain(`hash: ${cantonHash(11, wrapVersioned(f.tx)).toString("hex")}`);
    expect(text).toContain("SIGNED");
    const out = Buffer.from(readFileSync(join(dir, "p.signed.b64"), "utf8").trim(), "base64");
    const d = decodeSignedTopologyTransaction(out);
    expect(d.transaction.equals(wrapVersioned(f.tx))).toBe(true);
    expect(d.signatures).toHaveLength(2);
    expect(edVerify(null, cantonHash(11, wrapVersioned(f.tx)), p.pub, d.signatures[1]!.signature)).toBe(true);
  });

  it("signs with --key-file: a bare PEM (with --party), and a hosted-MCP style JSON export", async () => {
    const p = newParty();
    const f = files(p);
    const pemFile = join(dir, "key.pem");
    writeFileSync(pemFile, p.pem);
    const out1 = join(dir, "pem.signed.b64");
    await rehostCommand([...addArgs(f).filter((_, i, a) => a[i - 1] !== "--out" && a[i] !== "--out"), "--out", out1, "--key-file", pemFile, "--party", p.party]);
    expect(existsSync(out1)).toBe(true);
    const jsonFile = join(dir, "export.json");
    writeFileSync(jsonFile, JSON.stringify({ wallets: [{ userId: "u1", wallet: { party: p.party, privateKeyPkcs8Pem: p.pem } }] }));
    const out2 = join(dir, "json.signed.b64");
    await rehostCommand([...addArgs(f).filter((_, i, a) => a[i - 1] !== "--out" && a[i] !== "--out"), "--out", out2, "--key-file", jsonFile]);
    expect(readFileSync(out2, "utf8")).toBe(readFileSync(out1, "utf8"));
  });

  it("--check-only needs no key and no --out", async () => {
    const p = newParty();
    const f = files(p);
    const lines = await rehostCommand(["sign", "--shape", "add", "--in", f.proposal, "--current", f.readA, "--current", f.readB, "--serial", "4", "--add-uid", T, "--hosts", `${S}:CONFIRMATION,${NJ}:CONFIRMATION,${QS}:CONFIRMATION`, "--threshold", "2", "--party", p.party, "--check-only"]);
    expect(lines.join("\n")).toContain("OK (not signed)");
    expect(existsSync(join(dir, "p.signed.b64"))).toBe(false);
  });

  const refusals: Array<[string, (f: ReturnType<typeof files>, p: Party) => string[], RegExp]> = [
    ["a single reading", (f) => ["sign", "--shape", "add", "--in", f.proposal, "--out", join(dir, "o.b64"), "--current", f.readA, "--serial", "4", "--add-uid", T, "--hosts", `${S}:CONFIRMATION`, "--threshold", "2"], /pass the current mapping twice/],
    ["the same file twice", (f) => ["sign", "--shape", "add", "--in", f.proposal, "--out", join(dir, "o.b64"), "--current", f.readA, "--current", f.readA, "--serial", "4", "--add-uid", T, "--hosts", `${S}:CONFIRMATION`, "--threshold", "2"], /different files/],
    ["no serial", (f) => addArgs(f).filter((a, i, all) => a !== "--serial" && all[i - 1] !== "--serial"), /missing --serial/],
    ["a wrong serial", (f) => addArgs(f).map((a, i, all) => (all[i - 1] === "--serial" ? "9" : a)), /independently read serial is 9/],
    ["no add uid", (f) => addArgs(f).filter((a, i, all) => a !== "--add-uid" && all[i - 1] !== "--add-uid"), /needs --add-uid/],
    ["a bad shape", (f) => addArgs(f).map((a, i, all) => (all[i - 1] === "--shape" ? "other" : a)), /--shape is add, final or abort/],
    ["an unknown flag", (f) => [...addArgs(f), "--force"], /force/],
  ];
  for (const [name, make, why] of refusals) {
    it(`refuses ${name}`, async () => {
      const p = newParty();
      save(p);
      await expect(rehostCommand(make(files(p), p))).rejects.toThrow(why);
      expect(existsSync(join(dir, "o.b64"))).toBe(false);
      expect(existsSync(join(dir, "p.signed.b64"))).toBe(false);
    });
  }

  it("refuses readings that disagree, a duplicate-mapping proposal, a key that is not the party's, a wallet for another party, an existing --out", async () => {
    const p = newParty();
    save(p);
    const f = files(p);
    const other = wrapVersioned(encodePartyToParticipantTx({ serial: 4, party: p.party, threshold: 2, participants: [h(S, CONF), h(NJ, CONF), h(uid("evil", "e"), CONF)], partySigningKeys: keys(p) }));
    writeFileSync(f.readB, other.toString("base64"));
    await expect(rehostCommand(addArgs(f))).rejects.toThrow(/readings of the current mapping differ/);

    const g = files(p);
    const dup = Buffer.concat([g.tx.subarray(0, 4), g.tx]); // 08 01 10 05 then the whole transaction again: field 1 and 2 twice
    writeFileSync(g.proposal, proposalOf(dup).toString("base64"));
    await expect(rehostCommand(addArgs(g))).rejects.toThrow(/more than once/);

    const q = newParty();
    const kf = join(dir, "other.pem");
    writeFileSync(kf, q.pem);
    const h2 = files(p);
    await expect(rehostCommand([...addArgs(h2), "--key-file", kf, "--party", p.party])).rejects.toThrow(/does not control/);
    await expect(rehostCommand([...addArgs(h2), "--party", q.party])).rejects.toThrow(/the wallet is for/);

    const i = files(p);
    writeFileSync(join(dir, "p.signed.b64"), "x");
    await expect(rehostCommand(addArgs(i))).rejects.toThrow(/refusing to overwrite/);
  });
});

describe("rehost sign --shape final", () => {
  const CUR_B = [h(S, CONF), h(NJ, CONF), h(QS, CONF), h(T, OBS)];
  function finalFiles(p: Party) {
    const current = encodePartyToParticipantTx({ serial: 5, party: p.party, threshold: 2, participants: CUR_B, partySigningKeys: keys(p) });
    const tx = encodePartyToParticipantTx({ serial: 6, party: p.party, threshold: 2, participants: [h(T, CONF), h(NJ, CONF), h(QS, CONF)], partySigningKeys: keys(p) });
    const w = (n: string, b: Buffer): string => (writeFileSync(join(dir, n), b.toString("base64")), join(dir, n));
    return { tx, proposal: w("f.proposal.b64", proposalOf(tx)), a: w("fa.b64", wrapVersioned(current)), b: w("fb.b64", wrapVersioned(current)) };
  }
  const args = (f: ReturnType<typeof finalFiles>, over: Record<string, string> = {}): string[] => {
    const o = { "final-hosts": [T, NJ, QS].join(","), removed: S, threshold: "2", serial: "5", ...over };
    return ["sign", "--shape", "final", "--in", f.proposal, "--out", join(dir, "f.signed.b64"), "--current", f.a, "--current", f.b, ...Object.entries(o).flatMap(([k, v]) => [`--${k}`, v])];
  };

  it("signs the explicit final set and shows the removal and the permission upgrade", async () => {
    const p = newParty();
    save(p);
    const f = finalFiles(p);
    const text = (await rehostCommand(args(f))).join("\n");
    expect(text).toContain(`host   - ${S}:CONFIRMATION`);
    expect(text).toMatch(/host   ~ .*OBSERVATION -> CONFIRMATION/);
    expect(text).toContain("serial: 5 -> 6");
    expect(existsSync(join(dir, "f.signed.b64"))).toBe(true);
  });

  it("refuses a final set that drops hosts unnamed, and a missing removed list", async () => {
    const p = newParty();
    save(p);
    const f = finalFiles(p);
    await expect(rehostCommand(args(f, { "final-hosts": [T, NJ].join(",") }))).rejects.toThrow(/neither in the final set nor in the removed list/);
    await expect(rehostCommand(args(f).filter((a, i, all) => a !== "--removed" && all[i - 1] !== "--removed"))).rejects.toThrow(/needs --final-hosts, --removed and --threshold/);
    await expect(rehostCommand(args(f, { threshold: "3" }))).rejects.toThrow(/threshold is 2, expected 3/);
  });
});

describe("the command line", () => {
  const CLI = join(fileURLToPath(new URL("../..", import.meta.url)), "dist/cli.js");
  const run = (args: string[], env: Record<string, string>) =>
    new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
      const c = spawn("node", [CLI, ...args], { env: { ...process.env, ...env } });
      let out = "";
      let err = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (err += d));
      c.on("close", (status) => resolve({ status, out, err }));
    });

  it.skipIf(!existsSync(CLI))("canton-agent-wallet rehost sign: exit 0 and the diff on success, exit 1 and REFUSED on a refusal", async () => {
    const p = newParty();
    save(p);
    const f = files(p);
    const ok = await run(["rehost", ...addArgs(f)], { CANTON_AGENT_HOME: home });
    expect(ok.status).toBe(0);
    expect(ok.out).toContain("SIGNED");
    expect(ok.out).toContain("serial: 4 -> 5");
    const bad = await run(["rehost", ...addArgs(f).map((a, i, all) => (all[i - 1] === "--serial" ? "7" : a)), "--out", join(dir, "again.b64")], { CANTON_AGENT_HOME: home });
    expect(bad.status).toBe(1);
    expect(bad.err).toMatch(/REFUSED .*independently read serial is 7/);
  }, 30_000);

  it.skipIf(!existsSync(CLI))("works while the wallet's own onboarding is pending, and with no wallet at all", async () => {
    const p = newParty();
    const f = files(p);
    const kf = join(dir, "k.pem");
    writeFileSync(kf, p.pem);
    const r = await run(["rehost", ...addArgs(f), "--key-file", kf, "--party", p.party], { CANTON_AGENT_HOME: join(dir, "nowhere") });
    expect(r.status).toBe(0);
    expect(r.out).toContain("SIGNED");
  }, 30_000);
});

describe("owner-typed hosts, abort, help, key files", () => {
  const typed = `${S}:CONFIRMATION,${NJ}:CONFIRMATION,${QS}:CONFIRMATION`;
  it("add needs --hosts and --threshold: the party's current state is typed by the owner", async () => {
    const p = newParty();
    save(p);
    const f = files(p);
    const without = (flag: string): string[] => addArgs(f).filter((a, i, all) => a !== flag && all[i - 1] !== flag);
    await expect(rehostCommand(without("--hosts"))).rejects.toThrow(/needs --hosts uid:PERMISSION,\.\.\. and --threshold/);
    await expect(rehostCommand(without("--threshold"))).rejects.toThrow(/needs --hosts/);
    // readings that say something else than what the owner typed
    await expect(rehostCommand(addArgs(f).map((a, i, all) => (all[i - 1] === "--threshold" ? "1" : a)))).rejects.toThrow(/the readings say the current threshold is 2, you typed 1/);
    await expect(rehostCommand(addArgs(f).map((a, i, all) => (all[i - 1] === "--hosts" ? `${S}:CONFIRMATION,${NJ}:CONFIRMATION` : a)))).rejects.toThrow(/the readings say the current hosts are/);
    expect(existsSync(join(dir, "p.signed.b64"))).toBe(false);
  });

  it("refuses --permission SUBMISSION", async () => {
    const p = newParty();
    save(p);
    await expect(rehostCommand(addArgs(files(p), ["--permission", "SUBMISSION"]))).rejects.toThrow(/never SUBMISSION/);
  });

  it("prints the facts BEFORE the key is used: emit gets the summary, warnings, legend, diff and hash first", async () => {
    const p = newParty();
    save(p);
    const f = files(p);
    const order: string[] = [];
    const lines = await rehostCommand(addArgs(f), (pre) => {
      order.push(existsSync(join(dir, "p.signed.b64")) ? "after" : "before");
      expect(pre[0]).toMatch(/^SUMMARY adds .* hosts 3 -> 4, confirming hosts 3 -> 3, threshold 2 -> 2, party keys unchanged/);
      expect(pre.join("\n")).toContain("legend: host +");
      expect(pre.at(-1)).toMatch(/^hash: /);
    });
    expect(order).toEqual(["before"]);
    expect(lines.at(-3)).toBe("SIGNED");
  });

  it("a wallet created co-validated: the typed hosts that are not the pinned trio are a loud warning", async () => {
    const p = newParty();
    saveWallet({ network: "canton:mainnet", relayUrl: "http://r", party: p.party, publicKeySpkiB64: "x", privateKeyPkcs8Pem: p.pem, publicKeyFingerprint: p.party.split("::")[1] as string, createdAt: "2026-12-01T00:00:00.000Z", hostingKind: "covalidated" });
    const text = (await rehostCommand(addArgs(files(p)))).join("\n");
    expect(text).toContain("WARNING: this wallet was created co-validated");
  });

  it("abort: removes the one onboarding host", async () => {
    const p = newParty();
    save(p);
    const cur = wrapVersioned(encodePartyToParticipantTx({ serial: 5, party: p.party, threshold: 2, participants: [...CUR, h(T, OBS, true)], partySigningKeys: keys(p) }));
    const tx = encodePartyToParticipantTx({ serial: 6, party: p.party, threshold: 2, participants: CUR, partySigningKeys: keys(p) });
    const w = (n: string, b: Buffer): string => (writeFileSync(join(dir, n), b.toString("base64")), join(dir, n));
    const args = ["sign", "--shape", "abort", "--in", w("ab.proposal.b64", proposalOf(tx)), "--out", join(dir, "ab.signed.b64"), "--current", w("ab1.b64", cur), "--current", w("ab2.b64", cur), "--serial", "5", "--remove-uid", T, "--hosts", typed, "--threshold", "2"];
    const text = (await rehostCommand(args)).join("\n");
    expect(text).toMatch(/SUMMARY ABORT: removes the onboarding host/);
    expect(existsSync(join(dir, "ab.signed.b64"))).toBe(true);
    await expect(rehostCommand(args.map((a, i, all) => (all[i - 1] === "--remove-uid" ? NJ : a)).map((a, i, all) => (all[i - 1] === "--out" ? join(dir, "x.b64") : a)))).rejects.toThrow(/one and only onboarding host|also in the hosts that stay/);
  });

  it("--help prints a self-contained usage (the shapes, the flags, the refusals)", async () => {
    const lines = (await rehostCommand(["sign", "--help"])).join("\n");
    for (const needle of ["--shape add", "--shape final", "--shape abort", "--hosts", "--threshold", "--current", "--serial", "--key-file", "--check-only", "REFUSED", "canonical"]) {
      expect(lines).toContain(needle);
    }
    expect((await rehostCommand([])).join("\n")).toContain("rehost sign");
  });

  it("--key-file takes the account-page export (party, network, PEM) and a hosted-MCP style JSON", async () => {
    const p = newParty();
    const f = files(p);
    const exportFile = join(dir, "account-export.txt");
    writeFileSync(exportFile, `party: ${p.party}\nnetwork: canton:mainnet\n\n${p.pem}`);
    const out = join(dir, "acct.signed.b64");
    await rehostCommand([...addArgs(f).filter((a, i, all) => a !== "--out" && all[i - 1] !== "--out"), "--out", out, "--key-file", exportFile]);
    expect(existsSync(out)).toBe(true);
    // a party named in the file that is not the one asked for
    await expect(rehostCommand([...addArgs(f).filter((a, i, all) => a !== "--out" && all[i - 1] !== "--out"), "--out", join(dir, "z.b64"), "--key-file", exportFile, "--party", newParty().party])).rejects.toThrow(/is the key of/);
  });

  it("--check-only needs no --party when there is a wallet.json", async () => {
    const p = newParty();
    save(p);
    const f = files(p);
    const lines = await rehostCommand(["sign", "--shape", "add", "--in", f.proposal, "--current", f.readA, "--current", f.readB, "--serial", "4", "--add-uid", T, "--hosts", typed, "--threshold", "2", "--check-only"]);
    expect(lines.at(-1)).toBe("OK (not signed)");
  });

  it("--check-only with no wallet and no --party says so", async () => {
    const p = newParty();
    const f = files(p);
    await expect(rehostCommand(["sign", "--shape", "add", "--in", f.proposal, "--current", f.readA, "--current", f.readB, "--serial", "4", "--add-uid", T, "--hosts", typed, "--threshold", "2", "--check-only"])).rejects.toThrow(/missing --party/);
  });
});
