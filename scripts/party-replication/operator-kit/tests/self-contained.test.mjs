// node --test
// The kit must run from its own tarball: nothing in it may import, read or point outside its directory,
// and nothing may name the monorepo or the wallet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, lstatSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED_PACKAGES = new Set(["@grpc/grpc-js", "@grpc/proto-loader"]);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const p = join(dir, name);
    const st = lstatSync(p);
    assert.ok(!st.isSymbolicLink(), `${relative(KIT, p)} is a symlink`);
    if (st.isDirectory()) yield* walk(p);
    else yield p;
  }
}
const files = [...walk(KIT)];

// every module specifier a file mentions: static and dynamic imports, createRequire targets, URL(..., import.meta.url)
function specifiers(src) {
  const out = [];
  for (const re of [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s+["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url/g,
  ]) for (const m of src.matchAll(re)) out.push(m[1]);
  return out;
}

test("the kit has files of its own, and every .mjs's imports stay inside the kit", () => {
  const code = files.filter((f) => f.endsWith(".mjs"));
  assert.ok(code.length >= 8, "found the kit's code");
  for (const f of code) {
    for (const spec of specifiers(readFileSync(f, "utf8"))) {
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith(".")) {
        const target = resolve(dirname(f), spec);
        assert.ok(target === KIT || target.startsWith(KIT + sep), `${relative(KIT, f)} reaches outside the kit: ${spec}`);
        continue;
      }
      assert.ok(ALLOWED_PACKAGES.has(spec), `${relative(KIT, f)} imports ${spec}, which is not one of the kit's dependencies`);
    }
  }
});

test("package.json depends on exactly the two gRPC packages", () => {
  const pkg = JSON.parse(readFileSync(join(KIT, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [...ALLOWED_PACKAGES].sort());
  assert.equal(pkg.devDependencies, undefined);
  assert.ok(!Object.values(pkg.dependencies).some((v) => /^(workspace|file|link):/.test(v)), "no workspace or file dependency");
});

test("nothing names the monorepo, the wallet's dist or a parent directory", () => {
  for (const f of files.filter((x) => /\.(mjs|json|sh)$/.test(x) && !x.endsWith("self-contained.test.mjs"))) {
    const src = readFileSync(f, "utf8");
    assert.ok(!/\.\.\/\.\./.test(src), `${relative(KIT, f)} has a ../../ path`);
    assert.ok(!/packages\/(agent-wallet|topology-reader|ledger)/.test(src.replace(/\/\/ .*$/gm, "")), `${relative(KIT, f)} names a monorepo package`);
  }
});

test("the vendored protos import only each other (and google/protobuf, which proto-loader brings)", () => {
  const protoDir = join(KIT, "proto");
  for (const f of files.filter((x) => x.endsWith(".proto"))) {
    for (const m of readFileSync(f, "utf8").matchAll(/^import\s+"([^"]+)"/gm)) {
      const spec = m[1];
      if (spec.startsWith("google/protobuf/")) continue;
      assert.ok(existsSync(join(protoDir, spec)), `${relative(KIT, f)} imports ${spec}, which is not vendored in the kit`);
    }
  }
});

test("the run book and the tool are there, and the run book is by role", () => {
  const book = readFileSync(join(KIT, "RUNBOOK.md"), "utf8");
  for (const needle of ["SOURCE", "TARGET", "OWNER", "Safety rules", "Rollback", "Verify", "--sha256", "isolate", "VALIDATION", "npm ci --omit=dev --ignore-scripts", "propose-abort", "import-snapshot", "connected now: []", "Load only after"]) assert.ok(book.includes(needle), `RUNBOOK.md has ${needle}`);
  assert.ok(!/agent-wallet \S* *\/|monorepo|sunstrike/i.test(book.replace(/canton-agent-wallet rehost sign/g, "")), "the run book does not depend on the monorepo");
});

test("the run book documents every command of the driver", () => {
  const book = readFileSync(join(KIT, "RUNBOOK.md"), "utf8");
  const cmds = [...readFileSync(join(KIT, "offpr.mjs"), "utf8").matchAll(/^    case "([a-z-]+)":/gm)].map((m) => m[1]);
  assert.ok(cmds.length >= 14, `found the commands: ${cmds.join(" ")}`);
  for (const c of cmds) assert.ok(book.includes(`offpr.mjs ${c}`) || book.includes(`${c} "`), `RUNBOOK.md shows ${c}`);
});

test("dependencies are exact and the shipped lock file agrees with package.json", () => {
  const pkg = JSON.parse(readFileSync(join(KIT, "package.json"), "utf8"));
  for (const [name, v] of Object.entries(pkg.dependencies)) assert.match(v, /^\d+\.\d+\.\d+$/, `${name} is pinned exactly (${v})`);
  assert.match(pkg.engines.node, />=22/);
  const lock = JSON.parse(readFileSync(join(KIT, "npm-shrinkwrap.json"), "utf8"));
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies);
  for (const name of Object.keys(pkg.dependencies)) {
    assert.equal(lock.packages[`node_modules/${name}`].version, pkg.dependencies[name]);
    assert.match(lock.packages[`node_modules/${name}`].integrity, /^sha512-/);
  }
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === "") continue;
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, `${path} resolves from the public registry`);
    assert.match(entry.integrity, /^sha512-/, `${path} has an integrity hash`);
  }
});
