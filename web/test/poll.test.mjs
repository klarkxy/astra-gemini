import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { httpsAddress, pollStatus } from "../src/lib/poll.ts";
import { formatDenyList, parseDenyList } from "../src/lib/deny.ts";

const html = readFileSync(new URL("../../src/ui.html", import.meta.url), "utf8");

test("httpsAddress accepts only https URLs", () => {
  assert.equal(httpsAddress("https://astra.example.com/mcp/secret"), "https://astra.example.com/mcp/secret");
  assert.equal(httpsAddress("http://127.0.0.1:3939/mcp"), null);
  assert.equal(httpsAddress("not-a-url"), null);
  assert.equal(httpsAddress(""), null);
  assert.equal(httpsAddress(null), null);
});

test("pollStatus returns status promise and forwards remote snapshot", async () => {
  let seenRemote = null;
  const statusPayload = { ok: true, uptimeSec: 12 };
  const remotePayload = { address: "ag1-demo" };
  const result = await pollStatus(
    {
      status: async () => statusPayload,
      remote: async () => remotePayload
    },
    (r) => {
      seenRemote = r;
    }
  );
  await Promise.resolve();
  assert.equal(result, statusPayload);
  assert.equal(seenRemote, remotePayload);
});

test("built ui.html renders Doro engine page and executes probe/reset actions", async (t) => {
  const { window } = new JSDOM(html, {
    url: "http://localhost/#doro",
    runScripts: "outside-only",
    pretendToBeVisual: true
  });
  t.after(() => window.close());
  const { document } = window;
  window.setInterval = () => 0;
  window.matchMedia = () => ({ matches: false, addListener() {}, addEventListener() {} });

  const calls = [];
  window.fetch = async (url, options) => {
    calls.push({ url, method: options?.method || "GET", body: options?.body ? JSON.parse(options.body) : undefined });
    if (url === "/api/status") {
      return Response.json({
        ok: true,
        localMcpUrl: "http://127.0.0.1:3939/mcp",
        localWsUrl: "ws://127.0.0.1:3939/ws/tree",
        authMode: "bearer",
        authToken: "demo-token",
        joinToken: "join-token",
        hasJoinToken: true,
        publicUrl: "",
        publicMcpUrl: null,
        mcpPathEnabled: false,
        publicGeminiMcpUrl: null,
        geminiUnavailableReason: null,
        geminiStages: { reachable: false, initialized: false, discovered: false, called: false },
        publicConsole: false,
        uptimeSec: 42,
        settings: {
          doro: {
            binPath: "",
            timeoutMs: 120000,
            maxResultBytes: 65536,
            idleTtlMs: 1800000,
            modulesDir: ""
          }
        },
        projects: [{ project: "demo", root: "/work/demo", mode: "direct", deny: ["secrets/**"], exists: true }],
        doro: {
          probe: {
            available: true,
            bin: "/usr/local/bin/doro",
            version: "doro 0.5.0",
            dialect: "cap"
          },
          workers: [
            {
              project: "demo",
              pid: 4321,
              dialect: "cap",
              startedAt: "2026-12-31T08:00:00.000Z",
              lastUsedAt: "2026-12-31T08:05:00.000Z",
              calls: 3,
              ready: true
            }
          ]
        },
        tunnel: {},
        tree: { nodeId: "test-node" },
        logs: []
      });
    }
    if (url === "/api/remote") return Response.json({});
    if (url === "/api/doro/probe") {
      return Response.json({
        ok: true,
        probe: { available: true, bin: "/usr/local/bin/doro", version: "doro 0.5.0", dialect: "cap" },
        workers: []
      });
    }
    if (url === "/api/doro/reset") {
      return Response.json({ ok: true, resetCount: 1, workers: [] });
    }
    return Response.json({ ok: true });
  };

  window.eval(document.querySelector("script[type=module]").textContent);
  const button = (label) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

  await t.waitFor(() => {
    assert.ok(document.body.textContent.includes("Doro 引擎"));
    assert.ok(document.body.textContent.includes("/usr/local/bin/doro"));
    assert.ok(document.body.textContent.includes("4321"));
  });

  // Verify deprecated navigation labels are gone
  assert.ok(!document.body.textContent.includes("SDK 能力"));
  assert.ok(!document.body.textContent.includes("备份回滚"));

  button("重新检测")?.click();
  await t.waitFor(() => {
    assert.ok(calls.some((c) => c.url === "/api/doro/probe" && c.method === "POST"));
  });

  button("重置窗口")?.click();
  await t.waitFor(() => {
    assert.ok(calls.some((c) => c.url === "/api/doro/reset" && c.body?.project === "demo"));
  });
});

test("formatDenyList and parseDenyList round-trip glob patterns containing commas losslessly", () => {
  const original = ["docs/{a,b}/**", "secrets/{prod,staging}.env", "notes/a,b.txt"];
  const serialized = formatDenyList(original);
  assert.equal(serialized, "docs/{a,b}/**\nsecrets/{prod,staging}.env\nnotes/a,b.txt");
  assert.deepEqual(parseDenyList(serialized), original);
  assert.deepEqual(parseDenyList("  docs/{a,b}/** \r\n\r\n  *.{pem,key}  \n"), [
    "docs/{a,b}/**",
    "*.{pem,key}"
  ]);
  assert.deepEqual(parseDenyList(""), []);
});

test("built ui.html ProjectsPage preserves comma-containing deny globs when editing description only", async (t) => {
  const { window } = new JSDOM(html, {
    url: "http://localhost/#projects",
    runScripts: "outside-only",
    pretendToBeVisual: true
  });
  t.after(() => window.close());
  const { document } = window;
  window.setInterval = () => 0;
  window.scrollTo = () => {};
  window.matchMedia = () => ({ matches: false, addListener() {}, addEventListener() {} });

  const calls = [];
  window.fetch = async (url, options) => {
    calls.push({ url, method: options?.method || "GET", body: options?.body ? JSON.parse(options.body) : undefined });
    if (url === "/api/status") {
      return Response.json({
        ok: true,
        localMcpUrl: "http://127.0.0.1:3939/mcp",
        localWsUrl: "ws://127.0.0.1:3939/ws/tree",
        authMode: "bearer",
        authToken: "demo-token",
        joinToken: "join-token",
        hasJoinToken: true,
        publicUrl: "",
        publicMcpUrl: null,
        mcpPathEnabled: false,
        publicGeminiMcpUrl: null,
        geminiUnavailableReason: null,
        geminiStages: { reachable: false, initialized: false, discovered: false, called: false },
        publicConsole: false,
        uptimeSec: 42,
        settings: {},
        projects: [
          {
            project: "demo",
            root: "/work/demo",
            mode: "direct",
            deny: ["docs/{a,b}/**", "secrets/{prod,staging}.json"],
            description: "before",
            exists: true
          }
        ],
        doro: { probe: { available: true, bin: "doro", version: "0.1.0", dialect: "cap" }, workers: [] },
        tunnel: {},
        tree: { nodeId: "test-node" },
        logs: []
      });
    }
    if (url === "/api/remote") return Response.json({});
    return Response.json({ ok: true });
  };

  window.eval(document.querySelector("script[type=module]").textContent);
  const button = (label) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

  await t.waitFor(() => {
    assert.ok(button("编辑"));
  });

  button("编辑").click();
  await t.waitFor(() => {
    const denyEl = document.getElementById("pDeny");
    assert.ok(denyEl);
    assert.equal(denyEl.tagName, "TEXTAREA");
    assert.equal(denyEl.value, "docs/{a,b}/**\nsecrets/{prod,staging}.json");
  });

  const descEl = document.getElementById("pDesc");
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(descEl, "after");
  descEl.dispatchEvent(new window.Event("input", { bubbles: true }));

  await t.waitFor(() => {
    const saveBtn = button("保存项目（立即生效）");
    assert.ok(saveBtn && !saveBtn.disabled);
  });

  button("保存项目（立即生效）").click();
  await t.waitFor(() => {
    const saveCall = calls.find((c) => c.url === "/api/projects" && c.method === "POST");
    assert.ok(saveCall);
    assert.equal(saveCall.body.description, "after");
    assert.equal(Object.hasOwn(saveCall.body, "deny"), false);
  });
});
