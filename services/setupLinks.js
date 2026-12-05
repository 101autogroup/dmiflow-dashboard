/**
 * One-time "set your password" links for client accounts.
 *
 * Only a sha256 of the token is stored, so a database leak does not leak live
 * links. A link works once and expires after SETUP_LINK_DAYS days.
 */
const crypto = require('crypto');

const SETUP_LINK_DAYS = 7;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function baseUrl() {
  return (process.env.PUBLIC_BASE_URL || 'https://my.emilytix.com').replace(/\/+$/, '');
}

/** Puts a fresh token on the user (caller saves) and returns the link. */
function issueSetupLink(user) {
  const token = crypto.randomBytes(32).toString('hex');
  user.setupTokenHash = hashToken(token);
  user.setupTokenExpires = new Date(Date.now() + SETUP_LINK_DAYS * 24 * 3600 * 1000);
  return `${baseUrl()}/set-password/${token}`;
}

/** Finds the user a live token belongs to, or null. */
async function findByToken(User, token) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const user = await User.findOne({ setupTokenHash: hashToken(token) });
  if (!user || !user.setupTokenExpires || user.setupTokenExpires < new Date()) return null;
  return user;
}

function clearSetupLink(user) {
  user.setupTokenHash = '';
  user.setupTokenExpires = undefined;
}

module.exports = { issueSetupLink, findByToken, clearSetupLink, SETUP_LINK_DAYS };
