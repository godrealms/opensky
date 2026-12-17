#!/usr/bin/env node
const { startStdioServer } = require("../app/mcp/server");

if (process.argv.includes("-h") || process.argv.includes("--help")) {
  process.stderr.write(
    "Usage: opensky-mcp\n\nStarts the Opensky desktop control MCP server over stdio.\n",
  );
  process.exit(0);
}

startStdioServer();
