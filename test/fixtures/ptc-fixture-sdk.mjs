// Deterministic counting and failing SDK for the PTC-01 baseline.
// The baseline harness copies this file into a temporary bridge root's sdks/global,
// so it never ships with Astra. Every call appends one line to a log kept outside
// the project tree; that log proves one exec_verify request runs its script once.
import fs from "node:fs";
import path from "node:path";

export const LOG_NAME = ".ptc-fixture-calls.log";

export const meta = {
  lazy: true,
  name: "ptc_fixture",
  title: "PTC baseline fixture",
  category: "test",
  description: "Records call counts, deterministic failures and fixed-size output for the PTC-01 baseline.",
  functions: {
    count: { readOnly: false, signature: "count(label?: string) => { ok, calls }", description: "Records one call and returns the running total." },
    fail: { readOnly: false, signature: "fail(message?: string) => never", description: "Throws the given message." },
    big: { readOnly: true, signature: "big(bytes?: number) => string", description: "Returns a fixed 'x' string of the requested size." },
    rows: { readOnly: true, signature: "rows(count?: number) => { id, path, text }[]", description: "Returns stable rows for measuring result size." },
    echo: { readOnly: true, signature: "echo(value: any) => any", description: "Returns its argument unchanged." }
  }
};

export function createSdk({ bridgeRoot }) {
  const logPath = path.join(bridgeRoot, LOG_NAME);
  const record = (label) => {
    fs.appendFileSync(logPath, String(label) + "\n", "utf8");
    return fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).length;
  };
  return {
    count(label = "count") {
      return { ok: true, calls: record(label) };
    },
    fail(message = "fixture failure") {
      record("fail");
      throw new Error(String(message));
    },
    big(bytes = 4096) {
      record("big");
      return "x".repeat(Math.max(0, Math.min(Math.floor(Number(bytes) || 4096), 4_000_000)));
    },
    rows(count = 3) {
      record("rows");
      const total = Math.max(1, Math.min(Math.floor(Number(count) || 3), 500));
      return Array.from({ length: total }, (_, index) => ({
        id: "row-" + (index + 1),
        path: "src/file-" + (index + 1) + ".js",
        text: "PTC-MARK-" + (index + 1)
      }));
    },
    echo(value) {
      record("echo");
      return value === undefined ? null : value;
    }
  };
}
