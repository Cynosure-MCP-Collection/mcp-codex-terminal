import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { platform } from 'node:os';
import readline from 'node:readline';

export type RequestId = string | number;

export interface ServerRequestMessage {
    id: RequestId;
    method: string;
    params: any;
}

/**
 * High-volume streaming notifications we never use. Opting out keeps the pipe quiet;
 * the final state of each item arrives in item/completed anyway.
 */
const OPT_OUT_NOTIFICATIONS = [
    'item/agentMessage/delta',
    'item/reasoning/summaryTextDelta',
    'item/reasoning/summaryPartAdded',
    'item/reasoning/textDelta',
    'item/commandExecution/outputDelta',
    'item/fileChange/outputDelta',
    'item/plan/delta',
    'mcpServer/startupStatus/updated',
    'account/rateLimits/updated',
    'remoteControl/status/changed',
    'rawResponse/completed',
    'rawResponseItem/completed',
];

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const STDERR_TAIL_CHARS = 4_000;
const isWindows = platform() === 'win32';

export class RpcError extends Error {
    constructor(readonly method: string, readonly code: number, message: string, readonly data?: unknown) {
        super(`${method} failed (${code}): ${message}`);
    }
}

interface PendingCall {
    method: string;
    resolve: (value: any) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
}

/**
 * One `codex app-server` child process speaking newline-delimited JSON-RPC over stdio.
 *
 * Events:
 * - `notification` (method, params)
 * - `request` (ServerRequestMessage): the server asks us something (approvals, user input)
 * - `exit` (reason): the process is gone; every pending call has been rejected
 */
export class AppServerClient extends EventEmitter {
    private child?: ChildProcessWithoutNullStreams;
    private nextId = 1;
    private readonly pending = new Map<RequestId, PendingCall>();
    private stderrTail = '';
    closed = false;
    exitReason?: string;
    initializeResult: any;

    constructor(readonly command: string, private readonly clientVersion: string) {
        super();
    }

    async start(): Promise<void> {
        const child = spawn(this.command, ['app-server'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: process.env,
            windowsHide: true,
            // Windows installs codex as a .cmd shim, which only runs through a shell.
            shell: isWindows,
        });
        this.child = child;

        child.on('error', err => this.handleExit(`could not be started: ${err.message}`));
        child.on('exit', (code, signal) => this.handleExit(`exited (code ${code ?? 'none'}, signal ${signal ?? 'none'})`));
        child.stdin.on('error', () => { /* EPIPE after exit; handled by the exit event */ });
        child.stderr.on('data', chunk => {
            this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS);
        });
        readline.createInterface({ input: child.stdout }).on('line', line => this.handleLine(line));

        this.initializeResult = await this.request('initialize', {
            clientInfo: { name: 'codex_mcp', title: 'Codex MCP', version: this.clientVersion },
            capabilities: {
                experimentalApi: false,
                requestAttestation: false,
                optOutNotificationMethods: OPT_OUT_NOTIFICATIONS,
            },
        }, 30_000);
        this.notify('initialized');
    }

    request<T = any>(method: string, params?: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<T> {
        if (this.closed) return Promise.reject(new Error(`Codex app-server is not running: ${this.exitReason}`));
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref();
            this.pending.set(id, { method, resolve, reject, timer });
            this.write({ id, method, params });
        });
    }

    notify(method: string, params?: unknown): void {
        this.write(params === undefined ? { method } : { method, params });
    }

    respond(id: RequestId, result: unknown): void {
        this.write({ id, result });
    }

    respondError(id: RequestId, code: number, message: string): void {
        this.write({ id, error: { code, message } });
    }

    close(): void {
        if (!this.child || this.closed) return;
        const child = this.child;
        child.stdin.end();
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
        timer.unref();
        this.handleExit('was stopped');
    }

    private write(message: unknown): void {
        if (this.closed || !this.child) return;
        this.child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    private handleLine(line: string): void {
        if (!line.trim()) return;
        let message: any;
        try {
            message = JSON.parse(line);
        } catch {
            this.stderrTail = (this.stderrTail + `\n[non-JSON stdout] ${line}`).slice(-STDERR_TAIL_CHARS);
            return;
        }

        const hasId = message.id !== undefined && message.id !== null;
        if (typeof message.method === 'string' && hasId) {
            this.emit('request', message as ServerRequestMessage);
        } else if (typeof message.method === 'string') {
            this.emit('notification', message.method, message.params ?? {});
        } else if (hasId) {
            const call = this.pending.get(message.id);
            if (!call) return;
            this.pending.delete(message.id);
            clearTimeout(call.timer);
            if (message.error) {
                call.reject(new RpcError(call.method, message.error.code, message.error.message, message.error.data));
            } else {
                call.resolve(message.result);
            }
        }
    }

    private handleExit(reason: string): void {
        if (this.closed) return;
        this.closed = true;
        const stderr = this.stderrTail.trim();
        this.exitReason = stderr ? `${reason}. Last stderr: ${stderr.slice(-1_000)}` : reason;
        for (const call of this.pending.values()) {
            clearTimeout(call.timer);
            call.reject(new Error(`Codex app-server ${this.exitReason}`));
        }
        this.pending.clear();
        this.emit('exit', this.exitReason);
    }
}
