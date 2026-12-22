import { appendFileSync } from 'node:fs';
import { keyNumber, squareImage } from './render.mjs';

const arg = name => { const index = process.argv.indexOf(name); return index < 0 ? null : process.argv[index + 1]; };
const port = Number(arg('-port'));
const uuid = arg('-pluginUUID');
const event = arg('-registerEvent');
if (!Number.isInteger(port) || port < 1 || port > 65535 || !uuid || !event)
  throw new Error('Stream Deck did not provide plugin registration arguments');
const info = JSON.parse(arg('-info') ?? '{}');
const devices = new Map((info.devices ?? []).map(device => [device.id, device.size]));
const actions = new Map();
const socket = new WebSocket(`ws://127.0.0.1:${port}`);
const render = action => {
  const size = devices.get(action.device);
  if (!size) return;
  const number = keyNumber(action.payload.coordinates, size);
  // Automatic action states remain responsible for toggling on each key press.
  for (const state of [0, 1]) socket.send(JSON.stringify({ event: 'setImage', context: action.context,
    payload: { image: squareImage(number, state === 1), target: 0, state } }));
};
socket.addEventListener('open', () => socket.send(JSON.stringify({ event, uuid })), { once: true });
socket.addEventListener('message', message => {
  const action = JSON.parse(message.data);
  if (action.action === 'com.hellgato.qa.square.rotate') {
    const p = action.payload ?? {};
    if (p.controller === 'Encoder' && ['willAppear', 'dialRotate'].includes(action.event)) {
      appendFileSync(new URL('./dial-events.jsonl', import.meta.url), JSON.stringify({ event: action.event, device: action.device, context: action.context, column: p.coordinates?.column, row: p.coordinates?.row, ticks: p.ticks }) + '\n');
    }
    return;
  }
  if (action.event === 'deviceDidConnect') {
    devices.set(action.device, action.deviceInfo.size);
    for (const current of actions.values()) if (current.device === action.device) render(current);
  } else if (action.event === 'willAppear') {
    actions.set(action.context, action);
    render(action);
  } else if (action.event === 'willDisappear') actions.delete(action.context);
});
socket.addEventListener('close', () => process.exit(0), { once: true });
socket.addEventListener('error', () => process.exit(1), { once: true });
