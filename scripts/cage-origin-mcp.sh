#!/bin/sh
# Installed inside Cage and called by the project's existing native-bridge MCP.
# The first line goes only into the SSH connection, never into the MCP transcript or argv.
set -eu
origin=${CAGE_BRIDGE_ORIGIN:--}
[ "$origin" != unavailable ] || origin=-
unset CAGE_BRIDGE_ORIGIN
{
    printf 'CAGE-ORIGIN %s\n' "$origin"
    cat
} | ssh -T -o BatchMode=yes wsl /home/jay/.local/bin/agent-native-bridge-mcp-origin
