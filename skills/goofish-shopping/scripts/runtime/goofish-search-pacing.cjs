const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');

const SEARCH_INTERVAL_MS = 5000;
const SEARCH_COOLDOWN_MS = 10 * 60 * 1000;

function createSearchPacing(filename, {now = Date.now, wait = pause} = {}) {
  // Search, detail and purchase preview share the same runtime lock and deadline.
  let state = {lastRequestAt: 0, blockedUntil: 0};
  try {
    state = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!Number.isFinite(state?.lastRequestAt) || !Number.isFinite(state?.blockedUntil)) {
      throw new Error('SEARCH_PACING_STATE_INVALID');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  function save() {
    fs.mkdirSync(path.dirname(filename), {recursive: true});
    const scratch = filename + '.tmp';
    fs.writeFileSync(scratch, JSON.stringify(state), {mode: 0o600});
    fs.renameSync(scratch, filename);
  }

  function retryAt() {
    return state.blockedUntil > now() ? new Date(state.blockedUntil).toISOString() : null;
  }

  function suspend(retryAfter = '') {
    const current = now();
    const header = retryAfter.trim();
    const requested = /^\d+$/.test(header) ? current + Number(header) * 1000 : Date.parse(header);
    const serverDeadline = Number.isFinite(requested) && requested <= 8.64e15 ? requested : 0;
    state.blockedUntil = Math.max(state.blockedUntil, current + SEARCH_COOLDOWN_MS, serverDeadline);
    save();
    return retryAt();
  }

  let queue = Promise.resolve();
  function dispatch(send) {
    const pending = queue.then(async () => {
      const previous = state.lastRequestAt;
      const earliest = previous ? previous + SEARCH_INTERVAL_MS : 0;
      while (earliest > now()) {
        if (retryAt()) return null;
        await wait(earliest - now());
      }
      if (retryAt()) return null;
      const startedAt = now();
      state.lastRequestAt = startedAt;
      save();
      await send();
      return {startedAt: new Date(startedAt).toISOString(), intervalMs: previous ? startedAt - previous : null};
    });
    queue = pending.catch(() => {});
    return pending;
  }

  return {dispatch, retryAt, suspend};
}

function readRestriction(pacing, response, document, {login,challenge} = {}) {
  const code = response?.code;
  const http = response?.http === 429 || document?.status() === 429 ? 429 : response?.http;
  if (http === 429 || challenge || ['FAIL_SYS_USER_VALIDATE','RGV587_ERROR','FAIL_SYS_TRAFFIC_LIMIT'].includes(code)) {
    const retryAfter = http === 429 && document?.status() === 429
      ? document.headers()['retry-after'] : response?.retryAfter;
    const reason = http === 429 ? 'HTTP_429' : code && code !== 'SUCCESS' ? code : 'VERIFICATION_REQUIRED';
    return {reason,http,retryAt:pacing.suspend(retryAfter)};
  }
  if (login || code === 'FAIL_SYS_SESSION_EXPIRED') return {reason:'LOGIN_REQUIRED',http};
  return null;
}

module.exports = {createSearchPacing,readRestriction,SEARCH_INTERVAL_MS,SEARCH_COOLDOWN_MS};
