# Opensky MCP Server

`opensky-mcp` exposes Opensky's native desktop capture, macOS Accessibility controls, and low-level input drivers (`app/native.js`, `app/headless/capture.js`, `app/controls/mac.js`, `app/headless/open.js`) over the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) stdio transport — without Electron or a nested LLM loop.

## Setup

Install runtime dependencies (no Electron required):

```sh
npm ci --omit=dev --ignore-scripts
```

## Antigravity Configuration

Add the following entry to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "opensky-desktop": {
      "command": "node",
      "args": ["/path/to/opensky/bin/opensky-mcp.js"]
    }
  }
}
```

## Available Tools

| Tool | Description |
| --- | --- |
| `desktop_screen_info` | Primary display bounds, pointer position (pixels and 0–1000 normalized), platform, and macOS Accessibility trust status. |
| `desktop_screenshot` | Capture full primary display or a 0–1000 normalized `crop` region; returns MCP image content plus display bounds. |
| `desktop_list_controls` | (macOS) Enumerate interactive UI controls in the frontmost window via Accessibility API with `id`, `role`, `name`, bounds, and normalized center `(cx, cy)`. |
| `desktop_press_control` | (macOS) Press a button from the latest `desktop_list_controls` snapshot via `AXPress`. |
| `desktop_click` | Move pointer and left/right click (single, double, or triple) in 0–1000 normalized coordinates or screen pixels. |
| `desktop_move` | Move pointer without clicking. |
| `desktop_scroll` | Vertical scroll (`dy > 0` down, `dy < 0` up), optionally moving to `(x, y)` first. |
| `desktop_type` | Type Unicode text into the currently focused window. |
| `desktop_press_key` | Press a key or shortcut chord (e.g. `enter`, `escape`, `cmd+c`, `cmd+space`, `shift+tab`). |
| `desktop_open` | Open an application (e.g. `Safari`, `Notes`, `Finder`) or standard folder (`desktop`, `downloads`, `documents`, `pictures`, `videos`). |

## macOS Permissions

Grant **Screen Recording** and **Accessibility** permissions in **System Settings → Privacy & Security** to the host application (e.g. Antigravity / Terminal / `node`) that spawns `opensky-mcp`.
