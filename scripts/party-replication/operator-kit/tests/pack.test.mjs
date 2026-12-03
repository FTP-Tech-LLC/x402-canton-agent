// node --test
// pack.sh: a versioned tarball plus a sha256 file, only the kit's own files, no secrets, no node_modules,
// reproducible. It runs only inside the repository (the unpacked kit has no pack.sh).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HAS_PACK = existsSync(join(KIT, "pack.sh"));
const opts = { skip: HAS_PACK ? false : "pack.sh is not part of the unpacked kit" };
const version = JSON.parse(readFileSync(join(KIT, "package.json"), "utf8")).version;
const NAME = `party-replication-operator-kit-${version}`;

// Secret-looking strings are built here, never written out whole: pack.sh scans THIS file too.
const PEM_LINE = "-----BEGIN " + "PRIVATE KEY-----";
const BEARER = "Authorization: " + "Bear" + "er abcdefghijklmnopqrstuvwxyz0123456789";
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join(".");

function copyKit() {
  const dir = mkdtempSync(join(tmpdir(), "kit-copy-"));
  cpSync(KIT, dir, { recursive: true, filter: (s) => !s.includes("node_modules") && !/\/dist(\/|$)/.test(s) });
  return dir;
}
const pack = (kit, out, env = {}) => execFileSync("bash", [join(kit, "pack.sh")], { env: { ...process.env, OUT_DIR: out, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const refused = (kit) => assert.throws(() => pack(kit, join(kit, "out")), (e) => /refusing to pack/.test(String(e.stderr)), "pack.sh refuses");

test("pack.sh writes <name>-<version>.tar.gz and its .sha256, which verify", opts, () => {
  const out = mkdtempSync(join(tmpdir(), "kit-out-"));
  const log = pack(KIT, out);
  assert.match(log, new RegExp(`${NAME}\\.tar\\.gz`));
  const list = execFileSync("tar", ["-tzf", join(out, `${NAME}.tar.gz`)], { encoding: "utf8" }).split("\n").filter(Boolean);
  assert.ok(list.every((p) => p.startsWith(`${NAME}/`)), "everything under one versioned directory");
  for (const must of ["package.json", "npm-shrinkwrap.json", "README.md", "LICENSE", "RUNBOOK.md", "offpr.mjs", "vetting-diff.mjs", "upload-dars.mjs", "watch-connection.mjs", "lib/admin-client.mjs", "lib/cli.mjs", "proto/SOURCE", "proto-raw/synchronizer_connectivity_raw.proto", "tests/offpr.test.mjs"]) {
    assert.ok(list.includes(`${NAME}/${must}`), `the tarball has ${must}`);
  }
  assert.ok(!list.some((p) => /node_modules|\.pem$|\.key$|\.env|\/dist\//.test(p)), "no node_modules, key files or dist");
  assert.ok(!list.some((p) => /\.\./.test(p)));
  execFileSync("sha256sum", ["-c", `${NAME}.tar.gz.sha256`], { cwd: out });
});

test("pack.sh is reproducible: same bytes twice, owner 0, fixed time, sorted, fixed modes", opts, () => {
  const a = mkdtempSync(join(tmpdir(), "kit-out-"));
  const b = mkdtempSync(join(tmpdir(), "kit-out-"));
  pack(KIT, a);
  pack(KIT, b);
  assert.equal(readFileSync(join(a, `${NAME}.tar.gz.sha256`), "utf8"), readFileSync(join(b, `${NAME}.tar.gz.sha256`), "utf8"));
  const long = execFileSync("tar", ["-tvzf", join(a, `${NAME}.tar.gz`)], { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const line of long) {
    assert.match(line, /^[-d]rw[x-]r-[x-]r-[x-] 0\/0 /, `owner 0/0 and modes u=rw(x) go=r(x): ${line}`);
    assert.match(line, / 2026-01-01 00:00 /, `fixed mtime: ${line}`);
  }
  const listing = (d) => execFileSync("tar", ["-tzf", join(d, `${NAME}.tar.gz`)], { encoding: "utf8" });
  assert.equal(listing(a), listing(b), "the same members in the same order");
  const entries = listing(a).split("\n").filter(Boolean);
  assert.ok(entries.indexOf(`${NAME}/RUNBOOK.md`) < entries.indexOf(`${NAME}/offpr.mjs`), "package.json, RUNBOOK.md, offpr.mjs ... in name order within a directory");
  // a different mode on disk does not change the tarball
  const copy = copyKit();
  chmodSync(join(copy, "RUNBOOK.md"), 0o600);
  chmodSync(join(copy, "offpr.mjs"), 0o700);
  const c = mkdtempSync(join(tmpdir(), "kit-out-"));
  pack(copy, c);
  assert.equal(readFileSync(join(c, `${NAME}.tar.gz.sha256`), "utf8").split(/\s+/)[0], readFileSync(join(a, `${NAME}.tar.gz.sha256`), "utf8").split(/\s+/)[0]);
});

test("the npm package ships the four bins, the shrinkwrap, LICENSE, README and RUNBOOK, and nothing for development", () => {
  const [info] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: KIT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const files = info.files.map((f) => f.path);
  const pkg = JSON.parse(readFileSync(join(KIT, "package.json"), "utf8"));
  assert.equal(info.name, pkg.name);
  for (const target of Object.values(pkg.bin)) {
    assert.ok(files.includes(target), `${target} is in the package`);
    assert.match(readFileSync(join(KIT, target), "utf8"), /^#!\/usr\/bin\/env node\n/, `${target} starts with a shebang`);
  }
  for (const must of ["npm-shrinkwrap.json", "LICENSE", "README.md", "RUNBOOK.md", "lib/cli.mjs", "lib/admin-client.mjs", "proto/SOURCE"]) {
    assert.ok(files.includes(must), `${must} is in the package`);
  }
  for (const f of files) assert.ok(!/^(tests|dist|node_modules)\/|pack\.sh$/.test(f), `${f} is not for the package`);
});

test("the unpacked tarball passes ALL its own tests with nothing but its two dependencies installed", opts, () => {
  const out = mkdtempSync(join(tmpdir(), "kit-out-"));
  pack(KIT, out);
  const into = mkdtempSync(join(tmpdir(), "kit-unpack-"));
  execFileSync("tar", ["-xzf", join(out, `${NAME}.tar.gz`), "-C", into]);
  const root = join(into, NAME);
  assert.ok(!existsSync(join(root, "pack.sh")), "the packer itself is not part of the kit");
  // the dependencies come from this kit's node_modules (a partner runs `npm ci`)
  mkdirSync(join(root, "node_modules"), { recursive: true });
  execFileSync("ln", ["-s", join(KIT, "node_modules", "@grpc"), join(root, "node_modules", "@grpc")]);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // a nested test run must print its own report, not talk to this one
  const out2 = execFileSync(process.execPath, ["--test"], { cwd: root, encoding: "utf8", env });
  assert.match(out2, /(# |ℹ )fail 0/);
  assert.match(out2, /(# |ℹ )skipped [1-9]/, "the pack tests are skipped there");
});

test("pack.sh refuses a secret anywhere: a key, a bearer token or a JWT, in lib, tests or a .txt", opts, () => {
  const cases = [
    ["lib/oops.mjs", `export const k = \`${PEM_LINE}\nAAAA\n\`;\n`],
    ["lib/tok.mjs", `export const h = "${BEARER}";\n`],
    ["tests/uses-a-token.test.mjs", `const h = "${BEARER}";\n`],
    ["lib/token.txt", `${JWT}\n`],
    ["tests/x.test.mjs", `const j = "${JWT}";\n`],
    ["proto/notes.txt", ["admin", "_key"].join("") + ' = "abcdefghijklmnop0123456789"\n'],
  ];
  for (const [file, text] of cases) {
    const kit = copyKit();
    writeFileSync(join(kit, file), text);
    refused(kit);
  }
});

test("pack.sh refuses a node_modules, a key file or an .env inside the kit", opts, () => {
  const kit3 = copyKit();
  mkdirSync(join(kit3, "lib", "node_modules"), { recursive: true });
  writeFileSync(join(kit3, "lib", "node_modules", "x.js"), "");
  refused(kit3);
  for (const f of ["proto/server.pem", "lib/admin.key", "lib/.env", "lib/a.token"]) {
    const k = copyKit();
    writeFileSync(join(k, f), "x");
    refused(k);
  }
});

test("pack.sh needs GNU tar and says so", opts, () => {
  const fake = mkdtempSync(join(tmpdir(), "kit-faketar-"));
  writeFileSync(join(fake, "tar"), '#!/bin/sh\necho "bsdtar 3.5.3 - libarchive 3.5.3"\n');
  chmodSync(join(fake, "tar"), 0o755);
  const noGtar = process.env.PATH.split(":").filter((d) => !existsSync(join(d, "gtar"))).join(":");
  assert.throws(() => pack(KIT, join(fake, "out"), { PATH: `${fake}:${noGtar}` }), (e) => /needs GNU tar/.test(String(e.stderr)));
});
