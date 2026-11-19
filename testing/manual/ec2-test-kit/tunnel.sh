#!/bin/bash
# On your Mac: forward the remote app's DevTools port to 127.0.0.1:9333, the
# port frontend/.mcp.json's Playwright server already points at. For Linux it
# also forwards RDP to 127.0.0.1:33890 (connect Windows App to that).
#
#   bash tunnel.sh windows WINDOWS_PUBLIC_IP ~/.ssh/ternlux-test.pem
#   bash tunnel.sh linux   LINUX_PUBLIC_IP ~/.ssh/ternlux-test.pem
#
# Quit any local Ternlux started with the debug port first (both want 9333).
# Ctrl+C closes the tunnel.
OS="$1"; HOST="$2"; KEY="$3"
[ -n "$OS" ] && [ -n "$HOST" ] && [ -n "$KEY" ] || { sed -n 2,10p "$0"; exit 1; }
if lsof -iTCP:9333 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Something on this Mac already listens on 9333 (a local Ternlux in debug mode?). Stop it first."; exit 1
fi
case "$OS" in
  windows) USER_AT="Administrator@$HOST"; EXTRA=() ;;
  linux)   USER_AT="ubuntu@$HOST";        EXTRA=(-L 33890:127.0.0.1:3389) ;;
  *) echo "first argument: windows or linux"; exit 1 ;;
esac
echo "Tunnel up: 127.0.0.1:9333 -> $OS app${EXTRA:+, 127.0.0.1:33890 -> RDP}. Check: curl -s 127.0.0.1:9333/json/version"
exec ssh -i "$KEY" -N -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes \
  -L 9333:127.0.0.1:9333 "${EXTRA[@]}" "$USER_AT"
