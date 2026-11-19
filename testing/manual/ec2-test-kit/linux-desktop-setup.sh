#!/bin/bash
# Run once on the Ubuntu 24.04 EC2 instance over SSH:
#
#   scp -i KEY.pem linux-desktop-setup.sh ubuntu@HOST: && ssh -i KEY.pem ubuntu@HOST 'sudo bash linux-desktop-setup.sh'
#
# Installs a light desktop (XFCE) reachable over RDP (xrdp, listening on
# localhost only, so you reach it through an SSH tunnel), the desktop keyring,
# Python + pandas, and downloads the AppImage. Deliberately does NOT install
# libfuse2, libvulkan1 or any sandbox workaround: whether the AppImage runs on
# a stock desktop is part of the test (CHECKLIST.md section 1).
set -euo pipefail
VERSION="${VERSION:-1.1.0}"
USER_NAME="${SUDO_USER:-ubuntu}"
export DEBIAN_FRONTEND=noninteractive

apt-get update -q
apt-get install -yq xfce4 xfce4-goodies xrdp dbus-x11 gnome-keyring libsecret-1-0 \
  python3-pip python3-pandas python3-numpy xdg-utils unzip

# xrdp: XFCE session, localhost only.
echo "xfce4-session" > "/home/$USER_NAME/.xsession"
chown "$USER_NAME:$USER_NAME" "/home/$USER_NAME/.xsession"
sed -i 's/^port=3389/port=tcp:\/\/127.0.0.1:3389/' /etc/xrdp/xrdp.ini
adduser xrdp ssl-cert >/dev/null 2>&1 || true
systemctl enable --now xrdp
systemctl restart xrdp

# A browser for sign-in and OAuth pages.
snap install firefox >/dev/null 2>&1 || true

# The AppImage, not made executable (a user has to do that; part of the test).
sudo -u "$USER_NAME" mkdir -p "/home/$USER_NAME/Downloads"
sudo -u "$USER_NAME" curl -fsSL -o "/home/$USER_NAME/Downloads/Ternlux-$VERSION.AppImage" \
  "https://github.com/Ternlux/ternlux/releases/download/v$VERSION/Ternlux-$VERSION.AppImage"

echo
echo "Done. Now set a password for the RDP login (EC2 users have none):"
echo "  sudo passwd $USER_NAME"
