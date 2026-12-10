'use strict';

/**
 * Optional Pterodactyl / CoalByte Client API power action after a live sync.
 * Without COALBYTE_PANEL_URL + COALBYTE_PANEL_API_KEY this is a clean no-op:
 * files still auto-sync, and `.restart` in WhatsApp hot-reloads bot modules.
 */

const DEFAULT_TIMEOUT_MS = 15_000;

function readPanelConfig(env = process.env) {
  const rawUrl = String(env.COALBYTE_PANEL_URL || '').trim();
  const apiKey = String(env.COALBYTE_PANEL_API_KEY || '').trim();
  if (!rawUrl && !apiKey) return { configured: false };
  if (!rawUrl || !apiKey) {
    throw new Error('Set both COALBYTE_PANEL_URL and COALBYTE_PANEL_API_KEY, or neither');
  }
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('COALBYTE_PANEL_URL must be a plain https:// panel origin (no credentials or query)');
  }
  const serverId = String(env.COALBYTE_SERVER_ID || 'bb8c20c6').trim();
  if (!/^[A-Za-z0-9]{6,36}$/.test(serverId)) throw new Error('Invalid COALBYTE_SERVER_ID');
  return {
    configured: true,
    origin: url.origin,
    basePath: url.pathname.replace(/\/+$/, ''),
    apiKey,
    serverId,
  };
}

async function restartPanel({
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  log = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const cfg = readPanelConfig(env);
  if (!cfg.configured) return { configured: false, restarted: false };

  const endpoint = `${cfg.origin}${cfg.basePath}/api/client/servers/${cfg.serverId}/power`;
  const send = async (signal) => {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.apiKey}`,
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'zafar-deploy/1.0',
      },
      body: JSON.stringify({ signal }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    let detail = '';
    if (res.status !== 204) {
      try {
        const text = await res.text();
        const parsed = JSON.parse(text);
        detail = String(parsed?.errors?.[0]?.detail || '').slice(0, 200);
      } catch { /* non-JSON panel error */ }
    }
    return { status: res.status, detail };
  };

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      let out = await send('restart');
      if (out.status === 204) {
        log(`[panel] Restart signal accepted for server ${cfg.serverId}.`);
        return { configured: true, restarted: true, signal: 'restart' };
      }
      if (out.status === 404) {
        throw new Error(`Panel API 404 for server ${cfg.serverId} — check COALBYTE_PANEL_URL and COALBYTE_SERVER_ID`);
      }
      if (out.status === 401 || out.status === 403) {
        throw new Error(`Panel API ${out.status}: COALBYTE_PANEL_API_KEY is invalid or lacks power permission`);
      }
      if (out.status === 409 || out.status === 422) {
        // Offline/suspended containers reject "restart"; try "start" once.
        out = await send('start');
        if (out.status === 204) {
          log(`[panel] Server ${cfg.serverId} was offline — start signal accepted.`);
          return { configured: true, restarted: true, signal: 'start' };
        }
      }
      if (out.status >= 500 && attempt < 3) {
        await sleep(500 * attempt);
        continue;
      }
      throw new Error(`Panel power action failed (HTTP ${out.status})${out.detail ? `: ${out.detail}` : ''}`);
    } catch (err) {
      const retryable = !/Panel (API (?:401|403|404)|power action failed \(HTTP 4)/.test(err.message);
      if (retryable && attempt < 3) {
        await sleep(500 * attempt);
        continue;
      }
      throw err;
    }
  }
  throw new Error('Panel restart failed after retries');
}

module.exports = { readPanelConfig, restartPanel };
