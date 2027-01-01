#!/usr/bin/env bash
set -euo pipefail

ssh_dir="${HOME}/.vela-devcontainer-ssh"
install -d -m 700 "$ssh_dir"
if [[ ! -e "$ssh_dir/authorized_keys" ]]; then
  install -m 600 /dev/null "$ssh_dir/authorized_keys"
fi
