# openclaw-mcp-node

Expose stdio MCP servers running on paired OpenClaw nodes to the gateway - no
SSH, no open ports. Messages travel over the existing authenticated node
channel.

Built for driving `safaridriver --mcp` (Safari Technology Preview) on a remote
Mac, but works for any stdio MCP server.

## How it works

```
gateway MCP client
  └─ spawns: openclaw mcpnode stdio --node yuzu --server safari   (bridge)
       └─ node.invoke "mcp.node" over the paired node channel
            └─ node host spawns/holds: safaridriver --mcp          (stdio)
```

- The node's own config declares which servers may run (`servers` map). The
  gateway can only select servers by name - it cannot inject commands.
- The `mcp.node` command is covered by a plugin node-invoke policy, so no exec
  allowlist entries or approval prompts are involved.
- The MCP server process listens on no port, not even loopback.

## Install

Install the plugin on **both** machines (gateway and node host):

```bash
openclaw plugins install /path/to/openclaw-mcp-node
```

## Configure

On the **node host** (the machine with the MCP server), declare the servers:

```json
{
  "plugins": {
    "entries": {
      "mcp-node": {
        "enabled": true,
        "config": {
          "servers": {
            "safari": {
              "command": "/Applications/Safari Technology Preview.app/Contents/MacOS/safaridriver",
              "args": ["--mcp"]
            }
          }
        }
      }
    }
  }
}
```

Restart the node host afterwards.

On the **gateway**, enable the plugin and point an MCP server at the bridge:

```json
{
  "plugins": { "entries": { "mcp-node": { "enabled": true } } },
  "mcp": {
    "servers": {
      "safari-yuzu": {
        "command": "openclaw",
        "args": ["mcpnode", "stdio", "--node", "yuzu", "--server", "safari"]
      }
    }
  }
}
```

## CLI

```bash
openclaw mcpnode status --node yuzu            # configured/running servers
openclaw mcpnode stop --node yuzu --server safari
openclaw mcpnode stdio --node yuzu --server safari   # the bridge itself
```
