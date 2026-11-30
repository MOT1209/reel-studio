# Reel Studio as an MCP server

Reel Studio can be driven by an AI agent (Claude Code, or any MCP client) over the
[Model Context Protocol](https://modelcontextprotocol.io): the agent creates video projects, follows
their stages, approves them and reads the style report. Code: `server/mcp-server.mjs`; tests:
`npm run test:mcp-server`.

## Turning it on

1. **Skills → Reel Studio كخادم MCP**: tick **مفعّل**.
2. Press **إنشاء توكن**. The token (`rs_mcp_…`) is shown **once**; only its SHA-256 is kept in
   `data/mcp-server.json` (mode 0600). A new token replaces the old one; **إلغاء التوكن** revokes it.
3. Add it to the client, e.g. Claude Code:

   ```bash
   claude mcp add --transport http reel-studio http://127.0.0.1:4301/mcp --header "Authorization: Bearer rs_mcp_…"
   ```

## Transport

- Streamable HTTP, **stateless**, JSON responses: `POST /mcp` on the app's own port (`127.0.0.1` only).
  `GET`/`DELETE` answer 405 (no server-initiated stream, no session). Batches are accepted.
- Protocol versions: `2025-06-18` (default), `2025-03-26`, `2024-11-05`. An unknown
  `MCP-Protocol-Version` header is refused with 400.
- Requests: `Content-Type: application/json`, at most 256 KB.

## Security

| Check | Result |
| --- | --- |
| Server turned off | 403 |
| Missing / wrong bearer token (constant-time compare of hashes) | 401 + `WWW-Authenticate` |
| Browser `Origin` other than this app | 403 |
| `Host` other than `127.0.0.1:<port>` / `localhost:<port>` (DNS rebinding) | 421 |
| Tool arguments not matching the tool's schema (unknown keys too, inherited names like `toString` included) | `isError`, nothing runs |
| `params` / `arguments` not an object, or no tool name | JSON-RPC error `-32602` for that message; the other messages of a batch are answered normally |

There is **no publish, upload or delete tool**. Projects created over MCP are made with
`publish: false, publishMode: 'manual'`: a video only leaves the machine when someone publishes it in the app.
`run_project`, `approve_stage` and `rerun_stage` refuse a project set to **publish automatically** (`publishMode: 'auto'`,
or an older project with `publish: true`), because finishing its render would publish it; such projects are run from the app.
Projects in `review` mode are allowed: their publish jobs wait for someone to approve them in the app.
Every call is logged to `data/logs/mcp-server-calls.jsonl` with tool, ok and duration; arguments are not logged.

## Tools

| Tool | Read-only | What it does |
| --- | --- | --- |
| `list_projects` | ✔ | Projects, newest first, with stage status |
| `get_project` | ✔ | One project: stages, `waitingFor`, style, video URL once rendered, editor URL |
| `create_project` | | Topic → script → voice → timing → storyboard → render (`autostart` default true); `waitForApproval` pauses chosen stages |
| `run_project` | | Starts / resumes from the first unfinished stage |
| `cancel_project` | | Stops the running stage; finished stages are kept |
| `approve_stage` | | Continues past a stage in review (`waitingFor`) |
| `rerun_stage` | | Redoes a stage and the stages after it (destructive hint) |
| `list_style_profiles` | ✔ | Channel style profiles and intensities |
| `set_project_style` | | Applies / removes a style profile |
| `get_style_report` | ✔ | Style consistency report (optionally measured on the rendered MP4) |
| `get_render_queue` | ✔ | Render queue and recent jobs |

Typical flow: `create_project` → poll `get_project` every few seconds → when `waitingFor` names a stage,
review it (or open `editorUrl`) and call `approve_stage` → when `stages.render.status` is `done`,
`video.url` is the MP4.
