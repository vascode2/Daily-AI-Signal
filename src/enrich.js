/**
 * enrich.js — fetch the linked article for posts that carry little text.
 *
 * Hacker News stories and Reddit link posts arrive with a title and no body,
 * which leaves the summarizer guessing. Before summarizing, the selected posts
 * whose own text is short get the readable text of the page they link to:
 * the OpenGraph / meta description plus the paragraphs of the page.
 *
 * Best effort by design: a page that is slow, blocked, binary or empty is
 * simply left as is, and this step never throws.
 */

import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

import { decodeEntities, toPlainText, BROWSER_UA } from './collectors/rss.js';

const MIN_OWN_TEXT = 400;
const MAX_BYTES = 2_000_000;

function metaContent(html, key) {
  // Match each attribute's closing quote to its opening one, so an apostrophe
  // inside content="Today's ..." does not end the value.
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const named = tag.match(/(?:property|name)=(["'])(.*?)\1/i);
    if (!named || named[2].toLowerCase() !== key) continue;
    const content = tag.match(/content=(["'])([\s\S]*?)\1/i);
    if (content) return decodeEntities(content[2]).trim();
  }
  return '';
}

/**
 * Readable text of an HTML page: description first, then paragraph text,
 * preferring the <article> element when the page has one.
 */
export function extractArticleText(html, maxChars = 3000) {
  const page = String(html || '');
  const description = metaContent(page, 'og:description') || metaContent(page, 'description');
  const scope = page.match(/<article\b[\s\S]*?<\/article>/i)?.[0] || page;
  const paragraphs = [...scope.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map(m => toPlainText(m[1]))
    .filter(p => p.length >= 60); // drop captions, bylines, cookie notices
  const seen = new Set();
  const parts = [description, ...paragraphs].filter(p => p && !seen.has(p) && seen.add(p));
  return parts.join('\n').slice(0, maxChars).trim();
}

function isFetchable(url) {
  if (!/^https?:\/\//.test(url || '')) return false;
  if (/^https?:\/\/(www\.|old\.)?reddit\.com\//.test(url)) return false;
  if (/^https?:\/\/news\.ycombinator\.com\//.test(url)) return false;
  return !/\.(pdf|png|jpe?g|gif|webp|mp4|mov|zip)(\?|$)/i.test(url);
}

/** Loopback, private, link-local, CGNAT, NAT64 and other non-public addresses. */
export function isPrivateAddress(ip) {
  const v = String(ip).toLowerCase();
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  if (isIP(v) === 6) {
    // IPv4-mapped, in dotted (::ffff:1.2.3.4) or hex (::ffff:102:304) form.
    const dotted = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return isPrivateAddress(dotted[1]);
    const hex = v.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // ::, ::1, IPv4-compatible ::a.b.c.d, NAT64, unique-local, link-local, multicast.
    if (v.startsWith('::') || v.startsWith('64:ff9b:')) return true;
    return /^(fc|fd|fe[89ab]|ff)/.test(v);
  }
  return true; // not an IP at all: refuse
}

/**
 * DNS lookup used for the actual connection. Validating here (rather than in a
 * separate lookup before fetch) means the address that is checked is the
 * address that is dialed, so a DNS answer that changes in between cannot
 * steer the request to an internal service.
 */
function publicOnlyLookup(hostname, options, callback) {
  lookup(hostname, { all: true }).then(
    addrs => {
      const bad = addrs.find(a => isPrivateAddress(a.address));
      if (!addrs.length || bad) return callback(new Error('blocked non-public address'));
      if (options?.all) return callback(null, addrs);
      return callback(null, addrs[0].address, addrs[0].family);
    },
    err => callback(err)
  );
}

function checkUrl(raw) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('blocked protocol');
  if (url.port && !['80', '443'].includes(url.port)) throw new Error('blocked port');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isPrivateAddress(host)) throw new Error('blocked non-public address');
  return url;
}

/** One GET with a capped body. Resolves { status, headers, body }. */
function requestOnce(url, timeoutMs) {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.get(
      url,
      {
        lookup: publicOnlyLookup,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Encoding': 'identity'
        },
        timeout: timeoutMs
      },
      res => {
        const { statusCode: status, headers } = res;
        if ((status >= 300 && status < 400) || status >= 400 || !/html/i.test(headers['content-type'] || '')) {
          res.resume();
          return resolve({ status, headers, body: '' });
        }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          chunks.push(chunk);
          size += chunk.length;
          if (size >= MAX_BYTES) res.destroy(); // hard cap, stop downloading
        });
        const done = () => resolve({ status, headers, body: Buffer.concat(chunks).subarray(0, MAX_BYTES).toString('utf8') });
        res.on('end', done);
        res.on('close', done);
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function fetchArticle(url, timeoutMs) {
  let current = url;
  // Follow redirects by hand so every hop is checked, not just the first.
  for (let hop = 0; hop < 4; hop++) {
    const target = checkUrl(current);
    const res = await requestOnce(target, timeoutMs);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      current = new URL(res.headers.location, target).href;
      continue;
    }
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
    if (!res.body) throw new Error('not html');
    return extractArticleText(res.body);
  }
  throw new Error('too many redirects');
}

/**
 * Add `articleText` to thin posts in the groups, in place.
 * @param {Array<{topic, posts}>} groups
 */
export async function enrichGroups(groups, { concurrency = 4, timeoutMs = 12000 } = {}) {
  const thin = groups
    .flatMap(g => g.posts)
    .filter(p => (p.selftext || '').length < MIN_OWN_TEXT && isFetchable(p.url));

  let ok = 0;
  const queue = [...thin];
  const worker = async () => {
    while (queue.length) {
      const post = queue.shift();
      try {
        const text = await fetchArticle(post.url, timeoutMs);
        if (text.length >= 120) {
          post.articleText = text;
          ok++;
        }
      } catch (err) {
        console.warn(`[enrich] ${post.url}: ${err.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  console.log(`[enrich] fetched article text for ${ok}/${thin.length} thin posts.`);
  return groups;
}
