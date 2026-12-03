import type { AgentInfo, AgentState, CompletedSession, ToolAnimation } from '../events/types.js';
import type { AgentStats, EventLogEntry } from '../state/sessionStore.js';
import type { Ticket } from '../tickets/types.js';
import type { TicketEvaluation } from '../tickets/evaluation.js';
import type { Run, RunTree } from '../runs/types.js';
import type { UsageLimitsSnapshot } from '../usage/rateLimits.js';

/** `claude` / `codex` start that agent CLI in a login shell; `shell` is a plain interactive shell. */
export type TerminalMode = 'claude' | 'codex' | 'shell';
export type TerminalSource = 'local' | 'ssh';

export type SSHErrorKind =
  | 'permission-denied'
  | 'connection-refused'
  | 'dns'
  | 'timeout'
  | 'host-key'
  | 'host-key-changed'
  | 'unknown';

/**
 * A managed Claude session that the server spawned and persisted to disk, but
 * whose pty is no longer running (server was restarted). The UI can offer to
 * resume it via `claude --resume <claudeSessionId>`.
 */
export interface ResumableSession {
  tabId: string;
  claudeSessionId: string;
  cwd?: string;
  displayName?: string;
  mode: TerminalMode;
  claudeVariant: 'claude' | 'agents';
  lastActive: number;
}

export type WSServerMessage =
  /**
   * Canonical (v2) catalog invalidation. Carries no payload on purpose: the tree
   * is fetched over HTTP, so the socket protocol never has to version the read
   * model. Clients that do not know this type ignore it.
   */
  | { type: 'v2:catalog-changed' }
  | { type: 'agent:spawn'; agent: AgentInfo }
  | { type: 'agent:despawn'; sessionId: string }
  | { type: 'agent:state'; sessionId: string; state: AgentState; tool: string | null; animation: ToolAnimation | null; timestamp: number }
  | { type: 'agent:prompt'; sessionId: string; prompt: string }
  | { type: 'agent:rename'; sessionId: string; name: string | null }
  | { type: 'agent:completed'; session: CompletedSession }
  | { type: 'event:new'; entry: EventLogEntry }
  | { type: 'stats:update'; stats: AgentStats }
  | { type: 'snapshot'; agents: AgentInfo[]; recentEvents: EventLogEntry[]; completedSessions: CompletedSession[]; stats: AgentStats; resumableSessions: ResumableSession[] }
  | { type: 'system:heartbeat'; timestamp: number }
  | { type: 'system:metrics'; cpu: number; memUsed: number; memTotal: number; timestamp: number }
  | { type: 'system:usage'; usage: UsageLimitsSnapshot }
  | { type: 'terminal:output'; tabId: string; data: string }
  | { type: 'terminal:exited'; tabId: string; exitCode: number }
  // A client closed this terminal on purpose (`terminal:close`). Sent to every
  // client so the other screens drop the tab too, instead of resuming it later.
  | { type: 'terminal:closed'; tabId: string }
  | { type: 'terminal:ssh-error'; tabId: string; kind: SSHErrorKind; line: string }
  // Sent in response to `terminal:attach` when the pty is still alive: replays
  // the scrollback ring buffer so the reattaching browser restores its screen.
  | { type: 'terminal:restore'; tabId: string; data: string }
  // The pty's grid, sent before a restore and after every resize. Viewers that
  // do not own the size (the phone) render at it instead of reflowing.
  | { type: 'terminal:size'; tabId: string; cols: number; rows: number }
  // Sent in response to `terminal:attach` when the pty is gone (server restart).
  // The UI can offer to resume the conversation via `claude --resume`.
  | { type: 'terminal:dormant'; tabId: string; claudeSessionId: string }
  // Sent in response to `terminal:attach` when the server has neither a live pty
  // nor a persisted record for this tab (its managed-session record was lost or
  // predates persistence). The client resumes from its OWN persisted
  // claudeSessionId so a restored tab is never left blank.
  | { type: 'terminal:missing'; tabId: string }
  // Claude account rotation: which account (OA_CLAUDE_ACCOUNTS name) this tab's
  // `claude` runs on. Sent on spawn, attach and account switch.
  | { type: 'terminal:account'; tabId: string; account: string }
  // The tab's Claude printed its usage-limit message. Advisory: the UI offers to
  // reopen the session on another account; nothing is switched automatically.
  | { type: 'terminal:account-limit'; tabId: string; account?: string; line: string }
  // Broadcast when the set of resumable (dormant) sessions changes.
  | { type: 'sessions:resumable'; sessions: ResumableSession[] }
  | { type: 'project:names'; names: Record<string, string> }
  // Full ticket list, sent on demand (e.g. a newly connected client that opened
  // the Tickets view). Live changes ride on `ticket:update`.
  | { type: 'ticket:snapshot'; tickets: Ticket[] }
  // A single ticket changed state (queued → running → verifying → done/failed).
  // Carries the whole ticket so the client merges without a refetch.
  | { type: 'ticket:update'; ticket: Ticket }
  // A ticket was deleted. Carries only the id — there is no ticket left to send.
  // Without this a deleted ticket lingered on every other client's board and in
  // the sidebar, still offering actions against work that no longer exists.
  | { type: 'ticket:removed'; ticketId: string }
  // An evaluation record was created (ticket settled) or a human label was applied.
  | { type: 'evaluation:update'; evaluation: TicketEvaluation }
  // Repo->worktree->run tree. Sent once on connect; live changes ride on run:update.
  | { type: 'run:snapshot'; tree: RunTree }
  | { type: 'run:update'; run: Run }
  // A run's source was deleted, so the run is gone rather than closed.
  | { type: 'run:removed'; runId: string };

export type WSClientMessage =
  | { type: 'ping' }
  | { type: 'request:snapshot' }
  | {
      type: 'terminal:spawn';
      tabId: string;
      cwd?: string;
      skipPermissions?: boolean;
      mode?: TerminalMode;
      source?: TerminalSource;
      initialCommand?: string;
      /** Which Claude CLI entrypoint to run: `claude` (default) or `claude agents`. Only meaningful when mode is 'claude'. */
      claudeVariant?: 'claude' | 'agents';
      /** UUID to pass via `claude --session-id` so the tab and Claude session are 1:1 matched. */
      claudeSessionId?: string;
      /** Pre-existing Claude session UUID to resume via `claude --resume`. Wins over claudeSessionId. */
      resumeSessionId?: string;
      /** Initial display name passed via `claude -n`. Appears in /resume picker and prompt. */
      displayName?: string;
      /** Codex only: run on the server's local model (`OA_LOCAL_MODEL`, `codex --oss`). */
      localModel?: boolean;
      /**
       * Claude only, with account rotation: run on this account. Absent = the
       * tab's previous account when resuming (if still usable), else the account
       * new runs go to.
       */
      claudeAccount?: string;
    }
  | { type: 'terminal:input'; tabId: string; data: string }
  | { type: 'terminal:resize'; tabId: string; cols: number; rows: number }
  | { type: 'terminal:close'; tabId: string }
  // Reattach to a server-owned terminal after a browser refresh. The server
  // replies with `terminal:restore` (pty alive) or `terminal:dormant` (pty gone).
  | { type: 'terminal:attach'; tabId: string }
  // Reopen this Claude tab's session on another account (`claude --resume` under
  // that account's login), replacing the running process in the same tab.
  | { type: 'terminal:switch-account'; tabId: string; account: string };
