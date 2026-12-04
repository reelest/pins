import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pin } from '../core/types';

async function writeAtomic(file: string, contents: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, contents);
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

export interface MemberInfo { id: number; name: string }

/** Pins are stored one JSON file each: pin_<id>.json. Member names live in _members.json. */
export class LocalStore {
  constructor(readonly dir: string) {}

  private file(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error(`bad pin id: ${id}`);
    return join(this.dir, `${id}.json`);
  }

  async save(pin: Pin): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const f = this.file(pin.id);
    await writeAtomic(f, JSON.stringify(pin, null, 2));
  }

  async load(id: string): Promise<Pin | null> {
    try {
      return JSON.parse(await readFile(this.file(id), 'utf8')) as Pin;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async list(): Promise<Pin[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const pins = await Promise.all(
      names.filter(n => n.startsWith('pin_') && n.endsWith('.json')).map(async n =>
        JSON.parse(await readFile(join(this.dir, n), 'utf8')) as Pin),
    );
    return pins.sort((a, b) => a.created.localeCompare(b.created));
  }

  async replaceAll(pins: Pin[]): Promise<void> {
    for (const p of pins) await this.save(p);
  }

  async saveMembers(members: MemberInfo[]): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeAtomic(join(this.dir, '_members.json'), JSON.stringify(members, null, 2));
  }

  async members(): Promise<MemberInfo[]> {
    try {
      return JSON.parse(await readFile(join(this.dir, '_members.json'), 'utf8')) as MemberInfo[];
    } catch {
      return [];
    }
  }

  /** Saves a screenshot next to the pins. Returns the path written. */
  async saveImage(name: string, data: Buffer): Promise<string> {
    if (!/^[\w.-]+\.png$/.test(name)) throw new Error(`bad image name: ${name}`);
    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, name);
    await writeFile(path, data);
    return path;
  }
}
