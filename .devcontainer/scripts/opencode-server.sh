#!/usr/bin/env bash
set -euo pipefail

# The server is deliberately opt-in. The volume is independent of Code Foundry's.
profile=/home/node/.vela-opencode
shared=/workspaces/code-foundry/opencode
mkdir -p "$profile"
chmod 700 "$profile"
exec 9>"$profile/server.lock"
flock 9

init_profile() {
  test -r "$shared/opencode.jsonc" || { echo "Missing Code Foundry profile: $shared" >&2; return 1; }
  mkdir -p "$profile/config/opencode" "$profile/data" "$profile/cache" "$profile/state"
  if [[ ! -e "$profile/config/opencode/opencode.jsonc" ]]; then
    (set -o noclobber; cp -n "$shared/opencode.jsonc" "$profile/config/opencode/opencode.jsonc")
  fi
  for asset in agents commands skills; do
    test -d "$shared/$asset" || { echo "Missing shared asset: $shared/$asset" >&2; return 1; }
    if [[ -L "$profile/config/opencode/$asset" ]]; then
      [[ $(readlink "$profile/config/opencode/$asset") == "$shared/$asset" ]] || { echo "Conflicting profile link: $asset" >&2; return 1; }
    elif [[ -e "$profile/config/opencode/$asset" ]]; then
      echo "Refusing to overwrite profile asset: $asset" >&2; return 1
    else
      ln -sT "$shared/$asset" "$profile/config/opencode/$asset"
    fi
  done
  if [[ ! -e "$profile/server-password" ]]; then
    (umask 077; set -o noclobber; node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))' > "$profile/server-password")
  fi
  chmod 600 "$profile/server-password"
  test -s "$profile/server-password" || { echo 'Server password file is empty' >&2; return 1; }
}

running() {
  [[ -f "$profile/server.pid" ]] || return 1
  local pid
  read -r pid < "$profile/server.pid"
  [[ $pid =~ ^[0-9]+$ ]] || return 1
  [[ -r /proc/$pid/cmdline ]] || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qE 'opencode.*serve.*--port 4097([[:space:]]|$)'
}

start_server() {
    if running; then echo 'OpenCode is already running.'; exit 0; fi
    if ss -H -ltn 'sport = :4097' | grep -q .; then
      echo 'Port 4097 is already in use; inspect it before starting OpenCode.' >&2; return 1
    fi
    init_profile
    export GH_CONFIG_DIR="${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}"
    export XDG_CONFIG_HOME="$profile/config" XDG_DATA_HOME="$profile/data"
    export XDG_CACHE_HOME="$profile/cache" XDG_STATE_HOME="$profile/state"
    # Docker's host-gateway may overlap the inner Docker-in-Docker bridge.
    # Use this container's route to the host for the default; retain an explicit
    # alternative OLLAMA_HOST supplied by the operator.
    if [[ ${OLLAMA_HOST:-http://host.docker.internal:11434} == http://host.docker.internal:11434 ]]; then
      gateway=$(ip -4 route show default | awk 'NR == 1 { print $3 }')
      [[ -n $gateway ]] || { echo 'Cannot determine the host gateway for Ollama.' >&2; return 1; }
      export OLLAMA_HOST="http://$gateway:11434"
    else
      export OLLAMA_HOST
    fi
    export CODE_FOUNDRY_MODEL="${CODE_FOUNDRY_MODEL:-ollama/gpt-oss:20b}"
    export OPENCODE_PASSWORD="$(cat "$profile/server-password")"
    cd /workspaces/vela
    umask 077
    nohup opencode serve --hostname 0.0.0.0 --port 4097 > "$profile/state/server.log" 2>&1 </dev/null 9>&- &
    pid=$!
    printf '%s\n' "$pid" > "$profile/server.pid"
    sleep 1
    if ! running; then echo "OpenCode did not start; inspect $profile/state/server.log" >&2; exit 1; fi
    echo "OpenCode started (PID $pid). Check the log for readiness."
}
stop_server() {
    if running; then
      kill -TERM "$(cat "$profile/server.pid")"
      for _ in {1..20}; do
        if ! running; then echo 'OpenCode stopped.'; return 0; fi
        sleep 0.5
      done
      echo 'OpenCode did not stop; inspect the process and log.' >&2; return 1
    else
      echo 'OpenCode is not running.'
    fi
}

case ${1:-} in
  start) start_server ;;
  stop) stop_server ;;
  restart) stop_server; start_server ;;
  status)
    if running; then echo "OpenCode is running (PID $(cat "$profile/server.pid"))."; else echo 'OpenCode is not running.'; exit 1; fi
    ;;
  logs) flock -u 9; exec 9>&-; exec tail -n 100 -f "$profile/state/server.log" ;;
  *) echo "Usage: $0 {start|stop|restart|status|logs}" >&2; exit 2 ;;
esac
