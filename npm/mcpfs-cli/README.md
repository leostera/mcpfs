# mcpfs-cli

Mount MCP servers, reusable skills, and per-folder workspaces at `/Volumes/mcpfs`
as a native NFSv3 filesystem powered by Cloudflare Artifacts.

```sh
npm install -g mcpfs-cli
mcpfs setup                        # macOS: prepare /Volumes/mcpfs & LaunchAgent
mcpfs login https://mcpfs.example  # authenticate (Keychain) & start mcpfsd
mcpfs add linear https://mcp.linear.app/mcp --auth
ls /Volumes/mcpfs
```

This package ships prebuilt native Rust binaries for macOS (`arm64`, `x64`) and
Linux (`arm64`, `x64`; static musl binaries for any distribution). Nothing is
downloaded on `npm install`; during install (or on first run), `mcpfs-cli`
verifies `mcpfs --version` and atomically replaces the Node launcher with the
native binary so every subsequent command runs directly with zero Node overhead.

Documentation and source: https://github.com/leostera/mcpfs
