# BeeTrace

LLM observability that runs entirely on Cloudflare. It tracks every token and dollar across your projects, plus your Claude organization's usage, and it accepts the same OTLP traffic Langfuse does. Existing Langfuse SDKs, Claude Code tracing and any OpenTelemetry exporter work after changing one URL.

## How it works

```
SDK / Claude Code ──OTLP/HTTP──▶ Worker ──▶ R2 (raw payload, 30 days)
                                   │
                                   └──▶ Queue ──▶ consumer
                                                  ├─▶ ProjectStore Durable Object (one per project)
                                                  │     • recent spans (HOT_DAYS, default 14), all trace summaries
                                                  │     • exact hourly/daily token and cost rollups (kept forever)
                                                  │     • keyword search (SQLite FTS5)
                                                  ├─▶ Workers AI embeddings ─▶ Vectorize (semantic search, if EMBEDDINGS is on)
                                                  └─▶ (from the Durable Object) old traces ─▶ files in R2, kept forever
Cron (hourly) ──▶ Anthropic Usage & Cost Analytics API ──▶ D1
Dashboard (React, static assets) ──▶ /api/* on the same Worker
```

- **Exact totals.** Each span is deduplicated by span id and a content hash inside its project's Durable Object. If a span changes, its old contribution is subtracted before the new one is added, all in one SQLite transaction. Retries never double count.
- **Large uploads.** Up to 64 MB. The body is streamed to R2 and decoded as a stream, so memory use depends on the largest span, not on the upload.
- **Lost uploads.** An upload that fails every retry is recorded, reported (see **Alerts**) and shown on the dashboard with a Replay button. Its raw body stays in R2 for 30 days.
- **Pricing.** A cost the client sends with the span is used as is. Otherwise the model name is matched against:
  - the project's own prices first (**Settings → Model prices**, where you can add, edit and delete them; models seen with no price are listed there);
  - then the built-in list, which is Langfuse's model price list (MIT, see `NOTICE`) and includes tiered prices such as Claude fast mode.

  The built-in list refreshes weekly from Langfuse (`.github/workflows/refresh-model-prices.yml`, or run `node scripts/sync-model-prices.mjs`). Cost is fixed when a call is ingested, so a price change applies to new calls only. Calls stored at $0 because their model had no price yet can be priced afterwards: `POST /api/projects/<id>/reprice` with `{"models": ["<model>"]}`.
- **Attribute mapping.** Follows Langfuse's OTel ingestion: `langfuse.*` attributes, GenAI semantic conventions (`gen_ai.*`), OpenLLMetry, OpenInference, the Vercel AI SDK and Claude Code (`com.anthropic.claude_code.tracing`).

## Sending data

Create a project in the dashboard (**Projects → New project**). You get a public key and a secret key. The ingest endpoint is `https://trace.beenex.company/api/public/otel/v1/traces`, authenticated with HTTP Basic `public:secret`.

**Langfuse SDKs**: set `LANGFUSE_HOST=https://trace.beenex.company` and keep the rest.

**Claude Code** (`~/.claude/settings.json` → `env`):

```json
{
  "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
  "OTEL_TRACES_EXPORTER": "otlp",
  "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://trace.beenex.company/api/public/otel/v1/traces",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS": "Authorization=Basic <base64(public:secret)>"
}
```

**Any OpenTelemetry exporter**: use the same endpoint and header. Protobuf and JSON are both accepted, as are gzip and deflate. `/v1/traces` also works.

## Retiring a project

**Retire** (on the Projects page or in the project's Settings) puts a project out of sight; **Restore** brings it back. It only changes what is shown: traces and totals stay, its keys keep accepting traces, and upkeep, alerts, moving old traces and lost-upload recovery still cover it.

- The Projects page lists retired projects in a collapsed "Retired" section, with a note on any that received traces after being retired. The project switcher leaves them out.
- All-project API calls (`/api/overview`, `/api/top`, `/api/trace-names`, `/api/traces`, `/api/search` without `projectId`) leave them out and say how many in `retiredExcluded`; add `includeRetired=true` for everything. Calls that name a project always work.
- The MCP tools do the same: name the project or pass `include_retired: true`.

## Watching for problems (MCP for AI agents)

`https://trace.beenex.company/mcp` is an MCP server (Streamable HTTP) so AI agents can watch your apps and fix
issues while they are small. It is read-only.

- `problems`: compares the last 24 h with the 7 days before, per project, and lists what is wrong or heading
  that way, worst first:
  - errors and warnings that are new or happening more often (grouped by step name and message, with ids and numbers ignored);
  - a rising share of failing traces;
  - answers coming back empty;
  - traces that are slower (p95), cost more, or use more tokens;
  - regular traffic that stopped;
  - models with no price.

  Each problem has the numbers and a sample trace.
- `get_trace`, `get_observation`: the steps of a trace, and one step's full input and output.
- `list_traces`, `search`, `usage`, `list_projects`.
- Retired projects are left out unless named or `include_retired` is set; `problems` still reports their lost uploads.

Auth is either `Authorization: Bearer <ADMIN_PASSWORD>` (every project) or a project's own keys,
`Authorization: Basic base64(publicKey:secretKey)`. A project's keys can then read that project only, the way
Langfuse's public API works. Claude Code:

```sh
claude mcp add --transport http beetrace https://trace.beenex.company/mcp --header "Authorization: Bearer $BEETRACE_ADMIN_PASSWORD"
```

The watch loop: run `problems`, open the sample trace, find the cause in the app's code or config, ship the fix,
and check `problems` again later (a fixed problem drops out once the window no longer contains it). The logic
is in `src/watch/problems.ts` (thresholds: 1.5x the baseline, at least 5 traces on each side, at least 3 events).

## Claude organization usage

- **Claude Console (API) and Claude Enterprise orgs**: set `ANTHROPIC_ADMIN_KEY`. Use an Admin API key for Console orgs, or a `read:analytics` key for Enterprise. A cron job syncs hourly buckets by model, workspace, API key, product and actor from the Usage and Cost Analytics API.
- **Claude Team orgs** have no Admin API. Their Claude Code usage comes from Claude Code's own OTLP traces, sent to a BeeTrace project as shown above.

## Configuration

| Name | Kind | Purpose |
|---|---|---|
| `ADMIN_PASSWORD` | secret | Dashboard login. Also accepted as `Authorization: Bearer` for scripts. |
| `ANTHROPIC_ADMIN_KEY` | secret | Optional. Enables the Claude org usage sync. |
| `LANGFUSE_SALT` | secret | Optional. Accepts API keys imported from a Langfuse instance (`POST /api/projects/:id/import-langfuse-key`). |
| `HOT_DAYS` | var | Days before a trace moves from its Durable Object to R2 (default 14). |
| `MOVE_OLD_TRACES` | var | Moving old traces to R2: `all`, `off`, `copy` or project ids (see **Old traces**). |
| `VECTOR_DAYS` | var | Days search vectors are kept (default 30). |
| `EMBEDDINGS` | var | `off` stops all Workers AI embedding, so semantic search is unavailable; keyword search is unaffected. Production is `off`. |
| `EMBED_MODEL`, `EMBED_DIMS` | var | Embedding model and dimensions (`@cf/google/embeddinggemma-2`, 256). |

## Development

```sh
pnpm install
pnpm test              # unit tests (OTLP decoding, mapping, pricing)
pnpm run typecheck
pnpm dev               # wrangler dev on :8787
pnpm --filter web dev  # dashboard on Vite, proxied to :8787
```

## Deploying

The Cloudflare resources (Worker, D1 database, R2 bucket, queues and Vectorize index) still use the original `langflare` names.


Pushes to `main` run tests and deploy through GitHub Actions. This needs the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets. One-time resources (already created for the production account):

```sh
wrangler d1 create langflare && wrangler d1 migrations apply langflare --remote
wrangler r2 bucket create langflare-raw
wrangler r2 bucket create beetrace-traces   # no expiry rule
wrangler r2 bucket lifecycle add langflare-raw expire-raw raw/ --expire-days 30
wrangler queues create langflare-ingest && wrangler queues create langflare-ingest-dlq
wrangler vectorize create langflare-search --dimensions 256 --metric cosine
wrangler vectorize create-metadata-index langflare-search --property-name project --type string
wrangler vectorize create-metadata-index langflare-search --property-name type --type string
wrangler vectorize create-metadata-index langflare-search --property-name day --type number
wrangler secret put ADMIN_PASSWORD
```

## Old traces

Nothing expires. When a trace is older than `HOT_DAYS` (14), its spans, with their full input and output, move from the project's Durable Object to files in the R2 bucket `beetrace-traces`. This runs by itself, every hour, in each project store's alarm.

- **What stays in the store:** the trace's summary row (name, user, session, tags, times, tokens, cost, models, counts, a short preview) and the usage totals. Old traces stay in every list, filter and chart, and moving one never changes a total.
- **Opening an old trace** in the dashboard, the API or MCP reads it back from R2, which is a little slower. API and MCP callers must pass the trace id to read one of its spans: `/api/projects/<id>/observations/<span>?traceId=<trace>`.
- **Search** (keyword and semantic) only covers traces that are still in the store.
- **Size limit.** A Durable Object stops accepting data at 10 GB. A store that passes 7 GB moves its oldest days sooner, until it is under 6.5 GB. Charts of ranges that start inside moved days count whole hours at their edges.
- **Nothing is deleted without a checked copy.** Each file is written, read back and compared by hash before the spans are deleted, and only if the trace did not change meanwhile. A few moved traces per round are opened again and compared with what they looked like before.
- **Late or repeated spans** of a moved trace are checked against its file, so they are neither lost nor counted twice. They move to R2 with the next round.
- **Layout:** `traces/<project>/<trace>/<hash>.index.json.gz` (gzipped JSON: summary and spans) and, for large traces, `<hash>.part.jsonl.gz` files with the content and `<hash>.page.json.gz` files when a trace has over 5,000 spans. The current index is in the `file` column of the summary row. Never add an expiry rule to this bucket.

`MOVE_OLD_TRACES` in `wrangler.jsonc`: `all`, `off`, `copy` (write and compare the files, delete nothing), or a list of project ids to move while the others only copy. With `off`, stores keep growing.

## Importing history from Langfuse

`scripts/import-langfuse.py` turns Langfuse's ClickHouse tables (as Parquet) into files for the history import; its header explains the steps. Queue messages of kind `import` (`src/ingest/history.ts`) then write the traces straight to R2, and add only the summary rows and totals to the project stores. Spans BeeTrace already has are skipped, so running it again changes nothing. Costs and tokens stay as Langfuse stored them, and nothing goes to the Langfuse mirror.

A message `{"kind":"export","projectId":"prj_...","prefix":"reports/<name>/","tables":["rollups","traces","spans"]}` writes what a store counts and holds to R2, to compare it with another system.

## Alerts

Lost uploads, traces that fail to move or can't be reopened, and a store above 7.5 GB are sent to the Sentry-protocol address in `ALERT_DSN` (the `beetrace` project in BeeLogs), and always written to the Worker's log. Store sizes and moves are logged there too (`store_status`, `traces_moved`). Lost uploads also show on the dashboard and in the MCP `problems` tool.

## Running alongside Langfuse (Claude Code Org)

The Claude Team's Claude Code sends traces to the proxy in `proxy/claude-code` (its address is set in the team's managed settings on claude.ai). The proxy forwards to BeeTrace (`LANGFUSE_BASE_URL`) and mirrors every request to Langfuse (`MIRROR_BASE_URL`) in the background; Claude Code only sees BeeTrace's response, so Langfuse being down doesn't affect it.

1. Compare the two (complete hours since mirroring began, per model: calls, token types, cost):
   `BEETRACE_ADMIN_PASSWORD=... python3 scripts/compare-with-langfuse.py --since 2026-12-03T02:00:00Z`
2. Before turning Langfuse off, delete `MIRROR_BASE_URL` from `proxy/claude-code/wrangler.jsonc` and `MIRROR_BASE_URL` / `MIRROR_PUBLIC_KEYS` from `wrangler.jsonc`, then push to `main`.

## Not yet supported

- Prompt management, datasets, evals and annotation queues.
- Text search inside traces that have moved to long-term storage.
