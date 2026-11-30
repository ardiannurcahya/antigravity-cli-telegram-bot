# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.0] - 2026-11-30

### Added
- **Orchestrator Planner & Executor Configuration (`/orchestrator`) (#69)**:
  - Interactive 4-axis configuration panel (planner family, planner effort, executor family, and executor effort) reachable from the collapsed `🎭 Orchestrator` entry in `/models`, the `menu:orchestrator` callback, or the new `/orchestrator` command.
  - Role-filtered Planner (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Argon`, `Claude Opus`) and Executor (`Gemini 4 Hydrogen`, `Claude Sonnet`) families derived dynamically from `agy models` while honoring `AGY_ALLOWED_MODELS`.
  - Per-session overrides passed to AGY CLI through `--settings '{"orchestrator":{"planner":"<Label>","executor":"<Label>"}}'` without mutating the global `~/.gemini/antigravity-cli/settings.json`.
  - `/orchestrator planner <model>`, `/orchestrator executor <model>`, and `/orchestrator reset` subcommands, plus `AGY_ORCHESTRATOR_PLANNER` and `AGY_ORCHESTRATOR_EXECUTOR` environment defaults persisted via `/setdefault`.
  - Session-level pairing overrides are cleared on `/new`, while environment defaults remain intact.
- **Session Lifecycle Commands (#65, #66)**:
  - `/btw QUESTION`: Ask a side question in one-shot mode without altering the active conversation history.
  - `/fork [TITLE]` (alias `/branch`): Clone the active conversation into a new parallel branch.
  - `/rewind [TURNS]` (alias `/undo`): Roll the active conversation history back by `N` turns.
  - Busy guards reject `/fork` and `/rewind` while a prompt or custom turn is active or queued, with defensive SQLite schema validation and orphaned-file cleanup.
- **Dynamic Forum Topic Short Names (#64)**: Opt-in `/autotopic` renaming with compact 1-emoji labels after Turn 1, configurable through `TELEGRAM_AUTO_TOPIC_RENAME`, `TELEGRAM_AUTO_TOPIC_MODEL`, `TELEGRAM_TOPIC_RESET_PREFIX`, and `TELEGRAM_ENABLE_TOPICS`.
- **Quoted & Replied Message Context (#62)**: Prompts now include the content of quoted or replied-to messages, with command and quick-button precedence preserved.
- **Media Group Album Batching (#60)**: Media group albums are batched and debounced into a unified turn, accumulating every caption without attachment shadowing across media types.
- **Gemini 4 & Claude 5.5 Model Families (#67, #68)**: Added Gemini 4 Neon/Hydrogen/Argon families, Orchestrator models, and Claude 5.5 defaults, with runtime enforcement of `AGY_ALLOWED_MODELS` and custom models shown in the keyboard.

### Changed
- **Centralized `--effort` Handling (#69)**: Extracted `modelSupportsEffortFlag` so `--effort` is omitted for effort-suffixed models (`-low`, `-medium`, `-high`, `-xhigh`, `-max`), parenthesized effort labels, Claude models, and all Orchestrator models across the runner, topic namer, and STT service.
- **Defensive `--effort` Retry (#69)**: `runAgy` now retries once without `--effort` when AGY reports an effort conflict or unsupported flag, covering defaults set directly in `settings.json`.
- **PTY Report Parsing Refactor (#61)**: `/usage`, `/credits`, and `/context` parsing moved into a pure, fixture-tested domain layer with resilient quota/credits/context extraction.

### Fixed
- **systemd Service Restart (#69)**: `/update` and `/restart` now prioritize system-level `systemctl restart agy-telegram.service` when running as root, falling back to `--user` (and vice versa for non-root) with anti-rebound guarding.
- **Quota Report Parsing (#63, #70, #71)**: Section headers are matched at line start only, the Gemini 4 Argon section is supported, epoch `reset_time` values are handled, aborts are tolerated, and the PTY viewport is enlarged.

## [0.8.0] - 2026-10-03

### Added
- **Ecosystem & CLI Parity (`/skills` and `/mcp`) (RFC #46 Phase 2)**:
  - **`/skills [NAME]`**: Direct inspection of available AGY skills categorized cleanly by scope (📁 Project, 🌐 Global, 📦 Built-in) with support for skill name filtering, HTML badges, and path locations (#56).
  - **`/mcp` Inspector**: Tabular MCP server parser displaying real-time status indicators (🟢 enabled / 🔴 disabled), connection types (`stdio`, `sse`), and automatic credential sanitization for sensitive tokens/keys (#56).
  - **Security Safeguards for MCP Mutations**: Intercepts mutating actions (`add`, `remove`, `enable`, `disable`) in `isDangerousCustomCommand`, requiring explicit `/agy-confirm` confirmation (#56).
  - **CLI & Tools Menu Alignment**: Integrated symmetrical buttons `[AGY Agents | ⚡ Skills]` and `[🧩 Plugins | 🛠️ MCP]` with dedicated inline help and seamless in-place menu navigation (#56).
- **In-Place Inline Telemetry Updates**:
  - Delivers final assistant responses immediately when `TELEMETRY_POST_PROMPT=inline`, polling active context metrics in the background and updating the sent message in-place via Telegram's `editMessageText` (#55).
  - Preserves persistent `ReplyKeyboardMarkup` bottom menu buttons across inline telemetry turns without UI disruptions (#55).

### Fixed
- **Multi-Turn Media & Image Detection**:
  - Scans `result.intermediateText` in addition to `result.text` across prompt jobs and autonomous subagent background loops (`SubagentPoller`), ensuring images and media generated by intermediate tool calls are reliably detected and dispatched to Telegram (#54).

## [0.7.0] - 2026-09-29

### Added
- **Autonomous Subagent Background Poller (`SubagentPoller`)**:
  - Automatically tracks background subagent tasks spawned by the Antigravity CLI via message inbox detection in `brain/<conversationId>/.system_generated/messages` (#52).
  - Multi-turn polling with progressive backoff intervals (`10s`..`30s`) and seamless final response synthesis once delegated tasks finish.
  - **Hardened Cancel Lifecycle**: `/cancel`, `/stop`, and `/kill` interrupt active CLI/PTY executions as well as running background subagent pollers.
- **Phase 1 Prompt Directives & CLI Parity**:
  - Direct execution support for prompt directives: `/plan`, `/boost`, `/goal`, and `/grill-me` without command rejection or false unknown command alerts (#48).
  - **Adaptive `/diff` Command**: Real-time git status and formatted code diff inspector for the active workspace.
  - **Active Session Renaming (`/title`, `/rename`)**: Instant session title updates synchronized across in-memory state and the SQLite conversation database.
- **Post-Prompt Expandable Telemetry**:
  - Compact collapsible telemetry block (`<blockquote expandable>`) appended to final responses (#47, #50).
  - Reports turn latency, session duration, token breakdown (input, output, thinking, cache hit rate), context saturation percentage, and tool execution counts.
  - Configurable display modes via `TELEMETRY_POST_PROMPT=message|inline|progress|off`.

### Fixed
- **Clean Final Output**: Removed residual workspace banner leaks from completed response messages (#51).
- **Internationalization**: Purged residual non-English terms across subagent modules (#52).

## [0.6.0] - 2026-09-16


### Added
- **Orchestrator-Level Context Compaction (`/compact`)**:
  - Full 3-phase compaction pipeline: Handover Snapshot Synthesis -> Clean Session Reset -> Seamless Re-hydration without losing active workspace or user preferences (#40, #42).
  - **Atomic Session Protection**: Active session remains intact with rollback guards if snapshot generation or re-hydration is cancelled, times out, or fails.
  - **Single Source of Telemetry Truth**: Strict anti-hallucination prompt constraints preventing the model from guessing token counts; telemetry is derived purely from programmatic CLI metrics.
  - **Clean In-Place Progress Banner**: In-place progress message update eliminates chat clutter while keeping the active goal and token reduction transparent.
- **Dynamic Context Telemetry & Inline Action Buttons**:
  - Live token consumption displayed directly on the `dev` and `cli` menu buttons (e.g. `45k (5%)` or `12k`) using formatted metric labels (`formatTokenCount`).
  - Added interactive `Compact Context` and `Refresh` action buttons directly beneath `/context` breakdown reports.
  - Auto-refreshes active context telemetry on menu screen opens and callback navigations (#43).
- **3-Profile `/menu` Revamp & Ergonomics**:
  - Introduced 3 switchable menu profiles: `Mixed` (balanced default), `Daily` (minimalist 3-row layout for fast chat and voice), and `Dev` (developer-centric with workspace, context telemetry, and modes) (#39, #41).
  - **In-Menu Profile Switcher (`Profile: ...`)**: Instant toggling between profiles directly on the inline keyboard.
  - **1-Tap Quick Menu Button**: Replaced `Model` with `Menu` on the persistent reply keyboard beside the chat input for instant mobile access.
  - **Configurable Default Profile**: Added `MENU_PROFILE=mixed|daily|dev` environment setting with tolerant aliases.
  - **Chat De-noising**: Eliminated redundant confirmation chatter ("Controls ready." / "Controls updated.") when adjusting controls or opening menus.
  - **Promoted Session Resume**: Replaced standalone quota button with direct resume launcher on the primary menu and streamlined session pickers (#44).
- **Enhanced Media Detection & Storage Isolation**:
  - Detects explicit `MEDIA:` tags and saved-to path labels in model responses for automatic outbound delivery (#44).
  - Permits local media deliveries from dedicated state directories (`/var/lib/agy-telegram`, `brain/`).
- **Performance & Voice Enhancements**:
  - **Non-blocking Whisper Warmup**: Preloads local Whisper CLI and Python dependencies asynchronously at startup to eliminate latency on first voice note.
  - **Immediate Typing Feedback**: Sends native Telegram `typing` action immediately upon receiving user prompts and renews it after progress message updates.
  - **Single-Line Compact Progress**: Progress banner shows a streamlined single-line summary (`AGY is working... (Xs · Model · step)`) in `verbose: compact` mode.
  - **Workspace Propagation**: Automatically passes active workspace into `--add-dir` for all AGY CLI executions.

### Fixed
- **Large Response Delivery**: Responses are formatted directly in chat as cleanly chunked Telegram HTML instead of forcing download of raw `.md` attachments.
- **Documentation Cleanup**: Removed residual Option A references from README (#38).

## [0.5.0] - 2026-09-07

### Added
- **Voice I/O Capabilities (Speech-to-Text & Text-to-Speech)**: Complete native voice interaction with pluggable adapters, strictly opt-in by default (`STT_PROVIDER=none`, `TTS_MODE=off`):
  - **Speech-to-Text (STT)**: Transcribes inbound Telegram voice notes into prompt text using `gemini` (cloud audio buffer), `whisper-local` (offline local whisper CLI), or `agy` (multimodal CLI transcription). Includes interactive `/stt` settings keyboard and language selection.
  - **Text-to-Speech (TTS)**: Synthesizes responses into native Telegram voice notes using `edge-tts` with natural code indicator replacement. Includes `/tts` configuration and flexible response modes (`auto`, `voice-and-text`, `voice-only`).
- **Per-Session Workspace Scoping (`/workspace`)**:
  - Dynamically switch working directories per session with `/workspace <name|path>` or `/workspace clear`.
  - **Forum Topics Binding**: Dedicated project topics persistently bind to their target repository across `/new` resets.
  - **1:1 DM Ephemeral Reset (Option A)**: Private chats automatically revert to default `AGY_WORKSPACE` on `/new` to preserve friction-free daily assistant workflows.
  - **Interactive Project Picker**: Paginated inline keyboard listing available project directories.
  - **Security Boundary**: Strict `isWithin` path containment against authorized root directories to prevent directory traversal.
- **Expandable Delegation Blockquotes**:
  - Automatically isolates intermediate subagent execution turns into native Telegram `<blockquote expandable>` above the final response in `verbose: detailed` mode, while cleanly omitting them in `compact` mode.

### Fixed
- **Nested Code Fence Rendering**: Correctly parses nested code blocks (e.g. internal code fences within Markdown documentation blocks) using CommonMark fence length and nesting depth tracking.
- **Brace Stripping in LaTeX Math**: Preserved object and TypeScript type curly braces (`{}`) in regular text by targeting only actual LaTeX command argument blocks.
- **Word-Boundary Chunk Splitting**: Slices long messages on whitespace boundaries instead of cutting words in half when line breaks are absent.

## [0.4.0] - 2026-09-03

### Added
- **Telegram Forum Topics (Supergroup Threads)**: Full isolation and routing for Telegram forum topics using composite session keys (`chat_id:message_thread_id`). Outbound messages, photos, documents, and chat actions route directly to the active topic thread.
- **Multimodal Payload Ingestion**: Comprehensive handling and metadata extraction for:
  - **Voice Notes & Audio**: Downloaded with duration, artist, and track title metadata injected into the prompt context.
  - **Video & Video Notes**: Ingested with resolution and duration parameters.
  - **Locations & Venues**: Synthesizes geographic coordinates, venue names, and street addresses directly into AGY prompts.
  - **vCard Contacts**: Parses contact name and phone number, saving `.vcf` attachment references.
- **Concurrent Multi-Chat Job Queue (`maxConcurrent: 4`)**: The job queue now processes up to 4 distinct chats/topics concurrently while strictly maintaining FIFO sequential ordering per individual chat.
- **Gemini 3.8 Flash Models**: Added `gemini-3.8-flash-high`, `gemini-3.8-flash-medium`, and `gemini-3.8-flash-low` with 1,000,000 token context window support, aligned with AGY CLI 1.1.25.
- **Uncompressed Image Document Support**: Detects uncompressed image uploads sent as documents/files (`image/*`, `.png`, `.jpg`, `.webp`) and flows them directly into `imagePath` for vision model analysis.
- **Scoped Temporary Directory Management**: Media and upload downloads are now isolated in dedicated session folders (`tempDir/chat_${chatId}`) with automated purging on `/new` and automatic cleanup for stale files (>24 hours).
- **Expanded Top-Level AGY Commands**: Added `mic-serve`, `mcp`, and `models` to recognized AGY CLI commands.

### Changed
- **Session Settings Preservation on `/new`**: Starting a new session (`/new` or `action:new`) clears conversation history while preserving user-selected models, effort, sandbox mode, and preferences.
- **Deprecated Model Cleanup**: Removed obsolete Gemini 3.5 variants (`gemini-3.5-flash-*`) from `DEFAULT_MODELS` to match latest AGY CLI specifications.
- **Test Suite Isolation**: Added `envFile` configuration to prevent local test runner executions from touching or mutating host configuration files.

### Fixed
- **Clean Markdown Deep-Link Rendering**: Fixed Telegram entity parser for `conversation://` and `file:///` URLs to render cleanly as inline code (`<code>...</code>`) without unwanted backtick artifacts.
- **Freeform `/agy` Prompt Execution**: Automatically prepends `--print` when typing freeform questions directly via `/agy <prompt>` instead of throwing command syntax errors.
- **Dynamic SQLite Loading**: Implemented graceful dynamic loading for `node:sqlite` to enhance cross-environment runtime resilience.

## [0.3.1] - 2026-08-23

### Added
- **Clean Modular Architecture**: Decomposed monolithic codebase into clean, maintainable domain layers (`domain/`, `infra/`, `router/`, `telegram/`, `ui/`, and `usecases/`).
- **Comprehensive Test Suite**: Added 120 automated unit, smoke, router, and resilience tests with 100% pass coverage.
- **Instance Lock Mechanism**: Prevents concurrent duplicate bot instances on the same host using atomic PID file locking.
- **IPv4-First DNS Resolution**: Forces `ipv4first` result order to eliminate 10–15s connection delays to `api.telegram.org` on hosts without native IPv6 routing.
- **Continuous 4s Typing Indicator**: Stable typing heartbeat ensuring Telegram's status indicator remains active throughout long model thinking turns.

### Security
- **Advanced SSRF Protection**: Bitwise 128-bit IPv6 CIDR validation (blocking ULA `fc00::/7`, link-local `fe80::/10`, site-local `fec0::/10`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`), IPv4-mapped IPv6, decimal/hex IP encodings, and DNS pre-resolution.
- **HTTP Redirect Blocking**: Web media fetcher now strictly uses `redirect: "manual"` and rejects 3xx redirects to prevent SSRF bypasses to internal/cloud metadata services.
- **Strict Path Segment Boundary Containment**: Replaced loose string prefix checks with `path.relative` containment (`isWithin`) across workspace, temp, and brain artifact directories.
- **Secret Stripping from Child Env**: Telegram bot token and secrets are scrubbed before spawning AGY child processes.
- **Conversation UUID Validation**: Verifies conversation IDs match standard UUID format before accessing artifact directories.
- **Permission Safety Defaults**: `AGY_ALLOW_DANGEROUSLY_SKIP_PERMISSIONS` now defaults to `false` in code, requiring explicit opt-in via environment configuration.

### Fixed
- **Critical Polling Offset Advancement**: Fixed dynamic offset tracking in the long polling loop to prevent infinite replay loops on commands like `/new`.
- **Telegram Rate-Limit & 429 Resilience**: Added non-blocking error handling and exponential backoff for Telegram API rate limits.
- **Session Header & Response Separation**: Progress header strictly displays step tickers and token usage breakdowns, while final AI responses are sent in a separate clean chat bubble.
- **Timer Race Condition Cleanup**: Background progress update timers are immediately cleared upon job completion, preventing completed summaries from being overwritten by stale progress text.
- **Zero-Loss Auto-Interrupt**: Under `TELEGRAM_AUTO_INTERRUPT`, multiple queued prompts are merged and preserved rather than silently discarded.
- **Document Upload Cleanup**: Uploaded documents are automatically cleaned up in `finally` blocks after processing to prevent disk space accumulation.

## [0.2.0] - 2026-08-21

### Added
- **Configurable progress mode** (`TELEGRAM_PROGRESS_MODE`): `full` (default), `compact` (single-line summary), or `delete` (remove progress message on completion)
- **Configurable verbose levels** (`TELEGRAM_VERBOSE` / `/verbose` command): `detailed`, `compact`, `silent` — controls step-by-step visibility during AGY execution
- **Dynamic model fetching**: bot calls `agy models` on startup and parses available models; falls back to `DEFAULT_MODELS` if unavailable
- **Media auto-delivery**: auto-detect and send images/files referenced in AGY responses
  - Local file paths (markdown image embeds, `file:///` paths)
  - Immich photo previews (requires `IMMICH_URL` + `IMMICH_KEY` env vars)
  - Public web images with SSRF protection (blocks private/loopback IPs)
  - Automatic temp file cleanup after sending
- **Auto-detect & send generated images**: scans conversation artifact directory for images created during the current job turn
- **In-flight job tracking**: persists active jobs to state file; notifies users on restart if their job was interrupted
- **Restart/update notifications**: pending notices are saved to disk and delivered after service restart
- **New commands**: `/update` (git pull + build + restart), `/restart` (service restart), `/learn` (derive rules from conversation), `/verbose` (change verbosity)
- **Atomic default settings persistence**: `persistDefaultSettings` writes to `.env` via temp file + rename to prevent corruption
- **Markdown table rendering**: converts GitHub-flavored markdown tables to aligned monospace codeblocks in Telegram
- **Rich step progress with emojis**: contextual icons for commands, file reads, edits, web searches, URL fetches, file searches, subagents, and thinking steps
- **Typing keepalive**: sends `typing` chat action every 4s during job execution
- **Heartbeat timer**: updates progress message every 2.5s when AGY is idle (no events received)

### Changed
- **`/cancel` enhanced**: now aborts both prompt and custom AGY controllers, with improved cancellation feedback message
- **AbortSignal support**: `runAgy` now accepts and propagates `AbortSignal` for fast cancellation
- **SIGKILL hard termination**: instant process group kill on cancel to prevent stuck processes
- **Session reset preserves settings**: `resetSession` now keeps user settings instead of wiping the entire session
- **Keyboard layout updated**: 3-button persistent keyboard (New session, Model, Verbose toggle)
- **Model selection**: now uses dynamic `getActiveModels()` instead of static `config.agy.allowedModels`
- **Effort auto-detection**: model IDs ending in `-low`/`-medium`/`-high` automatically set the corresponding effort level
- **Link/code formatting**: markdown links are now parsed before inline code tokens to prevent nesting bugs
- **Empty line preservation**: paragraph spacing between blocks is maintained in chunked messages

### Security
- **Hardcoded credentials removed**: Immich API key and private infrastructure URLs are no longer in source code; require explicit env vars
- **SSRF protection**: `isPrivateOrReservedHost()` blocks 127.x, 10.x, 172.16-31, 192.168.x, 169.254.x, 0.x, 100.64-127, ::1, fe80:, fc00:/fd00: for web image fetches
- **`/update` and `/restart` gated**: disabled by default; requires `ALLOW_BOT_UPDATE=true` to enable remote updates/restarts via Telegram
- **Arg-array exec**: `git` and `npm` commands use `execFile` with argument arrays instead of shell strings to prevent injection
- **Memory engine hardcoded path removed**: personal infrastructure path (`/home/ubuntu/dev/agy-memory-engine/`) stripped from source

### Fixed
- **German strings replaced with English**: all user-facing messages standardized to English
- **Dead code removed**: `defaults.dangerouslySkipPermissions` was set but never used (final settings always override to `false`)
- **`/models` command removed** (replaced by `/model` with dynamic fetching)
- **Shared quota detection**: `parseUsageQuota` now consolidates identical Gemini and Claude/GPT quotas into a unified "Antigravity Quota (All Models)" display

## [0.1.8] - 2026-08-17

### Added
- Auto-record Telegram sessions to conversation database
- Implement missing slash commands
- Fix resume menu HTML escaping

### Fixed
- Process tree cleanup on cancellation

## [0.1.7] - 2026-08-15

### Added
- Full-control mode as default
- Interactive setup wizard

## [0.1.6] - 2026-08-12

### Added
- Gemini 3.7 Flash High model
- Multimodal photo and document file attachment support
- Active context progress bar visualization
- Document download handlers

### Fixed
- Queue `isDraining` lock guard to prevent job processing race conditions

## [0.1.5] - 2026-08-10

### Fixed
- Cancel command keeps Telegram polling responsive
- Stop custom AGY commands on cancel

## [0.1.4] - 2026-08-09

### Added
- Interactive usage credits and resume
- Complete AGY CLI controls exposure
- npm package and release workflows

## [0.1.3] - 2026-08-08

### Fixed
- Format AGY responses for Telegram
- Align CI with Node 22 package runtime

## [0.1.2] - 2026-08-07

### Added
- Standalone AGY Telegram gateway
- TypeScript migration

[0.9.0]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.2.0...v0.3.1
[0.2.0]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.1.8...v0.2.0
[0.1.8]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/ardiannurcahya/antigravity-cli-telegram-bot/releases/tag/v0.1.4
