// PTC-01 (#41): fix the five-tool baseline and the one-line / combined-verification
// compatibility contract. Offline only: no tunnel, no real Gemini account.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  createPtcFixture,
  jsonBytes,
  MARK,
  MARKED_FILES,
  EXCLUDED_FILE,
  PTC_TOOL_CONTRACT,
  FIXTURE_SDK_FILES
} from "./fixtures/ptc-baseline.mjs";

const errorOf = result => JSON.parse(result.content[0].text).error;

test("PTC-01 five-tool baseline keeps names, annotations and parameter surface", async t => {
  const fixture = await createPtcFixture(t);
  const tools = await fixture.tools();
  assert.deepEqual(tools.map(tool => tool.name), PTC_TOOL_CONTRACT.map(tool => tool.name));
  for (const expected of PTC_TOOL_CONTRACT) {
    const tool = tools.find(candidate => candidate.name === expected.name);
    assert.deepEqual(tool.annotations, expected.annotations, expected.name + " annotations");
    assert.equal(tool.inputSchema.type, "object");
    assert.deepEqual(tool.inputSchema.required ?? [], expected.required, expected.name + " required");
    assert.deepEqual(
      Object.keys(tool.inputSchema.properties ?? {}).sort(),
      [...expected.properties].sort(),
      expected.name + " parameters"
    );
  }
  // No generic command tool may join the surface: only the five named entries.
  const banned = /^(run_code|exec|exec_command|shell|bash|command|tool_call)$/;
  assert.deepEqual(tools.filter(tool => banned.test(tool.name)), []);
});

test("PTC-01 legacy request format and return envelopes stay compatible", async t => {
  const fixture = await createPtcFixture(t);
  for (const [name, args] of [
    ["list_projects", {}],
    ["pull_snapshot", { project: fixture.project }],
    ["list_sdks", { project: fixture.project }],
    ["apply_patch", {
      project: fixture.project,
      dryRun: true,
      patch: "--- a/src/alpha.js\n+++ b/src/alpha.js\n@@ -1 +1 @@\n-export const marker = \"" + MARK + "-ALPHA\";\n+export const marker = \"" + MARK + "-ALPHA-2\";\n"
    }],
    ["exec_verify", { project: fixture.project, script: "return 1;" }]
  ]) {
    const result = await fixture.call(name, args);
    assert.equal(result.isError, false, name);
    assert.equal(result.content[0].type, "text");
    assert.doesNotThrow(() => JSON.parse(result.content[0].text), name + " text is JSON");
    // Array payloads (list_projects) stay text-only; object payloads also carry structuredContent.
    if (name === "list_projects") assert.equal(result.structuredContent, undefined);
    else assert.equal(typeof result.structuredContent, "object", name);
  }

  const projects = JSON.parse((await fixture.call("list_projects")).content[0].text);
  assert.ok(Array.isArray(projects));
  assert.equal(projects[0].project, fixture.project);

  const snapshot = (await fixture.call("pull_snapshot", { project: fixture.project })).structuredContent;
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "bundleSha256", "changedCount", "deleted", "fileCount", "files", "mode", "project",
    "skipped", "skippedCount", "source", "totalBytes", "truncated", "unchangedCount", "unchangedPaths"
  ]);
  assert.equal(snapshot.project, fixture.project);
  assert.equal(snapshot.mode, "direct");
  assert.equal(snapshot.truncated, false);

  const sdks = (await fixture.call("list_sdks", { project: fixture.project })).structuredContent;
  assert.equal(sdks.ok, true);
  assert.deepEqual(sdks.sdks.map(sdk => sdk.name).sort(), [...FIXTURE_SDK_FILES].sort());

  const patched = (await fixture.call("apply_patch", {
    project: fixture.project,
    dryRun: true,
    patch: "--- a/src/alpha.js\n+++ b/src/alpha.js\n@@ -1 +1 @@\n-export const marker = \"" + MARK + "-ALPHA\";\n+export const marker = \"" + MARK + "-ALPHA-2\";\n"
  })).structuredContent;
  assert.equal(patched.ok, true);
  assert.equal(patched.dryRun, true);
  assert.deepEqual(patched.files, ["src/alpha.js"]);

  const verified = (await fixture.call("exec_verify", { project: fixture.project, script: "return 1;" })).structuredContent;
  assert.deepEqual(Object.keys(verified).sort(), ["durationMs", "logs", "ok", "result", "truncated"]);
  assert.equal(verified.ok, true);
  assert.equal(verified.result, 1);
});

test("PTC-01 readonly, direct without SDK and direct with SDK behave distinctly", async t => {
  const readonly = await createPtcFixture(t, { mode: "readonly", sdks: ["fs_read"] });
  const snapshot = (await readonly.call("pull_snapshot", { project: readonly.project })).structuredContent;
  const listed = snapshot.files.map(file => file.path).sort();
  assert.deepEqual(listed, [".gitignore", ...MARKED_FILES, "src/silent.js", "package.json"].sort());
  assert.ok(!listed.includes(EXCLUDED_FILE), "deny list hides " + EXCLUDED_FILE);
  assert.ok(!listed.includes(".env"), "default deny patterns hide .env");
  assert.deepEqual((await readonly.call("list_sdks", { project: readonly.project })).structuredContent.sdks.map(s => s.name), ["fs_read"]);
  const blockedReadonly = await readonly.verify("return 1;");
  assert.equal(blockedReadonly.isError, true);
  assert.match(errorOf(blockedReadonly), /blocked for readonly projects/);
  const blockedPatch = await readonly.call("apply_patch", {
    project: readonly.project,
    patch: "--- a/src/alpha.js\n+++ b/src/alpha.js\n@@ -1 +1 @@\n-x\n+y\n"
  });
  assert.equal(blockedPatch.isError, true);

  const bare = await createPtcFixture(t, { mode: "direct", sdks: [] });
  assert.equal((await bare.call("pull_snapshot", { project: bare.project })).isError, false);
  assert.deepEqual((await bare.call("list_sdks", { project: bare.project })).structuredContent.sdks, []);
  const blockedNoSdk = await bare.verify("return 1;");
  assert.equal(blockedNoSdk.isError, true);
  assert.match(errorOf(blockedNoSdk), /requires an enabled SDK/);

  const granted = await createPtcFixture(t);
  assert.deepEqual((await granted.call("list_sdks", { project: granted.project })).structuredContent.sdks.map(s => s.name).sort(), [...FIXTURE_SDK_FILES].sort());
  const ran = await granted.verify("return 1;");
  assert.equal(ran.isError, false);
  assert.equal(ran.structuredContent.result, 1);
});

test("PTC-01 one-line call returns sdk.fs_read.stat through the existing entry", async t => {
  const fixture = await createPtcFixture(t);
  const result = await fixture.verify('return await sdk.fs_read.stat("README.md")');
  assert.equal(result.isError, false);
  const stat = result.structuredContent.result;
  assert.deepEqual(Object.keys(stat).sort(), ["bytes", "exists", "isFile", "mtime", "ok"]);
  assert.equal(stat.ok, true);
  assert.equal(stat.exists, true);
  assert.equal(stat.isFile, true);
  assert.equal(stat.bytes, Buffer.byteLength(fixture.read("README.md")));
});

test("PTC-01 combined multi-step verification runs inside one request", async t => {
  const fixture = await createPtcFixture(t);
  const result = await fixture.verify(`
    const hits = await sdk.fs_read.grep("${MARK}");
    const files = [...new Set(hits.matches.map(match => match.file))].sort();
    const stats = await Promise.all(files.map(file => sdk.fs_read.stat(file)));
    return {
      ok: hits.ok,
      marked: files,
      totalBytes: stats.reduce((sum, stat) => sum + stat.bytes, 0),
      allPresent: stats.every(stat => stat.ok && stat.exists)
    };
  `);
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.logs.length, 0);
  const summary = result.structuredContent.result;
  assert.equal(summary.ok, true);
  assert.equal(summary.allPresent, true);
  assert.deepEqual(summary.marked, [...MARKED_FILES].sort());
  assert.ok(summary.totalBytes > 0);
  // One request, one set of SDK calls: the deny list keeps the excluded file out.
  assert.ok(!summary.marked.includes(EXCLUDED_FILE));
});

test("PTC-01 explicit return is the only result channel; bare expressions are discarded", async t => {
  const fixture = await createPtcFixture(t);

  const explicit = await fixture.verify('return await sdk.ptc_fixture.count("explicit")');
  assert.deepEqual(explicit.structuredContent.result, { ok: true, calls: 1 });

  const expression = await fixture.verify('await sdk.ptc_fixture.count("expression");');
  assert.equal(expression.isError, false);
  assert.equal(expression.structuredContent.result, null);

  const assignment = await fixture.verify('const last = (await sdk.ptc_fixture.count("assignment")).calls;');
  assert.equal(assignment.isError, false);
  assert.equal(assignment.structuredContent.result, null);

  const undefinedReturn = await fixture.verify("return undefined;");
  assert.equal(undefinedReturn.structuredContent.result, null);

  // Returning the promise itself still resolves: the script body is an async function.
  const promiseReturn = await fixture.verify('return sdk.ptc_fixture.echo({ n: 1 })');
  assert.deepEqual(promiseReturn.structuredContent.result, { n: 1 });

  // Three scripts above that reached the SDK ran exactly once each.
  assert.deepEqual(fixture.calls(), ["explicit", "expression", "assignment", "echo"]);
});

test("PTC-01 legacy script samples keep their return, log, error and truncation shape", async t => {
  const fixture = await createPtcFixture(t);

  const returned = await fixture.verify('return { ok: true, marker: "' + MARK + '-README" };');
  assert.deepEqual(returned.structuredContent.result, { ok: true, marker: MARK + "-README" });

  const noReturn = await fixture.verify("const value = 1;");
  assert.equal(noReturn.structuredContent.result, null);

  // A failing script surfaces as a tool error that still carries the structured envelope.
  const thrown = await fixture.verify('throw new Error("bad");');
  assert.equal(thrown.isError, true);
  assert.equal(thrown.structuredContent.ok, false);
  assert.equal(thrown.structuredContent.error, "bad");

  const logged = await fixture.verify('console.log("start", { id: 7 }); console.warn("mid"); throw new Error("after");');
  assert.deepEqual(logged.structuredContent.logs, ['[log] start {"id":7}', "[warn] mid"]);
  assert.equal(logged.structuredContent.error, "after");

  for (const falsy of [0, false, "", null]) {
    const kept = await fixture.verify("return " + JSON.stringify(falsy) + ";");
    assert.deepEqual(kept.structuredContent.result, falsy);
    assert.equal(kept.structuredContent.truncated, false);
  }

  const truncated = await fixture.verify('return "x".repeat(5000);', { maxOutputBytes: 128 });
  assert.equal(truncated.structuredContent.truncated, true);
  assert.ok(jsonBytes(truncated.structuredContent.result) <= 128);

  const asyncCall = await fixture.verify('const out = await sdk.ptc_fixture.count("async"); return { calls: out.calls };');
  assert.deepEqual(asyncCall.structuredContent.result, { calls: 1 });
});

test("PTC-01 counting SDK proves one request never reruns its script", async t => {
  const fixture = await createPtcFixture(t);
  const run = async (script, opts) => {
    fixture.resetCalls();
    const result = await fixture.verify(script, opts);
    return { result: result.structuredContent, calls: fixture.calls() };
  };

  // Oversized object result: the structured preview walks the value several times.
  const objectPath = await run('const rows = await sdk.ptc_fixture.rows(50); return { rows, dump: "z".repeat(600) };', { maxOutputBytes: 128 });
  assert.equal(objectPath.result.truncated, true);
  assert.deepEqual(objectPath.calls, ["rows"]);

  // Oversized string result: the plain preview path.
  const stringPath = await run('const text = await sdk.ptc_fixture.big(8000); return text;', { maxOutputBytes: 128 });
  assert.equal(stringPath.result.truncated, true);
  assert.equal(stringPath.result.result.length > 0, true);
  assert.deepEqual(stringPath.calls, ["big"]);

  // Serialization failure falls back to a string without re-running the script.
  const fallback = await run('await sdk.ptc_fixture.count("bigint"); return 123456789012345678901234567890n;', { maxOutputBytes: 128 });
  assert.equal(typeof fallback.result.result, "string");
  assert.deepEqual(fallback.calls, ["bigint"]);

  // Throw path.
  const failed = await run('await sdk.ptc_fixture.fail("boom");', { maxOutputBytes: 128 });
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.error, "boom");
  assert.deepEqual(failed.calls, ["fail"]);

  // A parse error never reaches the SDK at all.
  const syntax = await run('return sdk.ptc_fixture.count("never"); }', { maxOutputBytes: 128 });
  assert.equal(syntax.result.ok, false);
  assert.deepEqual(syntax.calls, []);
});

test("PTC-01 typical message sizes stay bounded", async t => {
  const fixture = await createPtcFixture(t);
  // "resultBytes" is the JSON-RPC result envelope; "responseBytes" is the whole HTTP body.
  const listedTools = await fixture.toolsWithBytes();
  const projects = await fixture.callWithBytes("list_projects", {});
  const snapshot = await fixture.callWithBytes("pull_snapshot", { project: fixture.project });
  const oneLine = await fixture.callWithBytes("exec_verify", {
    project: fixture.project,
    script: 'return await sdk.fs_read.stat("README.md")'
  });
  const combined = await fixture.callWithBytes("exec_verify", {
    project: fixture.project,
    script: `
      const hits = await sdk.fs_read.grep("${MARK}");
      const files = [...new Set(hits.matches.map(match => match.file))].sort();
      const stats = await Promise.all(files.map(file => sdk.fs_read.stat(file)));
      return { ok: hits.ok, marked: files, totalBytes: stats.reduce((sum, stat) => sum + stat.bytes, 0) };
    `
  });

  assert.ok(listedTools.resultBytes > 1024 && listedTools.resultBytes < 8192, "tools/list result bytes: " + listedTools.resultBytes);
  assert.ok(projects.resultBytes > 64 && projects.resultBytes < 1024, "list_projects result bytes: " + projects.resultBytes);
  assert.ok(snapshot.resultBytes > 256 && snapshot.resultBytes < 16384, "pull_snapshot result bytes: " + snapshot.resultBytes);
  assert.ok(oneLine.resultBytes > 128 && oneLine.resultBytes < 1024, "one-line exec_verify bytes: " + oneLine.resultBytes);
  assert.ok(combined.resultBytes > oneLine.resultBytes && combined.resultBytes < 2048, "combined exec_verify bytes: " + combined.resultBytes);
  // The combined call adds a small summary; file content stays out of the reply.
  assert.ok(combined.resultBytes - oneLine.resultBytes < 512, "combined overhead stays small");
  t.diagnostic("PTC-01 sizes: " + JSON.stringify({
    toolsList: listedTools.responseBytes,
    listProjects: projects.responseBytes,
    pullSnapshot: snapshot.responseBytes,
    execVerifyOneLine: oneLine.responseBytes,
    execVerifyCombined: combined.responseBytes
  }));
});

test("PTC-01 pull_snapshot repeats exactly and rejects equal-length content drift", async t => {
  const fixture = await createPtcFixture(t);
  const first = await fixture.callWithBytes("pull_snapshot", { project: fixture.project });
  const repeat = await fixture.callWithBytes("pull_snapshot", { project: fixture.project });
  // Same input: the actual response content is stable, not merely the same length.
  assert.equal(JSON.stringify(repeat.result), JSON.stringify(first.result));
  assert.equal(repeat.responseBytes, first.responseBytes);

  const file = path.join(fixture.root, "src/alpha.js");
  const original = fs.readFileSync(file, "utf8");
  const drifted = original.replace(MARK + "-ALPHA", MARK + "-ALPHB");
  assert.notEqual(drifted, original);
  assert.equal(Buffer.byteLength(drifted), Buffer.byteLength(original), "drift keeps the byte length");
  fs.writeFileSync(file, drifted, "utf8");

  const afterDrift = await fixture.callWithBytes("pull_snapshot", { project: fixture.project });
  // Equal length cannot tell the two responses apart, so stability is checked by content.
  assert.equal(afterDrift.responseBytes, first.responseBytes);
  assert.notEqual(JSON.stringify(afterDrift.result), JSON.stringify(first.result));
  assert.throws(() => assert.equal(JSON.stringify(afterDrift.result), JSON.stringify(first.result)));
  const sha = measured => measured.result.structuredContent.files.find(entry => entry.path === "src/alpha.js").sha256;
  assert.notEqual(sha(afterDrift), sha(first));
  assert.notEqual(afterDrift.result.structuredContent.bundleSha256, first.result.structuredContent.bundleSha256);
});

test("PTC-01 fixture keeps its own Git identity and ignores signing requests", async t => {
  const machineConfig = path.join(os.tmpdir(), "ptc-machine-gitconfig-" + process.pid);
  fs.writeFileSync(machineConfig, [
    "[user]",
    "  name = Dev Machine",
    "  email = dev@example.com",
    "[commit]",
    "  gpgsign = true",
    "[tag]",
    "  gpgsign = true",
    "[gpg]",
    "  program = " + path.join(os.tmpdir(), "ptc-missing-gpg-" + process.pid),
    "[init]",
    "  defaultBranch = dev-default",
    ""
  ].join("\n"), "utf8");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = machineConfig;
  let fixture;
  try {
    // The machine asks for signing with no usable signer; the fixture still starts.
    fixture = await createPtcFixture(t);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
    fs.rmSync(machineConfig, { force: true });
  }
  const git = (...args) => spawnSync("git", args, { cwd: fixture.root, encoding: "utf8" });
  const head = git("log", "-1", "--format=%an <%ae>|%s|%G?");
  assert.equal(head.status, 0, head.stderr);
  assert.equal(head.stdout.trim(), "PTC Baseline <ptc-baseline@example.com>|PTC-01 baseline fixture|N");
  assert.equal(git("rev-parse", "--abbrev-ref", "HEAD").stdout.trim(), "main");
  assert.equal((await fixture.call("pull_snapshot", { project: fixture.project })).isError, false);
});

test("PTC-01 a fixture that fails to initialise removes its temp directory", async () => {
  let failure;
  await assert.rejects(
    () => createPtcFixture(null, { gitPath: path.join(os.tmpdir(), "ptc-missing-git-" + process.pid + ".exe") }),
    (error) => {
      failure = error;
      return /git init failed/.test(error.message);
    }
  );
  assert.equal(typeof failure.tmpDir, "string");
  assert.equal(fs.existsSync(failure.tmpDir), false, "temp directory is removed after an early failure");
});
