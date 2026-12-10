import type { AdapterDescriptor, DeviceDescriptor, MappingProfile, InputEvent, DisplayFrame, ControlCommand, HostTarget, OutputEvent } from '@hellgato/core/contracts';
export { createBridge, createN4ProProfile, createDeviceBridge } from '@hellgato/core';
export type { AdapterDescriptor, DeviceDescriptor, DeviceCapabilities, MappingProfile, InputEvent, DisplayFrame, ControlCommand } from '@hellgato/core/contracts';
export type MaybePromise<T> = T | Promise<T>;
export interface OperationContext { signal?: AbortSignal; sessionId?: string; }
export interface OpenContext extends OperationContext { generation: number; }
export interface AdapterState { state: string; deviceId?: string; generation?: number; code?: string; message?: string; }
export interface Diagnostic { code: string; message: string; sessionId?: string; generation?: number; }
export interface Adapter {
  readonly descriptor: AdapterDescriptor;
  preflight?(options?: OperationContext): MaybePromise<unknown>;
  start?(options?: OperationContext): MaybePromise<unknown>;
  discover(options?: OperationContext): MaybePromise<DeviceDescriptor[]>;
  open(deviceId: string, options: OpenContext): MaybePromise<unknown>;
  close(options?: OperationContext): MaybePromise<unknown>;
  stop?(): MaybePromise<unknown>;
  setOutput(frame: DisplayFrame): MaybePromise<unknown>;
  setControl(command: ControlCommand): MaybePromise<unknown>;
  getState?(options?: OperationContext): MaybePromise<AdapterState>;
  onInput(callback: (event: InputEvent) => void): () => void;
  onState(callback: (state: AdapterState) => void): () => void;
  onDiagnostic?(callback: (diagnostic: Diagnostic) => void): () => void;
}
export interface HostReadiness {
  ready: boolean;
  targetId: string;
  profileId: string;
  preparation?: string[];
  host?: { pid: number; creationTime: string; executableDigest: string };
}
export interface ReadinessContext extends OpenContext { device: DeviceDescriptor; profile: MappingProfile; sessionId: string; }
export type ReadinessProvider = ((context: ReadinessContext) => MaybePromise<HostReadiness>) | { inspect(context: ReadinessContext): MaybePromise<HostReadiness> };
export interface SessionBridge {
  start(): MaybePromise<unknown>;
  stop(): MaybePromise<unknown>;
  sendInput(event: InputEvent): boolean;
  on(event: 'output', callback: (output: OutputEvent) => void): unknown;
  on(event: 'clientConnected' | 'clientDisconnected', callback: (detail: { role?: string } | undefined) => void): unknown;
  off(event: 'output', callback: (output: OutputEvent) => void): unknown;
  off(event: 'clientConnected' | 'clientDisconnected', callback: (detail: { role?: string } | undefined) => void): unknown;
  readonly ports: { primary: number | null; child: number | null };
}
export interface SessionOptions {
  adapter: Adapter;
  deviceId: string;
  profile: MappingProfile;
  sessionId?: string;
  readiness?: ReadinessProvider;
  port?: number;
  childPort?: number;
  sleepDuration?: number;
  maxOutputQueue?: number;
  maxOutputQueueBytes?: number;
  bridgeFactory?: (options: { device: DeviceDescriptor; target: HostTarget; sessionId: string; generation: number; port?: number; childPort?: number; sleepDuration?: number }) => MaybePromise<SessionBridge>;
}
export type SessionState = 'idle' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed';
export interface SessionStatus { state: SessionState; sessionId: string; deviceId: string; generation: number; adapter: string; host: string; lastError: { code: string; message: string } | null; }
export interface Session {
  readonly id: string;
  readonly state: SessionState;
  readonly generation: number;
  readonly device: DeviceDescriptor | null;
  readonly profile: MappingProfile;
  readonly ports: { primary: number | null; child: number | null };
  readonly status: SessionStatus;
  start(): Promise<Session>;
  stop(): Promise<void>;
  reconnect(): Promise<Session>;
  on(event: 'state', callback: (state: SessionStatus) => void): this;
  on(event: 'diagnostic', callback: (diagnostic: Diagnostic) => void): this;
  on(event: 'input', callback: (input: InputEvent & { delivered: boolean }) => void): this;
  on(event: 'adapterState', callback: (state: AdapterState) => void): this;
  on(event: 'output', callback: (output: (DisplayFrame | ControlCommand) & { result: unknown }) => void): this;
  off(event: 'state', callback: (state: SessionStatus) => void): this;
  off(event: 'diagnostic', callback: (diagnostic: Diagnostic) => void): this;
  off(event: 'input', callback: (input: InputEvent & { delivered: boolean }) => void): this;
  off(event: 'adapterState', callback: (state: AdapterState) => void): this;
  off(event: 'output', callback: (output: OutputEvent & { result: unknown }) => void): this;
  off(event: string, callback: (...args: unknown[]) => void): this;
}
export { createSession, SessionError } from './src/session/index.mjs';
export interface RuntimeManifest {
  schemaVersion: 1;
  buildId: string;
  platform: string;
  arch: string;
  executableSha256: string;
  files?: { path: string; sha256: string }[];
}
export interface SidecarOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  descriptor?: AdapterDescriptor;
  id?: string;
  manifest?: RuntimeManifest;
  expectedBuildId?: string;
  requestTimeoutMs?: number;
  stopTimeoutMs?: number;
  maxMessageBytes?: number;
  maxPendingRequests?: number;
  maxQueueBytes?: number;
}
export interface SidecarAdapter extends Adapter { readonly id: string; readonly pid: number | null; readonly status: string; readonly generation: number; }
export { createSidecarAdapter } from './src/sidecar/index.mjs';
