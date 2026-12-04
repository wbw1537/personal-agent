# Personal Agent development

Start with [system architecture and contract ownership](ARCHITECTURE.md) and
[local setup](README.md#run). For an installed service, use the
[homelab operations index](https://github.com/wbw1537/My_Server/blob/main/OPERATIONS.md#debian-personal-agent).

The versioned Agent turn boundary is in `src/contract.ts`. Check the consuming
channel when it changes. The bundled Web Console consumes A2UI v1.0. HomeView
validates and renders Live XML, owns its local Surface state, and handles
playback. The Voice Gateway owns speech providers. Keep Pi tools explicitly
scoped and run the matching model, MCP, client or audio fixtures.
