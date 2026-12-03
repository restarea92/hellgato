import { createInterface } from 'node:readline';

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const lines = createInterface({ input: process.stdin });
const layout = { width: 160, height: 64, rotation: 0, keys: Array.from({ length: 10 }, (_, index) => ({
  id: `key:${index}`, rect: [(index % 5) * 32, Math.floor(index / 5) * 32, 32, 32], sourceWidth: 120, sourceHeight: 120,
})) };
send({ event: 'ready', protocolVersion: 1, adapterId: 'fixture', modelId: 'fixture', layout });
process.on('message', input => send({ event: 'input', ...input }));
lines.once('close', () => process.disconnect());
lines.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'frame') process.send({ frame: request.params.jpeg });
  const result = request.method === 'discover' ? { devices: [{ id: 'fixture', capabilities: {} }] }
    : request.method === 'close' ? { status: 'closed' } : {};
  send({ id: request.id, result });
});
