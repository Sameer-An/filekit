import next from 'next';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = next({ dev: false, dir: root, hostname: '127.0.0.1', port: 0 });

await app.prepare();
const server = createServer(app.getRequestHandler());
server.listen(0, '127.0.0.1', () => {
  process.send?.({ type: 'ready', port: server.address().port });
});

process.on('message', (message) => {
  if (message?.type !== 'environment') return;
  if (message.value === null) delete process.env[message.name];
  else process.env[message.name] = message.value;
  process.send?.({ type: 'environment-set', id: message.id });
});
