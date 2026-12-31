# Supervised OpenCode in Vela

This integration is for interactive, supervised work. Do not start the issue
queue or ticket implementation launcher, grant unattended permissions, or create
branches or commits without separate approval. Code Foundry #18 recorded Plan
format failures and a missed seeded regression; #19 remains open.

## Workspace and rebuild

On the Ubuntu Docker host, keep the existing independent checkouts as siblings:
`~/repos/vela` and `~/repos/code-foundry`. The Compose bind source
`../../code-foundry` is relative to `.devcontainer/docker-compose.yml`; Docker
must see the actual sibling. The long bind syntax refuses to create a missing
source. Vela's existing `vela.env`, Android keystore and ADB setup remain required.
Codex uses a separate host bind mount at `~/.vela-codex`, independent of Code
Foundry's `~/.code-foundry-codex`. The mount must exist before rebuilding and
contains private credentials and chat history. For a first migration, follow
[the Codex setup instructions](AGENT_WORKFLOW.md#codex-setup-and-handoff)
before replacing the existing container; mounting an empty directory would hide
its old local data.

1. In VS Code, open the Vela **folder** on the desktop (or via Remote SSH) and
   run **Dev Containers: Rebuild and Reopen in Container**. This uses Vela's
   existing devcontainer, not Code Foundry's.
2. Inside the container choose **File: Open Workspace from File** and open
   `/workspaces/vela/vela.code-workspace`. Both relative roots resolve inside
   the container. Trust the workspace only if you trust both checkouts. Explorer
   and Source Control should show both repositories. Reopen Vela as a folder to
   use it independently. VS Code documents opening a workspace after connecting
   to a container; its direct multi-root workflow has additional path limits:
   [Developing inside a Container](https://code.visualstudio.com/docs/devcontainers/containers/).
3. Check `git -C /workspaces/vela rev-parse --show-toplevel` and the equivalent
   for `/workspaces/code-foundry`; check both are writable as `node`. If the
   sibling is absent, create or move the intended checkout on the host before
   rebuilding; do not allow Docker to create an empty mount directory.

## Server and clients

After rebuilding, inspect the local Code Foundry checkout and its
`docs/opencode-server.md` and `opencode/README.md` for changes since this setup
was written. In a Vela terminal:

```sh
.devcontainer/scripts/opencode-server.sh start
.devcontainer/scripts/opencode-server.sh status
.devcontainer/scripts/opencode-server.sh logs # Ctrl-C exits log viewing
.devcontainer/scripts/opencode-server.sh restart
.devcontainer/scripts/opencode-server.sh stop
```

Start is opt-in. The script starts in `/workspaces/vela`, copies the shared
`opencode.jsonc` only on first initialization, links shared agents, commands and
skills, and generates a private password only when absent. It keeps config,
password, sessions, cache and logs in the `vela-opencode` volume. Preserve that
volume on rebuild; deleting it loses the password and server state. To update
shared settings, compare `/workspaces/code-foundry/opencode/opencode.jsonc`
with `/home/node/.vela-opencode/config/opencode/opencode.jsonc` and apply
chosen changes manually; the linked assets follow the checkout immediately.
Existing server-local settings are never automatically overwritten. The script
retains normal GitHub CLI discovery by setting `GH_CONFIG_DIR` before changing
XDG paths. Set `CODE_FOUNDRY_MODEL=ollama/<installed-tag>` in the terminal
before starting to choose the default. The launcher resolves the container's
default gateway for Ollama when `OLLAMA_HOST` has its default value. This avoids
an address collision between Docker's `host-gateway` mapping and Vela's inner
Docker-in-Docker bridge. An explicitly different `OLLAMA_HOST` is respected.
Ollama must listen on an interface reachable from Docker, with host firewall
restrictions; it is not installed in the container. The shared policy allows only the Ollama provider, but local
configuration can override it: check effective config after every update.

On the Ubuntu host, Docker publishes only `127.0.0.1:4097`. In Desktop or Web,
use a fresh single-use pairing link as described in Code Foundry's server guide,
substituting port **4097**. The password is in
`/home/node/.vela-opencode/server-password`; treat it and pairing links as
credentials. For the laptop, leave this tunnel open (replace the SSH aliases):

```sh
ssh -N -o ExitOnForwardFailure=yes -J bastion \
  -L 127.0.0.1:14097:127.0.0.1:4097 ubuntu-desktop
```

Generate the pairing link using the server guide and set its `client_url` to
`http://127.0.0.1:14097` on the laptop, or `http://127.0.0.1:4097` on the
desktop. Code Foundry's independent server uses 4096 (and typically 14096 in a
remote tunnel); pair separately and select the desired server in Desktop.
Disconnecting a client does not stop the server. However, Vela retains
`shutdownAction: stopCompose`: closing the VS Code window can stop the entire
container and server. Keep that window/container running, or explicitly start
and manage the Compose service on the desktop before connecting. A container
or host restart stops in-flight work; restart the server manually afterwards.
Do not assume an interrupted session completed.

## Configuration and validation

Vela's `AGENTS.md` governs Vela. Its existing `.agents/skills/` remain the
project source; Code Foundry links its separate shared assets. Both include a
TDD skill, and similarly named workflows may differ. Verify discovery and which
skill OpenCode actually loads before relying on it; follow Vela instructions
and ask for approval for Git operations regardless of shared workflow text.
OpenCode project configuration, if added, can override shared defaults; inspect
`debug config` and the effective permissions rather than assuming a precedence.
No unattended permission or automatic commit rule is configured here.

Vela's routine commands, from its root, are `yarn typecheck`, `yarn lint`,
`yarn format:test`, `yarn jest --runInBand <test-file>`, and `yarn test`.
The last runs Next type generation, formatting, lint, typecheck and Jest.
For a future separately approved ticket, Code Foundry's `ticket.mjs` accepts a
project validation shell command and runs it independently before review and
commit. `yarn test` is a baseline, not a substitute for issue-specific checks,
production builds or inspection of failures. Database tests require a separate
synthetic database; frontend changes require exercising affected pages and
Next DevTools when available; Android changes require relevant Gradle/device
checks. Never point automated validation at an existing personal database.

## Data and trust

This is a trusted interactive development container, not a sandbox. Its user
can edit both checkouts and can potentially read `vela.env`, other mounted
files, attachments, development credentials, GitHub authentication, and
services reachable from the container. The existing Compose setup supplies
`vela.env` to the dev container, uses a persistent PostgreSQL volume via the
inner Compose stack, mounts an Android debug signing key and exposes an ADB
relay; Docker-in-Docker and external integrations further expand access.
Password authentication and loopback publication restrict server access, not
what an authenticated model-driven shell can access. Ollama provider policy is
not a network firewall. Code, logs and sessions may themselves contain private
information. The server listens on all container interfaces for Docker port
forwarding, so peers on reachable container networks may also reach it; host
loopback publication does not isolate those peers. Do not expose the port to
LAN or the internet.

Before future autonomous tests, create a separately reviewed disposable test
environment with its own PostgreSQL database and synthetic data, no production
credentials, attachments, signing keys, ADB, privileged Docker access or
external integrations; verify the effective database URL and network boundaries
before running migrations or tests. This integration does not create that
environment or modify any database. Assess isolation and obtain explicit
approval before unattended operation or a real-ticket batch.

## Checks and troubleshooting

After rebuild, verify `opencode --version` is 2.4.5, plus `git --version`,
`gh --version`, `curl --version`, `node --version` and `yarn --version`.
With the default configuration, test the same route as the launcher:
`gateway=$(ip -4 route show default | awk 'NR == 1 { print $3 }')` then
`curl --noproxy '*' --fail "http://$gateway:11434/api/version"` and `/api/tags`.
If you explicitly override `OLLAMA_HOST`, test that URL instead. The inherited
default `host.docker.internal` may be unreachable because it can resolve to the
inner Docker bridge rather than the desktop's address.
Check the loaded shared and project instructions, agents, commands, skills,
model list and effective Ollama-only policy using Code Foundry's documented
profile diagnostics. Inspect diagnostic output for secrets before sharing it.
Start the server, verify an unauthenticated request is rejected, pair Desktop
and Web, inspect sessions after restart, and check Docker's host port binding is
loopback-only. Check for port conflicts and exercise normal Vela workflows.
These are required post-rebuild checks, not claims that they already passed.
If startup fails, inspect the log, the mounted sibling, volume ownership,
port 4097, and host Ollama firewall/listener. If the copied config is stale,
compare it before updating. See Code Foundry's guides for pairing, model
selection and server troubleshooting.
