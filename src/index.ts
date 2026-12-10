#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { platform } from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';
import { AppServerClient } from './appServer.js';
import { ThreadManager, type ThreadRecord } from './threads.js';

const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 600_000;
const PROGRESS_INTERVAL_MS = 10_000;

const threads = new ThreadManager();
let client: AppServerClient | undefined;
let starting: Promise<AppServerClient> | undefined;

function log(msg: string): void {
    process.stderr.write(`[codex-mcp ${new Date().toISOString()}] ${msg}\n`);
}

function codexCommand(): string {
    const configured = process.env.CODEX_CLI_PATH?.trim() || 'codex';
    if (configured.includes('\0')) throw new Error('Invalid Codex command path');
    return configured;
}

function resolveCwd(cwd?: string): string {
    const resolved = path.resolve(cwd || process.cwd());
    if (!existsSync(resolved)) throw new Error(`Working directory does not exist: ${resolved}`);
    return resolved;
}

/** The shared app-server process, started on first use and restarted if it died. */
async function getClient(): Promise<AppServerClient> {
    if (client && !client.closed) return client;
    starting ??= (async () => {
        const next = new AppServerClient(codexCommand(), VERSION);
        next.on('notification', (method: string, params: unknown) => threads.handleNotification(method, params));
        next.on('request', message => {
            if (!threads.handleServerRequest(next, message)) {
                next.respondError(message.id, -32601, `codex-mcp does not handle ${message.method}`);
            }
        });
        next.on('exit', (reason: string) => {
            log(`app-server ${reason}`);
            threads.handleClientExit(next, reason);
        });
        try {
            await next.start();
        } catch (err) {
            next.close();
            throw new Error(`Could not start "${next.command} app-server": ${errorText(err)}. Check that the Codex CLI is installed and up to date (codex_check), or set CODEX_CLI_PATH.`);
        }
        log(`app-server started (${next.initializeResult?.userAgent ?? 'unknown version'})`);
        client = next;
        return next;
    })().finally(() => { starting = undefined; });
    return starting;
}

type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

const SANDBOX_FROM_WIRE: Record<string, SandboxMode> = {
    readOnly: 'read-only',
    workspaceWrite: 'workspace-write',
    dangerFullAccess: 'danger-full-access',
};

function rememberThread(response: any, connection: AppServerClient): ThreadRecord {
    const thread = threads.ensureThread(response.thread.id, {
        cwd: response.cwd ?? response.thread.cwd,
        model: response.model ?? response.thread.model,
    });
    thread.client = connection;
    if (response.sandbox?.type) thread.sandbox = SANDBOX_FROM_WIRE[response.sandbox.type] ?? response.sandbox.type;
    return thread;
}

/** Turn-level sandbox policy; only needed when the caller changes the sandbox or network access. */
function sandboxPolicy(thread: ThreadRecord, sandbox?: SandboxMode, networkAccess?: boolean): unknown {
    if (sandbox === undefined && networkAccess === undefined) return undefined;
    const mode = sandbox ?? thread.sandbox ?? 'workspace-write';
    thread.sandbox = mode;
    switch (mode) {
        case 'danger-full-access':
            return { type: 'dangerFullAccess' };
        case 'read-only':
            return { type: 'readOnly', networkAccess: networkAccess ?? false };
        default:
            return {
                type: 'workspaceWrite',
                writableRoots: [thread.cwd],
                networkAccess: networkAccess ?? false,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
            };
    }
}

function userInput(prompt: string, images: string[] | undefined, cwd: string): unknown[] {
    const input: unknown[] = [{ type: 'text', text: prompt, text_elements: [] }];
    for (const image of images ?? []) input.push({ type: 'localImage', path: path.resolve(cwd, image) });
    return input;
}

interface TurnOptions {
    prompt: string;
    images?: string[];
    model?: string;
    effort?: string;
    sandbox?: SandboxMode;
    approval_policy?: string;
    network_access?: boolean;
    output_schema?: Record<string, unknown>;
}

async function startTurn(thread: ThreadRecord, connection: AppServerClient, opts: TurnOptions): Promise<void> {
    const params: Record<string, unknown> = {
        threadId: thread.id,
        input: userInput(opts.prompt, opts.images, thread.cwd),
    };
    if (opts.model) params.model = opts.model;
    if (opts.effort) params.effort = opts.effort;
    if (opts.approval_policy) params.approvalPolicy = opts.approval_policy;
    if (opts.output_schema) params.outputSchema = opts.output_schema;
    const policy = sandboxPolicy(thread, opts.sandbox, opts.network_access);
    if (policy) params.sandboxPolicy = policy;
    const response = await connection.request('turn/start', params);
    threads.registerTurn(thread.id, response.turn.id, { expectsJson: Boolean(opts.output_schema) });
}

/** A thread from an earlier MCP process or a crashed app-server has to be resumed before it takes turns. */
async function loadThread(threadId: string, overrides: { cwd?: string; model?: string; sandbox?: SandboxMode; approval_policy?: string } = {}): Promise<{ thread: ThreadRecord; connection: AppServerClient }> {
    const connection = await getClient();
    const known = threads.threads.get(threadId);
    if (known && known.client === connection) return { thread: known, connection };
    const params: Record<string, unknown> = { threadId, excludeTurns: true };
    if (overrides.cwd) params.cwd = resolveCwd(overrides.cwd);
    if (overrides.model) params.model = overrides.model;
    if (overrides.sandbox) params.sandbox = overrides.sandbox;
    if (overrides.approval_policy) params.approvalPolicy = overrides.approval_policy;
    const response = await connection.request('thread/resume', params);
    return { thread: rememberThread(response, connection), connection };
}

function knownThread(threadId: string): ThreadRecord {
    const thread = threads.threads.get(threadId);
    if (!thread) throw new Error(`Unknown thread ${threadId} in this server process. Use codex_send to resume a saved thread.`);
    return thread;
}

interface ViewOptions {
    wait_ms: number;
    since?: number;
    include_diff?: boolean;
    max_chars?: number;
}

/** Wait until the turn ends or needs a response (or the wait runs out), then report. */
async function waitAndReport(thread: ThreadRecord, opts: ViewOptions, extra: any, note?: Record<string, unknown>) {
    const progressToken = extra?._meta?.progressToken;
    const startedAt = Date.now();
    const ticker = progressToken === undefined ? undefined : setInterval(() => {
        extra.sendNotification({
            method: 'notifications/progress',
            params: {
                progressToken,
                progress: Math.round((Date.now() - startedAt) / 1000),
                message: `Codex is ${threads.status(thread)}`,
            },
        }).catch(() => { /* client may not listen */ });
    }, PROGRESS_INTERVAL_MS);
    try {
        await threads.wait(thread, opts.wait_ms, extra?.signal);
    } finally {
        if (ticker) clearInterval(ticker);
    }
    return ok({ ...note, ...threads.view(thread, { since: opts.since, includeDiff: opts.include_diff, maxChars: opts.max_chars }) });
}

function ok(value: unknown) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 1) }] };
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function fail(prefix: string, err: unknown) {
    return { content: [{ type: 'text' as const, text: `${prefix}: ${errorText(err)}` }], isError: true };
}

function runVersion(command: string): Promise<{ code: number | null; output: string }> {
    return new Promise(resolve => {
        const child = spawn(command, ['--version'], { shell: platform() === 'win32', windowsHide: true });
        let output = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        child.on('error', err => { clearTimeout(timer); resolve({ code: null, output: err.message }); });
        child.on('close', code => { clearTimeout(timer); resolve({ code, output: output.trim() }); });
    });
}

const server = new McpServer({
    name: 'Codex',
    version: VERSION,
    title: 'Codex',
    description: 'Delegate coding work to OpenAI Codex through the Codex app-server: threads, turns, approvals and reviews.',
    icons: [{ src: `https://unpkg.com/@cynosure-mcp/codex-terminal@${VERSION}/icon.png`, mimeType: 'image/png' }],
}, {
    instructions: `Delegate coding work to OpenAI Codex. Codex works in a thread; each prompt you send is a turn.

1. codex_start gives Codex a task in a new thread and waits up to wait_ms (default 30 s) for the turn. Keep the returned threadId.
2. While status is "running", call codex_wait with since set to the previous nextCursor to get only new progress.
3. If status is "needs_response", Codex is blocked on you: read pendingRequests and answer each one with codex_respond (approve or decline a command, file change or permission, or answer its questions). Ask the user when the decision is theirs.
4. When status is "completed", read turn.finalMessage, turn.filesChanged and turn.commands. Use include_diff for the full diff. Send follow-ups or corrections with codex_send on the same thread; threads are saved on disk, so this also works after a restart.

codex_send with steer: true adds guidance to a turn that is still running. codex_interrupt stops one. codex_review has Codex review uncommitted changes, a branch or a commit, read-only.
Defaults: sandbox workspace-write (Codex may edit files under cwd), approval_policy on-request (Codex asks before going outside the sandbox). danger-full-access with approval_policy never removes every safeguard; use it only when the user asked for that in an isolated environment.`,
});

const sandboxSchema = z.enum(['read-only', 'workspace-write', 'danger-full-access']);
const approvalSchema = z.enum(['untrusted', 'on-request', 'never']);
const waitSchema = z.number().int().min(0).max(MAX_WAIT_MS).optional().default(DEFAULT_WAIT_MS)
    .describe('How long to wait for the turn to finish or need a response, in ms. 0 returns at once. Waiting ends early when anything needs your answer.');
const viewSchemas = {
    include_diff: z.boolean().optional().default(false).describe('Include the unified diff of the latest turn.'),
    max_chars: z.number().int().min(500).max(200_000).optional().default(20_000).describe('Cap for the final message and diff.'),
};
const turnSchemas = {
    images: z.array(z.string()).optional().describe('Local image paths to attach, relative to the thread cwd.'),
    model: z.string().optional().describe('Model override. Defaults to the Codex config.'),
    effort: z.string().optional().describe('Reasoning effort override, such as low, medium, high or xhigh.'),
    network_access: z.boolean().optional().describe('Allow network access inside the sandbox, for example to install packages.'),
    output_schema: z.record(z.any()).optional().describe('JSON Schema for the final answer. The parsed answer is returned as turn.structuredOutput.'),
};

server.registerTool(
    'codex_check',
    {
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: 'Check that the Codex CLI is installed, its app-server starts, and it is signed in.',
        inputSchema: {},
    },
    async () => {
        const command = codexCommand();
        const version = await runVersion(command);
        const result: Record<string, unknown> = { command, version: version.output, installed: version.code === 0 };
        if (version.code !== 0) return { ...ok(result), isError: true };
        try {
            const connection = await getClient();
            result.appServer = connection.initializeResult?.userAgent ?? 'running';
            const account = await connection.request('account/read', {});
            result.account = account.account ? { type: account.account.type, plan: account.account.planType } : null;
            result.signedIn = Boolean(account.account) || !account.requiresOpenaiAuth;
            if (!result.signedIn) result.hint = 'Run `codex login` in a terminal, then check again.';
            return ok(result);
        } catch (err) {
            result.appServer = `failed: ${errorText(err)}`;
            return { ...ok(result), isError: true };
        }
    },
);

server.registerTool(
    'codex_start',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Give Codex a task in a new thread. Waits up to wait_ms, then reports status, progress, the final answer and changed files. Continue with codex_wait, codex_respond or codex_send.',
        inputSchema: {
            prompt: z.string().min(1).describe('The task for Codex. Be specific about goals, constraints and how to verify the result.'),
            cwd: z.string().optional().describe('Project directory Codex works in. Defaults to this server\'s working directory.'),
            sandbox: sandboxSchema.optional().default('workspace-write').describe('What Codex may touch without asking.'),
            approval_policy: approvalSchema.optional().default('on-request').describe('When Codex must ask before acting: untrusted asks for most commands, on-request asks to leave the sandbox, never never asks.'),
            developer_instructions: z.string().optional().describe('Standing instructions for every turn in this thread.'),
            config: z.record(z.any()).optional().describe('Codex config overrides for this thread, as in config.toml.'),
            ephemeral: z.boolean().optional().default(false).describe('Do not save the thread to disk.'),
            ...turnSchemas,
            wait_ms: waitSchema,
            ...viewSchemas,
        },
    },
    async (args, extra) => {
        try {
            const cwd = resolveCwd(args.cwd);
            const connection = await getClient();
            const params: Record<string, unknown> = {
                cwd,
                sandbox: args.sandbox,
                approvalPolicy: args.approval_policy,
                ephemeral: args.ephemeral,
            };
            if (args.model) params.model = args.model;
            if (args.developer_instructions) params.developerInstructions = args.developer_instructions;
            if (args.config) params.config = args.config;
            const thread = rememberThread(await connection.request('thread/start', params), connection);
            await startTurn(thread, connection, { ...args, sandbox: args.network_access === undefined ? undefined : args.sandbox });
            return await waitAndReport(thread, args, extra);
        } catch (err) {
            return fail('Failed to start Codex', err);
        }
    },
);

server.registerTool(
    'codex_send',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Send a follow-up prompt to a Codex thread, resuming it first if it was saved by an earlier session. With steer: true, adds guidance to the turn that is still running instead of starting a new one.',
        inputSchema: {
            thread_id: z.string().min(1).describe('Thread ID from codex_start or codex_list_threads.'),
            prompt: z.string().min(1).describe('The follow-up message.'),
            steer: z.boolean().optional().default(false).describe('Add this to the running turn instead of waiting for it to end.'),
            cwd: z.string().optional().describe('Working directory override when resuming a saved thread.'),
            sandbox: sandboxSchema.optional().describe('Change the sandbox from this turn on.'),
            approval_policy: approvalSchema.optional().describe('Change the approval policy from this turn on.'),
            ...turnSchemas,
            wait_ms: waitSchema,
            ...viewSchemas,
        },
    },
    async (args, extra) => {
        try {
            const { thread, connection } = await loadThread(args.thread_id, args);
            if (thread.activeTurnId) {
                if (!args.steer) {
                    throw new Error(`Turn ${thread.activeTurnId} is still running. Wait for it with codex_wait, pass steer: true to add guidance to it, or stop it with codex_interrupt.`);
                }
                await connection.request('turn/steer', {
                    threadId: thread.id,
                    expectedTurnId: thread.activeTurnId,
                    input: userInput(args.prompt, args.images, thread.cwd),
                });
                return await waitAndReport(thread, args, extra, { steered: true });
            }
            if (args.steer) throw new Error('No turn is running to steer. Send without steer to start a new turn.');
            await startTurn(thread, connection, args);
            return await waitAndReport(thread, args, extra);
        } catch (err) {
            return fail('Failed to send to Codex', err);
        }
    },
);

server.registerTool(
    'codex_wait',
    {
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: 'Report on a Codex thread, first waiting up to wait_ms for the running turn to finish or need a response. Pass since: <previous nextCursor> to get only new progress.',
        inputSchema: {
            thread_id: z.string().min(1).describe('Thread ID.'),
            since: z.number().int().min(0).optional().describe('nextCursor from the previous report; only newer progress is returned.'),
            wait_ms: waitSchema,
            ...viewSchemas,
        },
    },
    async (args, extra) => {
        try {
            return await waitAndReport(knownThread(args.thread_id), args, extra);
        } catch (err) {
            return fail('Failed to read Codex thread', err);
        }
    },
);

server.registerTool(
    'codex_respond',
    {
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Answer a pending request from Codex (status "needs_response"): approve or decline a command, file change, permission or MCP request, or answer its questions. Then waits like codex_wait.',
        inputSchema: {
            thread_id: z.string().min(1).describe('Thread ID.'),
            request_id: z.string().min(1).describe('requestId from pendingRequests.'),
            decision: z.enum(['accept', 'accept_for_session', 'decline', 'cancel']).optional()
                .describe('For approvals. accept_for_session also approves similar requests for the rest of the session. decline refuses and lets Codex continue; cancel refuses and stops the turn. Use only decisions the request lists.'),
            answers: z.record(z.union([z.string(), z.array(z.string())])).optional().describe('For user_input requests: question id to answer.'),
            content: z.record(z.any()).optional().describe('For accepted elicitation requests: values matching requestedSchema.'),
            wait_ms: waitSchema,
            ...viewSchemas,
        },
    },
    async (args, extra) => {
        try {
            const thread = knownThread(args.thread_id);
            const pending = thread.pending.get(args.request_id);
            if (!pending) throw new Error(`No pending request ${args.request_id}. Pending: ${[...thread.pending.keys()].join(', ') || 'none'}.`);
            if (!thread.client || thread.client.closed) throw new Error('The Codex app-server that asked has stopped; the request is void.');
            const result = threads.buildResponse(pending, args);
            thread.client.respond(pending.rpcId, result);
            thread.pending.delete(pending.requestId);
            return await waitAndReport(thread, args, extra);
        } catch (err) {
            return fail('Failed to respond to Codex', err);
        }
    },
);

server.registerTool(
    'codex_interrupt',
    {
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: 'Stop the running turn of a Codex thread. The thread stays usable for codex_send.',
        inputSchema: {
            thread_id: z.string().min(1).describe('Thread ID.'),
        },
    },
    async ({ thread_id }, extra) => {
        try {
            const thread = knownThread(thread_id);
            if (!thread.activeTurnId || !thread.client) return ok({ ...threads.view(thread), note: 'No turn was running.' });
            await thread.client.request('turn/interrupt', { threadId: thread.id, turnId: thread.activeTurnId });
            return await waitAndReport(thread, { wait_ms: 10_000 }, extra);
        } catch (err) {
            return fail('Failed to interrupt Codex', err);
        }
    },
);

server.registerTool(
    'codex_review',
    {
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Have Codex review code in a new read-only thread: uncommitted changes, changes against a base branch, one commit, or custom instructions. The review is returned as turn.finalMessage.',
        inputSchema: {
            target: z.enum(['uncommitted', 'base_branch', 'commit', 'custom']).describe('What to review.'),
            branch: z.string().optional().describe('Base branch, for target base_branch.'),
            sha: z.string().optional().describe('Commit SHA, for target commit.'),
            instructions: z.string().optional().describe('What to review and how, for target custom.'),
            cwd: z.string().optional().describe('Repository directory. Defaults to this server\'s working directory.'),
            model: z.string().optional().describe('Model override.'),
            wait_ms: waitSchema,
            ...viewSchemas,
        },
    },
    async (args, extra) => {
        try {
            let target: Record<string, unknown>;
            switch (args.target) {
                case 'uncommitted':
                    target = { type: 'uncommittedChanges' };
                    break;
                case 'base_branch':
                    if (!args.branch) throw new Error('target base_branch needs branch.');
                    target = { type: 'baseBranch', branch: args.branch };
                    break;
                case 'commit':
                    if (!args.sha) throw new Error('target commit needs sha.');
                    target = { type: 'commit', sha: args.sha, title: null };
                    break;
                default:
                    if (!args.instructions) throw new Error('target custom needs instructions.');
                    target = { type: 'custom', instructions: args.instructions };
            }
            const connection = await getClient();
            const params: Record<string, unknown> = { cwd: resolveCwd(args.cwd), sandbox: 'read-only', approvalPolicy: 'never' };
            if (args.model) params.model = args.model;
            const thread = rememberThread(await connection.request('thread/start', params), connection);
            const response = await connection.request('review/start', { threadId: thread.id, target, delivery: 'inline' });
            threads.registerTurn(response.reviewThreadId ?? thread.id, response.turn.id, { kind: 'review' });
            return await waitAndReport(thread, args, extra);
        } catch (err) {
            return fail('Failed to start Codex review', err);
        }
    },
);

server.registerTool(
    'codex_list_threads',
    {
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description: 'List Codex threads: those active in this server process, and optionally recent saved threads that codex_send can resume.',
        inputSchema: {
            include_saved: z.boolean().optional().default(false).describe('Also list recent threads saved on disk.'),
            cwd: z.string().optional().describe('Only saved threads from this directory.'),
            limit: z.number().int().min(1).max(100).optional().default(20).describe('Maximum saved threads.'),
        },
    },
    async ({ include_saved, cwd, limit }) => {
        try {
            const active = [...threads.threads.values()].map(thread => {
                const last = thread.turns[thread.turns.length - 1];
                return {
                    threadId: thread.id,
                    status: threads.status(thread),
                    cwd: thread.cwd,
                    turns: thread.turns.length,
                    lastFinalMessage: last ? threads.turnView(last, { maxChars: 300 }).finalMessage : undefined,
                };
            });
            if (!include_saved) return ok({ active });
            const connection = await getClient();
            const params: Record<string, unknown> = {
                limit,
                sortKey: 'updated_at',
                sourceKinds: ['appServer', 'cli', 'exec', 'vscode'],
            };
            if (cwd) params.cwd = resolveCwd(cwd);
            const response = await connection.request('thread/list', params);
            const saved = (response.data ?? []).map((thread: any) => ({
                threadId: thread.id,
                name: thread.name ?? undefined,
                preview: typeof thread.preview === 'string' ? thread.preview.slice(0, 200) : undefined,
                cwd: thread.cwd,
                source: thread.source,
                updatedAt: thread.updatedAt ? new Date(thread.updatedAt * 1000).toISOString() : undefined,
            }));
            return ok({ active, saved });
        } catch (err) {
            return fail('Failed to list Codex threads', err);
        }
    },
);

function shutdown(): void {
    client?.close();
    process.exit(0);
}

async function main(): Promise<void> {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    process.stdin.on('close', shutdown);
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    log(`codex-mcp ${VERSION} ready`);
}

main().catch(err => {
    log(`fatal: ${errorText(err)}`);
    process.exit(1);
});
