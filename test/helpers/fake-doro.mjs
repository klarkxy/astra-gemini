import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_SERVER_SCRIPT = path.join(__dirname, "fake-doro-server.mjs");

export function createFakeDoroBin(
  dir,
  {
    name = "fake-doro",
    dialect = "cap",
    version = `doro 0.1.0-fake-${dialect}`,
    logFile = "",
    failVersion = false
  } = {}
) {
  fs.mkdirSync(dir, { recursive: true });
  const flagArgs = [
    `--fake-dialect=${dialect}`,
    `--fake-version=${version}`,
    ...(logFile ? [`--fake-log=${logFile}`] : []),
    ...(failVersion ? ["--fake-fail-version"] : [])
  ];

  if (process.platform === "win32") {
    const binPath = path.join(dir, `${name}.cmd`);
    const quotedArgs = flagArgs.map((a) => `"${a.replace(/"/g, '""')}"`).join(" ");
    const content = [
      "@echo off",
      `"${process.execPath}" "${FAKE_SERVER_SCRIPT}" ${quotedArgs} %*`,
      ""
    ].join("\r\n");
    fs.writeFileSync(binPath, content, "utf8");
    return binPath;
  }

  const binPath = path.join(dir, name);
  const shQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
  const quotedArgs = flagArgs.map(shQuote).join(" ");
  const content = [
    "#!/bin/sh",
    `exec ${shQuote(process.execPath)} ${shQuote(FAKE_SERVER_SCRIPT)} ${quotedArgs} "$@"`,
    ""
  ].join("\n");
  fs.writeFileSync(binPath, content, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

export function readFakeDoroLog(logFile) {
  if (!logFile || !fs.existsSync(logFile)) return [];
  const raw = fs.readFileSync(logFile, "utf8").trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}
