// Adapted from LocalMCP, Copyright 2026 Tong Li (QuietPhoenix / @ssesweb).
// https://github.com/ssesweb/local-mcp/blob/90f06d81cd778bf98c36fe07f3f564c571880e59/src/core/protocol.js#L207-L278
// See third_party/local-mcp/ for Apache-2.0 and upstream notices.
// Astra handles validation, version negotiation, sessions, CORS and HTTP responses.
// Return envelopes or null for any notification, omit icons and listChanged,
// pass name and arguments to callTool, and return -32601 instead of falling back.
// To upgrade, diff handleClassicStatelessRpc between the pinned and new commits,
// reapply these changes, refresh notices and run the Gemini, bridge and OAuth tests.
export async function handleClassicStatelessRpc(body, registry) {
  if (!Object.hasOwn(body, "id")) return null;

  const { id } = body;
  switch (body.method) {
    case "initialize": {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: registry.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: registry.serverInfo,
          instructions: registry.getInstructions()
        }
      };
    }
    case "ping": {
      return { jsonrpc: "2.0", id, result: {} };
    }
    case "tools/list": {
      return { jsonrpc: "2.0", id, result: { tools: registry.descriptorsFor() } };
    }
    case "tools/call": {
      const result = await registry.callTool(body.params?.name, body.params?.arguments || {});
      return { jsonrpc: "2.0", id, result };
    }
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${body.method}` }
      };
  }
}
