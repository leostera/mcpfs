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
mcpfs add linear https://mcp.linear.app/mcp
ls /Volumes/mcpfs
```

`mcpfs setup` signs in to `https://mcpfs.xyz` by default and displays your
account URL (`https://<username>.mcpfs.xyz`). Self-hosting? Pass
`--server https://your-host.example` or use `mcpfs login <url>`.

## Common commands

- `mcpfs setup` — sign in with your email and mount `/Volumes/mcpfs`
- `mcpfs add <name> <url>` — connect an MCP server (use `--auth` for Bearer tokens)
- `mcpfs ls` — list connected servers
- `mcpfs rm <name>` — disconnect a server
- `mcpfs status` — check mount and account status
- `mcpfs stop` — unmount `/Volumes/mcpfs`

This package ships prebuilt native binaries for macOS (`arm64`, `x64`) and Linux
(`arm64`, `x64`). Nothing is downloaded during install.

Website: https://mcpfs.xyz
Source: https://github.com/leostera/mcpfs
