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
} | {
    ssh -T -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 \
        wsl 'exec "$HOME/.local/bin/agent-native-bridge-mcp-origin"' || {
        status=$?
        printf '%s\n' 'native-bridge: WSL SSH 已断开。若派单回执未知，请在执行会话核对。托管回推会话可在下一次工具调用时重连。' >&2
        exit "$status"
    }
}
