import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory, readJson } from './storage.js';

// The whole database is one file in data/ (ignored by Git), with dated copies kept in data/backups/
const databasePath = path.join(dataDirectory, 'signcheck.db');
const backupDirectory = path.join(dataDirectory, 'backups');
const BACKUPS_TO_KEEP = 7;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
// SQLite's error codes for "that already exists": 2067 for a unique column (like a username),
// 1555 for a primary key (like a sign id)
const ALREADY_EXISTS = new Set([2067, 1555]);

const db = new DatabaseSync(databasePath);
// Make SQLite enforce the links between tables (for example, an attempt must belong to a real user)
db.exec('PRAGMA foreign_keys = ON');

// Create the tables the first time the server runs; later runs leave existing data alone
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS signs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    level TEXT NOT NULL,
    category TEXT NOT NULL,
    color TEXT NOT NULL,
    position INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sign_id TEXT NOT NULL,
    score INTEGER NOT NULL,
    feedback TEXT NOT NULL,
    landmark_count INTEGER NOT NULL DEFAULT 0,
    source TEXT,
    model_version TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS attempts_by_user ON attempts (user_id, created_at);
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  -- One reference recording per sign, uploaded by an admin. It replaces the dataset recordings as the
  -- reference learners watch and are scored against. The video itself is stored as a file in data/media/.
  CREATE TABLE IF NOT EXISTS sign_references (
    sign_id TEXT PRIMARY KEY REFERENCES signs(id),
    frames TEXT NOT NULL,
    frame_count INTEGER NOT NULL,
    hand_frame_count INTEGER NOT NULL,
    video_file TEXT,
    video_type TEXT,
    uploaded_by TEXT,
    created_at TEXT NOT NULL
  );
  -- Each learner's target score for a sign (one goal per sign)
  CREATE TABLE IF NOT EXISTS goals (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sign_id TEXT NOT NULL,
    target_score INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, sign_id)
  );
  -- The result of each analysis, kept on the server until it is saved. Saving an attempt has to hand back one
  -- of these receipts, so a score that the server never calculated can't be saved, and each one saves once.
  CREATE TABLE IF NOT EXISTS analysis_receipts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sign_id TEXT NOT NULL,
    score INTEGER NOT NULL,
    feedback TEXT NOT NULL,
    landmark_count INTEGER NOT NULL,
    source TEXT,
    model_version TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  -- Password reset links. Like sessions, only a fingerprint of each link's secret is stored.
  CREATE TABLE IF NOT EXISTS password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
`);

// Adds a column to an existing table if it isn't there yet, so databases made by older versions get upgraded
function addColumnIfMissing(table, column, definition) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
// Every existing account is a learner; only the built-in admin account gets 'admin'
addColumnIfMissing('users', 'role', "TEXT NOT NULL DEFAULT 'learner'");
// The label the sign has in the dataset file (for example 'thankyou' for 'thank-you'), so new signs need no code change
addColumnIfMissing('signs', 'dataset_label', 'TEXT');
addColumnIfMissing('signs', 'language', "TEXT NOT NULL DEFAULT 'ASL'");
// When an admin removes a sign it is hidden, not erased, so learners' history for it is kept
addColumnIfMissing('signs', 'deleted_at', 'TEXT');
// Older signs get their dataset label the same way the server used to work it out (drop the hyphens)
db.exec("UPDATE signs SET dataset_label = REPLACE(id, '-', '') WHERE dataset_label IS NULL");
// An optional email address, used for password resets. Two accounts can't share one.
addColumnIfMissing('users', 'email', 'TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (email) WHERE email IS NOT NULL');
// Whether the learner has chosen to appear on the leaderboard. Off unless they switch it on.
addColumnIfMissing('users', 'leaderboard_opt_in', 'INTEGER NOT NULL DEFAULT 0');

// Runs a group of changes together: either all of them are saved, or none are
function inTransaction(work) {
  db.exec('BEGIN');
  try {
    work();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Turn database rows (snake_case columns) back into the shapes the rest of the app already uses
const toUser = (row) => row && { id: row.id, name: row.name, username: row.username, email: row.email, role: row.role, leaderboardOptIn: Boolean(row.leaderboard_opt_in), passwordSalt: row.password_salt, passwordHash: row.password_hash, createdAt: row.created_at };
const toSign = (row) => ({ id: row.id, name: row.name, level: row.level, category: row.category, color: row.color, language: row.language });
const toAdminSign = (row) => ({ ...toSign(row), datasetLabel: row.dataset_label, deleted: Boolean(row.deleted_at) });
const toAttempt = (row) => ({ id: row.id, userId: row.user_id, signId: row.sign_id, score: row.score, feedback: JSON.parse(row.feedback), landmarkCount: row.landmark_count, source: row.source, modelVersion: row.model_version, createdAt: row.created_at });

const statements = {
  insertUser: db.prepare('INSERT INTO users (id, name, username, password_salt, password_hash, created_at, role, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  userByUsername: db.prepare('SELECT * FROM users WHERE username = ?'),
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  updateProfile: db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?'),
  updatePassword: db.prepare('UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?'),
  deleteOtherSessions: db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?'),
  deleteAllSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  insertReset: db.prepare('INSERT INTO password_resets (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  liveReset: db.prepare('SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'),
  markResetUsed: db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?'),
  // Marks a reset link as used only if nobody has used it yet; the number of changed rows says whether this request won
  claimReset: db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'),
  resetOwner: db.prepare('SELECT user_id FROM password_resets WHERE token_hash = ?'),
  insertReceipt: db.prepare('INSERT INTO analysis_receipts (id, user_id, sign_id, score, feedback, landmark_count, source, model_version, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  deleteOldReceipts: db.prepare('DELETE FROM analysis_receipts WHERE expires_at <= ?'),
  // Same idea for receipts: only the owner can use one, only once, and only before it expires
  claimReceipt: db.prepare('UPDATE analysis_receipts SET used_at = ? WHERE id = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?'),
  receiptById: db.prepare('SELECT * FROM analysis_receipts WHERE id = ?'),
  // A new reset request cancels any older unused links for the same account, and tidies away old ones
  cancelResets: db.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL'),
  deleteOldResets: db.prepare('DELETE FROM password_resets WHERE expires_at <= ?'),
  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  liveSession: db.prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  insertSignIfNew: db.prepare('INSERT OR IGNORE INTO signs (id, name, level, category, color, position, dataset_label, language) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  insertSign: db.prepare('INSERT INTO signs (id, name, level, category, color, position, dataset_label, language) VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM signs), ?, ?)'),
  updateSign: db.prepare('UPDATE signs SET name = ?, level = ?, category = ?, color = ?, dataset_label = ?, language = ? WHERE id = ?'),
  setSignDeleted: db.prepare('UPDATE signs SET deleted_at = ? WHERE id = ?'),
  listSigns: db.prepare('SELECT * FROM signs WHERE deleted_at IS NULL ORDER BY position, name'),
  listAllSigns: db.prepare('SELECT * FROM signs ORDER BY position, name'),
  signById: db.prepare('SELECT * FROM signs WHERE id = ?'),
  insertAttempt: db.prepare('INSERT INTO attempts (id, user_id, sign_id, score, feedback, landmark_count, source, model_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  attemptsForUser: db.prepare('SELECT * FROM attempts WHERE user_id = ? ORDER BY created_at'),
  deleteAttempt: db.prepare('DELETE FROM attempts WHERE id = ? AND user_id = ?'),
  goalsForUser: db.prepare('SELECT sign_id, target_score FROM goals WHERE user_id = ?'),
  saveGoal: db.prepare('INSERT OR REPLACE INTO goals (user_id, sign_id, target_score, updated_at) VALUES (?, ?, ?, ?)'),
  deleteGoal: db.prepare('DELETE FROM goals WHERE user_id = ? AND sign_id = ?'),
  setLeaderboardOptIn: db.prepare('UPDATE users SET leaderboard_opt_in = ? WHERE id = ?'),
  // Best score per sign for every learner who chose to be on the leaderboard (removed signs don't count)
  leaderboardRows: db.prepare("SELECT u.id AS user_id, u.name AS name, a.sign_id AS sign_id, MAX(a.score) AS best FROM users u JOIN attempts a ON a.user_id = u.id JOIN signs s ON s.id = a.sign_id WHERE u.role = 'learner' AND u.leaderboard_opt_in = 1 AND s.deleted_at IS NULL GROUP BY u.id, a.sign_id"),
  getReference: db.prepare('SELECT * FROM sign_references WHERE sign_id = ?'),
  referenceSummaries: db.prepare('SELECT sign_id, frame_count, hand_frame_count, video_file, created_at FROM sign_references'),
  saveReference: db.prepare('INSERT OR REPLACE INTO sign_references (sign_id, frames, frame_count, hand_frame_count, video_file, video_type, uploaded_by, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)'),
  setReferenceVideo: db.prepare('UPDATE sign_references SET video_file = ?, video_type = ? WHERE sign_id = ?'),
  deleteReference: db.prepare('DELETE FROM sign_references WHERE sign_id = ?'),
  getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
  setMeta: db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
  // Usage totals for the admin page. Only learners are counted, and no names or usernames are returned.
  learnerCount: db.prepare("SELECT COUNT(*) AS total FROM users WHERE role = 'learner'"),
  attemptTotals: db.prepare("SELECT COUNT(*) AS total, ROUND(AVG(a.score)) AS average FROM attempts a JOIN users u ON u.id = a.user_id WHERE u.role = 'learner'"),
  // Attempt times are saved in UTC; 'localtime' groups them by the computer's own calendar day instead
  attemptsPerDay: db.prepare("SELECT date(a.created_at, 'localtime') AS day, COUNT(*) AS total FROM attempts a JOIN users u ON u.id = a.user_id WHERE u.role = 'learner' AND date(a.created_at, 'localtime') >= ? GROUP BY day ORDER BY day"),
  attemptsPerSign: db.prepare("SELECT a.sign_id AS signId, COUNT(*) AS total, ROUND(AVG(a.score)) AS average, COUNT(DISTINCT a.user_id) AS learners FROM attempts a JOIN users u ON u.id = a.user_id WHERE u.role = 'learner' GROUP BY a.sign_id"),
};

// Users
export const findUserByUsername = (username) => toUser(statements.userByUsername.get(username));
export const findUserByEmail = (email) => (email ? toUser(statements.userByEmail.get(email)) : null);
export const findUserById = (id) => toUser(statements.userById.get(id));
// Saves a new user. Returns false if the username (or email) is already taken.
export function insertUser(user) {
  try {
    statements.insertUser.run(user.id, user.name, user.username, user.passwordSalt, user.passwordHash, user.createdAt, user.role || 'learner', user.email || null);
    return true;
  } catch (error) {
    if (ALREADY_EXISTS.has(error.errcode)) return false;
    throw error;
  }
}
// Saves a new name and email. Returns false if another account already uses that email.
export function updateUserProfile(userId, { name, email }) {
  try {
    statements.updateProfile.run(name, email || null, userId);
    return true;
  } catch (error) {
    if (ALREADY_EXISTS.has(error.errcode)) return false;
    throw error;
  }
}
export const updateUserPassword = (userId, passwordSalt, passwordHash) => statements.updatePassword.run(passwordSalt, passwordHash, userId);
// Signs a user out everywhere except the session given (used after changing a password)
export const deleteOtherSessions = (userId, keepTokenHash) => statements.deleteOtherSessions.run(userId, keepTokenHash || '');
export const deleteAllSessions = (userId) => statements.deleteAllSessions.run(userId);

// Password reset links
export function insertPasswordReset(reset) {
  const now = Date.now();
  statements.deleteOldResets.run(now);
  statements.cancelResets.run(now, reset.userId);
  statements.insertReset.run(reset.tokenHash, reset.userId, now, reset.expiresAt);
}
export const findLivePasswordReset = (tokenHash) => statements.liveReset.get(tokenHash, Date.now());
export const markPasswordResetUsed = (tokenHash) => statements.markResetUsed.run(Date.now(), tokenHash);
// Uses up a reset link in a single step and returns whose account it is, or null if it was already used,
// has expired or doesn't exist. Two requests with the same link can't both get past this.
export function claimPasswordReset(tokenHash) {
  const now = Date.now();
  if (statements.claimReset.run(now, tokenHash, now).changes !== 1) return null;
  return statements.resetOwner.get(tokenHash).user_id;
}

// Analysis receipts
export function insertReceipt(receipt) {
  const now = Date.now();
  statements.deleteOldReceipts.run(now);
  statements.insertReceipt.run(receipt.id, receipt.userId, receipt.signId, receipt.score, JSON.stringify(receipt.feedback), receipt.landmarkCount, receipt.source, receipt.modelVersion, now, receipt.expiresAt);
}
// Turns a receipt into a saved attempt, all in one go. Returns the attempt, or null if the receipt isn't this
// user's, was already used or has expired. The details come from the server's own record, not the request.
export function redeemReceipt(receiptId, userId, attemptId) {
  let attempt = null;
  inTransaction(() => {
    const now = Date.now();
    if (statements.claimReceipt.run(now, receiptId, userId, now).changes !== 1) return;
    const row = statements.receiptById.get(receiptId);
    attempt = { id: attemptId, userId, signId: row.sign_id, score: row.score, feedback: JSON.parse(row.feedback), landmarkCount: row.landmark_count, source: row.source, modelVersion: row.model_version, createdAt: new Date(now).toISOString() };
    insertAttempt(attempt);
  });
  return attempt;
}

// Sessions (only a fingerprint of each token is ever stored)
export function insertSession(session) {
  statements.deleteExpiredSessions.run(Date.now());
  statements.insertSession.run(session.tokenHash, session.userId, session.createdAt, session.expiresAt);
}
export const findLiveSession = (tokenHash) => statements.liveSession.get(tokenHash, Date.now());
export const deleteSession = (tokenHash) => statements.deleteSession.run(tokenHash);

// Signs. Learners only ever see signs that haven't been removed.
export const listSigns = () => statements.listSigns.all().map(toSign);
export const listAllSigns = () => statements.listAllSigns.all().map(toAdminSign);
export const findSign = (signId) => {
  const row = typeof signId === 'string' ? statements.signById.get(signId) : null;
  return row ? toAdminSign(row) : null;
};
export const signExists = (signId) => {
  const sign = findSign(signId);
  return Boolean(sign && !sign.deleted);
};
// Adds a sign. Returns false if a sign with that id already exists (including a removed one).
export function createSign(sign) {
  try {
    statements.insertSign.run(sign.id, sign.name, sign.level, sign.category, sign.color, sign.datasetLabel, sign.language);
    return true;
  } catch (error) {
    if (ALREADY_EXISTS.has(error.errcode)) return false;
    throw error;
  }
}
export const updateSign = (sign) => statements.updateSign.run(sign.name, sign.level, sign.category, sign.color, sign.datasetLabel, sign.language, sign.id);
export const setSignRemoved = (signId, removed) => statements.setSignDeleted.run(removed ? new Date().toISOString() : null, signId);

// Uploaded reference recordings
export function findUploadedReference(signId) {
  const row = statements.getReference.get(signId);
  return row ? { signId: row.sign_id, frames: JSON.parse(row.frames), frameCount: row.frame_count, handFrameCount: row.hand_frame_count, videoFile: row.video_file, videoType: row.video_type, createdAt: row.created_at } : null;
}
// A short description of every uploaded reference (without the landmark data), keyed by sign
export const uploadedReferenceSummaries = () => Object.fromEntries(statements.referenceSummaries.all().map((row) => [row.sign_id, { frameCount: row.frame_count, handFrameCount: row.hand_frame_count, hasVideo: Boolean(row.video_file), uploadedAt: row.created_at }]));
export const saveUploadedReference = (reference) => statements.saveReference.run(reference.signId, JSON.stringify(reference.frames), reference.frameCount, reference.handFrameCount, reference.uploadedBy, new Date().toISOString());
export const setUploadedReferenceVideo = (signId, videoFile, videoType) => statements.setReferenceVideo.run(videoFile, videoType, signId);
export const deleteUploadedReference = (signId) => statements.deleteReference.run(signId);

// Attempts
export const listAttemptsForUser = (userId) => statements.attemptsForUser.all(userId).map(toAttempt);
// Deletes one of a user's own attempts. Returns false if it doesn't exist or belongs to someone else.
export const deleteAttemptForUser = (attemptId, userId) => statements.deleteAttempt.run(attemptId, userId).changes > 0;

// Goals: a target score per sign. Saving null removes the goal.
export const listGoals = (userId) => statements.goalsForUser.all(userId).map((row) => ({ signId: row.sign_id, targetScore: row.target_score }));
export function saveGoal(userId, signId, targetScore) {
  if (targetScore === null) statements.deleteGoal.run(userId, signId);
  else statements.saveGoal.run(userId, signId, targetScore, new Date().toISOString());
}

// Leaderboard
export const setLeaderboardOptIn = (userId, optIn) => statements.setLeaderboardOptIn.run(optIn ? 1 : 0, userId);
// One entry per opted-in learner who has practised: their name, best score per sign, and an overall score
// (the average of their best scores across all current signs, counting signs not yet tried as 0)
export function leaderboard() {
  const signIds = listSigns().map((sign) => sign.id);
  const people = new Map();
  statements.leaderboardRows.all().forEach((row) => {
    if (!people.has(row.user_id)) people.set(row.user_id, { userId: row.user_id, name: row.name, bestScores: {} });
    people.get(row.user_id).bestScores[row.sign_id] = row.best;
  });
  return [...people.values()]
    .map((person) => ({ ...person, overall: signIds.length ? Math.round(signIds.reduce((total, id) => total + (person.bestScores[id] || 0), 0) / signIds.length) : 0 }))
    .sort((first, second) => second.overall - first.overall || first.name.localeCompare(second.name));
}
export function insertAttempt(attempt) {
  statements.insertAttempt.run(attempt.id, attempt.userId, attempt.signId, attempt.score, JSON.stringify(attempt.feedback), attempt.landmarkCount, attempt.source, attempt.modelVersion, attempt.createdAt);
}

// Usage analytics for the admin page: totals only, no individual learners
export function usageAnalytics() {
  // Attempts per day for the last 7 days (including today, in local time), with empty days shown as 0
  const localDay = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = new Date();
    day.setDate(day.getDate() - (6 - index));
    return localDay(day);
  });
  const counted = Object.fromEntries(statements.attemptsPerDay.all(days[0]).map((row) => [row.day, row.total]));
  const totals = statements.attemptTotals.get();
  return {
    learners: statements.learnerCount.get().total,
    attempts: totals.total,
    averageScore: totals.average ?? 0,
    attemptsPerDay: days.map((day) => ({ day, total: counted[day] || 0 })),
    perSign: statements.attemptsPerSign.all().map((row) => ({ signId: row.signId, attempts: row.total, averageScore: row.average ?? 0, learners: row.learners })),
  };
}

// Adds any sign in data/signs.json that the database doesn't have yet. Existing signs are left as they are,
// so a new sign can still be added just by editing signs.json.
async function addSignsFromFile() {
  const signs = await readJson('signs.json', []);
  signs.forEach((sign, index) => statements.insertSignIfNew.run(sign.id, sign.name, sign.level, sign.category, sign.color, index, sign.datasetLabel || sign.id.replaceAll('-', ''), sign.language || 'ASL'));
}

// One-off copy of the old JSON files into the database. The JSON files are only read, never changed or
// deleted, so they stay as a backup of everything saved before the database existed.
async function importJsonFilesOnce() {
  if (statements.getMeta.get('json_imported')) return;
  const [users, sessions, attempts] = await Promise.all([readJson('users.json', []), readJson('sessions.json', []), readJson('attempts.json', [])]);
  const now = Date.now();
  inTransaction(() => {
    users.forEach((user) => insertUser(user));
    // Keep sign-ins that are still valid, so nobody is logged out by the switch
    sessions.filter((session) => session.expiresAt > now && findUserById(session.userId)).forEach((session) => statements.insertSession.run(session.tokenHash, session.userId, session.createdAt, session.expiresAt));
    // Only copy attempts that belong to a real account
    attempts.filter((attempt) => findUserById(attempt.userId)).forEach((attempt) => {
      statements.insertAttempt.run(attempt.id, attempt.userId, attempt.signId, attempt.score, JSON.stringify(attempt.feedback || {}), attempt.landmarkCount || 0, attempt.source ?? null, attempt.modelVersion ?? null, attempt.createdAt);
    });
    statements.setMeta.run('json_imported', new Date().toISOString());
  });
  console.log(`Copied ${users.length} users and their attempts from the old JSON files into the database`);
}

// Saves a dated copy of the database in data/backups/ and keeps only the newest 7
export function backupDatabase() {
  try {
    mkdirSync(backupDirectory, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // VACUUM INTO writes a clean, complete copy even while the server is running
    db.prepare('VACUUM INTO ?').run(path.join(backupDirectory, `signcheck-${stamp}.db`));
    const backups = readdirSync(backupDirectory).filter((file) => /^signcheck-.*\.db$/.test(file)).sort();
    backups.slice(0, Math.max(0, backups.length - BACKUPS_TO_KEEP)).forEach((file) => unlinkSync(path.join(backupDirectory, file)));
  } catch (error) {
    // A failed backup shouldn't stop people practising, so just report it
    console.error('Database backup failed:', error.message);
  }
}

// Called once when the server starts
export async function initDatabase() {
  await addSignsFromFile();
  try {
    await importJsonFilesOnce();
  } catch (error) {
    // Nothing is half-copied (the import is all-or-nothing), and it will try again on the next start
    console.error('Could not copy the old JSON files into the database:', error.message);
  }
  backupDatabase();
  // Another backup every 24 hours while the server keeps running. unref() lets the server still shut down normally.
  setInterval(backupDatabase, ONE_DAY_MS).unref();
}
