import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { claimPasswordReset, deleteAllSessions, deleteOtherSessions, deleteSession as removeSession, findLivePasswordReset, findLiveSession, findUserByEmail, findUserById, findUserByUsername, insertPasswordReset, insertSession, insertUser, updateUserPassword, updateUserProfile } from './db.js';
import { sendEmail } from './outbox.js';

const scryptAsync = promisify(scrypt);

export const SESSION_COOKIE = 'signcheck_session';
const SESSION_SECONDS = 7 * 24 * 60 * 60; // stay signed in for 7 days
const KEY_LENGTH = 64; // length of each stored password hash, in bytes
const USERNAME_PATTERN = /^[a-z0-9]{3,20}$/;
const NAME_MAX = 40;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128; // stops someone sending a huge password to slow the server down
const EMAIL_MAX = 254;
const RESET_MINUTES = 30; // how long a password reset link works
// Reset links always point at the app's own address, never one taken from the request,
// so nobody can trick the server into emailing a link to a fake site
const APP_URL = process.env.APP_URL || 'http://localhost:5173';

// A throwaway salt used to fake a password check when the username doesn't exist,
// so a wrong username takes as long as a wrong password and gives nothing away
const DUMMY_SALT = randomBytes(16).toString('hex');

// Squash extra spaces in names and lower-case usernames so "Alex" and "alex" are the same account
const cleanName = (value) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');
const cleanUsername = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
// Emails are stored lower-case so "Alex@Example.com" and "alex@example.com" count as the same address
const cleanEmail = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

// Email is optional; an empty value is fine, anything else must look like an address
function emailProblem(email) {
  if (!email) return null;
  if (email.length > EMAIL_MAX || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'Enter a valid email address, or leave it blank.';
  return null;
}

// Only these fields ever leave the server; the password hash and salt never do.
// This is only ever sent to the account's own owner.
export const publicUser = ({ id, name, username, role, email, leaderboardOptIn }) => ({ id, name, username, role: role || 'learner', email: email || '', leaderboardOptIn: Boolean(leaderboardOptIn) });

// The built-in admin account for this local demo. The team chose admin/admin on purpose, as an exception
// to the sign-up password rules. Only its hash is stored, but anyone reading this code knows the password,
// so it must be changed before the app is ever put somewhere other people can reach it.
const DEFAULT_ADMIN = { username: 'admin', password: 'admin', name: 'Administrator' };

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
  const email = cleanEmail(body.email);
  if (!name || name.length > NAME_MAX) return { error: 'Enter your name (up to 40 characters).' };
  if (!USERNAME_PATTERN.test(username)) return { error: 'Usernames must be 3–20 letters or numbers.' };
  const badEmail = emailProblem(email);
  if (badEmail) return { error: badEmail };
  const problem = passwordProblem(body.password);
  if (problem) return { error: problem };
  if (body.password !== body.confirmPassword) return { error: 'The two passwords do not match.' };
  return { name, username, email, password: body.password };
}

async function hashPassword(password, salt) {
  return (await scryptAsync(password, salt, KEY_LENGTH)).toString('hex');
}

// Makes a fresh random salt and the matching hash for a new password
async function newPasswordHash(password) {
  // Each password gets its own random salt, so two people with the same password get different hashes
  const passwordSalt = randomBytes(16).toString('hex');
  return { passwordSalt, passwordHash: await hashPassword(password, passwordSalt) };
}

// Checks a password against a user's stored hash
async function passwordMatches(user, password) {
  const expected = Buffer.from(user.passwordHash, 'hex');
  const actual = Buffer.from(await hashPassword(password, user.passwordSalt), 'hex');
  // timingSafeEqual compares in constant time, so the check doesn't leak how close a guess was
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// Saves a new account. Returns { user } or { error } if the username or email is already taken.
export async function createUser({ name, username, email, password }) {
  if (email && findUserByEmail(email)) return { error: 'That email is already used by another account.' };
  const { passwordSalt, passwordHash } = await newPasswordHash(password);
  const user = { id: randomUUID(), name, username, email: email || null, passwordSalt, passwordHash, createdAt: new Date().toISOString(), role: 'learner' };
  // The database refuses a second account with the same username
  return insertUser(user) ? { user } : { error: 'That username is already taken.' };
}

// Edit profile: change name and email (the username can't change). Returns { user } or { error }.
export function updateProfile(userId, body) {
  const name = cleanName(body.name);
  const email = cleanEmail(body.email);
  if (!name || name.length > NAME_MAX) return { error: 'Enter your name (up to 40 characters).' };
  const badEmail = emailProblem(email);
  if (badEmail) return { error: badEmail };
  const owner = findUserByEmail(email);
  if (email && owner && owner.id !== userId) return { error: 'That email is already used by another account.' };
  if (!updateUserProfile(userId, { name, email })) return { error: 'That email is already used by another account.' };
  return { user: publicUser(findUserById(userId)) };
}

// Change password from Edit profile. Needs the current password. Signs the user out on their other devices.
export async function changePassword(userId, body, currentToken) {
  const user = findUserById(userId);
  if (typeof body.currentPassword !== 'string' || !body.currentPassword || body.currentPassword.length > PASSWORD_MAX || !(await passwordMatches(user, body.currentPassword))) {
    return { error: 'Your current password is not correct.' };
  }
  const problem = passwordProblem(body.newPassword);
  if (problem) return { error: problem };
  if (body.newPassword !== body.confirmPassword) return { error: 'The two new passwords do not match.' };
  const { passwordSalt, passwordHash } = await newPasswordHash(body.newPassword);
  updateUserPassword(userId, passwordSalt, passwordHash);
  deleteOtherSessions(userId, currentToken ? hashToken(currentToken) : '');
  return { changed: true };
}

// Forgot password: if the username or email belongs to an account with an email address, put a reset link
// in the outbox. The caller always shows the same reply, so this can't be used to find out who has an account.
export async function requestPasswordReset(identifier) {
  const value = cleanEmail(identifier);
  if (!value || value.length > EMAIL_MAX) return;
  const user = value.includes('@') ? findUserByEmail(value) : findUserByUsername(value);
  if (!user?.email) return;
  const token = randomBytes(32).toString('base64url');
  insertPasswordReset({ tokenHash: hashToken(token), userId: user.id, expiresAt: Date.now() + RESET_MINUTES * 60 * 1000 });
  await sendEmail({
    to: user.email,
    subject: 'Reset your SignCheck password',
    text: `Hi ${user.name},\n\nSomeone asked to reset the password for the SignCheck account "${user.username}".\nOpen this link within ${RESET_MINUTES} minutes to choose a new password:\n\n${APP_URL}/reset-password?token=${token}\n\nIf this wasn't you, you can ignore this email; your password hasn't changed.`,
  });
}

// Sets a new password from a reset link. The link works once, and resetting signs the account out everywhere.
export async function resetPassword(body) {
  const expiredMessage = 'This reset link has expired or has already been used. Please ask for a new one.';
  const token = typeof body.token === 'string' ? body.token : '';
  if (!token || !findLivePasswordReset(hashToken(token))) return { error: expiredMessage };
  // Check the new password before using up the link, so a typo doesn't waste it
  const problem = passwordProblem(body.password);
  if (problem) return { error: problem };
  if (body.password !== body.confirmPassword) return { error: 'The two passwords do not match.' };
  // Claim the link in one step. If two requests arrive with the same link at the same moment, only one gets through.
  const userId = claimPasswordReset(hashToken(token));
  if (!userId) return { error: expiredMessage };
  const { passwordSalt, passwordHash } = await newPasswordHash(body.password);
  updateUserPassword(userId, passwordSalt, passwordHash);
  deleteAllSessions(userId);
  return { reset: true };
}

// Creates the built-in admin account the first time the server starts. If it already exists it is left alone.
export async function ensureAdminAccount() {
  const existing = findUserByUsername(DEFAULT_ADMIN.username);
  if (existing) {
    // Someone signed up as "admin" before this feature existed; don't turn their learner account into an admin
    if (existing.role !== 'admin') console.warn('A learner account is already called "admin", so the built-in admin account was not created.');
    return;
  }
  const { passwordSalt, passwordHash } = await newPasswordHash(DEFAULT_ADMIN.password);
  insertUser({ id: randomUUID(), name: DEFAULT_ADMIN.name, username: DEFAULT_ADMIN.username, passwordSalt, passwordHash, createdAt: new Date().toISOString(), role: 'admin' });
  console.log('Created the built-in admin account (username: admin)');
}

// Returns the user if the username and password match, otherwise null
export async function verifyLogin(usernameInput, passwordInput) {
  const username = cleanUsername(usernameInput);
  if (!username || typeof passwordInput !== 'string' || !passwordInput || passwordInput.length > PASSWORD_MAX) return null;
  const user = findUserByUsername(username);
  if (!user) {
    // Do the same slow work anyway so the response time doesn't reveal which usernames exist
    await hashPassword(passwordInput, DUMMY_SALT);
    return null;
  }
  return (await passwordMatches(user, passwordInput)) ? user : null;
}

// Only a fingerprint of each session token is stored, so a copied sessions file can't be used to sign in
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

// Starts a session and returns the secret token that goes in the browser's cookie
export async function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  // insertSession also tidies away expired sessions
  insertSession({ tokenHash: hashToken(token), userId, createdAt: now, expiresAt: now + SESSION_SECONDS * 1000 });
  return token;
}

export async function deleteSession(token) {
  if (!token) return;
  removeSession(hashToken(token));
}

// Works out who is making the request from their session token, or null if nobody is signed in
export async function userForToken(token) {
  if (!token) return null;
  const session = findLiveSession(hashToken(token));
  if (!session) return null;
  const user = findUserById(session.user_id);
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
