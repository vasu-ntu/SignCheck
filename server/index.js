import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dataDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
const port = Number(process.env.PORT || 3001);
const processedPath = path.resolve(process.env.SIGNCHECK_PROCESSED || path.join(dataDirectory, 'processed/starter.jsonl'));
const { compareSequences } = await import('./scoring.js');

async function readJson(fileName, fallback) {
  const filePath = path.join(dataDirectory, fileName);
  return existsSync(filePath) ? JSON.parse(await readFile(filePath, 'utf8')) : fallback;
}

async function saveJson(fileName, value) {
  await writeFile(path.join(dataDirectory, fileName), `${JSON.stringify(value, null, 2)}\n`);
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return JSON.parse(body || '{}');
}

async function readProcessedSequences() {
  if (!existsSync(processedPath)) return [];
  const lines = (await readFile(processedPath, 'utf8')).split('\n').filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

function datasetSignForId(signId) {
  return signId.replace('thank-you', 'thankyou').replace('i-love-you', 'iloveyou');
}

const server = createServer(async (request, response) => {
  try {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type' });
      response.end();
      return;
    }
    if (request.method === 'GET' && request.url === '/api/health') return sendJson(response, 200, { status: 'ok', service: 'signcheck-api' });
    if (request.method === 'GET' && request.url === '/api/signs') return sendJson(response, 200, { signs: await readJson('signs.json', []) });
    if (request.method === 'GET' && request.url === '/api/attempts') return sendJson(response, 200, { attempts: await readJson('attempts.json', []) });
    if (request.method === 'GET' && request.url.startsWith('/api/reference/')) {
      const signId = request.url.split('/').pop();
      const sequences = (await readProcessedSequences()).filter((sequence) => sequence.sign === datasetSignForId(signId));
      if (!sequences.length) return sendJson(response, 404, { error: 'No reference sequence is available for this sign' });
      return sendJson(response, 200, { signId, sequence: sequences[0], source: 'kaggle-landmark-sample' });
    }
    if (request.method === 'GET' && request.url.startsWith('/api/self-test/')) {
      const signId = request.url.split('/').pop();
      const sequences = (await readProcessedSequences()).filter((sequence) => sequence.sign === datasetSignForId(signId));
      if (!sequences.length) return sendJson(response, 404, { error: 'No reference sequence is available for this sign' });
      const result = compareSequences(sequences[0], sequences[0]);
      return sendJson(response, 200, { ...result, signId, selfTest: true, expectedScore: 100 });
    }
    if (request.method === 'POST' && request.url === '/api/analyze') {
      const body = await readBody(request);
      const sequences = (await readProcessedSequences()).filter((sequence) => sequence.sign === datasetSignForId(body.signId));
      if (sequences.length < 2) return sendJson(response, 503, { error: 'No two processed reference sequences are available for this sign' });
      const attempt = body.sequence?.frames?.length ? body.sequence : sequences[1];
      const result = compareSequences(attempt, sequences[0]);
      if (body.sequence?.frames?.length && result.coverage < 20) return sendJson(response, 422, { error: 'Not enough hand landmarks were detected. Keep your signing hand visible and improve lighting, then try again.' });
      return sendJson(response, 200, { ...result, source: body.sequence?.frames?.length ? 'live-mediapipe-landmarks' : 'kaggle-landmark-sample', demo: !body.sequence?.frames?.length });
    }
    if (request.method === 'POST' && request.url === '/api/attempts') {
      const body = await readBody(request);
      if (!body.signId || !Number.isFinite(body.score) || !body.feedback) return sendJson(response, 400, { error: 'signId, score, and feedback are required' });
      const attempts = await readJson('attempts.json', []);
      const attempt = { id: randomUUID(), userId: 'demo-user', ...body, createdAt: new Date().toISOString(), modelVersion: 'demo-scoring-v1' };
      attempts.push(attempt);
      await saveJson('attempts.json', attempts);
      return sendJson(response, 201, { attempt });
    }
    return sendJson(response, 404, { error: 'Not found' });
  } catch (error) {
    console.error(error);
    return sendJson(response, 500, { error: 'The server could not complete the request' });
  }
});

server.listen(port, () => console.log(`SignCheck API listening on http://localhost:${port}`));