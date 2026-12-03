#!/usr/bin/env node
// Upload and vet DARs through the admin API, each pinned to the main package id a reference participant
// has vetted: the node refuses a DAR whose main package differs. The file name must be <name>-<version>.dar.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createAdminClient, authFromArgs } from "./lib/admin-client.mjs";
import { ADMIN_OPTIONS, fail, parseCli, prog, requireOptions } from "./lib/cli.mjs";

const USAGE = `usage: ${prog("upload-dars.mjs")} --admin <addr> [auth, see RUNBOOK.md] \\
         --dir <dars> --reference <vetting snapshot of the source>.json --synchronizer-id <id> [--dry-run]`;

const { values: a } = parseCli(USAGE, {
  ...ADMIN_OPTIONS,
  dir: { type: "string" },
  reference: { type: "string" },
  "synchronizer-id": { type: "string" },
  "dry-run": { type: "boolean", default: false },
});
requireOptions(a, "upload-dars", "dir", "reference", ...(a["dry-run"] ? [] : ["admin"]));

let plan;
try {
  const ref = JSON.parse(readFileSync(a.reference, "utf8"));
  const byNameVersion = new Map(ref.packages.map((p) => [`${p.name}-${p.version}`, p.id]));
  plan = readdirSync(a.dir).filter((f) => f.endsWith(".dar")).sort().map((f) => {
    const stem = f.slice(0, -4);
    const id = byNameVersion.get(stem);
    if (!id) throw new Error(`${f}: the reference participant has no vetted ${stem}`);
    return { file: f, expected: id };
  });
} catch (e) {
  fail(`upload-dars: ${e.message}`);
}
for (const p of plan) console.log(`${a["dry-run"] ? "[dry-run] " : ""}${p.file} -> ${p.expected.slice(0, 16)}…`);
if (!a["dry-run"]) {
  let c;
  try {
    c = createAdminClient(a.admin, authFromArgs(a));
  } catch (e) {
    fail(`upload-dars: ${e.message}`);
  }
  try {
    for (const p of plan) {
      const r = await c.call("pkg", "UploadDar", {
        dars: [{ bytes: readFileSync(join(a.dir, p.file)), description: p.file, expectedMainPackageId: p.expected }],
        vetAllPackages: true,
        synchronizeVetting: true,
        ...(a["synchronizer-id"] ? { synchronizerId: a["synchronizer-id"] } : {}),
      }, 180_000);
      console.log(`uploaded ${p.file}: ${(r.darIds ?? []).map((d) => d.slice(0, 16)).join(",")}`);
    }
  } catch (e) {
    console.error(`upload-dars: ${e?.details ?? e?.message ?? e}`);
    process.exitCode = 1;
  } finally {
    c.close();
  }
}
