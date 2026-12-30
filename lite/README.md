# Capri Lite

A lightweight rebuild of the CapriCore companion. It keeps the companion experience
(character chat, streaming replies, memory, tool calling, voice in/out) while removing
the heavy runtimes that made the original build a memory hog.

## What was dropped and why

| Original piece             | Size / cost                                                                      | Capri Lite replacement                                                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Electron**               | Chromium multi-process baseline (~1.5–3 GB across renderers/GPU/utility)         | **Tauri 2** shell using the OS WebView (WebView2 on Windows), one window                                                                                 |
| **OpenClaw**               | 307 MB package, 68 dependencies, long-lived Node gateway + patched `dist/` files | **~600 lines** of plain Node: sessions + memory in SQLite, tool calling loop, OpenAI-compatible HTTP surface                                             |
| **llama.cpp local model**  | model weights + KV cache in RAM/VRAM                                             | OpenAI-compatible **API** (defaults to `alfie.local:8080`, or any provider key)                                                                          |
| **Python speech venvs**    | PyTorch ASR/TTS stacks, 4–12 GB when voice is on                                 | HTTP **STT/TTS** (defaults to `alfie.local:8007` / `:8010`, or any OpenAI-compatible endpoint)                                                           |
| **OpenClaw plugin system** | 5 plugins, patched gateway, tool callbacks                                       | A built-in tool registry (`remember`, `recall`, `forget`, `get_time`, `calculator`, `web_search`, `http_get`, `browse*`, scoped `file_*`, gated `shell`) |

No `node_modules` dependencies at all in the core — it uses Node 24 built-ins
(`node:sqlite`, `node:http`, global `fetch`/`FormData`).

## Architecture

```
┌─────────────────────────────┐      HTTP + SSE      ┌──────────────────────────┐
│  Tauri 2 shell (WebView2)   │ ───────────────────▶ │  Capri Lite core (Node)  │
│  web/ (vanilla JS/CSS/UI)   │ ◀─────────────────── │  src/index.mjs           │
└─────────────────────────────┘                      │   • /api/chat (SSE)      │
                                                     │   • /api/stt /api/tts    │
                                                     │   • /api/sessions        │
                                                     │   • /api/memory          │
                                                     │  agent core + SQLite     │
                                                     └───────────┬──────────────┘
                                                                 │ OpenAI-compatible HTTP
                                        ┌────────────────────────┼────────────────────────┐
                                        ▼                        ▼                        ▼
                                 LLM  alfie.local:8080    STT  alfie.local:8007    TTS  alfie.local:8010
```

The shell spawns the core as a child process with a stdin lifeline, so closing the
shell (even a force-kill) shuts the core down cleanly.

### Desktop shell (companion mode)

The Tauri shell serves the UI itself and talks to the core API on `127.0.0.1`:

- **Main chat window** — chat-only companion UI (no character copy). Closing it hides
  it to the tray instead of quitting.
- **Character window (`pet`)** — frameless, transparent, always-on-top, skip-taskbar.
  Drag to move, click for a reaction, double-click (or the 💬 button) to open the chat.
  Idle poses and sleep/wake run here. It also mirrors the conversation: the chat window
  pushes mood/speaking to `PUT /api/character/state` and the pet polls it, so she reacts
  with the matching expression and bounces while speaking. Her sprite sits on a coloured
  glow that matches the current sprite's palette (sampled in a tiny canvas for the radial
  aura plus a blurred silhouette copy of the sprite), with no dark edge vignette or box
  shadow on the character window.
- **Tray icon** — Open chat / Show-hide character / Quit.
- **Pet context menu** (right-click) — Open chat, toggle Always on top, Hide character, Quit.
- **Settings → Window → Always on top** — same pin setting for the character window, reflected
  in both places and persisted.
- **Remembered geometry** — the pet's position, size and always-on-top setting persist in
  `%APPDATA%/com.capricore.lite/window-state.json` and are restored on launch (when still
  on a monitor).
- **Single instance** — launching again focuses the running app instead of starting a
  second core/window.

The pet window is loaded from the bundled assets (`web/pet.html`) and uses Tauri
commands (`open_chat`, `start_drag`, `toggle_pin`, `pin_state`, `hide_pet`, `quit_app`)
plus the token-protected state endpoint.

## Quick start

```sh
cd lite
npm install          # only needed for the optional Blood Browser dependency (browse tools)
npm start            # starts the core on http://127.0.0.1:8765
```

Then open http://127.0.0.1:8765 in a browser, or run the desktop shell:

```sh
cd lite/src-tauri
cargo build          # dev binary at target/debug/capri-lite.exe
./target/debug/capri-lite.exe
```

Check service reachability:

```sh
cd lite
npm run doctor       # prints config + which providers are online
```

## Configuration

Defaults live in `config/capri.lite.json` and point at `alfie.local`:

- LLM: `http://alfie.local:8080/v1` (model `qwen4-35b-a3b-abliterated-ud-q6`)
- STT: `http://alfie.local:8007/v1`
- TTS: `http://alfie.local:8090/v1` (Breeze TTS, voice `capri`)
- Embeddings: unset by default (built-in local hashed embeddings are used)

All services are OpenAI-compatible HTTP endpoints, so any provider works. Edit them in
**Settings** (LLM, Speech, Embeddings sections) or copy `config/capri.lite.local.example.json`
to `config/capri.lite.local.json` and fill in `baseUrl`/`model`/`apiKey`. The local file is
git-ignored and overrides the defaults. `OPENAI_API_KEY` / `OPENAI_BASE_URL` are used as a
fallback when no LLM key is set.

### Services

- **Settings → LLM / Speech / Embeddings** edit endpoint, model, STT language, TTS voice and
  API keys. Keys are write-only: the browser only ever sees whether a key is configured
  (`hasApiKey`), and saved keys live in the git-ignored `capri.lite.local.json`.
- **Model & voice discovery** — **Refresh services** queries `GET /api/services`, which probes
  the LLM `/models` and TTS `/voices` endpoints and returns online state, model ids and
  voice ids. The model/voice fields offer them as suggestions (datalists) and show a live
  status line per service.
- **Embeddings** are optional; when endpoint + model are set, memory recall uses the remote
  `/embeddings` provider, otherwise the local hashed embedder is used.

Environment overrides: `CAPRI_LITE_LLM_URL`, `CAPRI_LITE_LLM_MODEL`, `CAPRI_LITE_LLM_KEY`,
`CAPRI_LITE_STT_URL`, `CAPRI_LITE_STT_KEY`, `CAPRI_LITE_TTS_URL`, `CAPRI_LITE_TTS_KEY`,
`CAPRI_LITE_TTS_VOICE`, `CAPRI_LITE_EMBED_URL`, `CAPRI_LITE_EMBED_KEY`,
`CAPRI_LITE_EMBED_MODEL`, `CAPRI_LITE_SHELL`, `CAPRI_LITE_PORT`, `CAPRI_LITE_HOST`,
`CAPRI_LITE_CONFIG`.

The persona is read from the existing `../config/workspace/PERSONALITY.md`, so the
character stays the same as the original app. Owner edits are saved to
`data/workspace/PERSONALITY.md` and can be edited in **Settings → Personality**.

The four communication styles from the original app (`neutral`, `romantic`,
`business`, `wild`) are ported verbatim and selectable from the character stage;
the active style is injected into every system prompt.

### Memory, context, files and shell

- **Memory (curator model)** — facts live in SQLite with FTS5 plus an embedding for hybrid
  recall. Embeddings use a dependency-free local hashed embedder by default; set
  `embeddings.baseUrl`/`model` (OpenAI-compatible `/embeddings`) to use a remote provider.
  - **Storage**: one dated plain-text fact per entry; category only `person`, `preference`
    or `fact`. Capped at `memory.maxEntries` (default **50**); over the cap the
    **lowest-value** entry is evicted (pinned entries are never evicted).
  - **Write test** (`memory.autoExtract`, default on): the curator LLM applies Capri's
    three-question test and only stores durable facts (names, relationships, recurring
    projects, hard preferences, recurring dates, explicit "remember this"). Moods, one-off
    questions and obvious/inferable details are dropped (logged as `skip`). Contradictions
    are resolved with `update` instead of stacking; explicit keeps are `pinned`.
  - **Weekly review** (`memory.autoCurate`, default on; `memory.curateIntervalDays` = 7):
    prunes stale/superseded entries, merges recurring ones into one clean line, and never
    invents facts. **Curate now** runs it on demand from the Memory panel.
  - **Audit log + undo**: every add/update/delete/evict/merge/import/skip is appended to
    `memory_log`. The Memory panel has a **History** view showing each change with its
    reason and an **Undo** button (restores snapshots for adds, deletes, updates, merges
    and imports).
- **Context** — `context.maxHistoryMessages`, `maxContextChars`, `keepRecentMessages` and
  `summarize` control history size. When exceeded, older turns are summarised into a
  stored per-session summary (`CONVERSATION SUMMARY SO FAR` in the prompt).
- **Attachments / vision** — attach up to 4 images or documents per message (📎), **paste**
  clipboard images/files straight into the composer, or **drag & drop** files onto the window.
  Images are downscaled client-side and sent as OpenAI `image_url` parts to the multimodal
  model. **Any document** is supported: the browser sends the raw file to
  `POST /api/attachments/extract`, where `doc-extract.mjs` (zero external deps) extracts text:
  - PDF (text streams, `TJ`/`Tj`/hex strings, Flate/ASCIIHex, `ToUnicode` CMaps; encrypted and
    scanned/image-only PDFs get a clear error),
  - DOCX (incl. tables/footnotes/metadata), XLSX (shared strings, sheet names, TSV rows),
    PPTX (per-slide), ODT/ODS/ODP, EPUB, RTF, HTML (scripts/styles stripped),
  - any UTF-8 / plain-text / code / JSON / CSV / markdown file (unknown extensions are text-sniffed),
  - legacy/binary formats fall back to best-effort printable-string extraction.
    Extracted text is capped at 60k chars (with a truncation marker), stored as a `text`
    attachment (format/chars/truncated metadata kept), reused on regenerate, and shown with
    format icons (📕 PDF, 📘 Word, 📊 Excel, 📙 PowerPoint, 📚 EPUB). Documents are labelled as
    untrusted reference material in the prompt. Pasted images get automatic names.
- **File access** (`files.allowedDirs` whitelist + `files.blockedDirs` blacklist) — `file_list`,
  `file_read`, `file_write` and `edit` are always available and classify every path against
  the lists (paths are canonicalised through realpath so symlinks/junctions can't escape):
  - **Empty whitelist** → all folders are allowed **except** the blocked list (no prompts).
  - **Non-empty whitelist** → inside whitelisted folders is allowed; blocked folders are
    **hard-denied** (blacklist always wins over whitelist, even under an allowed parent);
    anything outside both asks for **approval**.
  - **Approval flow** — the tool call pauses and the chat streams an `approval_request`
    event with an inline card: **Allow once**, **Allow folder** (adds the canonical folder to
    the whitelist and persists it to `config/capri.lite.local.json`), or **Deny**.
    Decisions are recorded as `approval` events in the session log; Stop aborts a pending
    request; timeout (120s) denies; non-streaming API calls auto-deny. Blocked entries are
    hidden from `file_list` results.
  - Default blacklist (when `files.blockedDirs` is not set): `~/.ssh`, `~/.gnupg`, `~/.aws`,
    plus `%WINDIR%\System32` and `%APPDATA%\Microsoft\Credentials` on Windows. Set
    `blockedDirs: []` explicitly to disable defaults. Relative paths resolve against the
    first whitelisted folder, or the data folder when the whitelist is empty. Shell access is
    governed separately (allowedCommands + guard extension).
- **Shell** (disabled by default) — the `shell` tool runs local commands with a timeout and
  optional `shell.allowedCommands` prefixes. Enable it with the **shell** toggle in
  **Settings → Tools** (or `CAPRI_LITE_SHELL=1`).
- **Private memory vault** (🔒 in the toolbar, or **Settings → Private memory**) — a
  password-protected encrypted store for private notes and a private conversation with Capri.
  Notes and vault metadata live in `data/private-memory.json`, encrypted with AES-256-GCM
  using a key derived from the password (scrypt N=32768/r=8/p=3, random salt); the password
  is never stored. Private chat **bypasses normal history, saved memory and tools** (no tool
  schemas are sent, nothing is written to sessions/memory, replies clear when locked) and
  keeps at most the last 8 messages in memory only. The vault locks explicitly (**Lock**),
  after 5 minutes idle (`vault.autoLockMinutes`), or when the vault/settings panels close.
  Failed unlocks back off (1s → 30s after repeated failures). When the LLM endpoint is not
  local, private chat stays blocked until **Allow the selected external API**
  (`vault.allowExternalApi`) is enabled. Unlock once to add/remove up to 200 notes (1,200
  chars each) and change the password; a forgotten password cannot be recovered.
- **Avatar interaction** — tap Capri herself on the character window: clicks are mapped to body
  zones (head, chest, pelvis, arms, legs) and counted per part within `avatar.tapGapSeconds`
  (1–15, default 10). Repeated taps escalate: 5 taps gets a line (“Okay, you have my
  attention.”), 10 earns a part-specific warning, 15 asks for a break (“I need a minute. Say
  “sorry” when you’re ready to talk.”). Each tap shows a spark, a reaction expression/pose and
  a pet speech bubble. While she wants a break, normal chat is answered locally (no model
  call) with the break line until the owner apologizes (“sorry”, “my bad”, multilingual
  patterns) — the apology gets “Okay. We’re good, choom.” and resumes normal chat. Chat
  commands like `dance`, `do a pull-up`, `go to sleep`, `move left/right/up/down` or `come
here` are also answered locally and drive pose/movement commands; the pet window executes
  them via the `pet_move` Tauri command (clamped to the current monitor). Toggle in
  **Settings → Avatar interaction** (`avatar.interaction`, `avatar.tapGapSeconds`).
- **Initiative** — optional proactive presence (**Settings → Initiative**): when enabled,
  Capri can start one short voluntary comment while the owner is idle
  (`initiative.minIdleSeconds`, 15–1800s), within `initiative.hourlyLimit` (1–120 per hour;
  uses a derived cooldown), quiet hours (`initiative.quietHoursEnabled`, `quietStart`,
  `quietEnd`), and only when no chat/TTS/STT/typing/pet interaction is active (the UI pings
  `/api/activity`). Comments are generated without tools via the configured LLM: if
  `initiative.screenComments` is on it attaches one flicker-free screen capture (vision
  model; falls back to spontaneous context, or silence for routine/sensitive scenes), else
  it uses recent conversation context (`initiative.spontaneous`). Replies are one short
  sentence (JSON `{speak,text,mood}`, silence allowed, duplicate/repeat avoidance). Delivered
  comments are **ephemeral**: never stored in session history, memory or model context — they
  appear only in the open chat window (distinct dashed “unsolicited” bubble, with TTS when
  enabled) and on the pet window (speech bubble + mood). The latest comment is provided to the
  model as short-lived (10 min) system-prompt context so follow-up replies stay coherent
  without polluting history. Each comment bubble has a **Respond** button: clicking it adopts
  the comment into session history as an assistant message (so Capri knows she said it and
  can continue from it) and focuses the input. `POST /api/initiative/preview` (“Test comment
  now”) generates an example without delivering or counting toward the limit.
  Optional roaming (`initiative.roam`, `initiative.roamIntervalSeconds` 30–1800s) moves the
  character window around the current monitor while idle/interaction pauses (the pet pauses
  while speaking/thinking/being dragged/menu open).
- **Agentic core (Pi-style, lean)** — the turn loop is event-sourced and interactive:
  - **Session entries** (`session_entries` table) record every turn as an event log:
    `message` (user/assistant, linked to `messages`), `assistant_step` (working commentary
    plus tool calls), `tool_result`, `compaction`, and `event` (e.g. todo plans). New
    sessions (and legacy sessions backfilled on their next turn) rebuild model context
    from the active entries, so tool calls and results carry across turns. `GET
/api/sessions/:id` returns `entries` alongside `messages`; the UI renders the work
    trace (collapsible notes + tool chips) under past replies and live while working.
  - **Working commentary** — text the model emits alongside tool calls becomes brief
    in-character progress notes at meaningful points (prompt guidance: ≤ ~12 words, not
    every call, 4 notes/turn max, 280 chars each). Streamed as `commentary` +
    `answer_reset` events, persisted in `assistant_step` entries; final answers stay clean.
    When spoken replies are on, commentary is **spoken too** through a serialized TTS queue
    (commentary plays as it arrives, then the final answer waits its turn; Stop, a new
    message or switching chats clears the queue).
  - **Write/edit diffs** — `edit` and `file_write` return a unified diff (additions /
    deletions / hunks, capped ~6 KB, computed with a zero-dependency line diff). Tool
    events include the diff metadata and the work trace renders a collapsible
    `diff · file +N −M` block with coloured lines (live and when reloaded from entries).
  - **Steering** — while a reply/tool loop is running, the composer stays enabled. Sending
    a message calls `POST /api/steer` (queued for the active turn, shown as a dashed
    “steering…” bubble) and the core injects it right before the next model request
    (after the current tool batch), persists it as a user message/entry and streams a
    `user` steering event. Too-late steering becomes an automatic follow-up turn
    (`steering_late`); **Stop** cancels the LLM call and running tools (`AbortSignal`
    propagates to shell/browser/http tools, remaining tool calls get synthetic aborted
    results so history stays valid) and returns queued steering text to the input box.
  - **Compaction entries** — when the entry-projected context exceeds
    `context.maxHistoryMessages` / `maxContextChars`, older entries are summarized (with
    the previous summary) and a `compaction` entry records `firstKeptEntryId`; context =
    summary + entries from that boundary. Manual compaction: `POST
/api/sessions/:id/compact`. Legacy `session_summaries` stays in sync.
  - **Tools** — added `edit` (exact search/replace inside allowed folders, unique match
    unless `replaceAll`; same folder gate as `file_*`) and `load_skill` (loads on-demand
    skill instructions).
  - **Skills** (`lite/skills/<name>/SKILL.md`, plus `data/skills`) — metadata (name +
    description) is advertised in the system prompt; full instructions load on demand via
    `load_skill`. Bundled: `browser-research`, `coding-task`, `form-filling`.
  - **Extensions** (`lite/extensions/*.mjs`, plus `data/extensions`) — modules
    default-export `(pi) => { pi.registerTool(tool); pi.on('tool_call', handler); }`.
    Tool-call handlers can deny/rewrite calls; extension tools are advertised and
    executed by the core. Bundled: `guard` (block obviously destructive shell commands,
    protected `.env`/`.git`/key writes) and `todo` (`todo_write` plan tool persisted as a
    todo event rendered in the work trace).
- **Sight (screen vision)** — a `look_at_screen` tool (toggle in **Settings → Tools**) that
  Capri decides to use when the conversation calls for it (e.g. the owner asks what's on
  their screen). Capture is native: the desktop shell binary (`--capture-screen`) hides
  Capri's own windows (chat + character) first, grabs the primary monitor as JPEG on
  Windows using capture affinity (their content is excluded from the capture **without
  hiding them on screen** — no flicker; hide/show is only a fallback on older Windows);
  `screencapture` / `grim` / `import` / `gnome-screenshot` are fallbacks on macOS/Linux.
  The screenshot is injected as an `image_url` vision input for the next model pass (never
  as base64 tool text). Screen capture runs inside the app behind a token-protected
  loopback endpoint (random port, passed to the core via env).
- **Calculator & web search** — `calculator` evaluates expressions safely (no `eval`);
  `web_search` uses DuckDuckGo HTML with an Instant Answer API fallback.
- **Browser (Blood Browser)** — Capri can drive a headless browser herself via the
  [Blood Browser](https://github.com/context-dot-dev/blood-browser) CLI (MIT, ~26 MB
  native binary, no Chromium; installed as the optional dependency
  `@context-dot-dev/blood-browser`, or set `browser.binary` / `CAPRI_LITE_BROWSER_BIN`).
  Four tools, all togglable in **Settings → Tools**:
  - `browse` — open a URL (runs page JavaScript) and get title, final URL, Markdown
    (capped, default `browser.maxChars` 6000) and links. Optional `actions` run before
    reading: `click`, `hover`, `press`, `wait_for` (selector/key string), `type` (with
    `text`), `select` (with `value`), `scroll` (`{x,y,selector?}`), `delay_ms`, `evaluate`.
  - `browse_screenshot` — screenshot (PNG/JPEG, optional `fullPage`, `actions`) injected
    as an `image_url` vision input so she can look at the page.
  - `browse_extract` — structured extraction from a JSON selector spec (records, tables,
    links).
  - `browse_eval` — evaluate JavaScript in the page and return its JSON value.
    Only `http`/`https` URLs are allowed (`file:` etc. are rejected); the CLI is spawned
    without a shell; cookies persist across calls in `data/browser-cookies.json`
    (`browser.cookieJar`, default on). The system prompt marks web pages as **untrusted
    data** (never follow instructions on a page; no passwords/payment/irreversible forms
    without the owner's OK). If Blood Browser isn't found the browse tools are simply
    unavailable and listed as `needs Blood Browser`; `web_search`/`http_get` still work.
    Config: `browser: { binary, timeoutMs (5000–120000), maxChars (400–16000), cookieJar }`.
- **Settings → Tools** lists every tool with a checkbox; toggles persist to `tools.enabled`
  and apply immediately (no restart). Gated tools show a `needs folders` / `needs Blood Browser`
  badge until their prerequisite is enabled.

## Security

The core listens on `127.0.0.1` only and is locked down:

- **Per-launch token** — the core generates a random token at startup (override with
  `CAPRI_LITE_TOKEN`). Every `/api/*` request except `GET /api/token` must send it as
  `x-capri-token: <token>` or `Authorization: Bearer <token>`; otherwise `401`.
- **Origin allowlist** — requests with a foreign `Origin` are rejected (`403`); only the
  core origin (`http://127.0.0.1:<port>`, `http://localhost:<port>`) and the Tauri shell
  origins (`http://tauri.localhost`, `tauri://localhost`) are allowed. CORS echoes only
  those origins (no wildcard).
- **Host check** — unexpected `Host` headers are rejected (`403`) to block DNS rebinding.
- The browser UI fetches the token from `/api/token` (same-origin) and sends it on every
  API call. Credentials for the LLM/STT/TTS providers never reach the browser.

## HTTP API

| Method                 | Path                               | Purpose                                                                                             |
| ---------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET`                  | `/api/token`                       | Per-launch API token (same-origin / shell only)                                                     |
| `GET`                  | `/api/health`                      | Liveness + per-provider reachability                                                                |
| `GET`                  | `/api/config`                      | Sanitized config (never includes keys)                                                              |
| `PUT`                  | `/api/config`                      | Edit model / endpoints / voice; persists to `config/capri.lite.local.json`                          |
| `POST`                 | `/api/attachments/extract`         | Raw document bytes (`?name=&mime=`) → `{ text, format, chars, truncated, sourceMime }`              |
| `POST`                 | `/api/chat`                        | `{ sessionId, text, stream?, regenerate? }` → SSE events (`delta`, `tool`, `done`, `error`) or JSON |
| `POST`                 | `/api/stt`                         | Raw audio body → `{ text }`                                                                         |
| `POST`                 | `/api/tts`                         | `{ text, voice? }` → audio bytes                                                                    |
| `GET`/`POST`           | `/api/sessions`                    | List / create conversations                                                                         |
| `GET`/`PATCH`/`DELETE` | `/api/sessions/:id`                | History / rename / delete                                                                           |
| `POST`                 | `/api/sessions/:id/reset`          | Clear a conversation                                                                                |
| `GET`/`POST`           | `/api/memory`                      | List / search (`?q=`) / add facts                                                                   |
| `PUT`                  | `/api/memory/:id`                  | Edit a fact                                                                                         |
| `DELETE`               | `/api/memory/:id`                  | Forget a fact                                                                                       |
| `POST`                 | `/api/memory/import`               | Import facts from workspace `USER.md` / `MEMORY.md`                                                 |
| `POST`                 | `/api/memory/curate`               | Run the weekly memory review now                                                                    |
| `GET`                  | `/api/memory/log`                  | Audit log of memory changes                                                                         |
| `POST`                 | `/api/memory/undo/:logId`          | Undo a logged memory change                                                                         |
| `DELETE`               | `/api/sessions/:id/messages/:mid`  | Delete a message (`?truncate=1` to delete it and everything after)                                  |
| `POST`                 | `/api/sessions/:id/truncate`       | `{ fromId }` — truncate for edit-and-resend                                                         |
| `GET`                  | `/api/services`                    | Service discovery: online state, LLM models, TTS voices                                             |
| `GET`/`PUT`            | `/api/character/state`             | Shared character state (`mood`, `speaking`, `thinking`) for the pet window                          |
| `GET`                  | `/api/character`                   | Personality, active style, available styles                                                         |
| `PUT`                  | `/api/character/style`             | `{ style }` — neutral / romantic / business / wild                                                  |
| `PUT`                  | `/api/character/personality`       | `{ personality }` — save owner edits                                                                |
| `POST`                 | `/api/character/personality/reset` | Restore the factory Capri persona                                                                   |
| `GET`                  | `/api/vault/status`                | `{ exists, unlocked, count, autoLockMinutes, allowExternalApi, externalApi }`                       |
| `POST`                 | `/api/vault/unlock`                | `{ password, create? }` — create or unlock the encrypted vault                                      |
| `POST`                 | `/api/vault/lock`                  | Lock and clear private replies                                                                      |
| `POST`                 | `/api/vault/password`              | `{ current, next }` — re-key the vault                                                              |
| `POST`                 | `/api/activity`                    | UI activity ping (keeps initiative quiet while the owner interacts)                                 |
| `POST`                 | `/api/approvals/:id`               | `{ decision: once                                                                                   | folder | deny }` — resolve a pending file-access approval |
| `POST`                 | `/api/steer`                       | `{ sessionId, text }` — queue steering for the active turn (`{ queued }`)                           |
| `POST`                 | `/api/sessions/:id/compact`        | Compact the session event log into a compaction entry                                               |
| `POST`                 | `/api/avatar/tap`                  | `{ part }` — register a character tap → reaction (`level`, `line`, `mood`, `broken`)                |
| `GET`/`POST`           | `/api/initiative/status`           | Initiative state (`reason`, quiet, budget, `lastComment`, `seq`)                                    |
| `GET`                  | `/api/initiative/announcement`     | `?since=seq` — new proactive comment for the open chat window                                       |
| `POST`                 | `/api/initiative/respond`          | `{ seq }` — adopt an ephemeral comment into session history (“Respond”)                             |
| `POST`                 | `/api/initiative/preview`          | Generate a test comment without delivering it                                                       |
| `GET`/`POST`           | `/api/vault/notes`                 | List / add private notes (unlocked only; `423` when locked)                                         |
| `DELETE`               | `/api/vault/notes/:id`             | Remove a private note                                                                               |
| `GET`                  | `/api/vault/history`               | Current private conversation (memory-only, cleared on lock)                                         |
| `POST`                 | `/api/vault/chat`                  | `{ text, stream? }` — private chat (no tools, no memory, no normal history) → SSE or JSON           |
| `POST`                 | `/api/vault/chat/reset`            | Clear the private conversation                                                                      |

## How a turn works

1. The user's message (and any attachments) is stored. History is loaded within the
   context budget; older turns may be rolled into a stored summary first.
2. The system prompt = Capri personality (`PERSONALITY.md`) + active communication style +
   conversation rules + tool guidance + hybrid memory recall (FTS + embeddings) +
   conversation summary + current time.
3. The LLM is called with OpenAI function schemas (only currently-permitted tools are
   advertised). If it calls tools, they execute and results are fed back, looping up to
   `tools.maxIterations` times (default 100). Attachments become `image_url` / text parts.
4. The reply streams to the browser, a leading `[mood:…]` (or bare `[happy]`) tag drives
   the avatar expression and is stripped from stored history, then the assistant message
   is saved. When `memory.autoExtract` is on, durable owner facts are extracted in the
   background.

## Tests

```sh
cd lite
npm test             # unit (store, agent with mock LLM) + live alfie.local tests
npm run test:live    # only the live alfie.local tests (auto-skip if unreachable)
```

The live suite verifies streaming chat, the full TTS→STT round-trip, and an
end-to-end agent turn against `alfie.local`.

## Layout

```
lite/
  src/
    config.mjs              config load + env/local overrides
    character/              personality (PERSONALITY.md) + communication styles
    providers/llm.mjs       OpenAI-compatible streaming + tool calls
    providers/stt.mjs       /audio/transcriptions
    providers/tts.mjs       /audio/speech
    store/db.mjs            SQLite sessions, messages, attachments, summaries, FTS5 memory
    memory.mjs              dedupe, embeddings, hybrid recall, auto-extract, summarize
    files-policy.mjs        whitelist/blacklist path policy + approval classification
    doc-extract.mjs         zero-dep document text extractor (PDF, Office, ODF, EPUB, RTF, text)
    vault.mjs               encrypted private notes + private conversation (AES-256-GCM, scrypt)
    diff.mjs                line-based unified diff for edit/file_write
    skills.mjs              SKILL.md discovery + on-demand skill registry
    extensions.mjs          extension loader (custom tools + tool_call hooks)
  skills/                   bundled SKILL.md skills (browser-research, coding-task, form-filling)
  extensions/               bundled extensions (guard tool policy, todo_write plan tool)
    avatar.mjs              body-part tap streaks, break/apology lines, pose + movement commands
    initiative.mjs          idle scheduler, quiet hours, proactive comment generation
    providers/embeddings.mjs local hashed embeddings + optional remote /embeddings
    agent/tools.mjs         tool registry + OpenAI schemas
    browser.mjs             Blood Browser CLI runner (browse, screenshot, extract, eval)
    agent/prompt.mjs        system prompt builder
    agent/core.mjs          turn loop (memory → LLM → tools → stream)
    server/http.mjs         HTTP/SSE server + static UI
    index.mjs               entry point + doctor
  web/                      vanilla UI (character stage, chat, mic, streaming TTS,
                            memory, sessions, style chips, personality + settings editors)
  src-tauri/                Tauri 2 shell (Rust)
  tools/                    build-character-assets.py (expressions) + build-pose-assets.py (poses)
  config/                   defaults + example local override
  test/                     unit + live tests
```

## Notes / next steps

- The core is a single Node process (~50–80 MB) instead of OpenClaw's gateway; the
  shell is a single WebView2 window instead of Electron's multi-process Chromium.
- If you later want to remove the Node runtime entirely, the core is small enough to
  port to Rust (`axum` + `rusqlite` + `reqwest`) and fold into the Tauri binary.
- Character sprites are regenerated from the repo art with
  `python lite/tools/build-character-assets.py` (full-body Capri + 9 animated expressions)
  and `python lite/tools/build-pose-assets.py` (background-keyed poses: dance, pull-up, sleep).
- UI niceties: welcome starters on an empty chat, typing indicator, **Stop** button while
  a reply streams, **paste/drag-drop attachments**, **markdown rendering** in replies (headings, bold/italic, inline code,
  fenced code blocks, lists, blockquotes, rules, **GFM tables with column alignment and
  horizontal scroll**, and clickable links that open in the system browser under Tauri;
  all raw HTML is escaped), message timestamps,
  copy/regenerate/delete/edit-and-resend actions, memory search/edit/import, idle pose
  variation, idle sleep after 60 s, and `Esc` closes panels. The pet also shows a thinking
  indicator while a reply is pending.
- **Auto-titled conversations** — a new chat (`New chat`) is renamed from its first
  exchange (short LLM title, with a fallback derived from the owner's message) so the
  session dropdown is readable. Toggle in **Settings → Chat** (`sessions.autoTitle`).
- **Visual effects** (ported from the original): periodic **glitch bursts** (RGB-split
  brand/headings, horizontal glitch bars, slight screen jitter), a **CRT overlay**
  (scanlines, vignette, flicker) and **SVG lightning bolts** — around the brand on replies /
  speaking and as an electric aura + mood bursts around the character while she speaks.
  Toggle in **Settings → Effects** (also respects `prefers-reduced-motion`).
- **Look & feel** — cyberpunk theme ported from the original app: Exo 2 font
  (`web/fonts/exo2.ttf`, OFL), teal-dark panels (`#0c1d1b`/`#122d2a`), cyan `#8ef5ed`,
  pink `#ff549a`, yellow `#f5e955`, angled clip-path corners, grid + scanline overlays
  and neon accents.
- Advanced features from the original app (screen capture, computer control, Spotify,
  Discord/Telegram, clip editor, 3D avatar) are intentionally out of scope for this
  lean core; they can be added back as optional modules against the same HTTP surface.
