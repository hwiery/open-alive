import { SessionStore, parseTranscriptTokens } from '@open-alive/core';
import type { HookEventPayload, Ticket, TicketLocation } from '@open-alive/core';
import { isRemoteLocation, editedPathFrom, splitPathList } from '@open-alive/core';
import { createPromptSubsystem, type PromptSubsystem } from '@open-alive/prompt-agent';
import { createHttpServer } from './httpRouter.js';
import { WSBroadcaster } from './wsServer.js';
import { TerminalManager } from './terminalManager.js';
import {
  loadManagedSessions,
  saveManagedSession,
  touchManagedSession,
  removeManagedSession,
  getManagedSession,
  getManagedSessionIds,
  getManagedSessions,
  toResumableSessions,
} from './managedSessionStore.js';
import { buildSpawnPlaceholderEvent } from './spawnPlaceholder.js';
import { loadNames, getNames, saveName, removeName } from './nameStore.js';
import {
  loadProjectNames,
  getProjectName,
  getProjectNames,
  saveProjectName,
  removeProjectName,
} from './projectNameStore.js';
import {
  loadCompletedSessions,
  appendCompletedSession,
  updateArchivedTokenUsage,
  getCompletedArchive,
} from './completedStore.js';
import { createUsageRecordsCache } from './usage/jsonlUsage.js';
import { SystemMetricsPoller } from './systemMetrics.js';
import { UsageLimitsPoller } from './usage/rateLimitsPoller.js';
import { fetchCodexUsageLive, newerCodexUsage, readCodexUsage } from './usage/codexUsage.js';
import { startWorkerLoop } from './promptWorker.js';
import { createCanonicalPipeline } from './canonicalPipeline.js';
import { createCatalogSignal } from './catalogSignal.js';
import { resolveSessionTerminal } from './sessionTerminalLink.js';
import { createSessionLiveness } from './sessionLiveness.js';
import { TranscriptTitles, claudeProjectRoots } from './transcriptTitle.js';
import { readTranscriptConversation } from './transcriptLocator.js';
import { augmentPath } from './envPath.js';
import { createTicketStore } from './ticketStore.js';
import { createRunStore } from './runStore.js';
import { resolveCwd, invalidateGitCache } from './gitResolver.js';
import { createBranch, deleteBranch, listBranches, switchBranch } from './gitBranches.js';
import { ticketToUpsert, ticketRunOutcome, orphanTicketRunIds } from './runAdapters/ticketRuns.js';
import { runIdForSession } from './runAttribution.js';
import { createTicketRunner } from './ticketRunner.js';
import {
  ClaudeAccountPool, parseClaudeAccounts, parseSwitchThreshold, DEFAULT_ACCOUNT_NAME,
} from './claudeAccounts.js';
import { fetchClaudeUsageViaCli } from './usage/claudeCliUsage.js';
import { createVerifier } from './ticketVerifier.js';
import { resolveExecutor } from './executors/resolve.js';
import { createFlagSupportCache } from './agentFlags.js';
import { sshListDirs } from './executors/sshBrowse.js';
import { createLitellmClient, DEFAULT_LITELLM_BASE_URL } from './orchestrator/litellmClient.js';
import { createLitellmPanel, configuredPanelModels } from './panel/litellmPanel.js';
import { createClaudeModelCatalog } from './claudeModels.js';
import { findCli } from './spawnCli.js';
import { createCodexModelCatalog } from './codexModels.js';
import { parsePanelExcludedRoots, panelAllowedFor } from './panel/panelPolicy.js';
import { adviseDecision as runDecisionPanel } from './panel/decisionPanel.js';
import { createTicketCommitter } from './ticketCommit.js';
import { createBackendRegistry } from './orchestrator/backends.js';
import { reloadDelegateCatalog, MODELS_FILE } from './orchestrator/delegateModels.js';
import { createGatewaySettings } from './gatewaySettings.js';
import { createAccessSettings } from './accessSettings.js';
import { createMobileSettings, probeTailscaleCli } from './mobileSettings.js';
import { ensureDelegateCli, resolveDelegateModel } from './orchestrator/delegateCli.js';
import { readDelegations } from './orchestrator/delegationStore.js';
import { createEvalStore } from './evalStore.js';
import { verificationHealth, formatVerificationHealth } from './verificationHealth.js';
import { buildMainPrompt, buildOrchestratorPrompt } from './ticketPrompt.js';
import { loadServerEnv, SERVER_ENV_FILE } from './serverEnv.js';
import { loadRemoteAccessConfig, createAuthLimiter, needsLoopbackListener } from './remoteAccess.js';
import { createServer as createHttpListener } from 'node:http';
import { ensureLocalToken } from './localToken.js';
import { authorizeUpgrade } from './wsAuth.js';
import { isCwdAllowed } from './ticketRunner.js';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, join, isAbsolute, basename } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// The server usually runs detached (`open-alive start`), so it never sees the
// interactive shell's exports. Read ~/.open-alive/.env first — everything
// below (LITELLM_KEY, OA_DELEGATE_MODEL, the port) reads process.env directly.
const envFromFile = loadServerEnv();
if (envFromFile.length > 0) {
  console.log(`[server] loaded ${envFromFile.join(', ')} from ${SERVER_ENV_FILE}`);
}

const PORT = parseInt(process.env.OPEN_ALIVE_PORT ?? '3141', 10);

// Remote access is refused rather than warned about: every failure below is a
// configuration that binds the server wider than it can defend, and a warning
// in a detached daemon's log is not a control.
const accessResult = loadRemoteAccessConfig(process.env);
if (!accessResult.ok) {
  console.error('[server] refusing to start:');
  for (const problem of accessResult.errors) console.error(`  - ${problem}`);
  process.exit(1);
}
// The local token is what the hook script, the CLI and the served dashboard
// present now that a loopback address proves nothing. Generated on first
// remote boot into the same 0600 env file the server already reads.
const remoteAccess = accessResult.config.enabled
  ? { ...accessResult.config, localToken: ensureLocalToken(SERVER_ENV_FILE, process.env) }
  : accessResult.config;
const HOST = remoteAccess.host;

const store = new SessionStore();

/**
 * Tracks every Claude session UUID we (the server) spawned via `terminal:spawn`,
 * plus any restored from the persisted registry on boot. When a hook fires for a
 * sessionId, we cross-reference this set to mark the agent as 'spawned-by-ui' vs
 * 'external'. Resumed sessions also count as spawned-by-ui because the user
 * explicitly opted in via our UI.
 */
const managedSessionIds = new Set<string>();

// Load persisted names before starting the server. Project names (cwd-keyed) are the
// primary source of truth; the old sessionId-keyed nameStore is kept as a secondary
// fallback for agents whose cwd isn't in projectNames yet.
await loadNames();
await loadProjectNames();
// Load the registry of UI-spawned Claude sessions persisted across restarts. Every
// pty died when the previous process exited, so these start life as "dormant"
// (resumable) sessions. We also repopulate managedSessionIds so hooks that fire
// for a resumed session are still tagged 'spawned-by-ui'.
await loadManagedSessions();
for (const id of getManagedSessionIds()) managedSessionIds.add(id);
// Load the durable archive of completed sessions so the Archive view has history
// from the moment the server comes up (the in-memory store starts empty).
await loadCompletedSessions();

// Absorbed open-alive-prompt subsystem. Owns its own SQLite handle and a
// Fastify instance mounted onto our shared http.Server below; no second
// port, no separate daemon. `ingest` is called from onEvent() to fan the
// same hook payload into the prompt-quality pipeline.
// Optional by design: this subsystem owns a native SQLite binding, and a Node
// upgrade leaves that binding unloadable (NODE_MODULE_VERSION mismatch). A
// failure here must not take the dashboard down with it — prompt analytics
// degrade to unavailable and agents/terminals/WebSocket keep working (§C.7).
// The failure is logged loudly rather than swallowed.
let promptSubsystem: PromptSubsystem | null = null;
try {
  promptSubsystem = createPromptSubsystem();
  await promptSubsystem.fastify.ready();
} catch (error) {
  promptSubsystem = null;
  console.error(
    '[prompt] subsystem failed to start — prompt analytics are disabled for this run. ' +
      'If this is a native module error, run `pnpm rebuild better-sqlite3`.',
    error,
  );
}

const despawnTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Notices sessions whose Claude process died without a SessionEnd (null on Windows). */
const sessionLiveness = createSessionLiveness();

// Canonical (v2) dual-write. Runs beside the legacy SessionStore path, never in
// front of it: if this cannot start, hooks keep flowing exactly as before
// (ADR-0003 storage location; §C.7 graceful degradation).
const ALIVE_DIR = join(homedir(), '.open-alive');
try {
  mkdirSync(ALIVE_DIR, { recursive: true });
} catch {
  // Directory creation failure surfaces below when the database fails to open.
}
// ccusage-style usage parser over ~/.claude/projects transcripts, cached with a
// short TTL (the scan touches hundreds of files). Backs GET /api/usage.
const usageRecordsCache = createUsageRecordsCache();

const execFileAsync = promisify(execFile);
/**
 * Coalesce catalog change signals: a busy session emits several events per
 * second, and the client only needs to know "refetch", not how many times.
 */
const catalogSignal = createCatalogSignal();
const signalCatalogChanged = () => catalogSignal.signal();

const transcriptTitles = new TranscriptTitles({ projectRoots: claudeProjectRoots() });
const canonicalPipeline = createCanonicalPipeline({
  providerTitle: (providerSessionId, transcriptPath) => transcriptTitles.get(providerSessionId, transcriptPath),
  dbPath: process.env.OPEN_ALIVE_EVENT_DB ?? join(ALIVE_DIR, 'alive.db'),
  locationId: 'local',
  onChange: signalCatalogChanged,
  // Full conversation from the Claude JSONL transcript when one exists (§F.7).
  readTranscript: (providerSessionId) =>
    readTranscriptConversation(providerSessionId, undefined, store.getAgent(providerSessionId)?.transcriptPath),
  // Read-only git probe for workspace identity; augmentPath so a reduced
  // launchd PATH does not make every workspace look like a plain folder.
  runner: async (command, args) => {
    try {
      const { stdout } = await execFileAsync(command, args, {
        timeout: 5_000,
        env: { ...process.env, PATH: augmentPath(process.env.PATH) },
      });
      return { ok: true, stdout };
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      return { ok: false, stdout: '', error: err?.message ?? String(error), code: err?.code };
    }
  },
});

// One-time import of pre-canonical sessions so an existing install sees its
// history in the new tree rather than an empty catalog. Idempotent: each record
// carries a stable synthetic sourceEventId, so re-running is a dedupe no-op.
// Fire-and-forget — a slow git probe must not delay the server listening.
if (canonicalPipeline.enabled) {
  void canonicalPipeline
    .importLegacySessions(getManagedSessions())
    .then((result) => {
      if (result.imported > 0) {
        console.log(`[canonical] imported ${result.imported} legacy session(s) into the catalog`);
      }
      if (result.skipped.length > 0) {
        // Never drop rows silently; an operator can see exactly what was left out.
        console.warn(`[canonical] skipped ${result.skipped.length} legacy session(s):`, result.skipped);
      }
    })
    .catch((error) => console.error('[canonical] legacy import failed:', error));
}

/** Persisted managed sessions that have no live pty right now — the resumable set. */
function getResumableSessions() {
  return toResumableSessions().filter((s) => !terminalManager.isLive(s.tabId));
}

function getSnapshot() {
  return {
    agents: store.getAllAgents(),
    recentEvents: store.getRecentEvents(100),
    completedSessions: store.getCompletedSessions(),
    stats: store.getStats(),
    resumableSessions: getResumableSessions(),
  };
}

/** Push the current resumable set to every connected client. */
function broadcastResumable(): void {
  broadcaster.broadcast({ type: 'sessions:resumable', sessions: getResumableSessions() });
}

/**
 * Attribute a write-tool call to its run. Silent when the tool wrote nothing or
 * no run claims the session: a hook event must never fail an agent.
 */
function recordEditedFile(payload: HookEventPayload): void {
  if (payload.event !== 'PostToolUse') return;
  const path = editedPathFrom(payload.data.tool_name ?? payload.tool, payload.data.tool_input);
  if (!path) return;
  const runId = runIdForSession(
    runStore.tree().runs,
    payload.session_id,
    (sessionId) => ticketStore.list().find((t) => t.claudeSessionId === sessionId)?.id,
  );
  if (runId) runStore.recordTouchedFile(runId, path);
}

function onEvent(payload: HookEventPayload): void {
  // Fan the same hook payload into the prompt-quality pipeline. Errors
  // there are isolated inside `ingest` (fail-open) so the UI broadcast
  // path below is never blocked.
  promptSubsystem?.ingest(payload);
  // v2 dual-write: queued and error-isolated, never blocks the legacy path below.
  void canonicalPipeline.ingest(payload);

  // Record what the agent actually wrote. This is the only place the file path
  // is available — the run stores a conclusion, never the edits behind it.
  recordEditedFile(payload);

  const agent = store.processEvent(payload);
  if (!agent) return;

  const event = payload.event;

  if (event === 'SessionStart' || event === 'SubagentStart') {
    // Resolve displayName in priority order: projectName (cwd) → legacy sessionId name.
    const projectName = agent.cwd ? getProjectName(agent.cwd) : undefined;
    const legacyName = getNames()[agent.sessionId];
    const resolved = projectName ?? legacyName;
    if (resolved) {
      store.renameAgent(agent.sessionId, resolved);
    }
    // Mark provenance: subagents inherit their parent's source; root agents are
    // 'spawned-by-ui' if we minted the sessionId via terminal:spawn, else 'external'.
    if (agent.parentId) {
      const parent = store.getAgent(agent.parentId);
      agent.source = parent?.source ?? 'external';
    } else {
      agent.source = managedSessionIds.has(agent.sessionId) ? 'spawned-by-ui' : 'external';
    }
    broadcaster.broadcast({ type: 'agent:spawn', agent });
  } else if (event === 'SessionEnd' || event === 'SubagentStop') {
    sessionLiveness?.forget(agent.sessionId);
    // Every terminated session is now archived by the store, so a completed
    // record always exists. Take the most recent match (findLast) in case a
    // sessionId was ever reused across the process lifetime.
    const completedSessions = store.getCompletedSessions();
    let completed: (typeof completedSessions)[number] | undefined;
    for (let i = completedSessions.length - 1; i >= 0; i--) {
      if (completedSessions[i]!.sessionId === agent.sessionId) {
        completed = completedSessions[i];
        break;
      }
    }
    if (completed) {
      // Persist to the durable archive (best-effort; never blocks the broadcast).
      appendCompletedSession(completed).catch((err) =>
        console.error(`[archive] failed to persist ${agent.sessionId}:`, err),
      );
      broadcaster.broadcast({ type: 'agent:completed', session: completed });
      // Delay despawn by 30s so the finished state is visible in the UI before
      // the agent card disappears.
      despawnTimers.set(agent.sessionId, setTimeout(() => {
        despawnTimers.delete(agent.sessionId);
        store.removeAgent(agent.sessionId);
        broadcaster.broadcast({ type: 'agent:despawn', sessionId: agent.sessionId });
      }, 30_000));
    } else {
      broadcaster.broadcast({ type: 'agent:despawn', sessionId: agent.sessionId });
    }

    // Async transcript parsing (non-blocking). Token usage isn't known until the
    // transcript is parsed, which happens AFTER the archive snapshot was taken —
    // so backfill it into both the live store and the durable archive when ready.
    if (agent.transcriptPath) {
      parseTranscriptTokens(agent.transcriptPath).then((usage) => {
        if (usage) {
          const current = store.getAgent(agent.sessionId);
          if (current) {
            current.tokenUsage = usage;
          }
          store.setCompletedTokenUsage(agent.sessionId, usage);
          updateArchivedTokenUsage(agent.sessionId, usage).catch(() => {});
        }
      }).catch(() => {});
    }
  } else if (event === 'UserPromptSubmit' && payload.data.prompt) {
    broadcaster.broadcast({ type: 'agent:prompt', sessionId: agent.sessionId, prompt: payload.data.prompt });
    broadcaster.broadcast({
      type: 'agent:state',
      sessionId: agent.sessionId,
      state: agent.state,
      tool: agent.currentTool,
      animation: agent.currentToolAnimation,
      timestamp: payload.timestamp,
    });
  } else {
    broadcaster.broadcast({
      type: 'agent:state',
      sessionId: agent.sessionId,
      state: agent.state,
      tool: agent.currentTool,
      animation: agent.currentToolAnimation,
      timestamp: payload.timestamp,
    });
  }

  const recentEvents = store.getRecentEvents(1);
  if (recentEvents.length > 0) {
    broadcaster.broadcast({ type: 'event:new', entry: recentEvents[recentEvents.length - 1]! });
  }

  broadcaster.broadcast({ type: 'stats:update', stats: store.getStats() });
}

function renameAgent(sessionId: string, name: string | null): boolean {
  const ok = store.renameAgent(sessionId, name);
  if (ok) {
    broadcaster.broadcast({ type: 'agent:rename', sessionId, name });
    if (name !== null) {
      saveName(sessionId, name).catch(() => {});
    } else {
      removeName(sessionId).catch(() => {});
    }
  }
  return ok;
}

function removeAgent(sessionId: string): boolean {
  const ok = store.removeAgent(sessionId);
  sessionLiveness?.forget(sessionId);
  if (ok) {
    broadcaster.broadcast({ type: 'agent:despawn', sessionId });
  }
  return ok;
}

// ── Ticket dashboard (spec 2026-07-21) ───────────────────────────────────────
// Autonomous headless agents driven by cards. `broadcast` forward-references
// `broadcaster` (assigned below); it's only invoked at runtime, long after both
// are initialised — same pattern as TerminalManager's `send`.
// Which full id each Claude tier means right now. Read from the cache at boot,
// refreshed by the claude-local backend check (onboarding / Settings → Backend)
// and once in the background at startup.
const claudeModels = createClaudeModelCatalog({
  cacheFile: join(ALIVE_DIR, 'claude-models.json'),
  findClaude: () => findOnPath('claude'),
});
// Codex is an optional second engine: a ticket whose model is a Codex model
// runs on the local `codex` CLI (verification still runs on Claude).
const codexModels = createCodexModelCatalog({
  cacheFile: join(ALIVE_DIR, 'codex-models.json'),
  findCodex: () => findOnPath('codex'),
});
const ticketStore = createTicketStore({ currentModels: () => claudeModels.current() });
await ticketStore.load();

// ── Run registry (spec 2026-08-28) ───────────────────────────────────────────
// One hierarchy (repo → worktree → run) over work that is otherwise split
// across tickets, terminals and agent sessions.
const runStore = createRunStore({ file: join(homedir(), '.open-alive', 'runs.json') });
await runStore.load();

/** Mirror one ticket into the run registry, resolving its repo/worktree first. */
async function mirrorTicket(ticket: Ticket): Promise<void> {
  try {
    // Pass the whole location, not just its key: a remote ticket's cwd has to
    // be probed ON the remote host, and the resolved repository records where
    // it lives so the sidebar and the composer stop treating it as local.
    const location = await resolveCwd(ticket.cwd, {
      location: isRemoteLocation(ticket.location) ? ticket.location : undefined,
    });
    runStore.upsert(ticketToUpsert(ticket, location));
    fileEvaluatedRun(ticket);
  } catch (err) {
    // A run that cannot be placed is not worth failing a ticket over.
    console.warn('[runs] failed to mirror ticket', ticket.id, err);
  }
}

/**
 * Close a ticket's run once a human has evaluated it.
 *
 * The board's good/bad step already means "I have looked at this and it is
 * done" — it is what moves a card from 완료 to 종료. Until this existed the run
 * registry never heard about that step, so every evaluated ticket stayed
 * `waiting` and the sidebar's unfinished count only ever grew.
 */
function fileEvaluatedRun(ticket: Ticket): void {
  const outcome = ticketRunOutcome(ticket, evalStore.get(ticket.id));
  if (outcome !== null) runStore.close(`ticket:${ticket.id}`, outcome);
}

/**
 * Re-read a checkout and republish every ticket that lives in it.
 *
 * A branch operation changes what `resolveCwd` would answer, and the run
 * registry stores the answer. Without this the sidebar kept naming the branch
 * that was current when each run was first mirrored.
 */
async function refreshAfterCheckout(cwd: string): Promise<void> {
  invalidateGitCache(cwd);
  const here = await resolveCwd(cwd);
  for (const ticket of ticketStore.list()) {
    if (ticket.cwd === cwd || ticket.cwd.startsWith(`${here.worktree.path}/`) || ticket.cwd === here.worktree.path) {
      await mirrorTicket(ticket);
    }
  }
}

const evalStore = createEvalStore();
await evalStore.load();
{
  // Printed once so a gate that has started failing is visible without anyone
  // going looking for it (see verificationHealth.ts).
  const health = formatVerificationHealth(verificationHealth(evalStore.list(), ticketStore.list()));
  if (health) console.log(health);
}

// Backfill every ticket that predates the registry so the sidebar is populated
// on first boot rather than only after the next ticket changes state. Runs
// after `evalStore` loads so already-evaluated tickets are filed away here
// rather than resurfacing as unfinished on every restart.
for (const ticket of ticketStore.list()) {
  await mirrorTicket(ticket);
}

// Repositories recorded before `location` existed look local, whatever machine
// they are on. Their ids were still hashed with the host key, so every known
// ticket location is CHECKED against each id and only an exact reproduction
// adopts it — a guess would mark the wrong repositories remote.
{
  const seen = new Map<string, TicketLocation>();
  for (const ticket of ticketStore.list()) {
    if (ticket.location && isRemoteLocation(ticket.location)) {
      seen.set(JSON.stringify(ticket.location.ssh), ticket.location);
    }
  }
  const adopted = runStore.backfillLocations([...seen.values()]);
  if (adopted > 0) console.log(`[runs] adopted ssh location for ${adopted} repositories`);
}

// Drop ticket runs whose ticket is gone. Deletions before the removal broadcast
// existed left these behind, and the store's retention cap can evict a ticket at
// any time; either way the sidebar would keep listing — and counting as
// unfinished — work that no longer exists.
{
  const liveTicketIds = new Set(ticketStore.list().map((t) => t.id));
  const orphans = orphanTicketRunIds(runStore.tree().runs, liveTicketIds);
  for (const runId of orphans) runStore.remove(runId);
  if (orphans.length > 0) console.log(`[runs] dropped ${orphans.length} run(s) whose ticket is gone`);
}
// Write the `oa-delegate` sub-agent tool and capture its absolute path, embedded
// in the orchestrator prompt so an orchestrated ticket can delegate to litellm.
// Its dir is prepended to the agent PATH (main + verifier) so `command -v
// oa-delegate` resolves — the verifier must know the delegation tool is real.
// `null` when the delegation CLI is not present in this install — orchestrated
// tickets then run as plain tickets rather than being handed a tool that fails.
const delegateCmd = ensureDelegateCli();
const delegateBinDir = delegateCmd ? dirname(delegateCmd) : null;
if (!delegateCmd) {
  console.log('[server] oa-delegate not available in this install — tickets run without orchestration');
}

// Local cwd allowlist (colon-separated). Applies to LOCAL tickets only; remote
// (ssh) tickets are gated by the loopback-only create route + host ownership.
const localAllowedRoots = process.env.OPEN_ALIVE_TICKET_ROOTS ? splitPathList(process.env.OPEN_ALIVE_TICKET_ROOTS) : undefined;
// Resolve the execution backend for a ticket's location: local child process, or
// SSH to a remote host. Absent location = local.
// One process-wide cache of which `--model`/`--effort` flags each target CLI
// accepts. Executors are built per spawn, so without this every run would
// re-probe (an extra SSH round-trip per remote ticket).
const runFlagCache = createFlagSupportCache();
const executorFor = (location: TicketLocation | undefined, engine?: import('@open-alive/core').TicketEngine) =>
  resolveExecutor(location, { localAllowedRoots, flagCache: runFlagCache, findCodexModel: (id) => codexModels.find(id) }, engine);

// ── Review panel (litellm) ───────────────────────────────────────────────────
// One gateway client, two consumers: the completion gate's second-opinion panel
// and the decision advisory panel. Built before the runner because both gates
// are wired into it at construction. Absent LITELLM_KEY leaves both undefined,
// and every gate degrades to the single-reviewer behaviour it had before.
// Held in a mutable holder: the dashboard's gateway settings rebuild both
// without a restart (see gatewaySettings.ts), so consumers read via getters.
// A keyless gateway (Ollama, vLLM) is configured by LITELLM_BASE_URL alone.
const gateway: {
  client: ReturnType<typeof createLitellmClient> | undefined;
  panel: ReturnType<typeof createLitellmPanel> | undefined;
} = { client: undefined, panel: undefined };
function rebuildGateway(): void {
  const baseUrl = process.env.LITELLM_BASE_URL?.trim();
  const apiKey = process.env.LITELLM_KEY?.trim() ?? '';
  gateway.client = baseUrl || apiKey
    ? createLitellmClient({ baseUrl: baseUrl || DEFAULT_LITELLM_BASE_URL, apiKey })
    : undefined;
  const roster = gateway.client ? configuredPanelModels(process.env) : null;
  gateway.panel = gateway.client && roster
    ? createLitellmPanel(gateway.client, { models: roster })
    : undefined;
  if (gateway.panel) {
    console.log(`[panel] review panel: ${gateway.panel.models.join(', ')}`);
  } else if (gateway.client) {
    console.log('[panel] gateway connected but no models chosen — save the gateway from Settings → Backend or set OA_PANEL_MODELS');
  } else {
    console.log('[panel] no LLM gateway configured — verification runs gate-only, decisions wait for a human');
  }
}
rebuildGateway();

// Auto-commit after a passing verdict. `OPEN_ALIVE_AUTO_COMMIT=0` disables it
// server-wide; a single ticket opts out with `autoCommit: false` at creation.
const autoCommitEnabled = process.env.OPEN_ALIVE_AUTO_COMMIT !== '0';
const ticketCommitter = autoCommitEnabled ? createTicketCommitter() : undefined;

// Both panels ship ticket text to third-party providers, so they are opt-out per
// ticket and per directory tree (OPEN_ALIVE_PANEL_EXCLUDE). An excluded ticket
// keeps the local Claude gate and parks its decisions for a human.
const panelExcludedRoots = parsePanelExcludedRoots(process.env);
if (panelExcludedRoots.length > 0) {
  console.log(`[panel] panels disabled under: ${panelExcludedRoots.join(', ')}`);
}
const panelFor = (ticket: import('@open-alive/core').Ticket) =>
  gateway.panel && panelAllowedFor(ticket, panelExcludedRoots) ? gateway.panel : undefined;

/**
 * A remote ticket's changes land on the SSH host, where the server cannot run
 * git — so those tickets carry the commit instruction in their prompt instead.
 */
const askRemoteToCommit = (ticket: import('@open-alive/core').Ticket) =>
  autoCommitEnabled && ticket.autoCommit !== false && ticket.location?.kind === 'ssh';

// Claude account rotation (OA_CLAUDE_ACCOUNTS). When a local ticket's account
// runs out of usage, the runner benches it and resumes the session on the next
// account; at OA_CLAUDE_ACCOUNT_SWITCH_AT (default 99%) of a 5h/7d window an
// account stops taking new runs. Off with fewer than two accounts.
const claudeAccounts = new ClaudeAccountPool({
  accounts: parseClaudeAccounts(process.env.OA_CLAUDE_ACCOUNTS, homedir(), (m) => console.warn(`[accounts] ${m}`)),
  threshold: parseSwitchThreshold(process.env.OA_CLAUDE_ACCOUNT_SWITCH_AT),
  stateFile: join(ALIVE_DIR, 'claude-accounts.json'),
  fetchUsage: (extraEnv) => fetchClaudeUsageViaCli(undefined, undefined, extraEnv),
  log: (m) => console.log(m),
});
if (claudeAccounts.enabled) {
  console.log(
    `[accounts] rotating tickets across ${claudeAccounts.accounts.map((a) => a.name).join(', ')}` +
      ` (switch at ${Math.round(claudeAccounts.threshold * 100)}%)`,
  );
}
/** Env that runs a local `claude` child as `account` (empty when rotation is off). */
const accountEnv = (location: TicketLocation | undefined, account: string | undefined): Record<string, string> =>
  claudeAccounts.enabled && location?.kind !== 'ssh' ? claudeAccounts.envFor(account) : {};

// The verifier runs at the SAME location as the main agent. Locally it takes
// whichever account is usable now: it is a fresh session, so nothing to resume.
const ticketVerifier = createVerifier({
  run: ({ goal, cwd, location, orchestrated, flags }) => {
    const env = accountEnv(location, claudeAccounts.pick());
    return executorFor(location).spawn({
      goal,
      cwd,
      permissionMode: 'bypassPermissions',
      ...(flags && (flags.model || flags.effort) ? { run: flags } : {}),
      ...(orchestrated && delegateBinDir ? { pathPrepend: delegateBinDir } : {}),
      ...(Object.keys(env).length > 0 ? { extraEnv: env } : {}),
    }).done;
  },
  panel: panelFor,
});
const ticketRunner = createTicketRunner({
  store: ticketStore,
  // Explicit privileged mode from server config (never from the HTTP body).
  // Prepend the route's learned guide (from past good/bad evaluations) and append
  // the one-line headline instruction (parsed by extractHeadline). The guide is
  // read at spawn time, so newer labels take effect on the next ticket.
  spawnMain: (ticket, opts) => {
    // Orchestrated tickets run with the orchestrator prompt + delegation tool.
    // Only for local execution (the oa-delegate CLI lives on the server host, so
    // an SSH-run agent couldn't call it — remote orchestration is a follow-up).
    const orchestrated =
      Boolean(ticket.orchestrated) && ticket.location?.kind !== 'ssh' && delegateCmd !== null;
    const promptOpts = { askToCommit: askRemoteToCommit(ticket) };
    const goal = opts?.prompt
      ? // Follow-up reply: wrap the raw answer and resume the same session.
        buildMainPrompt(opts.prompt, '', promptOpts)
      : orchestrated && delegateCmd
        ? buildOrchestratorPrompt(ticket.goal, evalStore.guideFor(ticket.cwd).text, delegateCmd, resolveDelegateModel(process.env), promptOpts)
        : buildMainPrompt(ticket.goal, evalStore.guideFor(ticket.cwd).text, promptOpts);
    // Run profile snapshotted on the ticket at creation. Read from the ticket (not
    // re-resolved from the preset) so retries and decision replies reuse exactly
    // what the first run used, even across a preset-table change.
    const run = {
      ...(ticket.requestedModel ? { model: ticket.requestedModel } : {}),
      ...(ticket.effort ? { effort: ticket.effort } : {}),
    };
    return executorFor(ticket.location, ticket.engine).spawn({
      goal,
      cwd: ticket.cwd,
      permissionMode: 'bypassPermissions',
      resumeSessionId: opts?.resumeSessionId,
      // Persist the session id the moment the agent announces it. A ticket that
      // is cancelled or dies mid-run then still carries a `claude --resume`
      // handle instead of leaving spent tokens with nothing to inspect.
      ...(opts?.onSessionId ? { onSessionId: opts.onSessionId } : {}),
      ...(run.model || run.effort ? { run } : {}),
      // Record flags the target CLI could not accept, so the detail view shows
      // "requested deep, ran with CLI defaults" instead of a silent downgrade.
      onFlagsResolved: (resolved) => {
        void ticketStore
          .update(ticket.id, {
            unsupportedFlags: resolved.dropped.length > 0 ? resolved.dropped : undefined,
          })
          .then((updated) => {
            if (updated) broadcaster.broadcast({ type: 'ticket:update', ticket: updated });
          })
          .catch(() => {
            /* recording capability info must never affect the run */
          });
      },
      // Only the orchestrator run gets the delegate tool + a ticket tag; the
      // verifier deliberately omits OA_TICKET_ID so its re-delegations aren't logged.
      ...(orchestrated && delegateBinDir ? { pathPrepend: delegateBinDir } : {}),
      ...(() => {
        const extraEnv = {
          ...(ticket.engine === 'codex' ? {} : accountEnv(ticket.location, ticket.claudeAccount)),
          ...(orchestrated && delegateBinDir ? { OA_TICKET_ID: ticket.id } : {}),
        };
        return Object.keys(extraEnv).length > 0 ? { extraEnv } : {};
      })(),
    });
  },
  ...(claudeAccounts.enabled
    ? {
        accounts: {
          size: claudeAccounts.accounts.length,
          pick: (current?: string) => claudeAccounts.pick(current),
          markLimited: (account: string | undefined, reason: string) => claudeAccounts.markLimited(account, reason),
          transferSession: (sessionId: string, from: string | undefined, to: string) =>
            claudeAccounts.transferSession(sessionId, from, to),
        },
      }
    : {}),
  verify: (ticket, mainResult) => ticketVerifier.verify(ticket, mainResult),
  // Commit only what the gate passed, and only locally — never push.
  ...(ticketCommitter ? { commitWork: (ticket) => ticketCommitter.commit(ticket) } : {}),
  // Multi-model advisory panel for a parked decision. Without a gateway the
  // ticket simply waits for the human, as it always did.
  // Always wired: advisoryEnabled is false while no gateway is configured.
  adviseDecision: (ticket, question) => {
    const panel = gateway.panel;
    if (!panel) return Promise.reject(new Error('no LLM gateway configured'));
    return runDecisionPanel({ panel }, ticket, question);
  },
  advisoryEnabled: (ticket) => panelFor(ticket) !== undefined,
  // Location-aware cwd validation (local fs, or remote `ssh test -d`).
  validateCwd: (ticket) => executorFor(ticket.location).validateCwd(ticket.cwd),
  broadcast: (ticket) => {
    broadcaster.broadcast({ type: 'ticket:update', ticket });
    void mirrorTicket(ticket);
  },
  // Record an evaluation whenever a ticket settles; broadcast it so clients update.
  onSettled: async (ticket) => {
    // A finished run used its account; refresh that account's numbers soon.
    if (claudeAccounts.enabled && ticket.location?.kind !== 'ssh' && (ticket.engine ?? 'claude') === 'claude') {
      claudeAccounts.nudge(ticket.claudeAccount ?? claudeAccounts.accounts.find((a) => a.configDir === null)?.name);
    }
    // Attach the orchestrator's sub-agent delegations (which models did what).
    if (ticket.orchestrated) {
      const delegations = readDelegations(ticket.id);
      if (delegations.length > 0) {
        const updated = await ticketStore.update(ticket.id, { delegations });
        if (updated) broadcaster.broadcast({ type: 'ticket:update', ticket: updated });
      }
    }
    const evaluation = await evalStore.upsertFromTicket(ticket);
    broadcaster.broadcast({ type: 'evaluation:update', evaluation });
  },
  // 상한은 러너의 DEFAULT_CONCURRENCY 가 단일 출처다. env 는 양수일 때만 그것을 덮는다
  // (0·빈값·비숫자는 무시). Env overrides the runner default only when positive.
  ...(Number(process.env.OPEN_ALIVE_TICKET_CONCURRENCY) > 0
    ? { concurrency: Number(process.env.OPEN_ALIVE_TICKET_CONCURRENCY) }
    : {}),
});
if (!process.env.OPEN_ALIVE_TICKET_ROOTS) {
  // bypassPermissions is RCE-equivalent; the ticket routes are loopback-only
  // (see httpRouter) and this warns that no cwd allowlist is narrowing them.
  console.warn(
    '[tickets] OPEN_ALIVE_TICKET_ROOTS is unset — autonomous agents may run in any cwd. ' +
      'Ticket routes are loopback-only; set an allowlist to further restrict.',
  );
}

// ── Orchestration backends ───────────────────────────────────────────────────
// litellm is the first sub-agent delegation target; its key lives in server env
// only (never sent to the browser). The registry powers the onboarding surface.
// PATHEXT-aware on Windows (`claude.cmd`, `codex.cmd`).
function findOnPath(bin: string): string | null {
  return findCli(bin);
}
const backendRegistry = createBackendRegistry({
  getLitellm: () => gateway.client,
  findClaude: () => findOnPath('claude'),
  refreshClaude: () => claudeModels.refresh(),
  refreshCodex: () => codexModels.refresh(),
});
// Background refresh so the ticket picker shows the current models without the
// user opening Settings. Failure is fine: the cache or fallback ids stay.
void claudeModels.refresh().then((r) => {
  if (r.ok) {
    console.log(`[claude] ${r.snapshot.version ?? ''} models: ${r.snapshot.probed.map((t) => r.snapshot.models[t]).join(', ')}`);
  } else {
    console.log(`[claude] model check skipped: ${r.error}`);
  }
});
void codexModels.refresh().then((r) => {
  console.log(r.ok ? `[codex] ${r.snapshot.version ?? ''} models: ${r.snapshot.models.map((m) => m.id).join(', ')}` : `[codex] not available: ${r.error}`);
});

/**
 * Projects a remote device may target: the ticket roots themselves when they
 * are checkouts, otherwise their immediate git subdirectories. This is the
 * whole reason `/api/fs/browse` can stay closed remotely — the app needs a cwd
 * to offer, not the ability to read the disk.
 */
async function listRemoteProjects(): Promise<Array<{ path: string; name: string }>> {
  const found = new Map<string, string>();
  for (const root of remoteAccess.ticketRoots) {
    if (existsSync(join(root, '.git'))) {
      found.set(root, getProjectName(root) ?? basename(root));
      continue;
    }
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await readdir(root, { withFileTypes: true, encoding: 'utf-8' });
    } catch {
      // A root that no longer exists is skipped, not fatal: the operator may
      // have listed several machines' worth of paths in one env file.
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(root, entry.name);
      if (existsSync(join(path, '.git'))) found.set(path, getProjectName(path) ?? entry.name);
    }
  }
  return [...found.entries()].map(([path, name]) => ({ path, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Branch list for one allowlisted project. Anything outside the roots throws. */
async function listRemoteBranches(cwd: string): Promise<unknown> {
  if (!isCwdAllowed(cwd, remoteAccess.ticketRoots)) throw new Error('cwd is not in the ticket-root allowlist');
  return listBranches(cwd);
}

/**
 * The extra hurdle a ticket from a device has to clear. Local tickets are held
 * to the cwd allowlist at creation (the runner would reject them later anyway,
 * but minutes later and as a failed ticket). SSH tickets are refused outright
 * unless the operator named the host — otherwise a device token would reach
 * every machine this one can ssh to.
 */
function validateRemoteTicketCreate(input: { cwd: string; location?: { kind: string; ssh?: { host: string } } }): string | null {
  if (input.location?.kind === 'ssh') {
    const host = input.location.ssh?.host;
    if (!host || !remoteAccess.sshHosts.includes(host)) {
      return '이 호스트로는 원격 티켓을 만들 수 없습니다. OPEN_ALIVE_REMOTE_SSH_HOSTS 에 추가하세요.';
    }
    return null;
  }
  if (!isCwdAllowed(input.cwd, remoteAccess.ticketRoots)) {
    return '티켓 루트 허용 목록에 없는 작업 디렉터리입니다';
  }
  return null;
}

// One lockout counter for the HTTP API and the /ws upgrade: otherwise token
// guesses sent over the socket are never rate-limited.
const authLimiter = createAuthLimiter();

// Every 30s: drop sessions whose Claude process is gone. One kill(pid, 0) per
// tracked session — no child process, no I/O. Reversible: the session's next
// hook event (if it was somehow still alive) recreates it.
const LIVENESS_SWEEP_MS = 30_000;
const livenessTimer = sessionLiveness
  ? setInterval(() => {
    for (const sessionId of sessionLiveness.findDead(store.getAllAgents())) {
      const timer = despawnTimers.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        despawnTimers.delete(sessionId);
      }
      if (removeAgent(sessionId)) console.log(`[liveness] ${sessionId}: process gone without SessionEnd, removed`);
    }
  }, LIVENESS_SWEEP_MS)
  : null;
livenessTimer?.unref();

const httpServer = createHttpServer({
  onEvent,
  noteHookProcess: sessionLiveness
    ? (sessionId, pid, host) => sessionLiveness.note(sessionId, pid, host)
    : undefined,
  getSnapshot,
  runs: runStore,
  remoteAccess,
  authLimiter,
  remoteProjects: listRemoteProjects,
  remoteBranches: listRemoteBranches,
  tickets: {
    // Reject a bad cwd up front with a clear message. Without this, a
    // nonexistent/relative cwd fails deep in spawn as a cryptic ENOENT
    // ("failed to spawn claude").
    validateCwd: (cwd, isRemote) => {
      if (!isAbsolute(cwd)) {
        return isRemote
          ? '원격 경로는 절대 경로여야 합니다 (예: /Users/dev/project). "~" 는 확장되지 않습니다.'
          : '작업 디렉터리는 절대 경로여야 합니다 (예: /Users/you/project)';
      }
      // Remote (ssh) paths live on another machine — don't stat the local fs.
      // The runner validates the remote directory over SSH (`ssh test -d`).
      if (isRemote) return null;
      try {
        if (!statSync(cwd).isDirectory()) return '작업 디렉터리가 디렉터리가 아닙니다';
      } catch {
        return `작업 디렉터리가 없습니다: ${cwd}`;
      }
      return null;
    },
    validateRemoteCreate: validateRemoteTicketCreate,
    list: () => ticketStore.list(),
    create: async (input) => {
      const ticket = await ticketStore.create(input);
      ticketRunner.enqueue(ticket);
      broadcaster.broadcast({ type: 'ticket:update', ticket });
      // Mirror at creation, not first state change. A queued ticket waiting on
      // a concurrency slot used to have no run at all, so with a sidebar filter
      // active the board could not prove which repo it belonged to and dropped
      // it — the ticket looked like it was never created.
      void mirrorTicket(ticket);
      return ticket;
    },
    retry: (id) => ticketRunner.retry(id),
    reply: (id, prompt) => ticketRunner.reply(id, prompt),
    cancel: (id) => ticketRunner.cancel(id),
    remove: async (id) => {
      const ok = await ticketStore.remove(id);
      if (!ok) return false;
      // A deleted ticket must take its run with it. `close` would be wrong here
      // — there is no outcome — and leaving the run behind kept the sidebar
      // offering actions on a ticket that no longer exists.
      const runId = `ticket:${id}`;
      if (runStore.remove(runId)) broadcaster.broadcast({ type: 'run:removed', runId });
      broadcaster.broadcast({ type: 'ticket:removed', ticketId: id });
      return true;
    },
    evaluate: async (id, input) => {
      // Ensure a record exists first: tickets that settled before the eval loop
      // (or on an older server) have no record yet, so seed one from the ticket
      // before applying the human label.
      if (!evalStore.get(id)) {
        const ticket = ticketStore.get(id);
        if (ticket) await evalStore.upsertFromTicket(ticket);
      }
      const evaluation = await evalStore.setLabel(id, input);
      if (evaluation) {
        broadcaster.broadcast({ type: 'evaluation:update', evaluation });
        // Evaluating a ticket IS filing it away — the board moves the card to
        // 종료. Close the mirrored run in the same breath so the sidebar's
        // unfinished count and the board agree on what is still open.
        const ticket = ticketStore.get(id);
        if (ticket) fileEvaluatedRun(ticket);
      }
      return evaluation;
    },
    setReflected: async (id, reflected) => {
      const evaluation = await evalStore.setReflected(id, reflected);
      if (evaluation) broadcaster.broadcast({ type: 'evaluation:update', evaluation });
      return evaluation;
    },
    guideFor: (route) => evalStore.guideFor(route),
    listEvaluations: () => evalStore.list(),
  },
  renameAgent,
  removeAgent,
  getStats: () => store.getStats(),
  getCompletedArchive,
  getUsageRecords: () => usageRecordsCache.get(),
  getProjectNames,
  saveProjectName,
  removeProjectName,
  accessSettings: createAccessSettings({ envFile: SERVER_ENV_FILE, env: process.env, config: remoteAccess }),
  mobileSettings: createMobileSettings({
    envFile: SERVER_ENV_FILE,
    config: remoteAccess,
    port: PORT,
    probeTailscale: probeTailscaleCli,
    // Under launchd autostart (KeepAlive) any exit is respawned, so a deliberate exit is a restart.
    ...(process.env.XPC_SERVICE_NAME === 'com.openalive.server'
      ? { restart: () => setTimeout(() => process.exit(75), 300) }
      : {}),
  }),
  gatewaySettings: createGatewaySettings({
    envFile: SERVER_ENV_FILE,
    modelsFile: process.env.OA_DELEGATE_MODELS_FILE?.trim() && process.env.OA_DELEGATE_MODELS_FILE.trim() !== 'builtin'
      ? process.env.OA_DELEGATE_MODELS_FILE.trim()
      : MODELS_FILE,
    env: process.env,
    onApply: () => {
      reloadDelegateCatalog(process.env);
      rebuildGateway();
      console.log('[gateway] settings saved from the dashboard — gateway client reloaded');
    },
  }),
  claudeModels: () => ({ models: claudeModels.current() }),
  codexModels: {
    list: () => ({ models: codexModels.get().models }),
    has: (id) => codexModels.has(id),
  },
  backends: {
    list: () => backendRegistry.list(),
    check: async (id: string) =>
      id === 'claude-local' || id === 'codex-local' || id === 'litellm' || id === 'ssh' ? backendRegistry.check(id) : null,
  },
  // Local git branch management for the ticket composer. Every operation
  // re-resolves the checkout afterwards and re-mirrors its tickets, so the
  // sidebar's branch label follows the checkout instead of lagging behind it.
  git: {
    list: (cwd) => listBranches(cwd),
    switch: async (cwd, name) => {
      const result = await switchBranch(cwd, name);
      if (result.ok) await refreshAfterCheckout(cwd);
      return result;
    },
    create: async (cwd, name, from) => {
      const result = await createBranch(cwd, name, from);
      if (result.ok) await refreshAfterCheckout(cwd);
      return result;
    },
    remove: async (cwd, name) => {
      const result = await deleteBranch(cwd, name);
      if (result.ok) await refreshAfterCheckout(cwd);
      return result;
    },
  },
  sshBrowse: async (target, path) => {
    try {
      return await sshListDirs(target, path);
    } catch (e) {
      return { error: e instanceof Error ? e.message : 'ssh browse failed' };
    }
  },
  workspaceTree: canonicalPipeline.enabled ? () => canonicalPipeline.tree() : undefined,
  sessionConversation: canonicalPipeline.enabled
    ? (sessionId, cursor) => canonicalPipeline.conversation(sessionId, cursor)
    : undefined,
  sessionTerminal: canonicalPipeline.enabled
    ? (sessionId) =>
        resolveSessionTerminal(sessionId, {
          findProviderRef: (id) => canonicalPipeline.findProviderRef(id),
          // The managed registry is what remembers which tab owned a session.
          findTabId: (claudeSessionId) =>
            getManagedSessions().find((r) => r.claudeSessionId === claudeSessionId)?.tabId,
          isLive: (tabId) => terminalManager.isLive(tabId),
        })
    : undefined,
  promptRouter: (req, res) => {
    if (!promptSubsystem) {
      // Explicit over a confusing 404: the route exists, the subsystem does not.
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'prompt subsystem unavailable', detail: 'see server logs' }));
      return;
    }
    promptSubsystem.fastify.routing(req, res);
  },
  onProjectNamesChanged: () => {
    // Push the new map to every connected client so the sidebar & tabs update instantly.
    broadcaster.broadcast({ type: 'project:names', names: getProjectNames() });
    // Also refresh the display name of every live agent whose cwd has a project name now.
    for (const agent of store.getAllAgents()) {
      const desired = agent.cwd ? getProjectName(agent.cwd) : undefined;
      if (desired !== undefined && desired !== agent.displayName) {
        const ok = store.renameAgent(agent.sessionId, desired);
        if (ok) {
          broadcaster.broadcast({ type: 'agent:rename', sessionId: agent.sessionId, name: desired });
        }
      }
    }
  },
});
// Server-owned terminals, keyed by stable tabId and decoupled from the WS.
// `send` forward-references `broadcaster` (assigned just below); it's only
// invoked at message time, long after both are initialised.
const terminalManager = new TerminalManager({
  send: (ws, m) => broadcaster.send(ws, m),
  // A pty exiting (or failing to spawn) makes its session resumable — tell every
  // connected client immediately instead of waiting for an unrelated event.
  onTerminalExit: () => broadcastResumable(),
  // A Claude tab working on an account: re-read that account's usage once it settles.
  onOutput: (meta) => {
    if (meta.claudeAccount) claudeAccounts.nudge(meta.claudeAccount);
  },
});

// Throttles lastActive persistence per tab so active typing doesn't hammer disk.
const lastTouchAt = new Map<string, number>();
const TOUCH_THROTTLE_MS = 15_000;

// Claude subscription usage windows (5h / 7d / model-scoped), the same numbers
// `/usage` reports, asked of `claude -p /usage` (token endpoint as fallback).
// 15 min cadence; a failed poll keeps the values flagged stale (shown as a fetch
// failure) instead of clearing them (see UsageLimitsPoller's failure policy). Declared before the
// broadcaster because `getUsageLimits` runs on the first client connect.
const usagePoller = new UsageLimitsPoller({ cacheFile: join(ALIVE_DIR, 'usage-cache.json') });
// Codex usage: its session logs every 60s, and Codex's own account reading
// every 15 min, which also counts use from other machines (see codexUsage.ts).
let codexUsage: import('@open-alive/core').CodexUsage | null = null;
/** Claude + Codex in one snapshot; Claude fields are empty until its first poll. */
function combinedUsage(): import('@open-alive/core').UsageLimitsSnapshot | null {
  const claude = usagePoller.latest();
  const accounts = claudeAccounts.usageSummary();
  if (!claude && !codexUsage && !accounts) return null;
  const base = claude ?? { fiveHour: null, sevenDay: null, scopedWeekly: [], fetchedAt: 0, stale: false };
  if (!accounts) return { ...base, codex: codexUsage };
  // With rotation the Claude chip shows the account new runs go to. The default
  // login keeps the header poller's own snapshot (it carries the stale flag);
  // another account shows the pool's last read of it.
  const defaultName = claudeAccounts.accounts.find((a) => a.configDir === null)?.name;
  const active = accounts.accounts.find((a) => a.name === accounts.active);
  const top =
    !active || active.name === defaultName
      ? base
      : { fiveHour: active.fiveHour, sevenDay: active.sevenDay, scopedWeekly: active.scopedWeekly, fetchedAt: active.fetchedAt, stale: false };
  return { ...top, codex: codexUsage, claudeAccounts: accounts };
}

/**
 * Account for a dashboard Claude tab. Rotation off, a non-Claude tab or an SSH
 * tab → none (the process inherits the server's login). Otherwise: the account
 * the client asked for; else the one this tab last ran on while it is still
 * usable (a resume after a restart stays put); else the account new runs go to.
 */
function terminalAccount(tabId: string, mode: string, source: string, requested?: string): string | undefined {
  if (!claudeAccounts.enabled || mode !== 'claude' || source === 'ssh') return undefined;
  if (requested && claudeAccounts.has(requested)) return requested;
  const previous = getManagedSession(tabId)?.claudeAccount;
  if (previous && claudeAccounts.has(previous) && claudeAccounts.isUsable(previous)) return previous;
  return claudeAccounts.pick() ?? previous ?? claudeAccounts.accounts[0]?.name;
}

/**
 * Reopen a Claude tab's conversation on another account, in the same tab: the
 * running `claude` is replaced by `claude --resume <id>` under that account's
 * login. A session that never wrote a transcript (nothing said yet) starts
 * fresh with the same id instead, since `--resume` would find nothing.
 */
async function switchTerminalAccount(ws: import('ws').WebSocket, tabId: string, account: string): Promise<void> {
  if (!claudeAccounts.enabled || !claudeAccounts.has(account)) return;
  const meta = terminalManager.meta(tabId);
  const rec = getManagedSession(tabId);
  const sessionId = meta?.claudeSessionId ?? rec?.claudeSessionId;
  if (!sessionId || (meta && (meta.mode !== 'claude' || meta.source === 'ssh' || meta.claudeVariant !== 'claude'))) return;
  const from = meta?.claudeAccount ?? rec?.claudeAccount;
  if (from !== account) await claudeAccounts.transferSession(sessionId, from, account).catch(() => {});
  const resumable = await claudeAccounts.hasSession(sessionId, account);
  const cwd = meta?.cwd ?? rec?.cwd;
  const displayName = meta?.displayName ?? rec?.displayName;
  terminalManager.replace(ws, {
    tabId,
    cwd,
    mode: 'claude',
    source: 'local',
    claudeVariant: 'claude',
    // Same permission mode the tab was opened with; a tab with no live process keeps prompts on.
    skipPermissions: meta?.skipPermissions === true,
    ...(resumable ? { resumeSessionId: sessionId } : { claudeSessionId: sessionId }),
    displayName,
    claudeAccount: account,
    extraEnv: claudeAccounts.envFor(account),
  });
  managedSessionIds.add(sessionId);
  const now = Date.now();
  saveManagedSession({
    tabId,
    claudeSessionId: sessionId,
    cwd,
    displayName,
    mode: 'claude',
    claudeVariant: 'claude',
    claudeAccount: account,
    createdAt: rec?.createdAt ?? now,
    lastActive: now,
  }).catch((err) => console.error(`[session] failed to persist ${tabId}:`, err));
  console.log(`[accounts] tab ${tabId} reopened on ${account}${resumable ? ' (resumed)' : ' (new session)'}`);
}

const broadcaster = new WSBroadcaster({
  getSnapshot,
  remoteTerminalLevel: remoteAccess.terminalLevel,
  getUsageLimits: () => combinedUsage(),
  getRunTree: () => runStore.tree(),
  getTickets: () => ticketStore.list(),
  onClientMessage: (ws, msg) => {
    if (msg.type === 'terminal:spawn') {
      // Idempotent: a spawn for a tab we already own is treated as a reattach.
      if (terminalManager.has(msg.tabId)) {
        terminalManager.attach(msg.tabId, ws);
        return;
      }
      // Remember every Claude session UUID we mint or resume so the hook handler can
      // distinguish UI-spawned sessions from external CLI invocations.
      if (msg.claudeSessionId) managedSessionIds.add(msg.claudeSessionId);
      if (msg.resumeSessionId) managedSessionIds.add(msg.resumeSessionId);
      // `claude agents` can't echo our session id back via --session-id, so no
      // real SessionStart hook ever matches this tab. Register a placeholder
      // agent now so the sidebar shows it grouped by project, consistent with
      // the terminal session. (No-op for the normal `claude` variant.)
      const placeholder = buildSpawnPlaceholderEvent(msg);
      if (placeholder) onEvent(placeholder);
      // If the client didn't supply a displayName, fall back to the stored project name for this cwd.
      // This is what makes the Claude CLI /resume picker, sidebar, and tab label all share one name.
      const resolvedDisplayName =
        msg.displayName ?? (msg.cwd ? getProjectName(msg.cwd) : undefined);
      const account = terminalAccount(msg.tabId, msg.mode ?? 'claude', msg.source ?? 'local', msg.claudeAccount);
      terminalManager.create(ws, {
        tabId: msg.tabId,
        cwd: msg.cwd,
        mode: msg.mode ?? 'claude',
        source: msg.source ?? 'local',
        claudeVariant: msg.claudeVariant ?? 'claude',
        skipPermissions: msg.skipPermissions,
        initialCommand: msg.initialCommand,
        claudeSessionId: msg.claudeSessionId,
        resumeSessionId: msg.resumeSessionId,
        displayName: resolvedDisplayName,
        localModel: msg.localModel,
        ...(account ? { claudeAccount: account, extraEnv: claudeAccounts.envFor(account) } : {}),
      });
      // A resumed tab moving to another account needs its transcript there.
      const prevAccount = getManagedSession(msg.tabId)?.claudeAccount;
      if (account && msg.resumeSessionId && prevAccount && prevAccount !== account) {
        void claudeAccounts.transferSession(msg.resumeSessionId, prevAccount, account).catch(() => {});
      }
      // Persist Claude (non-SSH) sessions so they can be resumed after a restart.
      const effectiveClaudeId = msg.resumeSessionId ?? msg.claudeSessionId;
      if ((msg.mode ?? 'claude') === 'claude' && msg.source !== 'ssh' && effectiveClaudeId) {
        const now = Date.now();
        saveManagedSession({
          tabId: msg.tabId,
          claudeSessionId: effectiveClaudeId,
          cwd: msg.cwd,
          displayName: resolvedDisplayName,
          mode: 'claude',
          claudeVariant: msg.claudeVariant ?? 'claude',
          ...(account ? { claudeAccount: account } : {}),
          createdAt: now,
          lastActive: now,
        }).catch((err) => console.error(`[session] failed to persist ${msg.tabId}:`, err));
        lastTouchAt.set(msg.tabId, now);
      }
      broadcastResumable();
    } else if (msg.type === 'terminal:attach') {
      // Reattach after a browser refresh. Alive → restore scrollback; gone → dormant.
      const result = terminalManager.attach(msg.tabId, ws);
      if (result === 'missing') {
        const rec = getManagedSession(msg.tabId);
        if (rec) {
          broadcaster.send(ws, {
            type: 'terminal:dormant',
            tabId: rec.tabId,
            claudeSessionId: rec.claudeSessionId,
          });
        } else {
          // No live pty and no persisted record (record lost/evicted, or the tab
          // predates persistence). Always reply so the client isn't left with a
          // blank terminal — it resumes from its own persisted claudeSessionId.
          broadcaster.send(ws, { type: 'terminal:missing', tabId: msg.tabId });
        }
      }
    } else if (msg.type === 'terminal:switch-account') {
      void switchTerminalAccount(ws, msg.tabId, msg.account);
    } else if (msg.type === 'terminal:input') {
      terminalManager.input(msg.tabId, msg.data);
      const now = Date.now();
      const prev = lastTouchAt.get(msg.tabId) ?? 0;
      if (now - prev > TOUCH_THROTTLE_MS && getManagedSession(msg.tabId)) {
        lastTouchAt.set(msg.tabId, now);
        touchManagedSession(msg.tabId, now).catch((err) =>
          console.error(`[session] failed to touch ${msg.tabId}:`, err),
        );
      }
    } else if (msg.type === 'terminal:resize') {
      terminalManager.resize(msg.tabId, msg.cols, msg.rows);
    } else if (msg.type === 'terminal:close') {
      // Drop the session UUID from the provenance set so it doesn't grow for the
      // life of the process — the record's claudeSessionId is the only handle to it.
      const rec = getManagedSession(msg.tabId);
      if (rec) managedSessionIds.delete(rec.claudeSessionId);
      terminalManager.close(msg.tabId);
      removeManagedSession(msg.tabId).catch((err) =>
        console.error(`[session] failed to remove ${msg.tabId}:`, err),
      );
      lastTouchAt.delete(msg.tabId);
      // Every screen drops the tab — otherwise the desktop keeps it and resumes
      // the session on its next reload.
      broadcaster.broadcast({ type: 'terminal:closed', tabId: msg.tabId });
      broadcastResumable();
    }
  },
  onClientDisconnect: (ws) => {
    // Drop this client's subscriptions only — ptys keep running so a refresh
    // (or another browser) can reattach and replay the scrollback.
    terminalManager.detachClient(ws);
  },
});

// Catalog signals can now reach clients; anything emitted during boot was dropped.
catalogSignal.connect((message) => broadcaster.broadcast(message));

// Push every run change to connected clients. Without this the sidebar would
// only be correct at connect time — a ticket finishing, or someone closing a
// run in another tab, would not reach anyone until a reload.
runStore.subscribe((run) => {
  broadcaster.broadcast({ type: 'run:update', run });
});

httpServer.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url ?? '/', `http://${req.headers.host}`);
  if (pathname !== '/ws') {
    socket.destroy();
    return;
  }
  // Origin alone guarded this socket while the server was loopback-only. It is
  // not enough once the port is reachable: a native client sends no Origin, and
  // this socket accepts `terminal:spawn`.
  const decision = authorizeUpgrade(
    { headers: req.headers, remoteAddress: req.socket.remoteAddress, port: PORT },
    remoteAccess,
    authLimiter,
  );
  if (!decision.ok) {
    console.warn(`[ws] rejected upgrade (${decision.reason})`);
    socket.destroy();
    return;
  }
  broadcaster.handleUpgrade(req, socket, head, { remote: decision.remote });
});

// Host CPU/RAM metrics poller. 2s cadence is smooth for a header indicator without
// meaningful CPU cost (os.cpus() + os.freemem() are cheap syscalls).
const metricsPoller = new SystemMetricsPoller(2000);
metricsPoller.subscribe((snapshot) => {
  broadcaster.broadcast({
    type: 'system:metrics',
    cpu: snapshot.cpu,
    memUsed: snapshot.memUsed,
    memTotal: snapshot.memTotal,
    timestamp: snapshot.timestamp,
  });
});
metricsPoller.start();

usagePoller.subscribe(() => {
  const usage = combinedUsage();
  if (usage) broadcaster.broadcast({ type: 'system:usage', usage });
});
usagePoller.start();
// The header poller already reads the default login's `/usage`; feed it to the
// rotation instead of asking twice. The pool polls the other accounts itself.
if (claudeAccounts.enabled && claudeAccounts.accounts.some((a) => a.configDir === null)) {
  const defaultName = claudeAccounts.accounts.find((a) => a.configDir === null)?.name ?? DEFAULT_ACCOUNT_NAME;
  usagePoller.subscribe((snapshot) => claudeAccounts.noteUsage(defaultName, snapshot));
}
// Account usage or availability changed (a poll, a bench, a reset): refresh the header.
claudeAccounts.subscribe(() => {
  const usage = combinedUsage();
  if (usage) broadcaster.broadcast({ type: 'system:usage', usage });
});
claudeAccounts.start();
const CODEX_LIVE_USAGE_MS = 15 * 60_000;
let codexLogUsage: import('@open-alive/core').CodexUsage | null = null;
let codexLiveUsage: import('@open-alive/core').CodexUsage | null = null;
let codexLiveFailed = false;
const publishCodexUsage = () => {
  const newest = newerCodexUsage(codexLogUsage, codexLiveUsage);
  const next = newest ? { ...newest, stale: codexLiveFailed } : null;
  if (JSON.stringify(next) === JSON.stringify(codexUsage)) return;
  codexUsage = next;
  const usage = combinedUsage();
  if (usage) broadcaster.broadcast({ type: 'system:usage', usage });
};
const pollCodexUsage = async () => {
  codexLogUsage = await readCodexUsage();
  publishCodexUsage();
};
const pollCodexLiveUsage = async () => {
  // A failed call keeps the last live reading (the logs may still overtake it)
  // and flags it stale, so the chip says the read failed.
  const live = await fetchCodexUsageLive();
  codexLiveFailed = live === null;
  codexLiveUsage = live ?? codexLiveUsage;
  publishCodexUsage();
};
void pollCodexUsage();
void pollCodexLiveUsage();
const codexUsageTimer = setInterval(() => void pollCodexUsage(), 60_000);
codexUsageTimer.unref();
const codexLiveUsageTimer = setInterval(() => void pollCodexLiveUsage(), CODEX_LIVE_USAGE_MS);
codexLiveUsageTimer.unref();

// Start the prompt-worker queue consumer in-process. No pidfile, no fork:
// the worker shares the server process lifecycle. Errors inside the loop
// are logged but never bubble up to take the server down.
const stopWorkerLoop = startWorkerLoop();

// Reconcile tickets left in flight by a previous run: in-flight → failed
// (interrupted, not reattachable), queued → re-scheduled. Runs now that the
// broadcaster exists so state changes reach connected clients.
void ticketRunner.recover();

// Bound to one interface (e.g. "Tailscale only"): also listen on 127.0.0.1, or
// the hooks and the desktop dashboard — which use localhost — are cut off.
// Same handlers, so every request still goes through the same auth decision.
const loopbackServer = needsLoopbackListener(HOST) ? createHttpListener() : null;
if (loopbackServer) {
  loopbackServer.on('request', (req, res) => httpServer.emit('request', req, res));
  loopbackServer.on('upgrade', (req, socket, head) => httpServer.emit('upgrade', req, socket, head));
  loopbackServer.on('error', (err) => {
    console.warn(`[server] could not also listen on 127.0.0.1:${PORT} (${(err as Error).message}) — hooks on this machine cannot reach the server`);
  });
  loopbackServer.listen(PORT, '127.0.0.1', () => console.log(`[server] also bound to 127.0.0.1:${PORT}`));
}

httpServer.listen(PORT, HOST, () => {
  console.log(`
  ╔══════════════════════════════════════╗
  ║        open-alive server           ║
  ║                                      ║
  ║  HTTP:  http://localhost:${PORT}       ║
  ║  WS:    ws://localhost:${PORT}/ws      ║
  ╚══════════════════════════════════════╝
  `);
  console.log(`[server] bound to ${HOST}:${PORT}`);
  if (remoteAccess.enabled) {
    // Names, never values.
    const labels = remoteAccess.tokens.map((t) => t.label).join(', ');
    console.log(`[server] remote access ON — device tokens: ${labels}`);
    console.log(`[server] ticket roots: ${remoteAccess.ticketRoots.join(', ')}`);
    console.log(`[server] remote terminal: ${remoteAccess.terminalLevel}`);
    if (remoteAccess.terminalLevel === 'shell') {
      console.warn(
        '[server] OPEN_ALIVE_REMOTE_TERMINAL=shell — a device token can start a shell on this ' +
          'machine. Revoke it (open-alive token revoke <label>) and restart if a device is lost.',
      );
    }
    if (remoteAccess.trustLoopback) {
      console.warn(
        '[server] OPEN_ALIVE_TRUST_LOOPBACK=1 — anything reaching this server through a local ' +
          'proxy or SSH forward is treated as local and needs no token.',
      );
    }
  }
});

// Ignore SIGHUP so the server survives terminal close (daemon mode)
process.on('SIGHUP', () => {});

process.on('SIGINT', () => {
  console.log('\n[server] shutting down...');
  // terminals cleaned up via onClientDisconnect
  for (const timer of despawnTimers.values()) clearTimeout(timer);
  despawnTimers.clear();
  if (livenessTimer) clearInterval(livenessTimer);
  metricsPoller.stop();
  usagePoller.stop();
  claudeAccounts.stop();
  clearInterval(codexUsageTimer);
  clearInterval(codexLiveUsageTimer);
  stopWorkerLoop();
  canonicalPipeline.close();
  promptSubsystem?.fastify.close().catch(() => {});
  promptSubsystem?.close();
  broadcaster.close();
  httpServer.close();
  loopbackServer?.close();
  process.exit(0);
});
