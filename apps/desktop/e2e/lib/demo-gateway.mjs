// Starts the scripted model and a private gateway in front of it, writes {url, keys} to a file and runs until
// SIGTERM / SIGINT. scripts/screenshots.sh runs this outside its identity sandbox, because the gateway's own
// bubblewrap sandbox for server projects cannot be nested inside another one.
//   node e2e/lib/demo-gateway.mjs <gateway-home> <port> <out.json>
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startGateway } from './gateway.mjs';
import { startScriptedLlm } from './scripted-llm.mjs';

const [home, port, out] = process.argv.slice(2);
if (!home || !port || !out) {
  console.error('usage: node e2e/lib/demo-gateway.mjs <gateway-home> <port> <out.json>');
  process.exit(2);
}
const llm = await startScriptedLlm(0);
const gw = await startGateway(resolve(home), Number(port), llm.url);
writeFileSync(out, JSON.stringify({ url: gw.url, keys: gw.keys }));
const stop = async () => {
  gw.stop();
  await llm.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
