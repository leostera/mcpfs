# mcpfs-cli

Mount your MCP servers, skills, and workspaces at `/Volumes/mcpfs` as local files.

## Quick start

```sh
npx mcpfs-cli setup
```

Or install globally:

```sh
npm install -g mcpfs-cli
mcpfs setup
mcpfs add linear https://mcp.linear.app/mcp --auth
ls /Volumes/mcpfs
```

## Common commands

- `mcpfs setup` — sign in with your email and mount `/Volumes/mcpfs`
- `mcpfs add <name> <url>` — connect an MCP server (use `--auth` for Bearer tokens)
- `mcpfs ls` — list connected servers
- `mcpfs rm <name>` — disconnect a server
- `mcpfs status` — check mount and account status
- `mcpfs stop` — unmount `/Volumes/mcpfs`

This package ships prebuilt native binaries for macOS (`arm64`, `x64`) and Linux
(`arm64`, `x64`). Nothing is downloaded during install.

Documentation and source: https://github.com/leostera/mcpfs
