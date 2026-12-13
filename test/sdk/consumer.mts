import { createDeviceBridge, createSession, createSidecarAdapter } from 'hellgato';
import type { Adapter, ControlCommand, InputEvent, SessionOptions } from 'hellgato';
import { createNonN4Simulator, createSimulatorProfile } from 'hellgato/testing';
import { createMiraboxN4ProAdapter } from 'hellgato/adapters/mirabox-n4-pro';
import { validateInputEvent } from '@hellgato/core/contracts';
import type { InputEnvelope } from '@hellgato/core/contracts';

const adapter = createNonN4Simulator();
const device = adapter.device;
const profile = createSimulatorProfile(device);
const session = createSession({
  adapter, deviceId: device.id, profile, maxOutputQueueBytes: 4096,
  readiness: ({ profile }) => ({ ready: true, profileId: profile.id, targetId: profile.target.id }),
});
const bridge = createDeviceBridge({ device, target: profile.target });
session.on('input', event => {
  if (event.delivered) bridge.sendInput(validateInputEvent(event));
});
session.on('output', event => {
  if (event.type === 'frame') adapter.setOutput(event);
  else adapter.setControl(event);
});
const worker: Adapter = createSidecarAdapter({ command: 'worker', requestTimeoutMs: 500 });
worker.onInput(event => {
  if (event.type === 'dial' && event.kind === 'rotate') event.delta.toFixed();
});

type Reject<T extends false> = T;
type IncompleteRequests = [
  Reject<{ device: typeof device } extends Parameters<typeof createDeviceBridge>[0] ? true : false>,
  Reject<InputEnvelope & { type: 'touch'; gesture: 'swipe'; x: 1; y: 2 } extends InputEvent ? true : false>,
  Reject<{ command: string } extends Parameters<typeof createMiraboxN4ProAdapter>[0] ? true : false>,
  Reject<Omit<SessionOptions, 'profile'> extends SessionOptions ? true : false>,
  Reject<InputEnvelope & { type: 'key'; index: 0 } extends InputEvent ? true : false>,
  Reject<InputEnvelope & { type: 'dial'; kind: 'rotate'; index: 1 } extends InputEvent ? true : false>,
  Reject<{ type: 'control'; control: 'brightness'; value: boolean } extends ControlCommand ? true : false>,
];
