# Knowledge Service development

Follow the repository [instructions](../../AGENTS.md), [architecture](../../ARCHITECTURE.md)
and [memory contract](../../docs/memory.md). This directory owns the Python
service, schema, SQLite store, audit trail and MCP server. Build and test from
here using the [local setup](README.md#local-development).

When a tool or schema changes, check [MCP configuration](../../src/mcp.ts),
[memory source adapters](../../src/memory-sources.ts) and
[model instructions](../../src/memory-prompts.ts). Keep the read-only
background scope distinct from authorized graph maintenance. Run the Python
tests against temporary data and the affected Agent fixtures from the repository
root. Preserve the existing volume layout and audit history on upgrades.
