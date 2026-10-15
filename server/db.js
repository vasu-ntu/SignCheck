import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory, readJson } from './storage.js';

// The whole database is one file in data/ (ignored by Git), with dated copies kept in data/backups/
const databasePath = path.join(dataDirectory, 'signcheck.db');
const backupDirectory = path.join(dataDirectory, 'backups');
const BACKUPS_TO_KEEP = 7;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const UNIQUE_CONSTRAINT_FAILED = 2067; // SQLite's error code when a username is already taken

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
`);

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
const toUser = (row) => row && { id: row.id, name: row.name, username: row.username, passwordSalt: row.password_salt, passwordHash: row.password_hash, createdAt: row.created_at };
const toSign = (row) => ({ id: row.id, name: row.name, level: row.level, category: row.category, color: row.color });
const toAttempt = (row) => ({ id: row.id, userId: row.user_id, signId: row.sign_id, score: row.score, feedback: JSON.parse(row.feedback), landmarkCount: row.landmark_count, source: row.source, modelVersion: row.model_version, createdAt: row.created_at });

const statements = {
  insertUser: db.prepare('INSERT INTO users (id, name, username, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  userByUsername: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  liveSession: db.prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  insertSignIfNew: db.prepare('INSERT OR IGNORE INTO signs (id, name, level, category, color, position) VALUES (?, ?, ?, ?, ?, ?)'),
  listSigns: db.prepare('SELECT * FROM signs ORDER BY position, name'),
  signById: db.prepare('SELECT id FROM signs WHERE id = ?'),
  insertAttempt: db.prepare('INSERT INTO attempts (id, user_id, sign_id, score, feedback, landmark_count, source, model_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  attemptsForUser: db.prepare('SELECT * FROM attempts WHERE user_id = ? ORDER BY created_at'),
  getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
  setMeta: db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
};

// Users
export const findUserByUsername = (username) => toUser(statements.userByUsername.get(username));
export const findUserById = (id) => toUser(statements.userById.get(id));
// Saves a new user. Returns false if the username is already taken.
export function insertUser(user) {
  try {
    statements.insertUser.run(user.id, user.name, user.username, user.passwordSalt, user.passwordHash, user.createdAt);
    return true;
  } catch (error) {
    if (error.errcode === UNIQUE_CONSTRAINT_FAILED) return false;
    throw error;
  }
}

// Sessions (only a fingerprint of each token is ever stored)
export function insertSession(session) {
  statements.deleteExpiredSessions.run(Date.now());
  statements.insertSession.run(session.tokenHash, session.userId, session.createdAt, session.expiresAt);
}
export const findLiveSession = (tokenHash) => statements.liveSession.get(tokenHash, Date.now());
export const deleteSession = (tokenHash) => statements.deleteSession.run(tokenHash);

// Signs
export const listSigns = () => statements.listSigns.all().map(toSign);
export const signExists = (signId) => typeof signId === 'string' && Boolean(statements.signById.get(signId));

// Attempts
export const listAttemptsForUser = (userId) => statements.attemptsForUser.all(userId).map(toAttempt);
export function insertAttempt(attempt) {
  statements.insertAttempt.run(attempt.id, attempt.userId, attempt.signId, attempt.score, JSON.stringify(attempt.feedback), attempt.landmarkCount, attempt.source, attempt.modelVersion, attempt.createdAt);
}

// Adds any sign in data/signs.json that the database doesn't have yet. Existing signs are left as they are,
// so a new sign can still be added just by editing signs.json.
async function addSignsFromFile() {
  const signs = await readJson('signs.json', []);
  signs.forEach((sign, index) => statements.insertSignIfNew.run(sign.id, sign.name, sign.level, sign.category, sign.color, index));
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
