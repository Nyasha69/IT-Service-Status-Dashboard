import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { DEFAULT_SITES } from '../src-modern/scripts/config/services.js';

const targets = new Set(DEFAULT_SITES.map((site) => new URL(site.url).href));
const origins = new Set([...targets].map((url) => new URL(url).origin));
origins.add('https://rssfeed.azure.status.microsoft');
origins.add('https://status.aws.amazon.com');
const MAX_BYTES = 2 * 1024 * 1024;

export function isApprovedTarget(value) {
  try {
    return targets.has(new URL(value).href);
  } catch {
    return false;
  }
}

// Use only globally routable IPv4 addresses; IPv6 is deliberately unsupported
// in this review build to avoid ambiguous mapped and transition ranges.
export function isPublicIPv4(ip) {
  if (!isIPv4(ip)) return false;
  const [a, b, c] = ip.split('.').map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

export async function safeFetch(value, options = {}) {
  const url = new URL(value);
  if (
    !origins.has(url.origin) ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new Error('Upstream destination not approved');
  }
  const signal = options.signal || AbortSignal.timeout(7000);
  signal.throwIfAborted();
  const addresses = await lookup(url.hostname, { all: true, family: 4 });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some((item) => !isPublicIPv4(item.address))) {
    throw new Error('Upstream DNS address not permitted');
  }
  const address = addresses[options.alternateAddress ? 1 : 0] || addresses[0];
  // Pin the validated IP to the TLS connection; do not resolve a second time.
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      {
        signal,
        agent: false,
        family: 4,
        autoSelectFamily: false,
        headers: { ...options.headers, 'Accept-Encoding': 'identity' },
        lookup: (_hostname, opts, callback) => {
          if (opts.all) callback(null, [address]);
          else callback(null, address.address, 4);
        },
      },
      (response) => {
        const status = response.statusCode || 502;
        if (status >= 300 && status < 400) {
          response.destroy();
          reject(new Error('Upstream redirects are disabled'));
          return;
        }
        const chunks = [];
        let length = 0;
        response.on('data', (chunk) => {
          length += chunk.length;
          if (length > MAX_BYTES) {
            response.destroy(new Error('Upstream response exceeds limit'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: { get: (name) => response.headers[name.toLowerCase()] || null },
            text: async () => body,
            json: async () => JSON.parse(body),
          });
        });
      }
    );
    request.on('error', reject);
  });
}
