import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

const socket = createConnection({ host: '127.0.0.1', port: Number(process.argv[2]) });
const commands = createInterface({ input: socket });
const requests = createInterface({ input: process.stdin });
requests.on('line', line => socket.write(line + '\n'));
commands.on('line', line => {
  const { close, exit, message } = JSON.parse(line);
  if (exit) {
    process.exitCode = exit;
    socket.end();
    return;
  }
  process.stdout.write(JSON.stringify(message) + '\n', () => { if (close) socket.end(); });
});
socket.on('close', () => {
  requests.close();
  process.stdin.pause();
});
