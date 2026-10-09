import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { dataDirectory, readJson, updateJson } from './storage.js';
import { checkSignup, clearedSessionCookie, createSession, createUser, deleteSession, publicUser, readSessionToken, sessionCookie, userForToken, verifyLogin } from './auth.js';

const port = Number(process.env.PORT || 3001);
const processedPath = path.resolve(process.env.SIGNCHECK_PROCESSED || path.join(dataDirectory, 'processed/starter.jsonl'));
const { compareSequences } = await import('./scoring.js');
const MAX_BODY_BYTES = 5 * 1024 * 1024; // a full 3-second attempt is well under 1 MB

// An error that should go back to the browser with a specific status code
class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    // Stop reading if someone sends far more data than any real request needs
    if (body.length > MAX_BODY_BYTES) throw new RequestError(413, 'The request is too large');
  }
  try {
    return JSON.parse(body || '{}');
  } catch {
    throw new RequestError(400, 'The request body is not valid JSON');
  }
}

async function readProcessedSequences() {
  if (!existsSync(processedPath)) return [];
  const lines = (await readFile(processedPath, 'utf8')).split('\n').filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

function datasetSignForId(signId) {
  return signId.replace('thank-you', 'thankyou').replace('i-love-you', 'iloveyou');
}

// How many frames of a recording show at least one hand
function handFrameCount(sequence) {
  return sequence.frames.filter((frame) => frame.left_handMask.some(Boolean) || frame.right_handMask.some(Boolean)).length;
}

// All recordings for a sign, most complete first. The first one is the reference the
// learner watches and is scored against; ties keep the order they appear in the file.
async function referencesFor(signId) {
  const sequences = (await readProcessedSequences()).filter((sequence) => sequence.sign === datasetSignForId(signId));
  return sequences
    .map((sequence, index) => ({ sequence, index, hands: handFrameCount(sequence) }))
    .sort((first, second) => second.hands - first.hands || first.index - second.index)
    .map(({ sequence }) => sequence);
}

async function isKnownSign(signId) {
  return typeof signId === 'string' && (await readJson('signs.json', [])).some((sign) => sign.id === signId);
}

// Trims text fields from the browser to a sensible length before saving them
const shortText = (value) => (typeof value === 'string' ? value.slice(0, 300) : null);

const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, 'http://localhost');
    // Only accept JSON posts. Plain HTML forms on other websites can't send JSON, which blocks cross-site form tricks.
    if (request.method === 'POST' && !String(request.headers['content-type'] || '').includes('application/json')) {
      return sendJson(response, 415, { error: 'Requests must be sent as JSON' });
    }
    if (request.method === 'GET' && pathname === '/api/health') return sendJson(response, 200, { status: 'ok', service: 'signcheck-api' });

    // Account routes: these work without being signed in
    if (request.method === 'POST' && pathname === '/api/auth/signup') {
      const details = checkSignup(await readBody(request));
      if (details.error) return sendJson(response, 400, { error: details.error });
      const user = await createUser(details);
      if (!user) return sendJson(response, 409, { error: 'That username is already taken.' });
      // Sign the new user straight in
      const token = await createSession(user.id);
      return sendJson(response, 201, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(token) });
    }
    if (request.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readBody(request);
      const user = await verifyLogin(body.username, body.password);
      // Same message whether the username or the password was wrong, so usernames can't be guessed
      if (!user) return sendJson(response, 401, { error: 'Incorrect username or password.' });
      const token = await createSession(user.id);
      return sendJson(response, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(token) });
    }
    if (request.method === 'POST' && pathname === '/api/auth/logout') {
      await deleteSession(readSessionToken(request));
      return sendJson(response, 200, { signedOut: true }, { 'Set-Cookie': clearedSessionCookie() });
    }

    // Everything below needs a signed-in user
    const user = await userForToken(readSessionToken(request));
    if (!user) return sendJson(response, 401, { error: 'Please sign in to continue.' });

    if (request.method === 'GET' && pathname === '/api/auth/me') return sendJson(response, 200, { user });
    if (request.method === 'GET' && pathname === '/api/signs') return sendJson(response, 200, { signs: await readJson('signs.json', []) });
    if (request.method === 'GET' && pathname === '/api/attempts') {
      // Each user only ever gets their own attempts back
      const attempts = (await readJson('attempts.json', [])).filter((attempt) => attempt.userId === user.id);
      return sendJson(response, 200, { attempts });
    }
    if (request.method === 'GET' && pathname.startsWith('/api/reference/')) {
      const signId = pathname.split('/').pop();
      if (!(await isKnownSign(signId))) return sendJson(response, 404, { error: 'Unknown sign' });
      const sequences = await referencesFor(signId);
      if (!sequences.length) return sendJson(response, 404, { error: 'No reference sequence is available for this sign' });
      return sendJson(response, 200, { signId, sequence: sequences[0], source: 'kaggle-landmark-sample' });
    }
    if (request.method === 'GET' && pathname.startsWith('/api/self-test/')) {
      const signId = pathname.split('/').pop();
      if (!(await isKnownSign(signId))) return sendJson(response, 404, { error: 'Unknown sign' });
      const sequences = await referencesFor(signId);
      if (!sequences.length) return sendJson(response, 404, { error: 'No reference sequence is available for this sign' });
      const result = compareSequences(sequences[0], sequences[0]);
      return sendJson(response, 200, { ...result, signId, selfTest: true, expectedScore: 100 });
    }
    if (request.method === 'POST' && pathname === '/api/analyze') {
      const body = await readBody(request);
      if (!(await isKnownSign(body.signId))) return sendJson(response, 400, { error: 'Unknown sign' });
      const sequences = await referencesFor(body.signId);
      if (sequences.length < 2) return sendJson(response, 503, { error: 'No two processed reference sequences are available for this sign' });
      const attempt = body.sequence?.frames?.length ? body.sequence : sequences[1];
      const result = compareSequences(attempt, sequences[0]);
      if (body.sequence?.frames?.length && result.coverage < 20) return sendJson(response, 422, { error: 'Not enough hand landmarks were detected. Keep your signing hand visible and improve lighting, then try again.' });
      return sendJson(response, 200, { ...result, source: body.sequence?.frames?.length ? 'live-mediapipe-landmarks' : 'kaggle-landmark-sample', demo: !body.sequence?.frames?.length });
    }
    if (request.method === 'POST' && pathname === '/api/attempts') {
      const body = await readBody(request);
      if (!(await isKnownSign(body.signId)) || !Number.isFinite(body.score) || body.score < 0 || body.score > 100 || !body.feedback || typeof body.feedback !== 'object') {
        return sendJson(response, 400, { error: 'signId, score, and feedback are required' });
      }
      // Only copy the fields we expect. The owner always comes from the session, never from the request.
      const attempt = {
        id: randomUUID(),
        userId: user.id,
        signId: body.signId,
        score: Math.round(body.score),
        feedback: { handShape: shortText(body.feedback.handShape), movement: shortText(body.feedback.movement), quality: shortText(body.feedback.quality) },
        landmarkCount: Number.isInteger(body.landmarkCount) ? body.landmarkCount : 0,
        source: shortText(body.source),
        // Keep the scoring version the analysis actually used
        modelVersion: shortText(body.modelVersion) || 'unknown',
        createdAt: new Date().toISOString(),
      };
      await updateJson('attempts.json', [], (attempts) => [...attempts, attempt]);
      return sendJson(response, 201, { attempt });
    }
    return sendJson(response, 404, { error: 'Not found' });
  } catch (error) {
    if (error instanceof RequestError) return sendJson(response, error.status, { error: error.message });
    console.error(error);
    return sendJson(response, 500, { error: 'The server could not complete the request' });
  }
});

server.listen(port, () => console.log(`SignCheck API listening on http://localhost:${port}`));
