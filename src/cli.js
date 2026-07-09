/**
 * Gateway-side CLI for the mcp-node plugin.
 *
 * `openclaw mcpnode stdio --node <n> --server <s>` is a stdio<->node bridge:
 * it reads newline-delimited JSON-RPC from stdin (the gateway's MCP client),
 * relays each message over the authenticated node channel via node.invoke,
 * and writes responses/notifications back to stdout. Reference it from
 * `mcp.servers.<name>.command` to expose a node-hosted MCP server.
 */
import { randomUUID } from "node:crypto";
import readline from "node:readline";
import {
  addGatewayClientOptions,
  callGatewayFromCli,
  resolveNodeFromNodeList,
} from "openclaw/plugin-sdk/gateway-runtime";

const MCP_NODE_COMMAND = "mcp.node";
const DEFAULT_RPC_TIMEOUT_MS = 120_000;
const INVOKE_TIMEOUT_MARGIN_MS = 15_000;

function parseNodeCandidates(raw) {
  const payload = raw && typeof raw === "object" ? raw : {};
  const list = Array.isArray(payload.nodes)
    ? payload.nodes
    : Array.isArray(payload.paired)
      ? payload.paired
      : [];
  return list
    .map((entry) => {
      if (!entry || typeof entry !== "object" || typeof entry.nodeId !== "string") {
        return null;
      }
      const candidate = { nodeId: entry.nodeId };
      if (typeof entry.displayName === "string") {
        candidate.displayName = entry.displayName;
      }
      if (typeof entry.remoteIp === "string") {
        candidate.remoteIp = entry.remoteIp;
      }
      if (typeof entry.connected === "boolean") {
        candidate.connected = entry.connected;
      }
      return candidate;
    })
    .filter(Boolean);
}

async function resolveNodeId(opts, query) {
  let raw;
  try {
    raw = await callGatewayFromCli("node.list", opts, {});
  } catch {
    raw = await callGatewayFromCli("node.pair.list", opts, {});
  }
  return resolveNodeFromNodeList(parseNodeCandidates(raw), query).nodeId;
}

function parseInvokePayload(raw) {
  const record = raw && typeof raw === "object" ? raw : {};
  let payload = record.payload;
  if (payload === undefined && typeof record.payloadJSON === "string") {
    try {
      payload = JSON.parse(record.payloadJSON);
    } catch {
      payload = undefined;
    }
  }
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      // leave as string
    }
  }
  return payload ?? record;
}

async function invokeMcpNode(opts, nodeId, params, timeoutMs) {
  const raw = await callGatewayFromCli("node.invoke", opts, {
    nodeId,
    command: MCP_NODE_COMMAND,
    params,
    idempotencyKey: randomUUID(),
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  const payload = parseInvokePayload(raw);
  if (payload && payload.ok === false) {
    throw new Error(typeof payload.error === "string" ? payload.error : "mcp.node call failed");
  }
  return payload ?? {};
}

async function runStdioBridge(opts) {
  const rpcTimeoutMs =
    Number.parseInt(opts.rpcTimeout ?? "", 10) > 0
      ? Number.parseInt(opts.rpcTimeout, 10)
      : DEFAULT_RPC_TIMEOUT_MS;
  const invokeTimeoutMs = rpcTimeoutMs + INVOKE_TIMEOUT_MARGIN_MS;
  // The generic --timeout gateway option must outlast the node invoke.
  if (!opts.timeout || Number(opts.timeout) < invokeTimeoutMs + 5_000) {
    opts.timeout = String(invokeTimeoutMs + 5_000);
  }
  const nodeId = await resolveNodeId(opts, String(opts.node));
  const out = process.stdout;
  const writeMessage = (message) => {
    out.write(`${JSON.stringify(message)}\n`);
  };
  const inflight = new Set();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    const task = (async () => {
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        process.stderr.write("mcpnode: dropped non-JSON stdin line\n");
        return;
      }
      try {
        const payload = await invokeMcpNode(
          opts,
          nodeId,
          { action: "rpc", server: String(opts.server), message, timeoutMs: rpcTimeoutMs },
          invokeTimeoutMs,
        );
        for (const notification of Array.isArray(payload.notifications)
          ? payload.notifications
          : []) {
          writeMessage(notification);
        }
        if (payload.response) {
          writeMessage(payload.response);
        }
      } catch (error) {
        const description = error instanceof Error ? error.message : String(error);
        const isRequest =
          message?.method !== undefined && message?.id !== undefined && message?.id !== null;
        if (isRequest) {
          writeMessage({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32000, message: `mcp-node bridge: ${description}` },
          });
        } else {
          process.stderr.write(`mcpnode bridge error: ${description}\n`);
        }
      }
    })();
    inflight.add(task);
    void task.finally(() => inflight.delete(task));
  });
  await new Promise((resolve) => rl.on("close", resolve));
  await Promise.allSettled([...inflight]);
}

/** Registers the `openclaw mcpnode` command group. */
export function registerMcpNodeCli({ program }) {
  const mcpnode = program
    .command("mcpnode")
    .description("Bridge stdio MCP servers running on paired nodes");

  const stdio = mcpnode
    .command("stdio")
    .description("Run the stdio<->node MCP bridge (use as mcp.servers.<name>.command)")
    .requiredOption("--node <idOrNameOrIp>", "Paired node id, name, or IP")
    .requiredOption("--server <name>", "MCP server name configured on the node")
    .option("--rpc-timeout <ms>", "Per-request timeout on the node", String(DEFAULT_RPC_TIMEOUT_MS));
  addGatewayClientOptions(stdio);
  stdio.action(async (opts) => {
    await runStdioBridge(opts);
  });

  const status = mcpnode
    .command("status")
    .description("Show configured MCP servers on a node")
    .requiredOption("--node <idOrNameOrIp>", "Paired node id, name, or IP");
  addGatewayClientOptions(status);
  status.action(async (opts) => {
    const nodeId = await resolveNodeId(opts, String(opts.node));
    const payload = await invokeMcpNode(opts, nodeId, { action: "status" });
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  });

  const stop = mcpnode
    .command("stop")
    .description("Stop a running MCP server process on a node")
    .requiredOption("--node <idOrNameOrIp>", "Paired node id, name, or IP")
    .requiredOption("--server <name>", "MCP server name configured on the node");
  addGatewayClientOptions(stop);
  stop.action(async (opts) => {
    const nodeId = await resolveNodeId(opts, String(opts.node));
    const payload = await invokeMcpNode(opts, nodeId, {
      action: "stop",
      server: String(opts.server),
    });
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  });
}
