import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SECRET_FILES } from "../src/secure-file.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("root package.json pins only @modelcontextprotocol/sdk and zod to exact versions matching lockfile", () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(resolve(ROOT, "package-lock.json"), "utf8"));

  const deps = pkg.dependencies ?? {};
  assert.deepEqual(Object.keys(deps).sort(), ["@modelcontextprotocol/sdk", "zod"]);
  assert.deepEqual(lock.packages[""].dependencies, deps);
  for (const [name, version] of Object.entries(deps)) {
    assert.match(
      version,
      /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/,
      `package.json dependencies.${name} (${version}) must use an exact pinned version without ^ or ~`
    );
  }
  for (const field of ["devDependencies", "optionalDependencies", "peerDependencies"]) {
    assert.deepEqual(Object.keys(pkg[field] ?? {}), [], field);
  }
});

test("web/package.json pins exact dependency versions", () => {
  const webPkg = JSON.parse(readFileSync(resolve(ROOT, "web/package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(resolve(ROOT, "web/package-lock.json"), "utf8"));
  for (const field of ["dependencies", "devDependencies"]) {
    assert.deepEqual(lock.packages[""][field], webPkg[field], field);
    for (const [name, version] of Object.entries(webPkg[field] ?? {})) {
      assert.match(
        version,
        /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/,
        `web/package.json ${field}.${name} (${version}) must use an exact pinned version`
      );
    }
  }
});

test("src/ui.html is the only HTML asset under src/", () => {
  const htmlFiles = readdirSync(resolve(ROOT, "src")).filter((f) => f.endsWith(".html"));
  assert.deepEqual(htmlFiles, ["ui.html"]);
});

test(".gitignore covers every runtime secret file in SECRET_FILES and .doro-configs/", () => {
  const lines = new Set(
    readFileSync(resolve(ROOT, ".gitignore"), "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
  );
  for (const secretFile of SECRET_FILES) {
    assert.equal(lines.has(secretFile), true, `.gitignore must ignore ${secretFile}`);
  }
  assert.equal(lines.has(".doro-configs/"), true, ".gitignore must ignore .doro-configs/");
});

test("README and AGENTS relative links resolve to existing files", () => {
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)\)/g;
  for (const rel of ["README.md", "AGENTS.md"]) {
    const abs = resolve(ROOT, rel);
    const text = readFileSync(abs, "utf8").replace(/```[\s\S]*?```/g, "");
    for (const m of text.matchAll(linkRe)) {
      const target = m[1];
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const filePart = target.split("#")[0];
      if (!filePart) continue;
      assert.ok(existsSync(resolve(dirname(abs), filePart)), `${rel}: broken link -> ${target}`);
    }
  }
});
