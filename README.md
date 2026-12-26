# dsh-ntr-bot-bridge

A zero-build, zero-dependency DeepSeek Harness (DSH) backend compatibility plugin that resolves the `sessionId` conflict when **DS Bot (`ds-bot`)** and **DSH NTR (`dsh-ntr`)** are enabled together.

## Background

`ds-bot` registers a `llm/stream` waterfall listener (`cacheAffinitySession` in `ds-bot/src/host/chatgpt.js`) that rewrites `options.sessionId` into a hashed cache key (`h:session:<sha256>`) for prompt KV-cache affinity. Because `ds-bot`'s `isLocalAgentRoute('acp')` returns `false`, `dsh-ntr` (`provider === 'acp'`) requests also get their `sessionId` rewritten—and frozen `dsh-agent-loop` requests are cloned and re-entered into `ctx.llm.stream()`.

Since `dsh-ntr` binds ACP sessions, plans (tasks), permissions, elicitations, and context occupancy to the real DSH `sessionId`, rewriting it disconnects the backend session from the DSH frontend UI.

## How It Works

Without modifying `ds-bot`, `dsh-ntr`, or DSH host files, `dsh-ntr-bot-bridge` achieves behavior equivalent to adding `if (options.provider === 'acp') return next()` inside `cacheAffinitySession`:

- Dynamically checks whether the `acp` LLM adapter is active via the public `ctx.llm.listProviders()` API and `llm/adapters-updated` event.
- Targets only `ds-bot`'s `cacheAffinitySession` listener on `llm/stream` (verified by owning fiber name `ds-bot` and listener name `cacheAffinitySession`), never touching `isLocalAgentRoute`, non-ACP requests, or other middleware.
- Covers all plugin load orders and `ds-bot` hot-reloads via both `ctx.events._hooks['llm/stream']` and Cordis `internal/listener` / `internal/status`.
- Passes `options.provider === 'acp'` directly to `next()`—preserving original `sessionId`, `Object.freeze` requests, and `preparedCall` with zero recursion or re-entry.
- Restores the exact original listener callback on plugin unload or when `dsh-ntr` becomes inactive, and stands down safely with a single diagnostic warning if upstream interfaces change.

## Installation

### Local `.tgz` package

```sh
npm pack
```

Copy or install the generated `dsh-ntr-bot-bridge-0.1.0.tgz` into your DSH profile (e.g., via DSH Plugin Manager / `file:` dependency in your profile `package.json`, with `dsh-ntr-bot-bridge` added to `dsh.profile.bundles`).

### GitHub / DSH Market

Install directly via DSH Market or your profile `package.json`:

```text
github:Tatakaisama/dsh-ntr-bot-bridge
```

## Verification

Run syntax checks and unit / simulated integration tests:

```sh
npm run check
npm test
```

> **Note on test scope:** `npm test` runs unit tests, Cordis/DSH-LLM in-memory simulation tests across all load orders and degradation scenarios, and (when `ds-bot` is installed in the local DSH desktop profile) a local module integration test against the real `ds-bot/src/host/chatgpt.js`. End-to-end UI verification (NTR task panel, Ask/permission cards, context meter/panel, and DS Bot chats) must still be confirmed in the real DSH Desktop application after installation.

## Offline Historical Session Recovery (Optional, Manual Only)

Historical ACP sessions created while the conflict was active may have been saved in `~/.dsh/dsh-ntr/agents.json` under `h:session:<sha256>` IDs.

The runtime plugin **never** modifies `agents.json` or any user data. A separate offline CLI script is provided for manual recovery:

1. **Preview safely (read-only dry-run, default):**
   ```sh
   npm run recover-history
   # or
   node scripts/recover-history.mjs --dry-run
   ```
2. **Apply recovery (only after completely closing DeepSeek Harness):**
   ```sh
   node scripts/recover-history.mjs --apply
   ```
   - Refuses to write if `DeepSeek Harness.exe` is still running (because `dsh-ntr` holds state in memory and would overwrite external edits on exit).
   - Writes a timestamped backup `agents.json.bak.<YYYYMMDD-HHMMSS>` before updating `agents.json` atomically.
   - Skips any conflicting, ambiguous, or unmatched entries rather than blindly overwriting them.

## License

MIT
