# Personal Agent runtime release

The [Compose file](../compose.yaml) defines four services. Only the Agent
publishes a host port, bound to loopback. The Web Console ships in its image.
No external Docker networks are needed for a new site. Keep one writer for
each storage root.

| Service | UID | Private state under the site | Credentials |
| --- | --- | --- | --- |
| personal-agent | 10001 | `data/agent` including SQLite, sessions, private attachment originals, OAuth and Runtime state | `secrets/agent` |
| agent-sandbox | 10003 | `data/workspace` including Markdown Notes and attachment copies | `secrets/sandbox` |
| egress-proxy | 10004 | None | None |
| knowledge-service | 10006 | `data/knowledge` including SQLite and `mutations.jsonl` | `secrets/knowledge` |

Upgrade the Agent and sandbox together for authenticated binary imports.
An older sandbox leaves originals in the Agent store with an unavailable
copy status. After upgrading, use `read_attachment` with `sandbox=true` to
restore a copy on demand. Retain the workspace for the same owner only.
Keep the Agent store outside all sandbox mounts.

The Agent opens `pi-durable.sqlite3` alongside `automation.sqlite3` in its
private memory directory. Include both databases and any SQLite sidecars
in the same offline snapshot. The existing snapshot command includes them
automatically. On first start, outstanding application receipts seed the
scheduler. On restart, the Agent reconciles those receipts with live tasks.
The same automation database holds owner chat text during execution.
After a crash or restore, review any interrupted inputs in the Console
against history before deciding to resend. Earlier versions ignore the
additional table. Rolling back leaves the backups in place.
Drain child handoffs, pending corrections and private returns before
rolling back to an older writer. An incompatible task version stops startup.
An unrecoverable scheduler failure makes `/healthz` return 503. Check the
volume and restart the single writer with compatible code and intact data.

## Build an offline bundle

Use a full Git checkout with the [local prerequisites](../README.md#run),
Python 3.11+ with PyYAML, Docker Buildx and Compose with support for
`start_interval` and `up --wait`. Prepare the [graph test environment](../services/knowledge/README.md#local-development).
The package command exports the requested commit, runs backend, fixture,
Console, graph and release checks, builds four Linux amd64 images and verifies
their archives. Use matching release scripts and source. Local edits and
untracked files stay out of the export.

```sh
export KNOWLEDGE_PYTHON="$PWD/services/knowledge/.venv/bin/python"
python3 scripts/release.py package --revision HEAD --output /tmp/pa-release
tar -C /tmp/pa-release -cf /tmp/pa-release.tar .
```

The bundle contains `compose.yaml`, `release.env`, four Docker archives,
the operator scripts, example settings and `release.json`. The top-level
revision identifies the complete release. Each image tag identifies its
last source commit. Pass `--reuse /path/to/previous-bundle` when packaging
an update to reuse unchanged verified archives. Preserve the original
bundle. Rebuilding with newer distribution packages may produce different
bytes for the same tag. The installer refuses conflicting local tags.
Transfer through a trusted channel. Checksums detect corruption. Anyone
who can replace both the installer and manifest controls the host.

## Install

Extract the trusted bundle into a private directory on the Docker host.
Run the following there with root privileges on a local Docker Engine
using ordinary Linux UID mapping. Supply a new absolute site directory
under an existing trusted parent. Keep it outside the bundle. This example
uses the default Compose project `homeview-agent`.

```sh
site=/opt/personal-agent
python3 scripts/release.py init --site "$site"
python3 scripts/release.py plan --site "$site" --bundle .
python3 scripts/release.py apply --site "$site" --bundle . --expect-current none
```

Before applying, edit `site.env` and `models.json` if needed. Set the
owner before the first turn. The sample uses ChatGPT OAuth with Astra
and Luna. The service can start without a connected account. On a
machine with Node and local Docker access, run the following for login.

```sh
PERSONAL_AGENT_LOCAL=1 node scripts/chatgpt.mjs login
```

For a custom project, set `PERSONAL_AGENT_CONTAINER` to the actual Agent
container name. Without local mode the existing helper targets the Debian
host over SSH. Open the Console on loopback port 4180 using the site token
in `secrets/agent/homeview-agent-token`. Keep this secret private.

`init` generates independent service credentials, pairing the Agent with
the sandbox and graph. Store API credentials in the corresponding service
directory. Keep all data roots separate with mode 0700 and their listed
UIDs. Provide suitable host SELinux policy where required. For non-default
mounts see the source variables in [compose.yaml](../compose.yaml).

### Site integrations

For a site with other Docker projects, copy
[networks.example.json](../deploy/networks.example.json) to `networks.json`
at the site. Keep only the networks in use. PyYAML is needed for this
optional step. Render attaches the Agent or sandbox to those external
networks while leaving Knowledge internal. It produces one Compose file
per installed revision, keeping variable references intact. The external
networks must already exist. Set the matching endpoints in `site.env`.
For the legacy Debian integrations these include the following.

```dotenv
HOMEVIEW_VOICE_GATEWAY_URL=http://voice-gateway:4181
HOMEVIEW_MCP_CODEX_URL=http://codex-orchestrator:4182/mcp
HOMEVIEW_MCP_COLAB_URL=http://colab-mcp-proxy:4184/mcp
HOMEVIEW_MCP_EMAIL_URL=http://email-mcp:8080/mcp
HOMEVIEW_BROWSER_PATH=/run/homeview-browser
HOMEVIEW_BROWSER_SOCKET=/run/browser/console.sock
```

The optional [Computer Use integration](computer-use.md#configuration-and-recovery)
defaults off. `HOMEVIEW_COMPUTER_USE=1` enables the Pi tool with the
private browser socket. Only the standalone browser project holds the
Pixelflux credentials. Keep the relay and Agent on matching releases.

The site owns ingress, trusted origins, model enrollment, credentials
and all optional integrations. Keep secrets out of Compose variables.
The installed selection in `installed.json` points at copies of the Compose
file, site settings, image selectors and manifest under `releases/`.
Keep the site private. Apply again to deploy site setting changes.

### External MCP credentials

Review the upstream identity before enabling an entire service. With no
`tools` field in the published `mcp.json`, new tools become available on
discovery. Existing explicit lists remain in force. Older versions require
an explicit list, so publish one before a downgrade if the owner has since
omitted it. Older releases also enforce stored definition fingerprints.
The new runtime leaves any existing `runtime_mcp_contracts` table intact.
Verify owner `callable` and `loaded` after switching versions.

The following credential migration steps apply only to installations that
still bind tool lists to credentials.

- Back up site bindings privately. During the upgrade remove `tools` from
  each `runtime-mcp-NAME.json`, preserving `url`, `token`, ownership and
  mode. An old three-field binding fails closed with `invalid_binding`.
  Restore the old format together with the previous image if rolling back.
- Re-enter old Console bearers once through **MCP 凭据**. The previous
  private lookup key included tool names. The new key binds the token
  to the exact server ID and URL. Reload cached Console tabs before saving.
- For later rotations, atomically replace the individual file inside
  the mounted credential directory. Use a regular file owned by the Agent
  UID with mode 0400. The next owner turn reconnects the changed service.
  Keep the mount itself in place. Check `mcp_status` and `callable` after
  migration. No business request is needed to verify discovery.

## Upgrade and rollback

Use the new bundle on the target host. Obtain the expected full Git
revision from the last successful deployment record. `plan` verifies the
bundle and renders site inputs without contacting a daemon. `apply` also
checks live image IDs and data mounts, serializes local operators, loads
verified images, pauses admission on an idle Agent and stops the three
writers. A local bearer-authenticated pause expires after 30 seconds if
the Agent stays up. Retry later on a busy response.

```sh
python3 scripts/release.py plan --site "$site" --bundle .
python3 scripts/release.py apply --site "$site" --bundle . --expect-current "$old_revision"
python3 scripts/release.py rollback --site "$site" --expect-current "$new_revision"
```

Each change saves a safety snapshot, reconciles the project without pulls
or builds, waits for health, checks running image identities and exercises
authenticated Notes search and MCP initialization. On failed upgrade the
installer attempts to start the previous configuration. Rollback uses the
previous local images, so retain them. It leaves mutable data, site
credentials and the model file in place. Review schema compatibility
before upgrading. A data downgrade requires a separate recovery decision.
Keep ingress quiet during a cutover. If the machine fails mid-operation,
inspect the installed selection, live containers and safety snapshot
before restarting one writer set.

## Recovery

```sh
python3 scripts/release.py backup --site "$site"
python3 scripts/release.py restore --site "$site" --snapshot "$snapshot"
```

Run backup, restore and rollback from the current bundle. Older host
SQLite builds, including Debian 12's SQLite 3.40, can reject the JSON
constraints in Pi Durable or the Worker receipt index during an integrity
check. For these two errors the installer checks a fresh copy with the
verified Knowledge image, offline and without service mounts. Both checks
keep `trusted_schema` off. If verification fails, the installer stops before
publishing the snapshot or replacing any data root.

Backup briefly stops writers and prints a snapshot directory. It contains
three private archives and their SHA-256 manifest. Store an encrypted copy
off-host. Protect it like the Agent account because OAuth and transcripts
are included. Preserve site settings, credentials and the matching bundle
separately. For a replacement host, initialize a new site, restore the site
configuration and credentials and supply `--snapshot "$snapshot"` to the
first `apply`. Keep the old host offline to avoid duplicate jobs.

Restore takes a safety snapshot and stages verified data before replacing
any root. Use `--only agent`, `--only workspace` or `--only knowledge`
only for a deliberate selective recovery. Check links between state, Notes
and graph afterwards. Agent and graph SQLite checks run on private copies
with sidecars. Workspace files are opaque. Sandbox links rooted at
`/workspace/` become validated relative links in the archive. Originals
are left untouched. Unsafe links, special files
and nested roots fail closed. Keep enough free space for both the safety
copy and staged restore. Rollback on ordinary file errors cannot provide
power-loss atomicity across three directories. For one bad graph mutation
consider [domain rollback](../services/knowledge/README.md) instead.

## Migrate the legacy Debian installation

Use the [operations index](https://github.com/wbw1537/My_Server/blob/main/OPERATIONS.md#debian-personal-agent)
to identify the actual projects, overlays, accepted images and rollback
procedure. This is a separate maintenance operation. The installer refuses
to adopt an unmanaged project. Never run two copies with the same live
credentials or task state.

1. Initialize a separate site. Copy site settings, the exact principal,
   origins, model catalog and credential directories with ownership intact.
   Include the browser mount, proxy policy and optional networks in use.
   Keep the old deployment, tags and rollback material available.
2. Drain ingress and jobs. Stop the old Agent, sandbox and standalone graph
   and verify all other writers are stopped. Export a snapshot while offline.
   The converter excludes the nested Workspace from the Agent archive and
   preserves it separately. The source directories remain in place.

   ```sh
   python3 scripts/release.py snapshot-legacy \
     --agent /opt/homelab/data/homeview-agent \
     --knowledge /opt/homelab/data/knowledge-service \
     --output /opt/pa-before-migration
   ```

3. After validating the snapshot, retire the old Compose containers and
   conflicting networks under the site runbook. Preserve all bind data.
   Use the new site's independent data paths. Apply with
   `--expect-current none --snapshot /opt/pa-before-migration`.
4. Verify Console history, a known Note, a known graph entity, OAuth status
   and outbound integrations before restoring ingress. On failure stop the
   new stack before starting the previous projects with their original data.
   Reconcile any writes accepted since cutover first.
