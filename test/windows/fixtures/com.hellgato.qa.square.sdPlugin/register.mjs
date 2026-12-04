// The official editor toggles the two manifest states; this fixture only registers.
const arg = name => { const index = process.argv.indexOf(name); return index < 0 ? null : process.argv[index + 1]; };
const port = Number(arg('-port'));
const uuid = arg('-pluginUUID');
const event = arg('-registerEvent');
if (!Number.isInteger(port) || port < 1 || port > 65535 || !uuid || !event)
  throw new Error('Stream Deck did not provide plugin registration arguments');
const socket = new WebSocket(`ws://127.0.0.1:${port}`);
socket.addEventListener('open', () => socket.send(JSON.stringify({ event, uuid })), { once: true });
socket.addEventListener('close', () => process.exit(0), { once: true });
socket.addEventListener('error', () => process.exit(1), { once: true });
