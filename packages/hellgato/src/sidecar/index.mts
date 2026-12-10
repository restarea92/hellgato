import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AdapterDescriptor, InputEvent, DisplayFrame, ControlCommand, OutputEnvelope, DeviceDescriptor } from '@hellgato/core/contracts';
import type { SidecarOptions, SidecarAdapter, AdapterState, Diagnostic, OperationContext, OpenContext } from '../../index.js';
interface RequestOptions extends OperationContext { deadlineMs?: number }
interface RpcCall { jsonrpc: '2.0'; method: string; params: Record<string, unknown>; id?: string }
interface RpcResponse { jsonrpc: '2.0'; id: string | null; result?: unknown; error?: { code: number; message: string; data?: unknown } }
type RpcMessage = RpcCall | RpcResponse;
interface Hello {
  protocol: { major: number; minor: number }; buildId: string; implementationVersion: string;
  features: string[]; maxMessageBytes: number; maxFrameBytes: number;
}
interface PendingRequest {
  id: string; method: string; bytes: Buffer; deadlineAt: number; signal?: AbortSignal; sent: boolean;
  resolve: (value: unknown) => void; reject: (reason: unknown) => void;
  timer: NodeJS.Timeout | undefined; expire: () => void; abort: () => void;
}
interface Notifications { input: InputEvent; state: AdapterState; diagnostic: Diagnostic }
const failureDetails = (cause: unknown): { code: string; message: string } => ({
  code: cause instanceof SidecarError ? cause.code : 'ERR_WORKER_START',
  message: cause instanceof Error ? cause.message : String(cause),
});
import packageMetadata from '../../package.json' with { type: 'json' };
/** Bounded JSON-RPC 2.0 NDJSON transport. Importing never starts a process. */
import { spawn as spawnChild } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { validateAdapterDescriptor, validateDeviceDescriptor, validateInputEvent, validateDisplayFrame, validateControlCommand } from '@hellgato/core/contracts';

export const IPC_VERSION = Object.freeze({ major: 1, minor: 0 });
export const IPC_LIMITS = Object.freeze({ maxMessageBytes: 1_500_000, maxFrameBytes: 1_048_576,
  maxPendingRequests: 32, maxQueueBytes: 4_500_000, maxDeadlineMs: 60_000 });
const METHODS = new Set(['hello', 'discover', 'open', 'close', 'setOutput', 'setControl', 'getState']);
const FEATURES = Object.freeze(['deadlines', 'generation', 'base64-frames']);
const own = (value: object, key: string): boolean => Object.hasOwn(value, key);
const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export class SidecarError extends Error {
  readonly code: string; readonly details?: unknown;
  constructor(code: string, message: string, details?: unknown) { super(message); this.name = 'SidecarError'; this.code = code; if (details) this.details = details; }
}
const error = (code: string, message: string, details?: unknown): SidecarError => new SidecarError(code, message, details);
function integer(value: number, minimum: number, maximum: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw error('ERR_IPC_CONFIG', `Invalid ${name}`);
  return value;
}
/** Validate the language-neutral envelope without accepting batches or JSON-RPC notifications as commands. */
export function validateRpcMessage(message: unknown): RpcMessage {
  if (!plain(message) || message.jsonrpc !== '2.0') throw error('ERR_IPC_PROTOCOL', 'Expected JSON-RPC 2.0 object');
  if (own(message, 'method')) {
    if (typeof message.method !== 'string' || !message.method || message.method.length > 64 || !plain(message.params))
      throw error('ERR_IPC_PROTOCOL', 'Invalid RPC method or params');
    if (own(message, 'id') && (typeof message.id !== 'string' || !message.id || message.id.length > 128))
      throw error('ERR_IPC_PROTOCOL', 'Request ID must be a bounded nonempty string');
    if (own(message, 'result') || own(message, 'error')) throw error('ERR_IPC_PROTOCOL', 'Request contains response fields');
  } else {
    if ((message.id !== null && (typeof message.id !== 'string' || !message.id || message.id.length > 128)) ||
        (own(message, 'result') === own(message, 'error'))) throw error('ERR_IPC_PROTOCOL', 'Invalid RPC response');
    if (own(message, 'error') && (!plain(message.error) || !Number.isInteger(message.error.code) ||
        typeof message.error.message !== 'string' || message.error.message.length > 1024))
      throw error('ERR_IPC_PROTOCOL', 'Invalid RPC error');
  }
  return message as unknown as RpcMessage;
}
async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
function abortCheck(signal?: AbortSignal): void { if (signal?.aborted) throw error('ERR_ABORTED', 'Sidecar operation aborted'); }

export function createSidecarAdapter(options: SidecarOptions): SidecarAdapter {
  const { command, args = [], cwd, env, manifest, expectedBuildId = manifest?.buildId } = options;
  if (typeof command !== 'string' || !isAbsolute(command)) throw error('ERR_IPC_CONFIG', 'An explicit absolute worker executable is required');
  if (!Array.isArray(args) || args.length > 128 || args.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 32768)) throw error('ERR_IPC_CONFIG', 'Worker args must be strings');
  if (cwd !== undefined && !isAbsolute(cwd)) throw error('ERR_IPC_CONFIG', 'Worker cwd must be absolute');
  if (env !== undefined && (!plain(env) || Object.entries(env).some(([key, value]) => !key || key.includes('=') || key.includes('\0') || typeof value !== 'string' || value.includes('\0'))))
    throw error('ERR_IPC_CONFIG', 'Worker environment must contain explicit string values');
  const inheritedNames = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'LANG', 'LC_ALL', 'LC_CTYPE', 'COMSPEC', 'PATHEXT'];
  const childEnvironment = { ...Object.fromEntries(inheritedNames.filter(name => globalThis.process.env[name] !== undefined).map(name => [name, globalThis.process.env[name]] as const)), ...env };
  let launchCommand = command;
  const maxMessageBytes = integer(options.maxMessageBytes ?? IPC_LIMITS.maxMessageBytes, 1024, IPC_LIMITS.maxMessageBytes, 'maxMessageBytes');
  const maxPending = integer(options.maxPendingRequests ?? IPC_LIMITS.maxPendingRequests, 1, 128, 'maxPendingRequests');
  const maxQueueBytes = integer(options.maxQueueBytes ?? IPC_LIMITS.maxQueueBytes, maxMessageBytes, 16 * IPC_LIMITS.maxMessageBytes, 'maxQueueBytes');
  const timeoutMs = integer(options.requestTimeoutMs ?? 5000, 1, IPC_LIMITS.maxDeadlineMs, 'requestTimeoutMs');
  const stopTimeoutMs = integer(options.stopTimeoutMs ?? 2000, 1, 30_000, 'stopTimeoutMs');
  const descriptor: AdapterDescriptor = options.descriptor ?? { id: options.id ?? 'hellgato.sidecar', version: packageMetadata.version, modelIds: [],
    platforms: [globalThis.process.platform], architectures: [globalThis.process.arch], apiVersion: 1, protocol: IPC_VERSION };
  validateAdapterDescriptor(descriptor);
  const listeners: { [K in keyof Notifications]: Set<(value: Notifications[K]) => void> } = { input: new Set(), state: new Set(), diagnostic: new Set() };
  let process: ChildProcessWithoutNullStreams | null = null, status = 'idle', starting: Promise<Hello> | null = null, stopping: Promise<void> | null = null, epoch = 0, counter = 0;
  let current: string | null = null, generation = 0, processGeneration = 0, lastInput = -1, hello: Hello | null = null, buffer = Buffer.alloc(0);
  let closing: Promise<unknown> | null = null;
  let openOutcomeUnknown = false;
  const pending = new Map<string, PendingRequest>();
  let queue: PendingRequest[] = [], queuedBytes = 0, writing = false, stopRequested = false, tearingDown: Promise<void> | null = null;
  const closedProcesses = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();
  let parentExit: (() => void) | null = null;
  function emit<K extends keyof Notifications>(kind: K, value: Notifications[K]): void {
    for (const fn of listeners[kind]) {
      try { fn(value); } catch { /* Consumer callbacks cannot corrupt transport parsing. */ }
    }
  }
  function state(next: string, details: Record<string, unknown> = {}): void { status = next; emit('state', { state: next, ...details }); }
  function rejectPending(reason: unknown): void {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.signal?.removeEventListener('abort', entry.abort); entry.reject(reason); }
    pending.clear(); queue = []; queuedBytes = 0;
  }
  function fail(reason: unknown, child: ChildProcessWithoutNullStreams | null = process): void {
    if (child !== process || !child) return;
    rejectPending(reason);
    current = null;
    child.stdin.destroy();
    child.kill();
    if (!tearingDown) tearingDown = terminate(child).finally(() => { tearingDown = null; });
    if (!stopRequested) state('failed', failureDetails(reason));
  }
  async function preflight({ signal }: OperationContext = {}) {
    abortCheck(signal);
    launchCommand = await realpath(command);
    const info = await stat(launchCommand);
    if (!info.isFile()) throw error('ERR_WORKER_MANIFEST', 'Worker executable is not a regular file');
    await access(launchCommand);
    if (cwd !== undefined && !(await stat(cwd)).isDirectory()) throw error('ERR_IPC_CONFIG', 'Worker cwd is not a directory');
    if (manifest !== undefined) {
      if (!plain(manifest) || manifest.schemaVersion !== 1 || typeof manifest.buildId !== 'string' || !manifest.buildId ||
          manifest.buildId.length > 128 || manifest.platform !== globalThis.process.platform || manifest.arch !== globalThis.process.arch ||
          !/^[a-f0-9]{64}$/.test(manifest.executableSha256 ?? ''))
        throw error('ERR_WORKER_MANIFEST', 'Worker manifest version, platform, architecture or digest is invalid');
      if (expectedBuildId !== manifest.buildId) throw error('ERR_WORKER_BUILD_ID', 'Expected build ID contradicts the worker manifest');
      if (await digest(launchCommand) !== manifest.executableSha256) throw error('ERR_WORKER_DIGEST', 'Worker executable digest mismatch');
      if (manifest.files !== undefined && (!Array.isArray(manifest.files) || manifest.files.length > 1024))
        throw error('ERR_WORKER_MANIFEST', 'Invalid worker file inventory');
      for (const file of manifest.files ?? []) {
        if (!plain(file) || typeof file.path !== 'string' || !isAbsolute(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256 ?? ''))
          throw error('ERR_WORKER_MANIFEST', 'Invalid worker file inventory entry');
        if ((await lstat(file.path)).isSymbolicLink()) throw error('ERR_WORKER_MANIFEST', 'Worker inventory files must not be symlinks');
        if (!(await stat(file.path)).isFile() || await digest(file.path) !== file.sha256)
          throw error('ERR_WORKER_DIGEST', 'Worker dependency digest mismatch');
      }
    }
    abortCheck(signal);
    return { verified: manifest !== undefined, buildId: expectedBuildId ?? null };
  }
  function flush() {
    if (writing || !process || process.stdin.destroyed) return;
    while (queue.length) {
      const entry = queue.shift(); if (!entry) break; queuedBytes -= entry.bytes.length;
      if (!pending.has(entry.id)) continue;
      if (Date.now() >= entry.deadlineAt) { entry.expire(); continue; }
      writing = true; entry.sent = true;
      const child = process;
      child.stdin.write(entry.bytes, writeError => {
        writing = false;
        if (child !== process) return;
        if (writeError) fail(error('ERR_WORKER_PIPE', 'Worker input pipe closed'), child);
        else flush();
      });
      return;
    }
  }
  function request(method: string, parameters: object = {}, { signal, deadlineMs = timeoutMs }: RequestOptions = {}): Promise<unknown> {
    if (!METHODS.has(method)) return Promise.reject(error('ERR_UNSUPPORTED_OPERATION', `Unsupported operation: ${method}`));
    if (!process || process.stdin.destroyed) return Promise.reject(error('ERR_WORKER_OFFLINE', 'Worker is not running'));
    if (signal?.aborted) return Promise.reject(error('ERR_ABORTED', 'Sidecar operation aborted'));
    if (pending.size >= maxPending) return Promise.reject(error('ERR_BACKPRESSURE', 'Worker request queue is full'));
    const id = `${epoch}:${++counter}`;
    const deadlineAt = Date.now() + integer(deadlineMs, 1, IPC_LIMITS.maxDeadlineMs, 'deadlineMs');
    const params = { ...parameters, deadlineAt };
    const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    if (bytes.length > maxMessageBytes) return Promise.reject(error('ERR_MESSAGE_TOO_LARGE', 'Worker request exceeds message limit'));
    if (queuedBytes + bytes.length > maxQueueBytes) return Promise.reject(error('ERR_BACKPRESSURE', 'Worker byte queue is full'));
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = { id, method, bytes, deadlineAt, resolve, reject, signal, sent: false, timer: undefined, expire: () => {}, abort: () => {} };
      entry.expire = () => {
        if (!pending.delete(id)) return;
        clearTimeout(entry.timer); signal?.removeEventListener('abort', entry.abort);
        reject(error('ERR_REQUEST_TIMEOUT', 'Worker request deadline exceeded', { method, outcome: entry.sent ? 'unknown' : 'not-sent' }));
      };
      entry.abort = () => {
        if (!pending.delete(id)) return;
        clearTimeout(entry.timer);
        reject(error('ERR_ABORTED', 'Sidecar operation aborted', { method, outcome: entry.sent ? 'unknown' : 'not-sent' }));
      };
      entry.timer = setTimeout(entry.expire, deadlineMs);
      signal?.addEventListener('abort', entry.abort, { once: true });
      pending.set(id, entry); queue.push(entry); queuedBytes += bytes.length; flush();
    });
  }
  function receive(input: unknown) {
    const message = validateRpcMessage(input);
    if ('method' in message) {
      if (own(message, 'id')) throw error('ERR_IPC_PROTOCOL', 'Worker cannot request parent operations');
      if (!['input', 'state', 'diagnostic'].includes(message.method)) throw error('ERR_IPC_PROTOCOL', 'Unknown worker notification');
      const value = message.params;
      if (message.method === 'input') {
        if (!current || openOutcomeUnknown || value.generation !== generation || value.deviceId !== current) return;
        const event = validateInputEvent(value);
        if (event.sequence <= lastInput) throw error('ERR_INPUT_ORDER', 'Worker input sequence is not increasing');
        lastInput = event.sequence; emit('input', event);
      } else if (message.method === 'state') {
        if (value.generation !== undefined && value.generation !== generation) return;
        emit('state', validateState(value));
      } else emit('diagnostic', { code: String(value.code ?? 'WORKER_DIAGNOSTIC').slice(0, 128), message: String(value.message ?? '').slice(0, 1024) });
      return;
    }
    if (message.id === null) return;
    const entry = pending.get(message.id);
    if (!entry) return; // Expired requests and previous process generations cannot settle new work.
    pending.delete(message.id); clearTimeout(entry.timer); entry.signal?.removeEventListener('abort', entry.abort);
    if (message.error) {
      const data = plain(message.error.data) ? message.error.data : {};
      entry.reject(error(typeof data.code === 'string' ? data.code : 'ERR_WORKER_OPERATION', message.error.message, { rpcCode: message.error.code, ...data }));
    } else entry.resolve(message.result);
  }
  async function start({ signal }: OperationContext = {}): Promise<Hello | null> {
    if (stopping) await stopping;
    if (tearingDown) await tearingDown;
    if (status === 'ready') return hello;
    if (starting) return starting;
    stopRequested = false;
    starting = (async () => {
      await preflight({ signal });
      if (stopRequested) throw error('ERR_ABORTED', 'Worker start was stopped');
      state('starting'); epoch++; processGeneration = 0; buffer = Buffer.alloc(0); writing = false;
      const child = spawnChild(launchCommand, args, { cwd, env: childEnvironment,
        stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
      process = child;
      const closed = new Promise<void>(resolve => child.once('close', (code, exitSignal) => {
        if (child === process) {
          rejectPending(error('ERR_WORKER_EXIT', 'Worker exited', { code, signal: exitSignal }));
          process = null; current = null;
          if (parentExit) { globalThis.process.removeListener('exit', parentExit); parentExit = null; }
          if (!stopRequested) state('failed', { code: 'ERR_WORKER_EXIT', exitCode: code, signal: exitSignal });
        }
        resolve();
      }));
      closedProcesses.set(child, closed);
      parentExit = () => child.kill(); globalThis.process.once('exit', parentExit);
      child.once('error', cause => fail(error('ERR_WORKER_START', `Unable to start worker: ${('code' in cause ? cause.code : 'unknown')}`), child));
      child.stdin.on('error', () => fail(error('ERR_WORKER_PIPE', 'Worker input pipe failed'), child));
      child.stdout.on('data', (chunk: Buffer) => {
        if (child !== process) return;
        try {
          let offset = 0;
          for (;;) {
            const newline = chunk.indexOf(10, offset);
            const part = newline < 0 ? chunk.subarray(offset) : chunk.subarray(offset, newline);
            if (buffer.length + part.length + 1 > maxMessageBytes) throw error('ERR_MESSAGE_TOO_LARGE', 'Worker message exceeds limit');
            buffer = Buffer.concat([buffer, part]);
            if (newline < 0) break;
            const line = new TextDecoder('utf-8', { fatal: true }).decode(buffer); buffer = Buffer.alloc(0);
            if (!line.trim()) throw error('ERR_IPC_PROTOCOL', 'Empty worker message');
            receive(JSON.parse(line)); offset = newline + 1;
            if (offset === chunk.length) break;
          }
        } catch (cause) { fail(cause instanceof SidecarError ? cause : error('ERR_IPC_PROTOCOL', 'Invalid worker protocol message'), child); }
      });
      child.stdout.once('end', () => {
        if (!stopRequested && child === process) fail(error('ERR_WORKER_EOF', buffer.length ? 'Truncated worker message' : 'Worker protocol stream ended'), child);
      });
      // Never retain arbitrary native diagnostic output (which can contain serials or payloads).
      let stderrBudget = maxMessageBytes;
      let lastStderrAt = performance.now();
      child.stderr.on('data', (chunk: Buffer) => {
        const now = performance.now();
        const refill = (now - lastStderrAt) * maxMessageBytes / 1000;
        stderrBudget = Math.min(maxMessageBytes, stderrBudget + refill) - chunk.length;
        lastStderrAt = now;
        if (stderrBudget < 0) fail(error('ERR_WORKER_DIAGNOSTICS', 'Worker diagnostic output exceeded the rate limit'), child);
      });
      try {
        const greeting = await request('hello', { protocol: IPC_VERSION, requiredFeatures: FEATURES, maxMessageBytes }, { signal });
        hello = validateHello(greeting, maxMessageBytes);
        if (expectedBuildId !== undefined && hello.buildId !== expectedBuildId) throw error('ERR_WORKER_BUILD_ID', 'Worker build ID differs from verified manifest');
        if (stopRequested) throw error('ERR_ABORTED', 'Worker start was stopped');
        state('ready'); return hello;
      } catch (cause) {
        fail(cause, child);
        await (tearingDown ?? terminate(child));
        throw cause;
      }
    })().catch(cause => { if (!process && !stopRequested) state('failed', { code: failureDetails(cause).code, message: 'Worker start failed' }); throw cause; }).finally(() => { starting = null; });
    return starting;
  }
  async function terminate(child: ChildProcessWithoutNullStreams | null): Promise<void> {
    if (!child) return;
    const ended = closedProcesses.get(child);
    if (child.exitCode !== null || child.signalCode !== null) return ended;
    if (!child.stdin.destroyed) child.stdin.end();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([ended, new Promise<void>(resolve => { timer = setTimeout(resolve, stopTimeoutMs); })]);
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await Promise.race([ended, new Promise<void>(resolve => { timer = setTimeout(resolve, stopTimeoutMs); })]); clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await ended; }
    }
  }
  async function stop(): Promise<void> {
    if (stopping) return stopping;
    stopRequested = true;
    stopping = (async () => {
      state('stopping');
      if (process && current) { try { await close(); } catch { /* EOF and process termination remain mandatory. */ } }
      if (process) await (tearingDown ?? terminate(process));
      if (starting) { try { await starting; } catch {} }
      rejectPending(error('ERR_WORKER_STOPPED', 'Worker stopped'));
      current = null; hello = null; state('stopped');
    })().finally(() => { stopping = null; });
    return stopping;
  }
  async function discover(options: OperationContext = {}): Promise<DeviceDescriptor[]> {
    if (status !== 'ready') throw error('ERR_WORKER_OFFLINE', 'Start the adapter before discovery');
    const devices = await request('discover', {}, options);
    if (!Array.isArray(devices) || devices.length > 64) throw error('ERR_IPC_PROTOCOL', 'Invalid discovery result');
    return devices.map(validateDeviceDescriptor);
  }
  async function open(deviceId: string, { generation: nextGeneration = generation + 1, sessionId, signal }: Partial<OpenContext> = {}) {
    if (status !== 'ready') throw error('ERR_WORKER_OFFLINE', 'Start the adapter before opening a device');
    if (current) throw error('ERR_DEVICE_BUSY', 'An adapter device is already open');
    if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 256) throw error('ERR_DEVICE_ID', 'Explicit device ID is required');
    // Explicit generations belong to the caller's session. A fresh worker may be
    // reused by a new session starting at one; implicit opens still increment.
    integer(nextGeneration, processGeneration + 1, Number.MAX_SAFE_INTEGER, 'generation');
    const openEpoch = epoch;
    generation = processGeneration = nextGeneration; lastInput = -1; current = deviceId;
    openOutcomeUnknown = false;
    try { return await request('open', { deviceId, generation, ...(sessionId ? { sessionId } : {}) }, { signal }); }
    catch (cause) {
      if (epoch === openEpoch && generation === nextGeneration && current === deviceId) {
        // A sent request can acquire the device after the caller stops waiting.
        openOutcomeUnknown = cause instanceof SidecarError && plain(cause.details) && cause.details.outcome === 'unknown';
        if (!openOutcomeUnknown) current = null;
      }
      throw cause;
    }
  }
  function close(options: OperationContext & { releaseReason?: 'host-exit' } = {}): Promise<unknown> {
    if (options.releaseReason !== undefined && options.releaseReason !== 'host-exit') return Promise.reject(error('ERR_IPC_CONFIG', 'Invalid device release reason'));
    if (closing) return closing;
    if (!current) return Promise.resolve({ status: 'closed' });
    const deviceId = current, openGeneration = generation, processEpoch = epoch;
    const promise = request('close', { deviceId, generation, ...(options.releaseReason ? { releaseReason: options.releaseReason } : {}) }, options).catch(cause => {
      if (openOutcomeUnknown && cause instanceof SidecarError && cause.code === 'ERR_DEVICE_CLOSED') return { status: 'closed' };
      throw cause;
    }).then(result => {
      if (epoch === processEpoch && generation === openGeneration && current === deviceId) current = null;
      return result;
    }).finally(() => { if (closing === promise) closing = null; });
    closing = promise;
    return promise;
  }
  function active<T extends OutputEnvelope>(payload: T): T & { deviceId: string; generation: number } {
    if (openOutcomeUnknown && current) throw error('ERR_DEVICE_BUSY', 'Close the device after an unconfirmed open before sending output');
    if (!current) throw error('ERR_DEVICE_CLOSED', 'Open a device before sending output');
    if (payload.deviceId !== undefined && payload.deviceId !== current) throw error('ERR_DEVICE_ID', 'Output device differs from open device');
    if (payload.generation !== undefined && payload.generation !== generation) throw error('ERR_STALE_GENERATION', 'Output generation is stale');
    return { ...payload, deviceId: current, generation };
  }
  return Object.freeze({
    id: descriptor.id, descriptor, preflight, start, stop, discover, open, close,
    setOutput(frame: DisplayFrame, requestOptions?: RequestOptions) {
      validateDisplayFrame(frame);
      const output = active(frame);
      if (hello && Buffer.byteLength(frame.data, 'base64') > hello.maxFrameBytes) throw error('ERR_FRAME_TOO_LARGE', 'Frame exceeds the negotiated worker limit');
      return request('setOutput', output, requestOptions);
    },
    setControl(control: ControlCommand, requestOptions?: RequestOptions) { validateControlCommand(control); return request('setControl', active(control), requestOptions); },
    async getState(requestOptions?: RequestOptions) { return validateState(await request('getState', current ? { deviceId: current, generation } : {}, requestOptions), true); },
    onInput(fn: (value: InputEvent) => void) { listeners.input.add(fn); return () => listeners.input.delete(fn); },
    onState(fn: (value: AdapterState) => void) { listeners.state.add(fn); return () => listeners.state.delete(fn); },
    onDiagnostic(fn: (value: Diagnostic) => void) { listeners.diagnostic.add(fn); return () => listeners.diagnostic.delete(fn); },
    get status() { return status; }, get pid() { return process?.pid ?? null; }, get generation() { return generation; },
  });
}

function validateState(value: unknown, snapshot = false): AdapterState {
  if (!plain(value) || (typeof value.state !== 'string' && typeof value.status !== 'string' && !(snapshot && typeof value.connected === 'boolean')) ||
      (value.deviceId !== undefined && value.deviceId !== null && typeof value.deviceId !== 'string') ||
      (value.generation !== undefined && (typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 0)) ||
      (value.code !== undefined && typeof value.code !== 'string') ||
      (value.message !== undefined && typeof value.message !== 'string')) throw error('ERR_IPC_PROTOCOL', 'Invalid worker state');
  return { ...value, deviceId: typeof value.deviceId === 'string' ? value.deviceId : undefined,
    state: String(value.state ?? value.status ?? (value.connected ? 'connected' : 'disconnected')) } as AdapterState;
}
function validateHello(value: unknown, maxMessageBytes: number): Hello {
  if (!plain(value) || !plain(value.protocol) || value.protocol.major !== IPC_VERSION.major ||
      typeof value.protocol.minor !== 'number' || !Number.isInteger(value.protocol.minor) || value.protocol.minor < 0 ||
      typeof value.buildId !== 'string' || !value.buildId || typeof value.implementationVersion !== 'string' ||
      !Array.isArray(value.features) || value.features.some(feature => typeof feature !== 'string') || FEATURES.some(feature => !Array.isArray(value.features) || !value.features.includes(feature)) ||
      typeof value.maxMessageBytes !== 'number' || !Number.isInteger(value.maxMessageBytes) || value.maxMessageBytes < maxMessageBytes ||
      typeof value.maxFrameBytes !== 'number' || !Number.isInteger(value.maxFrameBytes) || value.maxFrameBytes < 1 || value.maxFrameBytes > IPC_LIMITS.maxFrameBytes)
    throw error('ERR_IPC_VERSION', 'Worker hello is incompatible');
  return value as unknown as Hello;
}
