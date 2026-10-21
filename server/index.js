import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { dataDirectory } from './storage.js';
import { createSign, deleteAttemptForUser, findUserById, leaderboard, listGoals, saveGoal, setLeaderboardOptIn, deleteUploadedReference, findSign, findUploadedReference, initDatabase, insertReceipt, listAllSigns, redeemReceipt, listAttemptsForUser, listSigns, saveUploadedReference, setSignRemoved, setUploadedReferenceVideo, signExists, updateSign, uploadedReferenceSummaries, usageAnalytics } from './db.js';
import { changePassword, checkSignup, clearedSessionCookie, createSession, createUser, deleteSession, ensureAdminAccount, publicUser, readSessionToken, requestPasswordReset, resetPassword, sessionCookie, updateProfile, userForToken, verifyLogin } from './auth.js';

const port = Number(process.env.PORT || 3001);
const processedPath = path.resolve(process.env.SIGNCHECK_PROCESSED || path.join(dataDirectory, 'processed/starter.jsonl'));
const { compareSequences } = await import('./scoring.js');
const MAX_BODY_BYTES = 5 * 1024 * 1024; // a full 3-second attempt is well under 1 MB
// Uploaded reference videos are kept in data/media/ (ignored by Git, as the README asks for videos)
const mediaDirectory = path.join(dataDirectory, 'media');
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const VIDEO_EXTENSIONS = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
const LEVELS = ['Beginner', 'Intermediate', 'Advanced'];
const COLORS = ['coral', 'yellow', 'blue', 'pink'];
const MAX_REFERENCE_FRAMES = 600;
// A live attempt has to have at least as many frames as the app tracks before it lets you start (8),
// and no more than the browser ever sends (600)
const MIN_ATTEMPT_FRAMES = 8;
const MAX_ATTEMPT_FRAMES = 600;
// How long an analysis result can wait to be saved
const RECEIPT_MINUTES = 30;
const MIN_REFERENCE_HAND_FRAMES = 10;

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

// Reads an uploaded file (sent as raw bytes rather than JSON), with a size limit
async function readRawBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413, 'The video is too large (50 MB maximum)');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readProcessedSequences() {
  if (!existsSync(processedPath)) return [];
  const lines = (await readFile(processedPath, 'utf8')).split('\n').filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

// How many frames of a recording show at least one hand
function handFrameCount(sequence) {
  return sequence.frames.filter((frame) => frame.left_handMask.some(Boolean) || frame.right_handMask.some(Boolean)).length;
}

// The dataset recordings for a sign, most complete first. Ties keep the order they appear in the file.
async function datasetReferencesFor(sign) {
  const sequences = (await readProcessedSequences()).filter((sequence) => sequence.sign === sign.datasetLabel);
  return sequences
    .map((sequence, index) => ({ sequence, index, hands: handFrameCount(sequence) }))
    .sort((first, second) => second.hands - first.hands || first.index - second.index)
    .map(({ sequence }) => sequence);
}

// All reference recordings for a sign. The first one is the reference learners watch and are scored against:
// an admin-uploaded recording if there is one, otherwise the most complete dataset recording.
async function referencesFor(signId) {
  const sign = findSign(signId);
  if (!sign) return [];
  const uploaded = findUploadedReference(signId);
  const dataset = await datasetReferencesFor(sign);
  return uploaded ? [{ sign: sign.datasetLabel, frames: uploaded.frames, source: 'admin-upload' }, ...dataset] : dataset;
}

async function isKnownSign(signId) {
  return signExists(signId);
}

// How clearly the hands were tracked during an attempt, from 0 to 100: the hand model's own certainty in each
// frame, with frames where no hand was found counting as 0
function trackingConfidence(frames) {
  const scores = frames.map((frame) => {
    const values = [frame?.detection?.left_hand, frame?.detection?.right_hand].filter(Number.isFinite);
    if (values.length) return Math.min(1, Math.max(...values));
    // Older clients don't send the model's certainty, so fall back to "was a hand found at all"
    return frame?.left_handMask?.some?.(Boolean) || frame?.right_handMask?.some?.(Boolean) ? 1 : 0;
  });
  return scores.length ? Math.round((scores.reduce((total, value) => total + value, 0) / scores.length) * 100) : 0;
}
// Tidies a text field: trims it and squashes repeated spaces
const cleanText = (value) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');

// Checks the admin's sign form and returns either an error message or the cleaned-up details
function checkSignDetails(body) {
  const name = cleanText(body.name);
  const category = cleanText(body.category);
  const language = cleanText(body.language) || 'ASL';
  const datasetLabel = cleanText(body.datasetLabel).toLowerCase();
  if (!name || name.length > 40) return { error: 'Enter a sign name (up to 40 characters).' };
  if (!LEVELS.includes(body.level)) return { error: 'Choose a level.' };
  if (!category || category.length > 30) return { error: 'Enter a category (up to 30 characters).' };
  if (language.length > 20) return { error: 'The language can be up to 20 characters.' };
  if (!COLORS.includes(body.color)) return { error: 'Choose a colour.' };
  if (datasetLabel && !/^[a-z0-9_-]{1,40}$/.test(datasetLabel)) return { error: 'Dataset labels can only use letters, numbers, - and _.' };
  return { name, level: body.level, category, language, color: body.color, datasetLabel };
}

// True if every frame has exactly the shape the scoring code expects: 21 points per hand and 33 body points,
// each either null or three numbers, plus a true/false mask for each. Extra fields are allowed.
function framesHaveValidShape(frames) {
  const isPointList = (list, size) => Array.isArray(list) && list.length === size && list.every((point) => point === null || (Array.isArray(point) && point.length === 3 && point.every(Number.isFinite)));
  const isMaskList = (list, size) => Array.isArray(list) && list.length === size && list.every((value) => typeof value === 'boolean');
  return frames.every((frame) => frame && isPointList(frame.left_hand, 21) && isPointList(frame.right_hand, 21) && isPointList(frame.pose, 33) && isMaskList(frame.left_handMask, 21) && isMaskList(frame.right_handMask, 21) && isMaskList(frame.poseMask, 33));
}

// Checks landmark data sent from the admin's browser has exactly the shape the scoring code expects,
// and keeps only those fields
function cleanReferenceFrames(frames) {
  if (!Array.isArray(frames) || !frames.length || frames.length > MAX_REFERENCE_FRAMES) return { error: `A reference needs between 1 and ${MAX_REFERENCE_FRAMES} frames.` };
  if (!framesHaveValidShape(frames)) return { error: 'The landmark data is not in the expected format.' };
  const cleaned = frames.map((frame, index) => ({ frame: index, left_hand: frame.left_hand, right_hand: frame.right_hand, pose: frame.pose, left_handMask: frame.left_handMask, right_handMask: frame.right_handMask, poseMask: frame.poseMask, normalizationValid: Boolean(frame.normalizationValid) }));
  const hands = handFrameCount({ frames: cleaned });
  if (hands < MIN_REFERENCE_HAND_FRAMES) return { error: `A hand needs to be visible in at least ${MIN_REFERENCE_HAND_FRAMES} frames (found ${hands}).` };
  return { frames: cleaned, handFrames: hands };
}

// Looks at the first bytes of a file to check it is really a video. WebM files start with a fixed "EBML" marker.
// MP4 and MOV files are made of labelled boxes, and the label of the first box (bytes 4 to 8) is one of a known few.
function looksLikeVideo(bytes, contentType) {
  if (contentType === 'video/webm') return bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3;
  const firstBox = bytes.length >= 8 ? bytes.toString('latin1', 4, 8) : '';
  return ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip', 'pnot'].includes(firstBox);
}

// Deletes an uploaded video file, ignoring it if it's already gone
function removeVideoFile(fileName) {
  if (!fileName) return;
  const filePath = path.join(mediaDirectory, path.basename(fileName));
  if (existsSync(filePath)) unlinkSync(filePath);
}

// Sends a stored video, supporting the "Range" requests browsers use to skip around in a video
function sendVideo(request, response, fileName, contentType) {
  const filePath = path.join(mediaDirectory, path.basename(fileName));
  if (!existsSync(filePath)) return sendJson(response, 404, { error: 'The video file is missing' });
  const size = statSync(filePath).size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '');
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      response.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return response.end();
    }
    response.writeHead(206, { 'Content-Type': contentType, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes' });
    return createReadStream(filePath, { start, end }).pipe(response);
  }
  response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
  return createReadStream(filePath).pipe(response);
}

// Handles every /api/admin/... request. The caller has already checked the user is the admin.
async function handleAdmin(request, response, pathname, user) {
  if (request.method === 'GET' && pathname === '/api/admin/analytics') return sendJson(response, 200, usageAnalytics());

  if (request.method === 'GET' && pathname === '/api/admin/signs') {
    // Count the dataset recordings each sign has, so the admin can see where each reference comes from
    const datasetCounts = {};
    (await readProcessedSequences()).forEach((sequence) => { datasetCounts[sequence.sign] = (datasetCounts[sequence.sign] || 0) + 1; });
    const uploaded = uploadedReferenceSummaries();
    const signs = listAllSigns().map((sign) => ({ ...sign, uploadedReference: uploaded[sign.id] || null, datasetRecordings: datasetCounts[sign.datasetLabel] || 0 }));
    return sendJson(response, 200, { signs });
  }

  if (request.method === 'POST' && pathname === '/api/admin/signs') {
    const details = checkSignDetails(await readBody(request));
    if (details.error) return sendJson(response, 400, { error: details.error });
    // The sign's id comes from its name (for example "Good morning" becomes "good-morning") and never changes,
    // because it's used in page addresses and saved attempts
    const id = details.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!id) return sendJson(response, 400, { error: 'The sign name needs at least one letter or number.' });
    const sign = { ...details, id, datasetLabel: details.datasetLabel || id.replaceAll('-', '') };
    if (!createSign(sign)) return sendJson(response, 409, { error: 'A sign with this name already exists (it may have been removed, in which case restore it instead).' });
    return sendJson(response, 201, { sign: findSign(id) });
  }

  const match = /^\/api\/admin\/signs\/([^/]+)(\/[a-z/]+)?$/.exec(pathname);
  if (!match) return sendJson(response, 404, { error: 'Not found' });
  const sign = findSign(match[1]);
  if (!sign) return sendJson(response, 404, { error: 'Unknown sign' });
  const action = match[2] || '';

  if (request.method === 'POST' && action === '') {
    const details = checkSignDetails(await readBody(request));
    if (details.error) return sendJson(response, 400, { error: details.error });
    updateSign({ ...details, id: sign.id, datasetLabel: details.datasetLabel || sign.datasetLabel });
    return sendJson(response, 200, { sign: findSign(sign.id) });
  }
  if (request.method === 'POST' && action === '/remove') {
    // Hidden from learners, but the sign, its reference and everyone's attempts are kept
    setSignRemoved(sign.id, true);
    return sendJson(response, 200, { sign: findSign(sign.id) });
  }
  if (request.method === 'POST' && action === '/restore') {
    setSignRemoved(sign.id, false);
    return sendJson(response, 200, { sign: findSign(sign.id) });
  }
  if (request.method === 'POST' && action === '/reference') {
    const body = await readBody(request);
    const checked = cleanReferenceFrames(body.frames);
    if (checked.error) return sendJson(response, 400, { error: checked.error });
    // Replacing a reference also removes the old video
    removeVideoFile(findUploadedReference(sign.id)?.videoFile);
    saveUploadedReference({ signId: sign.id, frames: checked.frames, frameCount: checked.frames.length, handFrameCount: checked.handFrames, uploadedBy: user.id });
    return sendJson(response, 201, { reference: uploadedReferenceSummaries()[sign.id] });
  }
  if (request.method === 'POST' && action === '/reference/remove') {
    // The sign goes back to using the dataset recordings
    removeVideoFile(findUploadedReference(sign.id)?.videoFile);
    deleteUploadedReference(sign.id);
    return sendJson(response, 200, { removed: true });
  }
  if (request.method === 'PUT' && action === '/reference/video') {
    const reference = findUploadedReference(sign.id);
    if (!reference) return sendJson(response, 409, { error: 'Save the landmark reference before uploading its video.' });
    const contentType = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const extension = VIDEO_EXTENSIONS[contentType];
    if (!extension) return sendJson(response, 415, { error: 'Upload an MP4, WebM or MOV video.' });
    const video = await readRawBody(request, MAX_VIDEO_BYTES);
    if (!video.length) return sendJson(response, 400, { error: 'The video file is empty.' });
    // Check the file really is a video of the type it claims to be, not just something renamed
    if (!looksLikeVideo(video, contentType)) return sendJson(response, 400, { error: 'That file is not a valid MP4, WebM or MOV video.' });
    // A random file name, so nothing from the request ends up in a file path
    const fileName = `${randomUUID()}.${extension}`;
    mkdirSync(mediaDirectory, { recursive: true });
    await writeFile(path.join(mediaDirectory, fileName), video);
    removeVideoFile(reference.videoFile);
    setUploadedReferenceVideo(sign.id, fileName, contentType);
    return sendJson(response, 201, { reference: uploadedReferenceSummaries()[sign.id] });
  }
  if (request.method === 'GET' && action === '/reference/video') {
    const reference = findUploadedReference(sign.id);
    if (!reference?.videoFile) return sendJson(response, 404, { error: 'This sign has no uploaded video' });
    return sendVideo(request, response, reference.videoFile, reference.videoType);
  }
  return sendJson(response, 404, { error: 'Not found' });
}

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
      const { user, error } = await createUser(details);
      if (error) return sendJson(response, 409, { error });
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
    if (request.method === 'POST' && pathname === '/api/auth/forgot') {
      const body = await readBody(request);
      await requestPasswordReset(body.identifier);
      // Always the same reply, whether or not an account matched
      return sendJson(response, 200, { sent: true });
    }
    if (request.method === 'POST' && pathname === '/api/auth/reset') {
      const result = await resetPassword(await readBody(request));
      if (result.error) return sendJson(response, 400, { error: result.error });
      return sendJson(response, 200, { reset: true });
    }

    // Everything below needs a signed-in user
    const user = await userForToken(readSessionToken(request));
    if (!user) return sendJson(response, 401, { error: 'Please sign in to continue.' });

    // Admin routes: only the admin account may use them, whatever the browser sends
    if (pathname.startsWith('/api/admin/')) {
      if (user.role !== 'admin') return sendJson(response, 403, { error: 'Only the admin can do that.' });
      return await handleAdmin(request, response, pathname, user);
    }

    if (request.method === 'GET' && pathname === '/api/auth/me') return sendJson(response, 200, { user });
    // Edit profile: users can only ever change their own account (the id comes from the session)
    if (request.method === 'POST' && pathname === '/api/account/profile') {
      const result = updateProfile(user.id, await readBody(request));
      if (result.error) return sendJson(response, 400, { error: result.error });
      return sendJson(response, 200, { user: result.user });
    }
    if (request.method === 'POST' && pathname === '/api/account/password') {
      const result = await changePassword(user.id, await readBody(request), readSessionToken(request));
      if (result.error) return sendJson(response, 400, { error: result.error });
      return sendJson(response, 200, { changed: true });
    }
    // Choosing whether to appear on the leaderboard (only ever for your own account)
    if (request.method === 'POST' && pathname === '/api/account/leaderboard') {
      const body = await readBody(request);
      if (typeof body.optIn !== 'boolean') return sendJson(response, 400, { error: 'optIn must be true or false' });
      setLeaderboardOptIn(user.id, body.optIn);
      return sendJson(response, 200, { user: publicUser(findUserById(user.id)) });
    }
    // Goals: a target score per sign, private to each learner
    if (request.method === 'GET' && pathname === '/api/goals') return sendJson(response, 200, { goals: listGoals(user.id) });
    if (request.method === 'POST' && pathname === '/api/goals') {
      const body = await readBody(request);
      if (!(await isKnownSign(body.signId))) return sendJson(response, 400, { error: 'Unknown sign' });
      // An empty target removes the goal; otherwise it must be a whole number from 1 to 100
      const clearing = body.targetScore === null || body.targetScore === '';
      if (!clearing && !(Number.isInteger(body.targetScore) && body.targetScore >= 1 && body.targetScore <= 100)) return sendJson(response, 400, { error: 'Choose a target score from 1 to 100.' });
      saveGoal(user.id, body.signId, clearing ? null : body.targetScore);
      return sendJson(response, 200, { goals: listGoals(user.id) });
    }
    // Leaderboard: only learners who opted in, and only their name and best scores (no usernames or ids)
    if (request.method === 'GET' && pathname === '/api/leaderboard') {
      const entries = leaderboard().map(({ userId, name, bestScores, overall }) => ({ name, bestScores, overall, isYou: userId === user.id }));
      return sendJson(response, 200, { entries, optedIn: Boolean(user.leaderboardOptIn) });
    }
    if (request.method === 'GET' && pathname === '/api/signs') return sendJson(response, 200, { signs: listSigns() });
    if (request.method === 'GET' && pathname === '/api/attempts') {
      // Each user only ever gets their own attempts back
      return sendJson(response, 200, { attempts: listAttemptsForUser(user.id) });
    }
    if (request.method === 'GET' && pathname.startsWith('/api/reference/')) {
      const signId = pathname.split('/').pop();
      if (!(await isKnownSign(signId))) return sendJson(response, 404, { error: 'Unknown sign' });
      const sequences = await referencesFor(signId);
      if (!sequences.length) return sendJson(response, 404, { error: 'No reference sequence is available for this sign' });
      return sendJson(response, 200, { signId, sequence: sequences[0], source: sequences[0].source || 'kaggle-landmark-sample' });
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
      const frames = Array.isArray(body.sequence?.frames) ? body.sequence.frames : [];
      // Nothing tracked at all: give a clear error instead of a score (it used to score a stored sample here)
      if (!frames.length) return sendJson(response, 422, { error: 'We couldn\'t see your hands or body during the attempt. Make sure the camera shows you from head to waist, improve the lighting, then try again.' });
      // Broken or tampered data gets a clear error instead of crashing the scoring
      if (frames.length > MAX_ATTEMPT_FRAMES || !framesHaveValidShape(frames)) return sendJson(response, 400, { error: 'The attempt data was not in the expected format, so it could not be scored. Please try again.' });
      // Too short to be a real sign: a 3-second attempt normally has 30 frames or more
      if (frames.length < MIN_ATTEMPT_FRAMES) return sendJson(response, 422, { error: 'The attempt was too short to score. Perform the whole sign during the 3-second window, then try again.' });
      // Every point is measured from the shoulders, so without them the comparison would be meaningless
      if (frames.filter((frame) => frame.normalizationValid !== false).length < frames.length / 2) return sendJson(response, 422, { error: 'Both shoulders need to be visible for most of the attempt. Step back so the camera shows you from head to waist, then try again.' });
      const sequences = await referencesFor(body.signId);
      if (!sequences.length) return sendJson(response, 503, { error: 'No reference recording is available for this sign yet' });
      // Compare with the three most complete reference recordings and keep the closest match, so one
      // unusual recording doesn't decide the score
      const result = sequences.slice(0, 3).map((reference) => compareSequences(body.sequence, reference)).reduce((best, next) => (next.score > best.score ? next : best));
      // Too few hand points to compare fairly: reject rather than give a misleading score
      if (result.coverage < 20) return sendJson(response, 422, { error: 'Not enough hand landmarks were detected. Keep your signing hand visible and improve lighting, then try again.' });
      const tracking = trackingConfidence(frames);
      // Keep the result on the server and hand back a receipt; saving the attempt must return this receipt
      const receiptId = randomUUID();
      insertReceipt({ id: receiptId, userId: user.id, signId: body.signId, score: result.score, feedback: result.feedback, landmarkCount: frames.length, source: 'live-mediapipe-landmarks', modelVersion: result.modelVersion, expiresAt: Date.now() + RECEIPT_MINUTES * 60 * 1000 });
      return sendJson(response, 200, { ...result, trackingConfidence: tracking, comparisonConfidence: result.coverage, confidence: Math.round((tracking + result.coverage) / 2), source: 'live-mediapipe-landmarks', demo: false, receiptId });
    }
    if (request.method === 'POST' && pathname === '/api/attempts') {
      const body = await readBody(request);
      // Only results the server worked out itself can be saved: the score, feedback and scoring version all come
      // from the receipt the analysis gave out, never from the request
      if (typeof body.receiptId !== 'string' || !body.receiptId) return sendJson(response, 400, { error: 'This result did not come from an analysis, so it cannot be saved.' });
      const attempt = redeemReceipt(body.receiptId, user.id, randomUUID());
      // The same message whether the receipt was already used, expired or belongs to someone else
      if (!attempt) return sendJson(response, 409, { error: 'This result has already been saved or is no longer available. Please try the sign again.' });
      return sendJson(response, 201, { attempt });
    }
    // Discard an attempt. The owner check is part of the delete, so nobody can remove someone else's attempt.
    const discard = /^\/api\/attempts\/([^/]+)\/delete$/.exec(pathname);
    if (request.method === 'POST' && discard) {
      if (!deleteAttemptForUser(discard[1], user.id)) return sendJson(response, 404, { error: 'Attempt not found' });
      return sendJson(response, 200, { deleted: true });
    }
    return sendJson(response, 404, { error: 'Not found' });
  } catch (error) {
    if (error instanceof RequestError) return sendJson(response, error.status, { error: error.message });
    console.error(error);
    return sendJson(response, 500, { error: 'The server could not complete the request' });
  }
});

// Set up the database (tables, the one-off JSON copy, a backup and the admin account) before accepting requests
await initDatabase();
await ensureAdminAccount();
server.listen(port, () => console.log(`SignCheck API listening on http://localhost:${port}`));
