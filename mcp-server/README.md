# @gitduda/mcp-server

Start the server in Gitduda under **Settings > MCP Server**. Configure your MCP client to launch `npx -y @gitduda/mcp-server` over stdio (Node.js 20+), or run the native binary bridge via `gitduda --mcp-stdio`.

The bridge reads the local endpoint and token from `~/.gitduda/mcp.json`. Override either value with `GITDUDA_MCP_URL` or `GITDUDA_MCP_TOKEN`. The default endpoint is `http://127.0.0.1:3001/mcp`.

## CLI flags

| Flag | Description |
| :--- | :--- |
| `--check` | Print package version, OS platform, and Node.js runtime |
| `--doctor` | Run local diagnostics (config, loopback URL, MCP handshake, and active capabilities) |
| `-v`, `--version` | Print package version |
| `-h`, `--help` | Print CLI usage |

See the [Gitduda MCP Server documentation](https://github.com/rdias612/gitduda/blob/main/docs/mcp-server.md) for the full 36-tool catalog, permission model, and client setup examples.
