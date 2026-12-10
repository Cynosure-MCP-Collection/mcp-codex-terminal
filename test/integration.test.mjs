import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = path.resolve(import.meta.dirname, '..');
const fakeCodex = path.join(root, 'test/fixtures/fake-codex.mjs');

async function connect(t) {
    await chmod(fakeCodex, 0o755);
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(root, 'dist/index.js')],
        env: { ...process.env, CODEX_CLI_PATH: fakeCodex },
        stderr: 'pipe',
    });
    const client = new Client({ name: 'integration-test', version: '1.0.0' });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
}

async function call(client, name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
}

test('lists the tool set and checks the CLI', async t => {
    const client = await connect(t);
    const names = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(names, ['codex_check', 'codex_interrupt', 'codex_list_threads', 'codex_respond', 'codex_review', 'codex_send', 'codex_start', 'codex_wait']);
    const check = await call(client, 'codex_check');
    assert.equal(check.installed, true);
    assert.equal(check.appServer, 'fake/0.0.0');
    assert.equal(check.signedIn, true);
});

test('runs a task, reports a compact result, and continues the thread', async t => {
    const client = await connect(t);
    const started = await call(client, 'codex_start', { prompt: 'fix the bug', cwd: root, include_diff: true });
    assert.equal(started.status, 'completed');
    assert.equal(started.turn.finalMessage, 'done: fix the bug');
    assert.deepEqual(started.turn.filesChanged, [{ path: 'src/a.ts', kind: 'update' }]);
    assert.deepEqual(started.turn.commands, [{ command: 'npm test', status: 'failed', exitCode: 1, output: '1 test failed' }]);
    assert.match(started.turn.diff, /\+new/);
    assert.equal(started.tokenUsage.totalTokens, 1234);
    assert.ok(started.progress.includes('codex: Looking at the project.'));

    const unchanged = await call(client, 'codex_wait', { thread_id: started.threadId, since: started.nextCursor, wait_ms: 0 });
    assert.deepEqual(unchanged.progress, []);

    const followUp = await call(client, 'codex_send', { thread_id: started.threadId, prompt: 'now add tests' });
    assert.equal(followUp.status, 'completed');
    assert.equal(followUp.turn.finalMessage, 'done: now add tests');
    assert.equal(followUp.turn.diff, undefined);
    assert.equal(followUp.progress.filter(line => line === 'turn started').length, 1, 'progress covers only the latest turn');
});

test('surfaces an approval request and continues after the answer', async t => {
    const client = await connect(t);
    const blocked = await call(client, 'codex_start', { prompt: 'needs approval', cwd: root });
    assert.equal(blocked.status, 'needs_response');
    const [request] = blocked.pendingRequests;
    assert.equal(request.kind, 'command');
    assert.equal(request.command, 'rm -rf build');
    assert.deepEqual(request.decisions, ['accept', 'decline', 'cancel']);

    const refused = await client.callTool({ name: 'codex_respond', arguments: { thread_id: blocked.threadId, request_id: request.requestId, decision: 'accept_for_session' } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /not offered/);

    const done = await call(client, 'codex_respond', { thread_id: blocked.threadId, request_id: request.requestId, decision: 'accept' });
    assert.equal(done.status, 'completed');
    assert.equal(done.turn.finalMessage, 'approved and ran');
    assert.deepEqual(done.pendingRequests, []);
});

test('steers and interrupts a running turn', async t => {
    const client = await connect(t);
    const running = await call(client, 'codex_start', { prompt: 'slow task', cwd: root, wait_ms: 100 });
    assert.equal(running.status, 'running');
    assert.equal(running.turn.finalMessage, undefined, 'commentary is not reported as the answer mid-turn');

    const busy = await client.callTool({ name: 'codex_send', arguments: { thread_id: running.threadId, prompt: 'more' } });
    assert.equal(busy.isError, true);

    const steered = await call(client, 'codex_send', { thread_id: running.threadId, prompt: 'focus on tests', steer: true, wait_ms: 100 });
    assert.equal(steered.steered, true);
    assert.ok(steered.progress.includes('codex: steered: focus on tests'));

    const stopped = await call(client, 'codex_interrupt', { thread_id: running.threadId });
    assert.equal(stopped.status, 'interrupted');
});

test('returns structured output and reviews', async t => {
    const client = await connect(t);
    const structured = await call(client, 'codex_start', {
        prompt: 'report',
        cwd: root,
        output_schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    });
    assert.deepEqual(structured.turn.structuredOutput, { ok: true });

    const review = await call(client, 'codex_review', { target: 'uncommitted', cwd: root });
    assert.equal(review.turn.kind, 'review');
    assert.equal(review.turn.finalMessage, 'LGTM: no issues found');
});

test('reports a crashed app-server and recovers by resuming the thread', async t => {
    const client = await connect(t);
    const crashed = await call(client, 'codex_start', { prompt: 'crash now', cwd: root });
    assert.equal(crashed.status, 'failed');
    assert.match(crashed.turn.error, /app-server exited/);

    const resumed = await call(client, 'codex_send', { thread_id: crashed.threadId, prompt: 'try again' });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.turn.finalMessage, 'done: try again');

    const listed = await call(client, 'codex_list_threads', { include_saved: true });
    assert.equal(listed.active[0].threadId, crashed.threadId);
    assert.equal(listed.saved[0].threadId, 'thread-saved');
});
