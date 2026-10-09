import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readJson, updateJson } from './storage.js';

const scryptAsync = promisify(scrypt);

export const SESSION_COOKIE = 'signcheck_session';
const SESSION_SECONDS = 7 * 24 * 60 * 60; // stay signed in for 7 days
const KEY_LENGTH = 64; // length of each stored password hash, in bytes
const USERNAME_PATTERN = /^[a-z0-9]{3,20}$/;
const NAME_MAX = 40;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128; // stops someone sending a huge password to slow the server down

// A throwaway salt used to fake a password check when the username doesn't exist,
// so a wrong username takes as long as a wrong password and gives nothing away
const DUMMY_SALT = randomBytes(16).toString('hex');

// Squash extra spaces in names and lower-case usernames so "Alex" and "alex" are the same account
const cleanName = (value) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');
const cleanUsername = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

// Only these fields ever leave the server; the password hash and salt never do
export const publicUser = ({ id, name, username }) => ({ id, name, username });

export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return 'Use 8–128 characters with at least one letter and one number.';
  }
  return null;
}

// Checks the sign-up form and returns either an error message or the cleaned-up details
export function checkSignup(body) {
  const name = cleanName(body.name);
  const username = cleanUsername(body.username);
  if (!name || name.length > NAME_MAX) return { error: 'Enter your name (up to 40 characters).' };
  if (!USERNAME_PATTERN.test(username)) return { error: 'Usernames must be 3–20 letters or numbers.' };
  const problem = passwordProblem(body.password);
  if (problem) return { error: problem };
  if (body.password !== body.confirmPassword) return { error: 'The two passwords do not match.' };
  return { name, username, password: body.password };
}

async function hashPassword(password, salt) {
  return (await scryptAsync(password, salt, KEY_LENGTH)).toString('hex');
}

// Saves a new account. Returns null if the username is already taken.
export async function createUser({ name, username, password }) {
  // Each user gets their own random salt, so two people with the same password get different hashes
  const passwordSalt = randomBytes(16).toString('hex');
  const passwordHash = await hashPassword(password, passwordSalt);
  let created = null;
  await updateJson('users.json', [], (users) => {
    if (users.some((user) => user.username === username)) return users;
    created = { id: randomUUID(), name, username, passwordSalt, passwordHash, createdAt: new Date().toISOString() };
    return [...users, created];
  });
  return created;
}

// Returns the user if the username and password match, otherwise null
export async function verifyLogin(usernameInput, passwordInput) {
  const username = cleanUsername(usernameInput);
  if (!username || typeof passwordInput !== 'string' || !passwordInput || passwordInput.length > PASSWORD_MAX) return null;
  const user = (await readJson('users.json', [])).find((entry) => entry.username === username);
  if (!user) {
    // Do the same slow work anyway so the response time doesn't reveal which usernames exist
    await hashPassword(passwordInput, DUMMY_SALT);
    return null;
  }
  const expected = Buffer.from(user.passwordHash, 'hex');
  const actual = Buffer.from(await hashPassword(passwordInput, user.passwordSalt), 'hex');
  // timingSafeEqual compares in constant time, so the check doesn't leak how close a guess was
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? user : null;
}

// Only a fingerprint of each session token is stored, so a copied sessions file can't be used to sign in
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

// Starts a session and returns the secret token that goes in the browser's cookie
export async function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  await updateJson('sessions.json', [], (sessions) => [
    // Tidy away expired sessions while we're here
    ...sessions.filter((session) => session.expiresAt > now),
    { tokenHash: hashToken(token), userId, createdAt: now, expiresAt: now + SESSION_SECONDS * 1000 },
  ]);
  return token;
}

export async function deleteSession(token) {
  if (!token) return;
  const tokenHash = hashToken(token);
  await updateJson('sessions.json', [], (sessions) => sessions.filter((session) => session.tokenHash !== tokenHash && session.expiresAt > Date.now()));
}

// Works out who is making the request from their session token, or null if nobody is signed in
export async function userForToken(token) {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const session = (await readJson('sessions.json', [])).find((entry) => entry.tokenHash === tokenHash && entry.expiresAt > Date.now());
  if (!session) return null;
  const user = (await readJson('users.json', [])).find((entry) => entry.id === session.userId);
  return user ? publicUser(user) : null;
}

// Pulls our session token out of the request's Cookie header
export function readSessionToken(request) {
  for (const part of (request.headers.cookie || '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === SESSION_COOKIE) return value.join('=') || null;
  }
  return null;
}

// HttpOnly hides the cookie from page scripts; SameSite=Lax stops other websites sending it with their requests
export const sessionCookie = (token) => `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_SECONDS}`;
export const clearedSessionCookie = () => `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
