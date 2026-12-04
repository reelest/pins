import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface Config { server: string; site?: string; token?: string }

/** Reads .pinsrc from `dir`. PINS_SERVER, PINS_SITE and PINS_TOKEN override it. */
export async function loadConfig(dir: string): Promise<Config> {
  let file: Partial<Config> = {};
  try {
    file = JSON.parse(await readFile(join(dir, '.pinsrc'), 'utf8')) as Partial<Config>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return {
    server: process.env.PINS_SERVER ?? file.server ?? 'http://localhost:8787',
    site: process.env.PINS_SITE ?? file.site,
    token: process.env.PINS_TOKEN ?? file.token,
  };
}
