// node --test
// Every script answers --help with its usage, and an error with one line on stderr and exit 1, at once, never a stack
// trace. The only address dialed is 127.0.0.1:1, where nothing listens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS = ["offpr.mjs", "vetting-diff.mjs", "upload-dars.mjs", "watch-connection.mjs"];
const run = (name, args) =>
  spawnSync(process.execPath, [fileURLToPath(new URL(`../${name}`, import.meta.url)), ...args], { encoding: "utf8", timeout: 30_000 });
const noStack = (r, what) => assert.doesNotMatch(`${r.stdout}${r.stderr}`, /^\s+at /m, `${what}: a stack trace`);
const CLOSED = "127.0.0.1:1";

for (const name of SCRIPTS) {
  test(`${name} --help and -h print the usage, exit 0`, () => {
    for (const flag of ["--help", "-h"]) {
      const r = run(name, [flag]);
      assert.equal(r.status, 0, `${name} ${flag}: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`^usage: node ${name.replace(".", "\\.")} `));
      noStack(r, `${name} ${flag}`);
    }
  });

  test(`${name}: an unknown option is one line, exit 1`, () => {
    const r = run(name, ["--bogus"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^Unknown option '--bogus'.*--help prints the usage\n$/);
    noStack(r, name);
  });
}

test("offpr.mjs --help lists every command the driver runs", () => {
  const src = readFileSync(fileURLToPath(new URL("../offpr.mjs", import.meta.url)), "utf8");
  const cmds = [...src.matchAll(/^    case "([a-z-]+)":/gm)].map((m) => m[1]);
  assert.ok(cmds.length >= 15, cmds.join(" "));
  const help = run("offpr.mjs", ["--help"]).stdout;
  for (const c of cmds) assert.match(help, new RegExp(`^  ${c}( |$)`, "m"), c);
});

test("usage errors: one line naming what is wrong, exit 1", () => {
  const cases = [
    ["offpr.mjs", [], /^usage: node offpr\.mjs <cmd>/],
    ["offpr.mjs", ["psid"], /^psid: missing --admin\n$/],
    ["offpr.mjs", ["status", "--admin", CLOSED, "--header", "X"], /^status: --header NAME needs --header-file/],
    ["offpr.mjs", ["status", "--admin", "10.0.0.5:5002", "--token-file", "/nonexistent/token"], /^status: ENOENT.*\/nonexistent\/token/],
    ["offpr.mjs", ["nope", "--admin", CLOSED], /^nope: unknown command; --help lists the commands\n$/],
    ["offpr.mjs", ["export", "--admin", CLOSED, "--parallel", "x"], /^export: --parallel x is not a number of at least 1\n$/],
    ["offpr.mjs", ["wait-proposal", "--admin", CLOSED, "--timeout-s", "soon"], /^wait-proposal: --timeout-s soon is not a number of at least 1\n$/],
    ["vetting-diff.mjs", [], /^usage: node vetting-diff\.mjs snapshot/],
    ["vetting-diff.mjs", ["snapshot"], /^snapshot: missing --admin\n$/],
    ["vetting-diff.mjs", ["diff", "only-one.json"], /^usage: node vetting-diff\.mjs/],
    ["vetting-diff.mjs", ["diff", "/nonexistent/a.json", "/nonexistent/b.json"], /^diff: ENOENT/],
    ["upload-dars.mjs", [], /^upload-dars: missing --dir\n$/],
    ["upload-dars.mjs", ["--dir", "/nonexistent", "--reference", "/nonexistent/ref.json", "--dry-run"], /^upload-dars: ENOENT/],
    ["watch-connection.mjs", [], /^watch-connection: missing --admin\n$/],
    ["watch-connection.mjs", ["--admin", "10.0.0.5:5002", "--header", "X"], /^watch-connection: --header NAME needs --header-file/],
    ["watch-connection.mjs", ["--admin", CLOSED, "--minutes", "15m"], /^watch-connection: --minutes 15m is not a number of at least 0\n$/],
    ["watch-connection.mjs", ["--admin", CLOSED, "--every", "0"], /^watch-connection: --every 0 is not a number of at least 0.1\n$/],
  ];
  for (const [name, args, re] of cases) {
    const what = `${name} ${args.join(" ")}`;
    const r = run(name, args);
    assert.equal(r.status, 1, `${what}: exit ${r.status}, stderr ${r.stderr}`);
    assert.match(r.stderr, re, what);
    noStack(r, what);
  }
});

test("a secret a gRPC header cannot carry is refused before any call, and never printed", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-cli-"));
  const tok = join(dir, "token.txt");
  writeFileSync(tok, "tok-SECRET-1\nsecond line\n");
  writeFileSync(join(dir, "x-1.0.0.dar"), "x");
  writeFileSync(join(dir, "ref.json"), JSON.stringify({ packages: [{ name: "x", version: "1.0.0", id: "a".repeat(64) }] }));
  for (const [name, args, re] of [
    ["vetting-diff.mjs", ["snapshot", "--admin", CLOSED, "--participant", "P", "--out", join(dir, "v.json"), "--token-file", tok], /^snapshot: .*token\.txt holds characters a gRPC header cannot carry/],
    ["upload-dars.mjs", ["--admin", CLOSED, "--dir", dir, "--reference", join(dir, "ref.json"), "--token-file", tok], /^upload-dars: .*token\.txt holds characters a gRPC header cannot carry/],
    ["offpr.mjs", ["psid", "--admin", CLOSED, "--header", "X-Api Key", "--header-file", tok], /^psid: --header X-Api Key: a gRPC header name/],
  ]) {
    const what = `${name} ${args.join(" ")}`;
    const r = run(name, args);
    assert.equal(r.status, 1, what);
    assert.match(r.stderr, re, what);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /SECRET/, `${what}: the secret was printed`);
    noStack(r, what);
  }
});

test("a node that cannot be reached: one line, exit 1, at once (watch-connection never reports it as isolated)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-cli-"));
  writeFileSync(join(dir, "x-1.0.0.dar"), "x");
  writeFileSync(join(dir, "ref.json"), JSON.stringify({ packages: [{ name: "x", version: "1.0.0", id: "a".repeat(64) }] }));
  for (const [name, args] of [
    ["watch-connection.mjs", ["--admin", CLOSED, "--minutes", "0.05", "--every", "1"]],
    ["vetting-diff.mjs", ["snapshot", "--admin", CLOSED, "--participant", "P", "--out", join(dir, "v.json")]],
    ["upload-dars.mjs", ["--admin", CLOSED, "--dir", dir, "--reference", join(dir, "ref.json")]],
    ["offpr.mjs", ["psid", "--admin", CLOSED]],
  ]) {
    const what = `${name} ${args.join(" ")}`;
    const t0 = Date.now();
    const r = run(name, args);
    assert.equal(r.status, 1, `${what}: exit ${r.status}`);
    assert.equal(r.stderr.trim().split("\n").length, 1, `${what}: ${r.stderr}`);
    assert.match(r.stderr, /No connection established|ECONNREFUSED|UNAVAILABLE/, what);
    assert.ok(Date.now() - t0 < 15_000, `${what}: took ${Date.now() - t0} ms`);
    noStack(r, what);
  }
});
