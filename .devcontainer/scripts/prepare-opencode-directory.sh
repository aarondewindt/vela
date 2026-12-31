# This script prepares the OpenCode session bind mount on the host before Docker starts.
# It runs in the host’s shell (via the devcontainer's `initializeCommand`).
# The `host-adb-relay.py` script expects a directory to bind‑mount for OpenCode.
# The host side should create a dedicated directory for each workspace.
# For the Vela devcontainer we mount `vela-opencode` volume to `/home/node/.vela-opencode`.
# The bind mount is defined in `docker-compose.yml` as a named volume, so we just
# ensure the directory exists and is writable.

set -euo pipefail

# Directory where OpenCode stores its session data on the host.
HOST_DIR="${HOME}/.vela-opencode"

# Create the directory if it does not exist.
if [ ! -d "$HOST_DIR" ]; then
  mkdir -p "$HOST_DIR"
fi

# Ensure permissions are correct for the node user inside the container.
# Node typically runs as UID 1000.
# If the host user is not UID 1000, adjust ownership to avoid permission errors.
HOST_UID=$(id -u)
HOST_GID=$(id -g)
chown -R "$HOST_UID:$HOST_GID" "$HOST_DIR"

# Inform the container that the mount is ready.
echo "OpenCode session directory prepared at $HOST_DIR"
