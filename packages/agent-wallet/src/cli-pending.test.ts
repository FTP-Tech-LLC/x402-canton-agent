/**
 * The CLI end to end against a fake relay: a `create` whose finalize fails
 * ends with one plain line and exit 1, keeps the key, and the next command
 * finishes the onboarding.
 */
import { describe, it, expect, afterAll } from "vitest";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { faithfulOnboarding } from "./_topology-fixture.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const home = mkdtempSync(join(tmpdir(), "cli-pending-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe.skipIf(!existsSync(CLI))("canton-agent-wallet create that ends pending", () => {
  it.each([
    ["a failed finalize", 500, { error: "SECRET-RAW-BODY" }],
    [
      "a relay pausing new wallets for a topology freeze",
      503,
      { error: "onboarding_paused", message: "new wallets are paused until 2026-12-12T15:00:00Z for a Canton network upgrade; retry after that time" },
    ],
  ] as const)("%s: prints one plain line with the key path, exits 1; the next command finishes the onboarding", async (_case, failStatus, failBody) => {
    rmSync(join(home, "wallet.json"), { force: true });
    let finalizeOk = false;
    let finalizeCalls = 0;
    let party = "";
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        const send = (code: number, o: unknown) => {
          res.writeHead(code, { "content-type": "application/json" });
          res.end(JSON.stringify(o));
        };
        if (req.url?.startsWith("/v1/wallet/onboard/prepare")) {
          const ob = await faithfulOnboarding((JSON.parse(body) as { publicKey: { keyData: string } }).publicKey.keyData);
          party = ob.party;
          return send(200, {
            party: ob.party,
            publicKeyFingerprint: ob.publicKeyFingerprint,
            onboardingTransactions: ob.onboardingTransactions,
            hashToSign: ob.hashToSign,
          });
        }
        if (req.url?.startsWith("/v1/wallet/onboard/finalize")) {
          finalizeCalls++;
          return finalizeOk ? send(200, { party }) : send(failStatus, failBody);
        }
        if (req.url?.startsWith("/v1/wallet/onboard/status")) return send(200, { party, active: false });
        if (req.url?.startsWith("/supported")) return send(200, { kinds: [{ network: "canton:mainnet" }] });
        return send(404, {});
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const env = { ...process.env, CANTON_AGENT_HOME: home, CANTON_AGENT_RELAY_URL: url };
    const run = (...args: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        // async spawn: the fake relay lives in this process and must keep answering
        const p = spawn("node", [CLI, ...args], { env });
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (c) => (stdout += c));
        p.stderr.on("data", (c) => (stderr += c));
        p.on("close", (status) => resolve({ status, stdout, stderr }));
      });
    try {
      const first = await run("create");
      expect(first.status).toBe(1);
      expect(first.stderr).toMatch(/still pending/);
      expect(first.stderr).toContain(join(home, "wallet.json"));
      expect(first.stderr).toMatch(/Run any canton-agent-wallet command later/);
      expect(first.stderr).not.toContain("SECRET-RAW-BODY");
      // one finalize: neither answer is retried in a loop
      expect(finalizeCalls).toBe(1);
      const saved = JSON.parse(readFileSync(join(home, "wallet.json"), "utf8")) as { privateKeyPkcs8Pem: string; pendingOnboarding?: unknown };
      expect(saved.privateKeyPkcs8Pem).toContain("PRIVATE KEY");
      expect(saved.pendingOnboarding).toBeDefined();

      finalizeOk = true;
      const second = await run("address");
      expect(second.status).toBe(0);
      expect(second.stdout.trim()).toBe(party);
      expect(JSON.parse(readFileSync(join(home, "wallet.json"), "utf8")).pendingOnboarding).toBeUndefined();
    } finally {
      server.close();
    }
  }, 60_000);
});
