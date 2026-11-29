# @gitduda/mcp-server

Start the server in Gitduda under **Settings > MCP Server**. Configure your MCP client to launch `npx -y @gitduda/mcp-server` over stdio (Node.js 20+).

The bridge reads the local endpoint and token from `~/.gitduda/mcp.json`. Override either value with `GITDUDA_MCP_URL` or `GITDUDA_MCP_TOKEN`. The default endpoint is `http://127.0.0.1:3001/mcp`. Run with `--check` for package and runtime information.
