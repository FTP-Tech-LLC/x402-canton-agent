/** `--help` after a command prints the help and does nothing else: `preapproval --help` used to buy a preapproval. */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const home = mkdtempSync(join(tmpdir(), "cli-help-"));
let asked = 0;
const relay = createServer((_req, res) => {
  asked++;
  res.end("{}");
});
beforeAll(() => new Promise<void>((r) => relay.listen(0, "127.0.0.1", r)));
afterAll(() => {
  relay.close();
  rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!existsSync(CLI))("canton-agent-wallet <command> --help", () => {
  it.each([[], ["--help"], ["pay", "--help"], ["create", "-h"], ["preapproval", "--force", "--help"]])("%s %s %s", async (...args) => {
    const env = {
      ...process.env,
      CANTON_AGENT_HOME: home,
      CANTON_AGENT_RELAY_URL: `http://127.0.0.1:${(relay.address() as AddressInfo).port}`,
    };
    const [status, out] = await new Promise<[number | null, string]>((resolve) => {
      const p = spawn(process.execPath, [CLI, ...args.filter((a) => a !== undefined)], { env });
      let text = "";
      p.stdout.on("data", (c) => (text += c));
      p.on("close", (code) => resolve([code, text]));
    });
    expect(status).toBe(0);
    expect(out).toMatch(/^canton-agent-wallet[^]*\n  preapproval /);
    expect([asked, readdirSync(home)]).toEqual([0, []]);
  });
});
