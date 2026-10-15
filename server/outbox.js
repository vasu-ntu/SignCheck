import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { dataDirectory } from './storage.js';

// This local demo doesn't send real email. Instead, each message is printed in the server's Terminal
// and added to data/outbox.log (ignored by Git, because reset links are secret).
// Swapping this one function for a real email service later would not change anything else.
const outboxPath = path.join(dataDirectory, 'outbox.log');

export async function sendEmail({ to, subject, text }) {
  const sentAt = new Date().toISOString();
  console.log(`\n--- Email (local outbox, not really sent) ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n---------------------------------------------\n`);
  await appendFile(outboxPath, `${JSON.stringify({ sentAt, to, subject, text })}\n`);
}
