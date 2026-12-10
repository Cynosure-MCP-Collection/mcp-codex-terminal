#!/usr/bin/env node
// Minimal stand-in for `codex app-server`. The prompt text picks a scenario:
//   "approval" -> asks for a command approval first
//   "slow"     -> runs until interrupted
//   "crash"    -> the process exits mid-turn
//   anything else -> edits a file, runs a command, answers "done: <prompt>"
import readline from 'node:readline';

if (process.argv[2] === '--version') {
    console.log('codex-cli fake');
    process.exit(0);
}
if (process.argv[2] !== 'app-server') {
    console.error('fake codex only supports app-server');
    process.exit(2);
}

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });
const later = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

let threadCount = 0;
let turnCount = 0;
let serverRequestCount = 0;
const activeTurns = new Map(); // threadId -> turnId
const waitingApprovals = new Map(); // server request id -> callback

function thread(id, cwd) {
    return { id, cwd, preview: '', model: 'fake-model', status: { type: 'idle' }, turns: [] };
}

function threadResponse(id, cwd, sandbox) {
    const sandboxType = { 'read-only': 'readOnly', 'danger-full-access': 'dangerFullAccess' }[sandbox] ?? 'workspaceWrite';
    return { thread: thread(id, cwd), model: 'fake-model', cwd, sandbox: { type: sandboxType } };
}

function complete(threadId, turnId, status, items = []) {
    if (activeTurns.get(threadId) !== turnId) return;
    activeTurns.delete(threadId);
    notify('turn/completed', { threadId, turn: { id: turnId, status, items, error: null, durationMs: 42 } });
}

function finalAnswer(threadId, turnId, text) {
    const item = { type: 'agentMessage', id: `msg-${turnId}`, text, phase: 'final_answer' };
    notify('item/completed', { threadId, turnId, item });
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: { totalTokens: 1234 }, last: { totalTokens: 234 }, modelContextWindow: 200000 } });
    complete(threadId, turnId, 'completed', [item]);
}

async function runTurn(threadId, turnId, prompt, outputSchema) {
    await later();
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
    notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: `c-${turnId}`, text: 'Looking at the project.', phase: 'commentary' } });

    if (prompt.includes('crash')) {
        await later();
        process.exit(1);
    }
    if (prompt.includes('slow')) return; // ends on turn/interrupt

    if (prompt.includes('approval')) {
        const id = serverRequestCount++;
        const command = "/bin/bash -lc 'rm -rf build'";
        notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: `cmd-${turnId}`, command, commandActions: [{ type: 'unknown', command: 'rm -rf build' }], status: 'inProgress' } });
        waitingApprovals.set(id, decision => {
            notify('serverRequest/resolved', { threadId, requestId: id });
            const accepted = decision === 'accept' || decision === 'acceptForSession';
            notify('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: `cmd-${turnId}`, command, commandActions: [{ type: 'unknown', command: 'rm -rf build' }], status: accepted ? 'completed' : 'declined', exitCode: accepted ? 0 : null, aggregatedOutput: '' } });
            finalAnswer(threadId, turnId, accepted ? 'approved and ran' : 'skipped the command');
        });
        send({
            id,
            method: 'item/commandExecution/requestApproval',
            params: { kind: 'command', threadId, turnId, itemId: `cmd-${turnId}`, command, cwd: '/repo', commandActions: [{ type: 'unknown', command: 'rm -rf build' }], availableDecisions: ['accept', 'decline', 'cancel'] },
        });
        return;
    }

    notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: `cmd-${turnId}`, command: "/bin/bash -lc 'npm test'", commandActions: [{ type: 'unknown', command: 'npm test' }], status: 'inProgress' } });
    await later();
    notify('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: `cmd-${turnId}`, command: "/bin/bash -lc 'npm test'", commandActions: [{ type: 'unknown', command: 'npm test' }], status: 'failed', exitCode: 1, aggregatedOutput: '1 test failed' } });
    notify('item/completed', { threadId, turnId, item: { type: 'fileChange', id: `fc-${turnId}`, status: 'completed', changes: [{ path: 'src/a.ts', kind: { type: 'update', move_path: null }, diff: '-old\n+new' }] } });
    notify('turn/diff/updated', { threadId, turnId, diff: 'diff --git a/src/a.ts b/src/a.ts\n-old\n+new\n' });
    finalAnswer(threadId, turnId, outputSchema ? '{"ok":true}' : `done: ${prompt}`);
}

async function runReview(threadId, turnId) {
    await later();
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
    notify('item/completed', { threadId, turnId, item: { type: 'exitedReviewMode', id: `rv-${turnId}`, review: 'LGTM: no issues found' } });
    complete(threadId, turnId, 'completed');
}

function handle(message) {
    const { id, method, params } = message;
    if (method === undefined) {
        waitingApprovals.get(id)?.(message.result?.decision);
        waitingApprovals.delete(id);
        return;
    }
    switch (method) {
        case 'initialize':
            return send({ id, result: { userAgent: 'fake/0.0.0' } });
        case 'initialized':
            return;
        case 'account/read':
            return send({ id, result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } });
        case 'thread/start': {
            const threadId = `thread-${++threadCount}`;
            notify('thread/started', { thread: thread(threadId, params.cwd) });
            return send({ id, result: threadResponse(threadId, params.cwd, params.sandbox) });
        }
        case 'thread/resume':
            return send({ id, result: threadResponse(params.threadId, params.cwd ?? '/resumed', params.sandbox) });
        case 'thread/list':
            return send({ id, result: { data: [{ ...thread('thread-saved', '/repo'), preview: 'old task', updatedAt: 1796900000, source: 'appServer' }], nextCursor: null } });
        case 'turn/start': {
            const turnId = `turn-${process.pid}-${++turnCount}`;
            activeTurns.set(params.threadId, turnId);
            send({ id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
            runTurn(params.threadId, turnId, params.input[0].text, params.outputSchema);
            return;
        }
        case 'turn/steer': {
            const turnId = activeTurns.get(params.threadId);
            if (turnId !== params.expectedTurnId) return send({ id, error: { code: -32600, message: 'no matching active turn' } });
            send({ id, result: { turnId } });
            notify('item/completed', { threadId: params.threadId, turnId, item: { type: 'agentMessage', id: `s-${turnId}`, text: `steered: ${params.input[0].text}`, phase: 'commentary' } });
            return;
        }
        case 'turn/interrupt':
            send({ id, result: {} });
            complete(params.threadId, params.turnId, 'interrupted');
            return;
        case 'review/start': {
            const turnId = `turn-${process.pid}-${++turnCount}`;
            activeTurns.set(params.threadId, turnId);
            send({ id, result: { turn: { id: turnId, status: 'inProgress', items: [] }, reviewThreadId: params.threadId } });
            runReview(params.threadId, turnId);
            return;
        }
        default:
            return send({ id, error: { code: -32601, message: `unknown method ${method}` } });
    }
}

readline.createInterface({ input: process.stdin }).on('line', line => handle(JSON.parse(line)));
