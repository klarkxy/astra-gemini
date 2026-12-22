#!/usr/bin/env node
// PTC-01 baseline report (#41). Reproducible command:
//   node scripts/ptc-baseline.mjs
// It builds the same temporary fixture the tests use, then prints the five tool
// declarations, the return envelope keys and the measured message sizes.
// Offline only: a local bridge server on 127.0.0.1 with authMode "none".
// "resultBytes" counts the JSON-RPC result envelope; "responseBytes" counts the
// whole HTTP body the client receives.
import {
  createPtcFixture,
  MARK,
  MARKED_FILES,
  PTC_TOOL_CONTRACT,
  FIXTURE_SDK_FILES
} from "../test/fixtures/ptc-baseline.mjs";

const pick = ({ resultBytes, responseBytes }) => ({ resultBytes, responseBytes });

async function main() {
  const fixture = await createPtcFixture(null);
  try {
    const listedTools = await fixture.toolsWithBytes();
    const sized = { toolsList: pick(listedTools) };
    const record = async (label, toolName, args = {}) => {
      const measured = await fixture.callWithBytes(toolName, { project: fixture.project, ...args });
      sized[label] = pick(measured);
      return measured;
    };

    const projects = await fixture.callWithBytes("list_projects", {});
    sized.listProjects = pick(projects);
    const snapshot = await record("pullSnapshot", "pull_snapshot");
    const snapshotPaths = await record("pullSnapshotPathsOnly", "pull_snapshot", { includeContent: false });
    const sdks = await record("listSdks", "list_sdks");
    const oneLine = await record("execVerifyOneLine", "exec_verify", { script: 'return await sdk.fs_read.stat("README.md")' });
    const combined = await record("execVerifyCombined", "exec_verify", {
      script: `
        const hits = await sdk.fs_read.grep("${MARK}");
        const files = [...new Set(hits.matches.map(match => match.file))].sort();
        const stats = await Promise.all(files.map(file => sdk.fs_read.stat(file)));
        return { ok: hits.ok, marked: files, totalBytes: stats.reduce((sum, stat) => sum + stat.bytes, 0) };
      `
    });

    const groups = {};
    for (const [key, options] of Object.entries({
      readonly: { mode: "readonly", sdks: ["fs_read"] },
      directNoSdk: { mode: "direct", sdks: [] },
      directWithSdk: { mode: "direct", sdks: FIXTURE_SDK_FILES }
    })) {
      const scoped = await createPtcFixture(null, options);
      try {
        const run = await scoped.verify("return 1;");
        const list = await scoped.call("list_sdks", { project: scoped.project });
        groups[key] = {
          mode: options.mode,
          sdks: list.structuredContent.sdks.map(sdk => sdk.name),
          execVerifyError: run.isError ? JSON.parse(run.content[0].text).error : null,
          execVerifyResult: run.isError ? null : run.structuredContent.result
        };
      } finally {
        await scoped.close();
      }
    }

    const report = {
      baseline: {
        node: process.version,
        platform: process.platform,
        transport: "POST /mcp (JSON-RPC 2.0, authMode none, 127.0.0.1)"
      },
      contract: PTC_TOOL_CONTRACT,
      declarations: listedTools.tools.map(tool => ({
        name: tool.name,
        annotations: tool.annotations,
        required: tool.inputSchema.required ?? [],
        properties: Object.keys(tool.inputSchema.properties ?? {})
      })),
      returns: {
        list_projects: Object.keys(JSON.parse(projects.result.content[0].text)[0]).sort(),
        pull_snapshot: Object.keys(snapshot.result.structuredContent).sort(),
        list_sdks: Object.keys(sdks.result.structuredContent).sort(),
        exec_verify: Object.keys(oneLine.result.structuredContent).sort()
      },
      sizes: sized,
      results: {
        marked: combined.result.structuredContent.result.marked,
        markedFiles: [...MARKED_FILES].sort(),
        oneLine: oneLine.result.structuredContent.result,
        combined: combined.result.structuredContent.result
      },
      groups
    };
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } finally {
    await fixture.close();
  }
}

main().catch(err => {
  process.stderr.write(String((err && err.stack) || err) + "\n");
  process.exitCode = 1;
});
