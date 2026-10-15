import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Every data file the API uses lives in the project's data/ folder
export const dataDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');

// Reads a JSON file from data/. Used for signs.json and for the one-off copy of the old
// users/sessions/attempts JSON files into the database (those files are never written to).
export async function readJson(fileName, fallback) {
  const filePath = path.join(dataDirectory, fileName);
  // A missing file just means nothing was saved there
  return existsSync(filePath) ? JSON.parse(await readFile(filePath, 'utf8')) : fallback;
}
