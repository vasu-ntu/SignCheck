import { readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Every JSON file the API reads or writes lives in the project's data/ folder
export const dataDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');

// One waiting line per file, so two requests can't overwrite each other's changes
const fileQueues = new Map();

export async function readJson(fileName, fallback) {
  const filePath = path.join(dataDirectory, fileName);
  // A missing file just means nothing has been saved yet
  return existsSync(filePath) ? JSON.parse(await readFile(filePath, 'utf8')) : fallback;
}

// Reads a file, lets `change` return the new contents, then saves it.
// Changes to the same file run one after another instead of at the same time.
export function updateJson(fileName, fallback, change) {
  const previous = fileQueues.get(fileName) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const updated = await change(await readJson(fileName, fallback));
    const filePath = path.join(dataDirectory, fileName);
    // Write to a temporary file first and then swap it in, so a crash never leaves half a file behind
    await writeFile(`${filePath}.tmp`, `${JSON.stringify(updated, null, 2)}\n`);
    await rename(`${filePath}.tmp`, filePath);
  });
  fileQueues.set(fileName, next);
  return next;
}
