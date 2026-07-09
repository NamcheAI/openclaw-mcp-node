/**
 * mcp-node: expose stdio MCP servers running on paired OpenClaw nodes.
 *
 * Node-host side: registers the `mcp.node` command, which spawns/holds stdio
 * MCP server processes declared in the node's plugin config and relays
 * JSON-RPC messages.
 *
 * Gateway side: registers a node invoke policy (so `mcp.node` is allowlisted
 * without exec approvals) and the `openclaw mcpnode` CLI, whose `stdio`
 * subcommand acts as the bridge referenced from `mcp.servers.<name>.command`.
 */
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createMcpNodeHostHandler } from "./src/node-host.js";

const MCP_NODE_COMMAND = "mcp.node";

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export default definePluginEntry({
  id: "mcp-node",
  name: "MCP Node Proxy",
  description:
    "Run stdio MCP servers (e.g. safaridriver --mcp) on paired nodes and expose them to the gateway over the authenticated node channel.",
  register(api) {
    api.registerNodeHostCommand({
      command: MCP_NODE_COMMAND,
      cap: "mcp",
      handle: createMcpNodeHostHandler(api.pluginConfig),
    });

    api.registerNodeInvokePolicy({
      commands: [MCP_NODE_COMMAND],
      defaultPlatforms: ["macos", "linux", "windows"],
      handle: async (ctx) => {
        const params = asRecord(ctx.params);
        const action = params.action;
        if (action !== "rpc" && action !== "status" && action !== "stop") {
          return { ok: false, message: `unsupported mcp.node action "${String(action)}"` };
        }
        if ((action === "rpc" || action === "stop") && typeof params.server !== "string") {
          return { ok: false, message: "mcp.node requires a server name" };
        }
        if (
          action === "rpc" &&
          (params.message === null || typeof params.message !== "object")
        ) {
          return { ok: false, message: "mcp.node rpc requires a message object" };
        }
        return await ctx.invokeNode();
      },
    });

    api.registerCli(
      async ({ program }) => {
        const { registerMcpNodeCli } = await import("./src/cli.js");
        registerMcpNodeCli({ program });
      },
      {
        commands: ["mcpnode"],
        descriptors: [
          {
            name: "mcpnode",
            description: "Bridge stdio MCP servers running on paired nodes",
            hasSubcommands: true,
          },
        ],
      },
    );
  },
});
