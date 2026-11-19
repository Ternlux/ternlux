#!/bin/bash
# Linux: start the AppImage with the DevTools port open, so Claude Code on your
# Mac can drive it through an SSH tunnel. Run from a terminal INSIDE the RDP
# desktop (or over SSH: it attaches to the RDP session's display).
# The port listens on 127.0.0.1 only; never open 9333 in the security group.
#
#   bash start-ternlux-debug.sh [path/to/Ternlux.AppImage] [extra flags, e.g. --no-sandbox]
APP="${1:-$(ls -t "$HOME"/Downloads/Ternlux-*.AppImage 2>/dev/null | head -1)}"
shift || true
[ -x "$APP" ] || { echo "Not found or not executable: $APP (chmod +x it first)"; exit 1; }
if [ -z "${DISPLAY:-}" ]; then
  # Over SSH: borrow the xrdp session's display and D-Bus (needed for the keyring).
  export DISPLAY=$(ls /tmp/.X11-unix | sed -n 's/^X/:/p' | sort -t: -k2 -n | tail -1)
  PID=$(pgrep -u "$USER" -n xfce4-session)
  [ -n "$PID" ] && export $(tr '\0' '\n' < /proc/$PID/environ | grep -E '^(DBUS_SESSION_BUS_ADDRESS|XDG_CURRENT_DESKTOP|XDG_RUNTIME_DIR)=' | xargs)
fi
# Stop a running copy. Match the app's own processes only: a pattern on the
# AppImage name would also match this script's (and the SSH session's) command line.
pkill -x ternlux 2>/dev/null; pkill -f '^/tmp/\.mount_Ternlu' 2>/dev/null; sleep 1
nohup "$APP" --remote-debugging-port=9333 "$@" > "$HOME/ternlux-main.log" 2>&1 &
echo "Started $APP on $DISPLAY with port 9333. Main-process log: ~/ternlux-main.log"
