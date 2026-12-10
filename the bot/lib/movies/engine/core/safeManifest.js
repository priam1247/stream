// Fetch an HLS manifest without allowing redirects or DNS to reach private
// networks. Shares the bot's single pinned-DNS publicFetch policy (HTTPS-only,
// per-hop safeUrl, credential stripping on cross-origin redirects) instead of
// maintaining a second divergent redirect loop. External HLS downloaders keep
// their own per-segment guards.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { publicFetch } = require('../../../publicFetch');

export async function fetchManifest(url, { headers = {}, signal } = {}) {
  try {
    return await publicFetch(url, { headers, signal, maxRedirects: 5 });
  } catch (error) {
    if (error?.code === 'UNSAFE_SOURCE' || error?.cause?.code === 'UNSAFE_SOURCE') {
      throw Object.assign(new Error('Unsafe HLS URL or redirect'), { code: 'UNSAFE_SOURCE', cause: error });
    }
    throw error;
  }
}
