/**
 * Node-host side of the mcp-node plugin.
 *
 * Spawns and holds stdio MCP server processes declared in the node's plugin
 * config and relays JSON-RPC messages between the node channel and the
 * server's stdin/stdout. The spawn specs live in the node's own config, so
 * the gateway can only select servers by name - it can never inject commands.
 */
import { spawn } from "node:child_process";

const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const MAX_BUFFERED_NOTIFICATIONS = 200;
const STDERR_TAIL_CHARS = 4_000;

/** name -> running server entry */
const running = new Map();

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Parse the plugin config's `servers` map into validated spawn specs. */
export function readConfiguredServers(pluginConfig) {
  const raw = asRecord(asRecord(pluginConfig).servers);
  const servers = {};
  for (const [name, value] of Object.entries(raw)) {
    const spec = asRecord(value);
    if (typeof spec.command !== "string" || spec.command.length === 0) {
      continue;
    }
    servers[name] = {
      command: spec.command,
      args: Array.isArray(spec.args)
        ? spec.args.filter((arg) => typeof arg === "string")
        : [],
      env: asRecord(spec.env),
      cwd: typeof spec.cwd === "string" && spec.cwd.length > 0 ? spec.cwd : undefined,
    };
  }
  return servers;
}

function ensureServer(name, spec) {
  const existing = running.get(name);
  if (existing && existing.child.exitCode === null && !existing.stopped) {
    return existing;
  }
  const env = { ...process.env };
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    env[key] = String(value);
  }
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const entry = {
    name,
    child,
    startedAt: new Date().toISOString(),
    stdoutBuffer: "",
    stderrTail: "",
    stopped: false,
    /** requestId(string) -> {resolve, reject} */
    pending: new Map(),
    /** server-initiated messages not yet delivered to the client */
    notifications: [],
  };
  const failAllPending = (error) => {
    for (const waiter of entry.pending.values()) {
      waiter.reject(error);
    }
    entry.pending.clear();
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    entry.stdoutBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = entry.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = entry.stdoutBuffer.slice(0, newlineIndex).trim();
      entry.stdoutBuffer = entry.stdoutBuffer.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      routeIncoming(entry, message);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    entry.stderrTail = (entry.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
  });
  child.on("error", (error) => {
    failAllPending(error);
    if (running.get(name) === entry) {
      running.delete(name);
    }
  });
  child.on("exit", (code, signal) => {
    failAllPending(
      new Error(
        `mcp server "${name}" exited (code=${code}, signal=${signal})` +
          (entry.stderrTail ? `; stderr tail: ${entry.stderrTail.slice(-500)}` : ""),
      ),
    );
    if (running.get(name) === entry) {
      running.delete(name);
    }
  });
  running.set(name, entry);
  return entry;
}

function routeIncoming(entry, message) {
  const id = message?.id;
  const isResponse = id !== undefined && id !== null && message?.method === undefined;
  if (isResponse) {
    const waiter = entry.pending.get(String(id));
    if (waiter) {
      entry.pending.delete(String(id));
      waiter.resolve(message);
      return;
    }
  }
  entry.notifications.push(message);
  if (entry.notifications.length > MAX_BUFFERED_NOTIFICATIONS) {
    entry.notifications.splice(0, entry.notifications.length - MAX_BUFFERED_NOTIFICATIONS);
  }
}

function drainNotifications(entry) {
  return entry.notifications.splice(0);
}

async function relayRpc(entry, message, timeoutMs) {
  const line = `${JSON.stringify(message)}\n`;
  const isRequest =
    message?.method !== undefined && message?.id !== undefined && message?.id !== null;
  if (!isRequest) {
    entry.child.stdin.write(line);
    return { notifications: drainNotifications(entry) };
  }
  const key = String(message.id);
  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.pending.delete(key);
      reject(new Error(`mcp rpc timed out after ${timeoutMs}ms (method=${message.method})`));
    }, timeoutMs);
    entry.pending.set(key, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    entry.child.stdin.write(line, (error) => {
      if (error) {
        clearTimeout(timer);
        entry.pending.delete(key);
        reject(error);
      }
    });
  });
  return { response, notifications: drainNotifications(entry) };
}

/** Build the node-host command handler bound to this node's plugin config. */
export function createMcpNodeHostHandler(pluginConfig) {
  const configured = readConfiguredServers(pluginConfig);
  return async function handleMcpNodeCommand(paramsJSON) {
    let params;
    try {
      params = paramsJSON ? JSON.parse(paramsJSON) : {};
    } catch {
      return JSON.stringify({ ok: false, error: "invalid mcp.node params JSON" });
    }
    const action = params?.action;
    try {
      if (action === "status") {
        return JSON.stringify({
          ok: true,
          servers: Object.keys(configured).map((name) => {
            const entry = running.get(name);
            return {
              name,
              running: Boolean(entry && entry.child.exitCode === null),
              startedAt: entry?.startedAt,
              pendingRequests: entry?.pending.size ?? 0,
              bufferedNotifications: entry?.notifications.length ?? 0,
            };
          }),
        });
      }
      const server = typeof params?.server === "string" ? params.server : "";
      const spec = configured[server];
      if (!spec) {
        return JSON.stringify({
          ok: false,
          error:
            `unknown mcp server "${server}" ` +
            `(configured: ${Object.keys(configured).join(", ") || "none"})`,
        });
      }
      if (action === "stop") {
        const entry = running.get(server);
        if (entry) {
          entry.stopped = true;
          entry.child.kill();
          running.delete(server);
        }
        return JSON.stringify({ ok: true, stopped: Boolean(entry) });
      }
      if (action === "rpc") {
        const message = params?.message;
        if (!message || typeof message !== "object") {
          return JSON.stringify({ ok: false, error: "mcp.node rpc requires a message object" });
        }
        const timeoutMs =
          typeof params?.timeoutMs === "number" &&
          Number.isFinite(params.timeoutMs) &&
          params.timeoutMs > 0
            ? params.timeoutMs
            : DEFAULT_RPC_TIMEOUT_MS;
        const entry = ensureServer(server, spec);
        const result = await relayRpc(entry, message, timeoutMs);
        return JSON.stringify({ ok: true, ...result });
      }
      return JSON.stringify({ ok: false, error: `unsupported mcp.node action "${String(action)}"` });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
}
