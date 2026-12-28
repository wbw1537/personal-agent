# Knowledge Service

Knowledge Service stores the structured part of [Personal Agent memory](../../docs/memory.md).
It exposes a multi-domain SQLite graph through MCP over Streamable HTTP or
stdio. The Agent uses the graph for identities, aliases, relationships and
lifecycle facts. Check live services for current operational status.

The original source was imported from
[wbw1537/knowledge-service at `c95edd91714f00c7f49d8ba8a28971ad2d1d3fa1`](https://github.com/wbw1537/knowledge-service/tree/c95edd91714f00c7f49d8ba8a28971ad2d1d3fa1).
Maintain the service under `services/knowledge/` alongside its
[Agent callers](../../src/memory-sources.ts). See [architecture](../../ARCHITECTURE.md)
for ownership and deployment boundaries.

## Local development

Use Python 3.11 or newer with SQLite FTS5. Starting in the repository root,
create the service's own environment and run the [tests](tests). The HTTP
fixture opens a loopback port and the store tests use temporary directories.

```sh
cd services/knowledge
python3 -m venv .venv
.venv/bin/python -m pip install -e '.[test]'
.venv/bin/python -m pytest -q
.venv/bin/knowledge-service validate examples/homelab-example.yaml
```

For a disposable local graph, continue from that directory. Set
`KNOWLEDGE_BEARER_TOKEN_FILE` to a private file containing your test token.
Use the same token on the Agent. Keep tokens out of files tracked by Git.

```sh
demo_dir=$(mktemp -d)
.venv/bin/knowledge-service seed --data-dir "$demo_dir" examples/homelab-example.yaml
.venv/bin/knowledge-service serve --data-dir "$demo_dir" --host 127.0.0.1 --port 4185 --token-file "$KNOWLEDGE_BEARER_TOKEN_FILE"
```

## Image and persistence

Build a separate image from the repository root with the service directory
as the Docker context.

```sh
docker build -t knowledge-service:local services/knowledge
```

The [Dockerfile](Dockerfile) runs as UID and GID 10006. The default HTTP
listener binds `0.0.0.0:4185`. Use `GET /healthz` for readiness. Configure
the Agent's `HOMEVIEW_MCP_KNOWLEDGE_URL` to reach `/mcp`, for example
`http://knowledge-service:4185/mcp` on a shared private network.

- Mount a writable, private directory at `/var/lib/knowledge-service` or
  set `KNOWLEDGE_DATA_DIR` to its path. Keep the existing volume on upgrades.
  A running service uses SQLite WAL. Stop the writer before copying the whole
  directory for backup or restore. Keep `knowledge.sqlite3`, any SQLite
  sidecars and `mutations.jsonl` together. The log holds the snapshots used
  for domain rollback.
- Set `KNOWLEDGE_BEARER_TOKEN_FILE` to a mounted secret readable by the
  service user. The Agent reads the matching `homeview-mcp-knowledge-token`
  credential. For local testing, the service also accepts `KNOWLEDGE_BEARER_TOKEN`
  when no file is configured. Its Agent counterpart is `HOMEVIEW_MCP_KNOWLEDGE_TOKEN`.

## MCP Tools

### Read (4)
- `knowledge_overview(domain?)` — List loaded domains or inspect a domain's core landmarks and counts.
- `knowledge_resolve(query, domain?, include_retired?, limit?)` — Resolve an entity by ID, name, or alias with one hop of incoming and outgoing edges. Exact matches include retired entities.
- `knowledge_traverse(domain, entity_id, direction?, predicates?, depth?, include_retired?)` — 1–3 hop graph traversal for dependency and impact analysis.
- `knowledge_query(domain?, entity_type?, status?, predicate?, prop_filter?, expiring_before?, has_known_gap?, limit?)` — Exact collection queries (e.g., all public services, upcoming expiries, known gaps).

### Write (2)
- `knowledge_mutate(domain, ops, reason, source_ref?)` — Atomic validated batch mutations (`upsert_domain`, `upsert_entity`, `retire_entity`, `delete_entity`, `upsert_triple`, `delete_triple`).
- `knowledge_merge_entities(domain, source_id, target_id, reason, source_ref?)` — Merge duplicate entities while migrating aliases and rewiring edges.

## Query and patch safely

Use `knowledge_resolve({"query":"nas"})` for IDs, names and keywords.
`knowledge_query` accepts exact collection filters such as
`{"domain":"homelab","entity_type":"service","limit":20}`. For triple
queries use `predicate` with optional `domain`, `status` and `limit`.

Resolve the existing record before patching it. New entities need an
ID, type, name and single-line summary of up to 160 characters. Existing
entities keep omitted fields. A supplied alias array replaces the old one.
Props merge by default, with at most six keys in the resulting record.
In a merge, set an obsolete key to null to free a slot. For example,
`{"op":"upsert_entity","id":"host:app_node","props":{"old_role":null,"role":"edge"}}`.
Setting `merge_props` to false replaces the whole map.

Keep string values single-line and within 240 characters. Flat lists
allow 12 scalar items and 240 JSON characters, counting quotes and
separators. The entire qualifiers object allows six keys and 240 JSON
characters. A rejected graph mutation returns `isError`, a bounded
`knowledge_error` category, a correction hint and a zero-based operation
index when unambiguous. Correct the batch together. On a lost response,
read the current graph before retrying.

## CLI Commands

- `knowledge-service serve [--transport http|stdio] [--host 0.0.0.0] [--port 4185] [--data-dir ...] [--token-file ...]`
- `knowledge-service validate <seed.yaml>`
- `knowledge-service seed --data-dir <dir> <seed.yaml> [--replace]`
- `knowledge-service dump --data-dir <dir> --domain <name>`
- `knowledge-service audit --data-dir <dir> [--limit 20]`
- `knowledge-service rollback --data-dir <dir> --domain <name> --to-seq <seq>`
