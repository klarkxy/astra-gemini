// Adapted from LocalMCP (src/core/protocol.js & src/tools/registry.js, Apache-2.0, see NOTICE).
import { gzip as gzipAsync, gzipSync } from "node:zlib";
import zlib from "node:zlib";

const PROTOCOL_GZIP_MIN_BYTES = 4096;
const MAX_RPC_BODY_BYTES = 10 * 1024 * 1024;

export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, x-secret-key, X-Astra-Probe",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate"
  };
}

function resolveCors(state, req) {
  if (typeof state?.getCorsHeaders === "function") {
    return state.getCorsHeaders(req);
  }
  return corsHeaders();
}

export function sendJson(res, statusCode, payload, extraHeaders = {}, req = null, { cors } = {}) {
  const baseCors = cors ?? corsHeaders();
  const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const isHead = req?.method === "HEAD";
  const acceptEnc = String(req?.headers?.["accept-encoding"] || "").toLowerCase();
  if (!isHead && jsonBuf.length >= PROTOCOL_GZIP_MIN_BYTES && /\bgzip\b/.test(acceptEnc)) {
    const finish = (err, compressed) => {
      if (res.writableEnded || res.destroyed) return;
      if (!err && compressed && compressed.length < jsonBuf.length) {
        res.writeHead(statusCode, {
          ...baseCors,
          "content-type": "application/json; charset=utf-8",
          "content-encoding": "gzip",
          vary: baseCors.Vary ? `${baseCors.Vary}, Accept-Encoding` : "Accept-Encoding",
          "content-length": String(compressed.length),
          ...extraHeaders
        });
        res.end(compressed);
        return;
      }
      res.writeHead(statusCode, {
        ...baseCors,
        "content-type": "application/json; charset=utf-8",
        "content-length": String(jsonBuf.length),
        ...extraHeaders
      });
      res.end(jsonBuf);
    };
    if (Array.isArray(payload?.result?.tools) && jsonBuf.length <= 32 * 1024) {
      let compressed;
      try {
        compressed = gzipSync(jsonBuf, { level: 4 });
      } catch {
        // ignore compression error
      }
      finish(null, compressed);
    } else {
      gzipAsync(jsonBuf, { level: 4 }, finish);
    }
    return;
  }
  res.writeHead(statusCode, {
    ...baseCors,
    "content-type": "application/json; charset=utf-8",
    "content-length": String(jsonBuf.length),
    ...extraHeaders
  });
  if (isHead) res.end();
  else res.end(jsonBuf);
}

export function extractMcpSessionId(req) {
  const raw = req?.headers?.["mcp-session-id"];
  const sid = String(Array.isArray(raw) ? raw[0] : raw || "").trim();
  if (!sid || sid.length > 128 || /[\r\n\0]/.test(sid)) return "";
  return sid;
}

export function buildMcpSessionEchoHeaders(req, res) {
  const sid = extractMcpSessionId(req);
  if (!sid || res?.hasHeader?.("mcp-session-id")) return {};
  return { "Mcp-Session-Id": sid };
}

export async function readRpcBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_RPC_BODY_BYTES) throw new RangeError("Request too large");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const text = /gzip/i.test(String(req?.headers?.["content-encoding"] || ""))
    ? zlib.gunzipSync(raw).toString("utf8")
    : raw.toString("utf8");
  return JSON.parse(text);
}

const MODERN = "2026-07-28";
const CLASSIC_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SUPPORTED_VERSIONS = [MODERN, ...CLASSIC_VERSIONS];

export async function handleModernRpc(req, res, body, registry, authContext, state) {
  const meta = body?.params?._meta;
  const version = meta?.["io.modelcontextprotocol/protocolVersion"];
  const headers = req.headers;
  if (
    version === undefined &&
    !headers["mcp-method"] &&
    headers["mcp-protocol-version"] !== MODERN &&
    body?.method !== "server/discover"
  ) {
    return false;
  }
  const cors = resolveCors(state, req);
  const sessionHeaders = body?.method === "initialize" ? {} : buildMcpSessionEchoHeaders(req, res);
  const fail = (status, code, message, data) => {
    sendJson(res, status, { jsonrpc: "2.0", id: body?.id ?? null, error: { code, message, data } }, sessionHeaders, req, { cors });
    return true;
  };
  if (body?.jsonrpc !== "2.0" || !["number", "string"].includes(typeof body.id) || typeof body.method !== "string") {
    return fail(400, -32600, "Invalid request");
  }
  const nameHeader = headers["mcp-name"];
  const encoded = /^=\?base64\?([A-Za-z0-9+/]+={0,2})\?=$/.exec(nameHeader || "");
  const name = encoded ? Buffer.from(encoded[1], "base64").toString("utf8") : nameHeader;
  if (
    !version ||
    headers["mcp-protocol-version"] !== version ||
    headers["mcp-method"] !== body.method ||
    (body.method === "tools/call" && (!body.params?.name || name !== body.params.name))
  ) {
    return fail(400, -32020, "Invalid request headers");
  }
  if (version !== MODERN) {
    return fail(400, -32022, "Unsupported protocol version", {
      supported: SUPPORTED_VERSIONS,
      requested: version
    });
  }
  const caps = meta["io.modelcontextprotocol/clientCapabilities"];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
    return fail(400, -32602, "Missing client capabilities");
  }
  let result;
  switch (body.method) {
    case "server/discover":
      result = {
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: { listChanged: true } },
        instructions: registry.getInstructions()
      };
      break;
    case "tools/list":
      result = {
        ttlMs: 0,
        cacheScope: "private",
        tools: registry.descriptorsFor ? registry.descriptorsFor(authContext) : registry.descriptors
      };
      break;
    case "tools/call":
      result = await registry.callTool(body, authContext);
      break;
    default:
      return fail(200, -32601, "Method not found");
  }
  result._meta = {
    ...result._meta,
    "io.modelcontextprotocol/serverInfo": {
      name: state.serverName,
      version: state.version
    }
  };
  result.resultType = "complete";
  sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result }, sessionHeaders, req, { cors });
  return true;
}

export async function handleClassicStatelessRpc(req, res, body, registry, authContext, state, auth = null) {
  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0") {
    return false;
  }

  const cors = resolveCors(state, req);

  // Client JSON-RPC responses (no method, has result or error) return 202 Accepted.
  if (!Object.hasOwn(body, "method") && (Object.hasOwn(body, "result") || Object.hasOwn(body, "error"))) {
    res.writeHead(202, { ...cors, ...buildMcpSessionEchoHeaders(req, res) }).end();
    return true;
  }

  if (typeof body.method !== "string") {
    return false;
  }

  // Notifications have no id and return 202 Accepted per MCP Streamable HTTP spec.
  if (body.id === undefined) {
    if (body.method.startsWith("notifications/")) {
      res.writeHead(202, { ...cors, ...buildMcpSessionEchoHeaders(req, res) }).end();
      return true;
    }
    return false;
  }

  const accept = String(req.headers.accept || "");
  if (accept && !accept.includes("application/json") && !accept.includes("*/*")) {
    return false;
  }

  switch (body.method) {
    case "initialize": {
      const requested = String(body.params?.protocolVersion || "").trim();
      const protocolVersion = requested || CLASSIC_VERSIONS[0];
      const sessionId = auth?.registerMcpSession?.(body.params?.clientInfo || {}, { req, authContext });
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: {
              name: state.serverName,
              version: state.version
            },
            instructions: registry.getInstructions()
          }
        },
        sessionId ? { "Mcp-Session-Id": sessionId } : {},
        req,
        { cors }
      );
      return true;
    }
    case "ping": {
      sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result: {} }, buildMcpSessionEchoHeaders(req, res), req, { cors });
      return true;
    }
    case "tools/list": {
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: registry.descriptorsFor(authContext) }
        },
        buildMcpSessionEchoHeaders(req, res),
        req,
        { cors }
      );
      return true;
    }
    case "tools/call": {
      const result = await registry.callTool(body, authContext);
      sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result }, buildMcpSessionEchoHeaders(req, res), req, { cors });
      return true;
    }
    default:
      return false;
  }
}

let mcpSdkPromise = null;
function loadMcpSdk() {
  if (!mcpSdkPromise) {
    mcpSdkPromise = Promise.all([
      import("@modelcontextprotocol/sdk/server/index.js"),
      import("@modelcontextprotocol/sdk/types.js")
    ]).then(([serverMod, typesMod]) => ({
      Server: serverMod.Server,
      CallToolRequestSchema: typesMod.CallToolRequestSchema,
      ListToolsRequestSchema: typesMod.ListToolsRequestSchema
    }));
  }
  return mcpSdkPromise;
}

export async function createStatelessMcpServer(registry, authContext, state, { includeInstructions = true } = {}) {
  const { Server, CallToolRequestSchema, ListToolsRequestSchema } = await loadMcpSdk();
  const server = new Server(
    { name: state.serverName, version: state.version },
    {
      capabilities: { tools: { listChanged: true } },
      ...(includeInstructions ? { instructions: registry.getInstructions() } : {})
    }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: registry.descriptorsFor(authContext)
  }));
  server.setRequestHandler(CallToolRequestSchema, (request) => registry.callTool(request, authContext));
  return server;
}

let streamableHttpPromise = null;
export function loadStreamableHttpTransport() {
  if (!streamableHttpPromise) {
    streamableHttpPromise = import("@modelcontextprotocol/sdk/server/streamableHttp.js").then(
      (mod) => mod.StreamableHTTPServerTransport
    );
  }
  return streamableHttpPromise;
}
