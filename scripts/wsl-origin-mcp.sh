#!/bin/sh
# Install as ~/.local/bin/agent-native-bridge-mcp-origin on the WSL host.
# Reuse the working Windows Node/WSL interop launcher and forward this one flag.
set -eu
export AGENT_NATIVE_BRIDGE_CAGE_ORIGIN_STDIN=1
export WSLENV="${WSLENV:+$WSLENV:}AGENT_NATIVE_BRIDGE_CAGE_ORIGIN_STDIN"
exec "$HOME/.local/bin/agent-native-bridge-mcp"
