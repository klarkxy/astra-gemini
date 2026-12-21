import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execVerify } from "../src/sdk-loader.mjs";

async function verify(t, script, maxOutputBytes = 128) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astra-output-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "sdks", "global");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "demo.mjs"), "export const createSdk = () => ({ echo: value => value });");
  const output = await execVerify(root, { root, mode: "direct", sdks: ["demo"] }, { script, maxOutputBytes });
  for (const value of [output.logs, output.ok ? output.result : output.error]) {
    const json = JSON.stringify(value);
    assert.ok(Buffer.byteLength(json) <= maxOutputBytes);
    assert.ok(json.isWellFormed());
  }
  return output;
}

for (const outer of [false, true]) {
  test(`exec_verify caps ${outer ? "outer worker" : "sandbox"} timeout errors at 16 JSON bytes`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "astra-timeout-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const dir = path.join(root, "sdks", "global");
    fs.mkdirSync(dir, { recursive: true });
    const stalled = "await new Promise(resolve => setTimeout(resolve, 30000));";
    fs.writeFileSync(path.join(dir, "demo.mjs"), outer ? stalled : "export const createSdk = () => ({});");
    const out = await execVerify(root, { root, mode: "direct", sdks: ["demo"] }, {
      script: outer ? "return 1;" : stalled, timeoutMs: 1000, maxOutputBytes: 16
    });
    assert.equal(out.ok, false);
    assert.equal(out.timedOut, true);
    assert.equal(out.truncated, true);
    assert.ok(out.error.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(out.error)) <= 16);
  });
}

test("exec_verify preserves small JSON values and console formatting at the byte limit", async t => {
  const expected = { path: "目录/🌍", id: 7, data: [false, null] };
  const out = await verify(t, `
    console.log("ok", { id: 7 }); console.info(2);
    return sdk.demo.echo(${JSON.stringify(expected)});
  `, Buffer.byteLength(JSON.stringify(expected)));
  assert.equal(out.ok, true);
  assert.equal(out.truncated, false);
  assert.deepEqual(out.result, expected);
  assert.deepEqual(out.logs, ['[log] ok {"id":7}', "[info] 2"]);
});

test("exec_verify preserves small exceptions and prior logs", async t => {
  const out = await verify(t, 'console.warn("before"); throw new Error("bad");');
  assert.equal(out.ok, false);
  assert.equal(out.error, "bad");
  assert.deepEqual(out.logs, ["[warn] before"]);
  assert.equal(out.truncated, false);
});

test("exec_verify budgets escaped results and multi-byte logs independently", async t => {
  const out = await verify(t, `
    console.log("start", "🌍".repeat(50));
    console.error("中".repeat(70), "end");
    return "first" + '\u0000'.repeat(80) + "last";
  `);
  assert.equal(out.ok, true);
  assert.equal(out.truncated, true);
  assert.match(out.result, /^first.*last$/s);
  assert.match(out.logs[0], /^\[log\] start/);
  assert.match(out.logs.at(-1), /^\[error\].*end$/);
});

test("exec_verify bounds errors and keeps the first and last log lines", async t => {
  const out = await verify(t, `
    for (let i = 0; i < 100; i++) console.info(i);
    throw new Error("first" + "汉".repeat(80) + "last");
  `);
  assert.equal(out.ok, false);
  assert.equal(out.truncated, true);
  assert.match(out.error, /^first.*last$/);
  assert.equal(out.logs[0], "[info] 0");
  assert.deepEqual(out.logs.slice(-2), ["[info] 98", "[info] 99"]);
});

test("exec_verify counts the log array and leaves an independent small result intact", async t => {
  const out = await verify(t, 'console.log("汉汉汉"); return 42;', 17);
  assert.equal(out.result, 42);
  assert.equal(out.truncated, true);
  assert.equal(out.logs.length, 1);
});

test("exec_verify bounds serialization fallback at a small budget", async t => {
  const out = await verify(t, 'return 123456789012345678901234567890n;', 17);
  assert.equal(out.ok, true);
  assert.equal(out.truncated, true);
  assert.match(out.result, /^123.*890$/);
});

test("exec_verify retains short identifiers between oversized fields", async t => {
  const out = await verify(t, 'return { a: "x".repeat(500), id: "run-7", path: "src/a", b: "y".repeat(500) }', 256);
  assert.equal(out.truncated, true);
  assert.match(out.result, /run-7.*src\/a/);
});

test("exec_verify reserves space for middle diagnostics before sampling large edge fields", async t => {
  const fields = { id: "run-7", path: '目录/🌍/a"b.js' };
  const script = `const big = "x".repeat(500);
    return { a: big, b: big, ...${JSON.stringify(fields)}, c: big, d: big };`;
  const exact = Buffer.byteLength(JSON.stringify(JSON.stringify(fields)));
  for (const limit of [exact, 256]) {
    const out = await verify(t, script, limit);
    assert.equal(out.truncated, true);
    const parsed = JSON.parse(out.result);
    assert.equal(parsed.id, fields.id);
    assert.equal(parsed.path, fields.path);
    assert.equal((await verify(t, script, limit)).result, out.result);
  }
});

test("exec_verify preserves complete array endpoints with two large fields per row at 128 bytes", async t => {
  const script = `const big = "中".repeat(500);
    return Array.from({ length: 100 }, (_, i) => ({ a: big, id: "ID-" + i, path: '目录/"' + i, b: big }));`;
  const out = await verify(t, script, 128);
  assert.equal(out.truncated, true);
  const rows = JSON.parse(out.result);
  assert.equal(rows[0].id, "ID-0");
  assert.equal(rows[0].path, '目录/"0');
  assert.equal(rows.at(-1).id, "ID-99");
  assert.equal(rows.at(-1).path, '目录/"99');
  assert.equal((await verify(t, script, 128)).result, out.result);
});

test("exec_verify budgets wrapped rows and debug fields together at 128 bytes", async t => {
  const script = `const big = "中".repeat(500);
    const rows = Array.from({ length: 100 }, (_, i) => ({ a: big, id: "ID-" + i, path: 'src/"' + i, b: big }));
    return { debugA: big, rows, debugB: big };`;
  const out = await verify(t, script, 128);
  assert.equal(out.truncated, true);
  const { rows } = JSON.parse(out.result);
  assert.equal(rows[0].id, "ID-0");
  assert.equal(rows[0].path, 'src/"0');
  assert.equal(rows.at(-1).id, "ID-99");
  assert.equal(rows.at(-1).path, 'src/"99');
  assert.equal((await verify(t, script, 128)).result, out.result);
});

test("exec_verify includes diagnostic arrays nested under a middle wrapper key", async t => {
  const out = await verify(t, `const big = "x".repeat(500);
    const rows = [{ id: 1, path: "a" }, { id: 2, path: "b" }];
    return { a: big, b: big, data: { rows }, c: big, d: big };`, 128);
  assert.equal(out.truncated, true);
  assert.deepEqual(JSON.parse(out.result).data.rows, [{ id: 1, path: "a" }, { id: 2, path: "b" }]);
});

for (const limit of [16, 32]) {
  test(`exec_verify shares ${limit} bytes between string endpoints`, async t => {
    const out = await verify(t, `return ["x".repeat(500), "y".repeat(${limit === 16 ? 1 : 500})]`, limit);
    const pair = JSON.parse(out.result);
    assert.equal(pair.length, 2);
    assert.match(pair[0], /x/);
    assert.match(pair[1], /y/);
    if (limit === 16) assert.equal(pair[1], "y");
  });
}

test("exec_verify shares escaped UTF-8 bytes without splitting endpoint characters", async t => {
  const out = await verify(t, `return ["🌍".repeat(500), '"'.repeat(500)]`, 21);
  assert.deepEqual(JSON.parse(out.result), ["🌍", '"']);
});

for (const limit of [64, 80, 96, 112, 128]) {
  test(`exec_verify prioritizes nested row endpoints over edge objects at ${limit} bytes`, async t => {
    const rows = [{ id: 1, path: "src/first.js" }, { id: 2, path: "src/last.js" }];
    const script = `const edge = { id: "debug", path: "debug/extra", text: "x".repeat(500) };
      return { a: edge, b: edge, data: { rows: ${JSON.stringify(rows)} }, c: edge, d: edge };`;
    const out = await verify(t, script, limit);
    assert.equal(out.truncated, true);
    const sampled = JSON.parse(out.result).data.rows;
    assert.deepEqual(sampled.map(row => row.id), [1, 2]);
    if (Buffer.byteLength(JSON.stringify(JSON.stringify({ data: { rows } }))) <= limit) {
      assert.deepEqual(sampled, rows);
    }
  });
}

test("exec_verify rolls back rejected array slots at the empty container budget", async t => {
  const out = await verify(t, 'return ["x".repeat(500), "y".repeat(500)]', 4);
  assert.equal(out.truncated, true);
  assert.deepEqual(JSON.parse(out.result), []);
});

test("nested previews remain parseable when even one field exceeds the budget", async t => {
  for (const limit of [3, 16, 64]) {
    const out = await verify(t, 'return { nested: [{ text: "🌍".repeat(200) }], more: "x".repeat(100) }', limit);
    assert.equal(out.truncated, true);
    assert.doesNotThrow(() => JSON.parse(out.result));
  }
});

test("exec_verify skips an oversized middle ID to retain a short path", async t => {
  const out = await verify(t, 'return { a: 1, b: 2, id: "x".repeat(500), path: "src/a", c: 3, d: 4 }', 40);
  assert.equal(out.truncated, true);
  assert.equal(JSON.parse(out.result).path, "src/a");
});

for (const expression of ["rows", "Object.fromEntries(rows.map(row => [row.path, row.id]))"]) {
  test(`exec_verify retains first and last paths and IDs in ${expression}`, async t => {
    const out = await verify(t, `
      const rows = Array.from({ length: 100 }, (_, i) => ({ path: "src/" + i, id: "ID-" + i }));
      return ${expression};
    `);
    assert.equal(out.ok, true);
    assert.equal(out.truncated, true);
    for (const token of ["src/0", "ID-0", "src/99", "ID-99"]) assert.ok(out.result.includes(token));
  });
}
