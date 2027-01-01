#!/usr/bin/env bash
set -euo pipefail

sudo install -d -m 0755 /run/sshd
sudo install -d -m 0700 /var/lib/vela-ssh
if ! sudo test -f /var/lib/vela-ssh/ssh_host_ed25519_key; then
  sudo ssh-keygen -q -t ed25519 -N '' -f /var/lib/vela-ssh/ssh_host_ed25519_key
fi
exec sudo /usr/sbin/sshd -D -e
