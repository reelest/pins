#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHandler } from './handler';
import { Hub } from './hub';
import { directoryPersistence, toNodeListener, createServer } from './node';
import { parseInitialRooms, Store } from './store';

const argv = process.argv.slice(2);
const cmd = argv[0] ?? 'serve';

function flag(name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

async function main(): Promise<void> {
  const pinDir = process.env.PINS_DIR ?? join(process.cwd(), '.pins');
  const legacyFile = flag('--data') ?? process.env.PINS_DATA ?? join(process.cwd(), 'pins-server.json');
  const store = await Store.create(directoryPersistence(pinDir, legacyFile));
  if (cmd === 'init') {
    console.log(await store.createRoom());
    return;
  }
  if (cmd !== 'serve') throw new Error(`unknown command "${cmd}" (use init or serve)`);
  await store.ensureRooms(parseInitialRooms(process.env.PINS_INITIAL_ROOMS));

  const assets: Record<string, string> = {};
  try {
    assets.pins = await readFile(join(__dirname, '..', 'pins.js'), 'utf8');
  } catch {
    console.error('pins: dist/pins.js is missing. Run npm run build.');
  }
  const port = Number(flag('--port') ?? process.env.PORT ?? 8787);
  const handle = createHandler({ store, hub: new Hub(), assets });
  createServer(toNodeListener(handle)).listen(port, () => console.error(`pins server on :${port}`));
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
