// Local MCP (Model Context Protocol) Stdio server exposing Opensky's native
// desktop capture, Accessibility controls, and input drivers without Electron
// or a nested LLM loop.
const { execFile } = require("node:child_process");
const { createInterface } = require("node:readline");
const { promisify } = require("node:util");
const pkg = require("../../package.json");
const { appName, folders, programs } = require("../commands");
const { createScreen } = require("../headless/capture");
const { createOpen } = require("../headless/open");

const execFileAsync = promisify(execFile);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_PROTOCOLS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);

function loadDriver(platform = process.platform) {
  return platform === "linux"
    ? require("../linux").linux()
    : require("../native");
}

function loadMacControls(platform = process.platform) {
  if (platform !== "darwin") return null;
  return require("../controls/mac");
}

function checkMacAccessibility(platform = process.platform) {
  if (platform !== "darwin") return null;
  try {
    const ffi = require("koffi");
    const lib = ffi.load(
      "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
    );
    const trusted = lib.func("bool AXIsProcessTrusted(void)");
    return Boolean(trusted());
  } catch {
    return null;
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function parseDataUrl(dataUrl) {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) throw Error("Unexpected image encoding from screen capture.");
  return { mimeType: match[1], data: match[2] };
}

function toScreenPoint(x, y, bounds, coordSpace = "normalized") {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw Error("x and y must be finite numbers.");
  }
  if (coordSpace === "pixels") {
    return {
      x: Math.round(clamp(x, bounds.x, bounds.x + bounds.width - 1)),
      y: Math.round(clamp(y, bounds.y, bounds.y + bounds.height - 1)),
    };
  }
  if (coordSpace !== "normalized") {
    throw Error('coordSpace must be "normalized" or "pixels".');
  }
  const nx = clamp(x, 0, 1000);
  const ny = clamp(y, 0, 1000);
  return {
    x: Math.round(bounds.x + (bounds.width * nx) / 1000),
    y: Math.round(bounds.y + (bounds.height * ny) / 1000),
  };
}

function toNormalized(x, y, bounds) {
  return {
    x: Math.round(((x - bounds.x) / bounds.width) * 1000),
    y: Math.round(((y - bounds.y) / bounds.height) * 1000),
  };
}

const TOOLS = [
  {
    name: "desktop_screen_info",
    description:
      "Get primary display bounds (in screen points/pixels), current mouse pointer position (in both screen points and 0-1000 normalized coordinates), platform, and macOS Accessibility trust status.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "desktop_screenshot",
    description:
      "Capture a screenshot of the primary desktop display, or a cropped region specified in 0-1000 normalized coordinates. Returns the image along with display dimensions.",
    inputSchema: {
      type: "object",
      properties: {
        crop: {
          type: "object",
          description:
            "Optional crop region in 0-1000 normalized coordinates relative to the primary display.",
          properties: {
            x: { type: "number", minimum: 0, maximum: 1000 },
            y: { type: "number", minimum: 0, maximum: 1000 },
            w: { type: "number", minimum: 1, maximum: 1000 },
            h: { type: "number", minimum: 1, maximum: 1000 },
          },
          required: ["x", "y", "w", "h"],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "desktop_list_controls",
    description:
      "List interactive UI controls (buttons, links, tabs, checkboxes, switches, menu items, radios) in the frontmost focused window via macOS Accessibility API. Returns each control's id, role, name, pixel bounds, and 0-1000 normalized center coordinates (cx, cy).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "desktop_press_control",
    description:
      "Press a button control returned by the most recent desktop_list_controls call using macOS Accessibility AXPress (without moving the mouse pointer).",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Control id from the latest desktop_list_controls result.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "desktop_click",
    description:
      "Move the pointer to (x, y) and click. Coordinates default to the 0-1000 normalized grid matching desktop_screenshot, or pass coordSpace='pixels' for raw screen points.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Horizontal coordinate." },
        y: { type: "number", description: "Vertical coordinate." },
        coordSpace: {
          type: "string",
          enum: ["normalized", "pixels"],
          default: "normalized",
          description:
            "Coordinate space: 'normalized' (0-1000 grid, default) or 'pixels' (screen points).",
        },
        button: {
          type: "string",
          enum: ["left", "right"],
          default: "left",
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 3,
          default: 1,
          description: "Click count: 1 = single, 2 = double, 3 = triple.",
        },
      },
      required: ["x", "y"],
      additionalProperties: false,
    },
  },
  {
    name: "desktop_move",
    description:
      "Move the mouse pointer to (x, y) without clicking. Coordinates default to the 0-1000 normalized grid.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        coordSpace: {
          type: "string",
          enum: ["normalized", "pixels"],
          default: "normalized",
        },
      },
      required: ["x", "y"],
      additionalProperties: false,
    },
  },
  {
    name: "desktop_scroll",
    description:
      "Scroll vertically at the current pointer position, or optionally move to (x, y) first. Positive dy scrolls down; negative dy scrolls up.",
    inputSchema: {
      type: "object",
      properties: {
        dy: {
          type: "number",
          description:
            "Vertical scroll delta. Positive scrolls down, negative scrolls up (e.g. 5 or -5 on macOS).",
        },
        x: {
          type: "number",
          description: "Optional horizontal coordinate to move to before scrolling.",
        },
        y: {
          type: "number",
          description: "Optional vertical coordinate to move to before scrolling.",
        },
        coordSpace: {
          type: "string",
          enum: ["normalized", "pixels"],
          default: "normalized",
        },
      },
      required: ["dy"],
      additionalProperties: false,
    },
  },
  {
    name: "desktop_type",
    description:
      "Type Unicode text into the currently focused application window.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Text to type.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "desktop_press_key",
    description:
      "Press a single key or shortcut chord (e.g. 'enter', 'escape', 'tab', 'cmd+c', 'cmd+v', 'cmd+space', 'primary+l', 'shift+tab').",
    inputSchema: {
      type: "object",
      properties: {
        shortcut: {
          type: "string",
          description: "Key name or '+'-separated shortcut chord.",
        },
      },
      required: ["shortcut"],
      additionalProperties: false,
    },
  },
  {
    name: "desktop_open",
    description:
      "Open an application (e.g. 'Safari', 'Notes', 'Finder', 'Google Chrome', 'Terminal') or standard folder ('desktop', 'downloads', 'documents', 'pictures', 'videos').",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Application name or folder name to open.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
];

function createMcpHandlers({
  platform = process.platform,
  driver = loadDriver(platform),
  screen = createScreen({ platform }),
  macControls = loadMacControls(platform),
  openBuiltIn = createOpen({ platform, driver }),
} = {}) {
  let lastSnapshot = null;

  async function callTool(name, args = {}) {
    switch (name) {
      case "desktop_screen_info": {
        const bounds = await screen.bounds();
        const cursor = await screen.cursor();
        const info = {
          platform,
          bounds,
          cursor,
          cursorNormalized: toNormalized(cursor.x, cursor.y, bounds),
        };
        if (platform === "darwin") {
          info.accessibilityTrusted = checkMacAccessibility(platform);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(info, null, 2) }],
        };
      }

      case "desktop_screenshot": {
        const bounds = await screen.bounds();
        const dataUrl = args.crop
          ? await screen.crop(args.crop)
          : await screen.frame();
        const { mimeType, data } = parseDataUrl(dataUrl);
        return {
          content: [
            {
              type: "image",
              data,
              mimeType,
            },
            {
              type: "text",
              text: JSON.stringify({
                bounds,
                crop: args.crop || null,
                coordSpace: "0-1000 normalized grid maps directly to primary display bounds",
              }),
            },
          ],
        };
      }

      case "desktop_list_controls": {
        if (!macControls) {
          throw Error("desktop_list_controls is currently supported on macOS only.");
        }
        const trusted = checkMacAccessibility(platform);
        if (trusted === false) {
          throw Error(
            "macOS Accessibility permission is not granted for this process. Enable it in System Settings -> Privacy & Security -> Accessibility.",
          );
        }
        const bounds = await screen.bounds();
        const snap = macControls.snapshot();
        if (!snap) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    window: null,
                    controls: [],
                    note: "No focused non-minimized external window with readable controls.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        lastSnapshot = snap;
        const enriched = snap.controls.map((c) => {
          const center = toNormalized(
            c.x + c.width / 2,
            c.y + c.height / 2,
            bounds,
          );
          return {
            id: c.id,
            role: c.role,
            name: c.name,
            x: Math.round(c.x),
            y: Math.round(c.y),
            width: Math.round(c.width),
            height: Math.round(c.height),
            cx: center.x,
            cy: center.y,
          };
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { window: snap.window, count: enriched.length, controls: enriched },
                null,
                2,
              ),
            },
          ],
        };
      }

      case "desktop_press_control": {
        if (!macControls) {
          throw Error("desktop_press_control is currently supported on macOS only.");
        }
        if (!lastSnapshot) {
          throw Error("Call desktop_list_controls first to snapshot controls.");
        }
        const control = lastSnapshot.controls.find((c) => c.id === args.id);
        if (!control) {
          throw Error("Control id not found in the latest snapshot.");
        }
        const ok = macControls.press({
          window: lastSnapshot.window,
          control,
        });
        if (!ok) {
          throw Error(
            "Could not press control via Accessibility (window changed, control moved, or control is not a pressable button). Try desktop_click at (cx, cy) instead.",
          );
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                pressed: true,
                id: control.id,
                name: control.name,
              }),
            },
          ],
        };
      }

      case "desktop_move": {
        const bounds = await screen.bounds();
        const point = toScreenPoint(args.x, args.y, bounds, args.coordSpace);
        await driver.move(point);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ moved: point }),
            },
          ],
        };
      }

      case "desktop_click": {
        const bounds = await screen.bounds();
        const point = toScreenPoint(args.x, args.y, bounds, args.coordSpace);
        const button = args.button || "left";
        const count = args.count || 1;
        await driver.move(point);
        await driver.click(point, button, count);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ clicked: point, button, count }),
            },
          ],
        };
      }

      case "desktop_scroll": {
        if (!Number.isFinite(args.dy)) {
          throw Error("dy must be a finite number.");
        }
        let point = null;
        if (args.x !== undefined || args.y !== undefined) {
          const bounds = await screen.bounds();
          point = toScreenPoint(args.x, args.y, bounds, args.coordSpace);
          await driver.move(point);
        }
        await driver.scroll(Math.round(args.dy));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ scrolled: Math.round(args.dy), at: point }),
            },
          ],
        };
      }

      case "desktop_type": {
        if (typeof args.text !== "string") {
          throw Error("text must be a string.");
        }
        await driver.type(args.text);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ typedLength: args.text.length }),
            },
          ],
        };
      }

      case "desktop_press_key": {
        if (typeof args.shortcut !== "string" || !args.shortcut.trim()) {
          throw Error("shortcut must be a non-empty string.");
        }
        await driver.press(args.shortcut);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ pressed: args.shortcut }),
            },
          ],
        };
      }

      case "desktop_open": {
        if (typeof args.target !== "string" || !args.target.trim()) {
          throw Error("target must be a non-empty string.");
        }
        const raw = args.target.trim();
        const canonical = appName(raw);
        if (folders.includes(canonical) || Object.hasOwn(programs, canonical)) {
          await openBuiltIn(canonical);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ opened: canonical }),
              },
            ],
          };
        }
        if (platform === "darwin") {
          await execFileAsync("/usr/bin/open", ["-a", raw]);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ openedApp: raw }),
              },
            ],
          };
        }
        throw Error("Unsupported app or folder: " + raw);
      }

      default:
        throw Error("Unknown tool: " + name);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (isNotification) return null;

    try {
      switch (method) {
        case "initialize": {
          const requested = params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOLS.has(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: {},
              },
              serverInfo: {
                name: "opensky-desktop",
                version: pkg.version,
              },
            },
          };
        }

        case "ping":
          return { jsonrpc: "2.0", id, result: {} };

        case "tools/list":
          return {
            jsonrpc: "2.0",
            id,
            result: { tools: TOOLS },
          };

        case "tools/call": {
          const toolName = params?.name;
          const toolArgs = params?.arguments || {};
          try {
            const result = await callTool(toolName, toolArgs);
            return { jsonrpc: "2.0", id, result };
          } catch (error) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: error?.message || String(error),
                  },
                ],
              },
            };
          }
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Method not found: " + method },
          };
      }
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: error?.message || "Internal error",
        },
      };
    }
  }

  return { handleMessage, callTool };
}

function startStdioServer(options = {}) {
  const { handleMessage } = createMcpHandlers(options);
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const rl = createInterface({ input, crlfDelay: Infinity });

  // Serialize requests so desktop input operations don't interleave.
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        output.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }) + "\n",
        );
        return;
      }
      const response = await handleMessage(msg);
      if (response) {
        output.write(JSON.stringify(response) + "\n");
      }
    });
  });

  return rl;
}

module.exports = {
  TOOLS,
  createMcpHandlers,
  startStdioServer,
  toScreenPoint,
  toNormalized,
};
