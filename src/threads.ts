import type { AppServerClient, RequestId, ServerRequestMessage } from './appServer.js';

export type TurnStatus = 'inProgress' | 'completed' | 'interrupted' | 'failed';
export type Decision = 'accept' | 'accept_for_session' | 'decline' | 'cancel';

interface CommandRecord {
    id: string;
    command: string;
    status: string;
    exitCode: number | null;
    durationMs: number | null;
    output: string | null;
}

export interface TurnRecord {
    id: string;
    kind: 'turn' | 'review';
    status: TurnStatus;
    startedAt: string;
    /** First progress event that belongs to this turn. */
    firstEventSeq: number;
    completedAt?: string;
    durationMs?: number | null;
    error?: string;
    finalMessage?: string;
    lastAgentMessage?: string;
    review?: string;
    expectsJson: boolean;
    commands: Map<string, CommandRecord>;
    fileChanges: Map<string, string>;
    plan?: { step: string; status: string }[];
    diff?: string;
}

export interface PendingRequest {
    requestId: string;
    rpcId: RequestId;
    method: string;
    kind: 'command' | 'file_change' | 'permissions' | 'user_input' | 'elicitation';
    turnId: string | null;
    params: any;
    createdAt: string;
}

interface EventEntry {
    seq: number;
    at: string;
    text: string;
}

export interface ThreadRecord {
    id: string;
    cwd: string;
    model?: string;
    /** Sandbox mode currently in force, in tool vocabulary (read-only, workspace-write, danger-full-access). */
    sandbox?: string;
    createdAt: string;
    client?: AppServerClient;
    turns: TurnRecord[];
    activeTurnId?: string;
    pending: Map<string, PendingRequest>;
    tokenUsage?: { totalTokens: number; lastTurnTokens: number; modelContextWindow: number | null };
    events: EventEntry[];
    nextSeq: number;
    waiters: Set<() => void>;
}

const MAX_EVENTS = 400;
const MAX_TEXT_IN_EVENT = 400;
const MAX_COMMAND_OUTPUT = 2_000;

function clip(text: string, max: number): string {
    return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more chars]`;
}

function tail(text: string, max: number): string {
    return text.length <= max ? text : `[${text.length - max} earlier chars omitted] …${text.slice(-max)}`;
}

function displayCommand(item: any): string {
    const action = Array.isArray(item.commandActions) ? item.commandActions[0] : undefined;
    if (action && typeof action.command === 'string' && item.commandActions.length === 1) return action.command;
    const command = String(item.command ?? '');
    const wrapped = command.match(/^\S*(?:bash|zsh|sh)\s+-l?c\s+'([\s\S]*)'$/);
    return wrapped ? wrapped[1] : command;
}

const DECISION_WIRE: Record<Decision, string> = {
    accept: 'accept',
    accept_for_session: 'acceptForSession',
    decline: 'decline',
    cancel: 'cancel',
};

export class ThreadManager {
    readonly threads = new Map<string, ThreadRecord>();
    private nextRequestNumber = 1;

    ensureThread(id: string, info: { cwd?: string; model?: string | null } = {}): ThreadRecord {
        let thread = this.threads.get(id);
        if (!thread) {
            thread = {
                id,
                cwd: info.cwd ?? '',
                model: info.model ?? undefined,
                createdAt: new Date().toISOString(),
                turns: [],
                pending: new Map(),
                events: [],
                nextSeq: 1,
                waiters: new Set(),
            };
            this.threads.set(id, thread);
        } else {
            if (info.cwd) thread.cwd = info.cwd;
            if (info.model) thread.model = info.model;
        }
        return thread;
    }

    /** Record a turn returned by turn/start or review/start. Safe if its notifications arrived first. */
    registerTurn(threadId: string, turnId: string, opts: { kind?: 'turn' | 'review'; expectsJson?: boolean } = {}): TurnRecord {
        const thread = this.ensureThread(threadId);
        const turn = this.ensureTurn(thread, turnId);
        if (opts.kind) turn.kind = opts.kind;
        if (opts.expectsJson) turn.expectsJson = true;
        if (turn.status === 'inProgress') thread.activeTurnId = turn.id;
        return turn;
    }

    handleNotification(method: string, params: any): void {
        const threadId: string | undefined = params?.threadId ?? params?.thread?.id;
        if (!threadId) return;
        if (method === 'thread/started') {
            this.ensureThread(threadId, { cwd: params.thread?.cwd, model: params.thread?.model });
            return;
        }
        const thread = this.threads.get(threadId);
        if (!thread) return;

        switch (method) {
            case 'turn/started': {
                const turn = this.ensureTurn(thread, params.turn.id);
                if (turn.status === 'inProgress') thread.activeTurnId = turn.id;
                this.event(thread, 'turn started');
                break;
            }
            case 'item/started':
                if (params.item?.type === 'commandExecution') {
                    const turn = this.ensureTurn(thread, params.turnId);
                    turn.commands.set(params.item.id, {
                        id: params.item.id,
                        command: displayCommand(params.item),
                        status: 'inProgress',
                        exitCode: null,
                        durationMs: null,
                        output: null,
                    });
                    this.event(thread, `running: ${clip(displayCommand(params.item), MAX_TEXT_IN_EVENT)}`);
                }
                break;
            case 'item/completed':
                this.handleItemCompleted(thread, this.ensureTurn(thread, params.turnId), params.item);
                break;
            case 'turn/plan/updated': {
                const turn = this.ensureTurn(thread, params.turnId);
                turn.plan = (params.plan ?? []).map((step: any) => ({ step: step.step, status: step.status }));
                const done = turn.plan!.filter(step => step.status === 'completed').length;
                this.event(thread, `plan updated: ${done}/${turn.plan!.length} steps done`);
                break;
            }
            case 'turn/diff/updated':
                this.ensureTurn(thread, params.turnId).diff = params.diff;
                break;
            case 'thread/tokenUsage/updated':
                thread.tokenUsage = {
                    totalTokens: params.tokenUsage?.total?.totalTokens ?? 0,
                    lastTurnTokens: params.tokenUsage?.last?.totalTokens ?? 0,
                    modelContextWindow: params.tokenUsage?.modelContextWindow ?? null,
                };
                break;
            case 'error': {
                const message = params.error?.message ?? 'unknown error';
                this.event(thread, `error${params.willRetry ? ' (retrying)' : ''}: ${clip(message, MAX_TEXT_IN_EVENT)}`);
                if (!params.willRetry && params.turnId) this.ensureTurn(thread, params.turnId).error = message;
                break;
            }
            case 'turn/completed': {
                const turn = this.ensureTurn(thread, params.turn.id);
                this.finishTurn(thread, turn, params.turn);
                break;
            }
            case 'serverRequest/resolved':
                for (const [key, pending] of thread.pending) {
                    if (pending.rpcId === params.requestId) thread.pending.delete(key);
                }
                break;
            default:
                return;
        }
        this.wake(thread);
    }

    /** Returns false when the request is not one we can surface; the caller answers it with an error. */
    handleServerRequest(client: AppServerClient, message: ServerRequestMessage): boolean {
        const kinds: Record<string, PendingRequest['kind']> = {
            'item/commandExecution/requestApproval': 'command',
            'item/fileChange/requestApproval': 'file_change',
            'item/permissions/requestApproval': 'permissions',
            'item/tool/requestUserInput': 'user_input',
            'mcpServer/elicitation/request': 'elicitation',
        };
        const kind = kinds[message.method];
        const threadId = message.params?.threadId;
        const thread = threadId ? this.threads.get(threadId) : undefined;
        if (!kind || !thread || thread.client !== client) return false;

        const pending: PendingRequest = {
            requestId: `req-${this.nextRequestNumber++}`,
            rpcId: message.id,
            method: message.method,
            kind,
            turnId: message.params.turnId ?? null,
            params: message.params,
            createdAt: new Date().toISOString(),
        };
        thread.pending.set(pending.requestId, pending);
        this.event(thread, `needs response ${pending.requestId}: ${this.describePending(pending)}`);
        this.wake(thread);
        return true;
    }

    /** The app-server process died: every running turn on it is over. */
    handleClientExit(client: AppServerClient, reason: string): void {
        for (const thread of this.threads.values()) {
            if (thread.client !== client) continue;
            thread.client = undefined;
            thread.pending.clear();
            if (thread.activeTurnId) {
                const turn = this.ensureTurn(thread, thread.activeTurnId);
                turn.status = 'failed';
                turn.error = `Codex app-server ${reason}`;
                turn.completedAt = new Date().toISOString();
                thread.activeTurnId = undefined;
                this.event(thread, `turn failed: app-server ${reason}`);
            }
            this.wake(thread);
        }
    }

    /** Build the JSON-RPC result for a pending request, or throw a message the caller can act on. */
    buildResponse(pending: PendingRequest, input: {
        decision?: Decision;
        answers?: Record<string, string | string[]>;
        content?: unknown;
    }): unknown {
        const decision = input.decision;
        switch (pending.kind) {
            case 'command':
            case 'file_change': {
                if (!decision) throw new Error('This request needs a decision.');
                const wire = DECISION_WIRE[decision];
                const offered = this.offeredDecisions(pending);
                if (offered && !offered.includes(decision)) {
                    throw new Error(`Decision "${decision}" is not offered for ${pending.requestId}. Offered: ${offered.join(', ')}.`);
                }
                return { decision: wire };
            }
            case 'permissions': {
                if (!decision) throw new Error('This request needs a decision.');
                if (decision === 'accept' || decision === 'accept_for_session') {
                    const requested = pending.params.permissions ?? {};
                    const granted: Record<string, unknown> = {};
                    if (requested.network) granted.network = requested.network;
                    if (requested.fileSystem) granted.fileSystem = requested.fileSystem;
                    return { permissions: granted, scope: decision === 'accept_for_session' ? 'session' : 'turn' };
                }
                return { permissions: {}, scope: 'turn' };
            }
            case 'user_input': {
                if (!input.answers) throw new Error('This request needs answers: an object mapping each question id to an answer string or list of strings.');
                const answers: Record<string, { answers: string[] }> = {};
                for (const [id, value] of Object.entries(input.answers)) {
                    answers[id] = { answers: Array.isArray(value) ? value : [value] };
                }
                return { answers };
            }
            case 'elicitation': {
                if (!decision) throw new Error('This request needs a decision.');
                const action = decision === 'accept' || decision === 'accept_for_session' ? 'accept' : decision;
                return { action, content: action === 'accept' ? (input.content ?? null) : null, _meta: null };
            }
        }
    }

    wait(thread: ThreadRecord, timeoutMs: number, signal?: AbortSignal): Promise<void> {
        const settled = () => !thread.activeTurnId || thread.pending.size > 0;
        if (timeoutMs <= 0 || settled() || signal?.aborted) return Promise.resolve();
        return new Promise(resolve => {
            const finish = () => {
                clearTimeout(timer);
                thread.waiters.delete(check);
                signal?.removeEventListener('abort', finish);
                resolve();
            };
            const check = () => { if (settled()) finish(); };
            const timer = setTimeout(finish, timeoutMs);
            thread.waiters.add(check);
            signal?.addEventListener('abort', finish, { once: true });
        });
    }

    status(thread: ThreadRecord): string {
        if (thread.pending.size > 0) return 'needs_response';
        if (thread.activeTurnId) return 'running';
        const last = thread.turns[thread.turns.length - 1];
        return last ? last.status : 'idle';
    }

    view(thread: ThreadRecord, opts: { since?: number; includeDiff?: boolean; maxChars?: number } = {}) {
        const maxChars = opts.maxChars ?? 20_000;
        const last = thread.turns[thread.turns.length - 1];
        // Without a cursor, report the latest turn's progress rather than the whole thread's.
        const since = opts.since ?? last?.firstEventSeq ?? 0;
        const firstSeq = thread.events[0]?.seq ?? thread.nextSeq;
        const events = thread.events.filter(event => event.seq >= since).map(event => event.text);
        return {
            threadId: thread.id,
            status: this.status(thread),
            cwd: thread.cwd,
            model: thread.model,
            pendingRequests: [...thread.pending.values()].map(pending => this.pendingView(pending)),
            turn: last ? this.turnView(last, { includeDiff: opts.includeDiff, maxChars }) : null,
            progress: events.length > 60 ? [`… ${events.length - 60} earlier events omitted`, ...events.slice(-60)] : events,
            missedEvents: opts.since !== undefined && Math.max(since, 1) < firstSeq ? firstSeq - Math.max(since, 1) : undefined,
            nextCursor: thread.nextSeq,
            tokenUsage: thread.tokenUsage,
        };
    }

    turnView(turn: TurnRecord, opts: { includeDiff?: boolean; maxChars: number }) {
        // Interim commentary only stands in for an answer once the turn is over.
        const finalMessage = turn.review ?? turn.finalMessage ?? (turn.status === 'inProgress' ? undefined : turn.lastAgentMessage);
        let structuredOutput: unknown;
        if (turn.expectsJson && finalMessage) {
            try { structuredOutput = JSON.parse(finalMessage); } catch { /* left as text */ }
        }
        const commands = [...turn.commands.values()];
        return {
            turnId: turn.id,
            kind: turn.kind,
            status: turn.status,
            durationMs: turn.durationMs ?? undefined,
            error: turn.error,
            finalMessage: finalMessage === undefined ? undefined : tail(finalMessage, opts.maxChars),
            structuredOutput,
            filesChanged: [...turn.fileChanges].map(([file, kind]) => ({ path: file, kind })),
            commands: commands.slice(-40).map(command => ({
                command: clip(command.command, 300),
                status: command.status,
                exitCode: command.exitCode,
                // Output only where it explains a problem; successful output is rarely worth the tokens.
                output: command.status === 'failed' || (command.exitCode ?? 0) !== 0
                    ? (command.output ? tail(command.output, MAX_COMMAND_OUTPUT) : null)
                    : undefined,
            })),
            omittedCommands: commands.length > 40 ? commands.length - 40 : undefined,
            plan: turn.plan,
            diff: opts.includeDiff ? (turn.diff ? tail(turn.diff, opts.maxChars) : '') : undefined,
        };
    }

    private pendingView(pending: PendingRequest) {
        const p = pending.params;
        const base = { requestId: pending.requestId, kind: pending.kind };
        switch (pending.kind) {
            case 'command':
                return {
                    ...base,
                    command: p.command ? displayCommand(p) : undefined,
                    cwd: p.cwd ?? undefined,
                    reason: p.reason ?? undefined,
                    network: p.networkApprovalContext ?? undefined,
                    decisions: this.offeredDecisions(pending) ?? ['accept', 'accept_for_session', 'decline', 'cancel'],
                };
            case 'file_change':
                return {
                    ...base,
                    reason: p.reason ?? undefined,
                    grantRoot: p.grantRoot ?? undefined,
                    files: [...(this.findTurn(pending)?.fileChanges.keys() ?? [])],
                    decisions: this.offeredDecisions(pending) ?? ['accept', 'accept_for_session', 'decline', 'cancel'],
                };
            case 'permissions':
                return { ...base, reason: p.reason ?? undefined, permissions: p.permissions, decisions: ['accept', 'accept_for_session', 'decline'] };
            case 'user_input':
                return {
                    ...base,
                    questions: (p.questions ?? []).map((q: any) => ({
                        id: q.id,
                        header: q.header,
                        question: q.question,
                        options: q.options?.map((o: any) => o.label) ?? undefined,
                        allowsOther: q.isOther || undefined,
                    })),
                    answerWith: 'answers: { "<question id>": "<answer>" }',
                };
            case 'elicitation':
                return {
                    ...base,
                    server: p.serverName,
                    message: p.message,
                    url: p.url ?? undefined,
                    requestedSchema: p.requestedSchema ?? undefined,
                    decisions: ['accept', 'decline', 'cancel'],
                };
        }
    }

    private describePending(pending: PendingRequest): string {
        const p = pending.params;
        switch (pending.kind) {
            case 'command': return `run ${clip(p.command ? displayCommand(p) : 'command', 200)}`;
            case 'file_change': return `apply file changes${p.reason ? ` (${clip(p.reason, 200)})` : ''}`;
            case 'permissions': return `grant extra permissions${p.reason ? ` (${clip(p.reason, 200)})` : ''}`;
            case 'user_input': return `answer ${(p.questions ?? []).length} question(s)`;
            case 'elicitation': return `MCP server ${p.serverName}: ${clip(String(p.message ?? ''), 200)}`;
        }
    }

    /** Decisions the server lists for this request, in this tool's vocabulary. */
    private offeredDecisions(pending: PendingRequest): Decision[] | undefined {
        const available = pending.params.availableDecisions;
        if (!Array.isArray(available)) return undefined;
        const result: Decision[] = [];
        for (const [decision, wire] of Object.entries(DECISION_WIRE) as [Decision, string][]) {
            if (available.includes(wire)) result.push(decision);
        }
        return result;
    }

    private findTurn(pending: PendingRequest): TurnRecord | undefined {
        const thread = this.threads.get(pending.params.threadId);
        return thread?.turns.find(turn => turn.id === pending.turnId);
    }

    private handleItemCompleted(thread: ThreadRecord, turn: TurnRecord, item: any): void {
        switch (item?.type) {
            case 'agentMessage':
                if (item.phase === 'final_answer') {
                    turn.finalMessage = item.text;
                } else {
                    turn.lastAgentMessage = item.text;
                    if (item.text) this.event(thread, `codex: ${clip(item.text, MAX_TEXT_IN_EVENT)}`);
                }
                break;
            case 'commandExecution': {
                const record: CommandRecord = {
                    id: item.id,
                    command: displayCommand(item),
                    status: item.status,
                    exitCode: item.exitCode ?? null,
                    durationMs: item.durationMs ?? null,
                    output: item.aggregatedOutput ?? null,
                };
                turn.commands.set(item.id, record);
                this.event(thread, `command ${record.status}${record.exitCode === null ? '' : ` (exit ${record.exitCode})`}: ${clip(record.command, MAX_TEXT_IN_EVENT)}`);
                break;
            }
            case 'fileChange':
                for (const change of item.changes ?? []) {
                    const kind = change.kind?.type ?? 'update';
                    turn.fileChanges.set(change.path, kind);
                }
                this.event(thread, `file changes ${item.status}: ${(item.changes ?? []).map((c: any) => c.path).join(', ')}`);
                break;
            case 'mcpToolCall':
                this.event(thread, `MCP tool ${item.server}.${item.tool}: ${item.status}`);
                break;
            case 'webSearch':
                this.event(thread, `web search${item.query ? `: ${clip(String(item.query), 200)}` : ''}`);
                break;
            case 'contextCompaction':
                this.event(thread, 'context compacted');
                break;
            case 'exitedReviewMode':
                turn.review = item.review;
                break;
        }
    }

    private finishTurn(thread: ThreadRecord, turn: TurnRecord, wireTurn: any): void {
        turn.status = wireTurn.status ?? 'completed';
        turn.durationMs = wireTurn.durationMs ?? null;
        turn.completedAt = new Date().toISOString();
        if (wireTurn.error?.message) turn.error = wireTurn.error.message;
        for (const item of wireTurn.items ?? []) {
            if (item.type === 'agentMessage' && item.phase === 'final_answer' && !turn.finalMessage) turn.finalMessage = item.text;
            if (item.type === 'exitedReviewMode' && !turn.review) turn.review = item.review;
        }
        for (const [key, pending] of thread.pending) {
            if (pending.turnId === turn.id) thread.pending.delete(key);
        }
        if (thread.activeTurnId === turn.id) thread.activeTurnId = undefined;
        this.event(thread, `turn ${turn.status}${turn.error ? `: ${clip(turn.error, MAX_TEXT_IN_EVENT)}` : ''}`);
    }

    private ensureTurn(thread: ThreadRecord, turnId: string): TurnRecord {
        let turn = thread.turns.find(t => t.id === turnId);
        if (!turn) {
            turn = {
                id: turnId,
                kind: 'turn',
                status: 'inProgress',
                startedAt: new Date().toISOString(),
                firstEventSeq: thread.nextSeq,
                expectsJson: false,
                commands: new Map(),
                fileChanges: new Map(),
            };
            thread.turns.push(turn);
            if (thread.turns.length > 20) thread.turns.shift();
        }
        return turn;
    }

    private event(thread: ThreadRecord, text: string): void {
        thread.events.push({ seq: thread.nextSeq++, at: new Date().toISOString(), text });
        if (thread.events.length > MAX_EVENTS) thread.events.splice(0, thread.events.length - MAX_EVENTS);
    }

    private wake(thread: ThreadRecord): void {
        for (const waiter of [...thread.waiters]) waiter();
    }
}
