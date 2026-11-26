import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function credential(env: NodeJS.ProcessEnv, variable: string, file: string) {
  if (env[variable]) return env[variable];
  if (!env.CREDENTIALS_DIRECTORY) return;
  try {
    return (await readFile(join(env.CREDENTIALS_DIRECTORY, file), 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
