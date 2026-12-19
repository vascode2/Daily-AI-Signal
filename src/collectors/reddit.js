/**
 * collectors/reddit.js — Reddit source collector.
 *
 * Every collector exports an async `collect(config)` that returns a normalized
 * array of post objects. New sources (X, GitHub, RSS, ...) implement the same
 * contract and shape, so `src/index.js` treats them uniformly.
 *
 * Access modes (Reddit blocks anonymous JSON, so we adapt):
 *   1. OAuth  — used when REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET are set.
 *               Reliable, includes score / comment counts / selftext.
 *   2. Archive — default without credentials: the Arctic Shift public archive
 *               (see fetchSubredditArchive). Full posts with real scores.
 *   3. RSS    — legacy (anonymousMode: "rss"); Reddit now answers 404. No credentials needed (public Atom feed). Limited: no score or
 *               comment counts, but the feed is already sorted by "top of day",
 *               so feed order is used as the ranking signal.
 *
 * Normalized post shape:
 *   { source, id, title, url, permalink, score, numComments,
 *     subreddit, author, selftext, created }
 */

// Full decoder (numeric entities too, e.g. Reddit's &#32;).
import { decodeEntities as decodeAllEntities } from './rss.js';

const SOURCE = 'reddit';
const USER_AGENT =
  process.env.REDDIT_USER_AGENT || 'daily-ai-signal/0.1 (personal digest)';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── OAuth mode ───────────────────────────────────────────────────

let cachedToken = null;

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;

  const id = process.env.REDDIT_CLIENT_ID;
  const secret = process.env.REDDIT_CLIENT_SECRET;
  const basic = Buffer.from(`${id}:${secret}`).toString('base64');

  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) {
    throw new Error(`OAuth token failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  const json = await res.json();
  cachedToken = {
    value: json.access_token,
    expiresAt: Date.now() + (json.expires_in - 60) * 1000
  };
  return cachedToken.value;
}

async function fetchSubredditOAuth(subreddit, { sort, timeWindow, limit }) {
  const token = await getAccessToken();
  const params = new URLSearchParams({ limit: String(limit) });
  if (sort === 'top') params.set('t', timeWindow);
  const url = `https://oauth.reddit.com/r/${subreddit}/${sort}?${params}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for r/${subreddit}`);

  const json = await res.json();
  return (json?.data?.children || [])
    .filter(c => c?.kind === 't3' && !c.data?.stickied)
    .map(c => {
      const d = c.data;
      return {
        source: SOURCE,
        id: `${SOURCE}:${d.id}`,
        title: (d.title || '').trim(),
        url: d.url || `https://www.reddit.com${d.permalink}`,
        permalink: `https://www.reddit.com${d.permalink}`,
        score: d.score || 0,
        numComments: d.num_comments || 0,
        metricsKnown: true,
        subreddit: d.subreddit || subreddit,
        origin: `r/${d.subreddit || subreddit}`,
        author: d.author || 'unknown',
        selftext: (d.selftext || '').slice(0, 1200),
        created: d.created_utc || 0
      };
    });
}

// ── RSS fallback mode ────────────────────────────────────────────

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripHtml(html) {
  // Atom <content type="html"> is entity-encoded markup: decode first so the
  // tags become real tags and are stripped, then decode the text entities.
  return decodeAllEntities(decodeAllEntities(html).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? m[1].trim() : '';
}

export function parseAtom(xml, subreddit) {
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  return entries.map(entry => {
    const rawId = tag(entry, 'id').replace(/^t3_/, '').replace(/_$/, '');
    const linkMatch = entry.match(/<link[^>]*href="([^"]+)"/);
    const permalink = linkMatch ? decodeEntities(linkMatch[1]) : '';
    const title = decodeEntities(tag(entry, 'title'));
    const authorBlock = tag(entry, 'author');
    const author = (authorBlock.match(/<name>([\s\S]*?)<\/name>/)?.[1] || 'unknown').replace(/^\/u\//, '');
    const contentHtml = tag(entry, 'content');
    const decodedHtml = decodeEntities(contentHtml);
    // Link posts carry the real article as an <a href>[link]</a>; self posts
    // point that anchor back at reddit. Keep the external one so the content
    // can be fetched and summarized later (see src/enrich.js).
    const linkHref = decodedHtml.match(/<a href="([^"]+)">\s*\[link\]\s*<\/a>/)?.[1];
    const externalUrl =
      linkHref && !/^https?:\/\/(www\.|old\.)?reddit\.com\//.test(linkHref) ? decodeEntities(linkHref) : '';
    const selftext = stripHtml(contentHtml)
      .replace(/submitted by \/u\/\S+\s*(\[link\])?\s*(\[comments\])?\s*$/i, '')
      .trim()
      .slice(0, 1200);
    const published = tag(entry, 'published');
    return {
      source: SOURCE,
      id: `${SOURCE}:${rawId || permalink}`,
      title,
      url: externalUrl || permalink,
      permalink,
      score: 0, // unknown via RSS
      numComments: 0, // unknown via RSS
      // RSS cannot report engagement at all. Ranking must not read these zeros
      // as "nobody engaged", or these posts lose every comparison with sources
      // that do report scores (see popularityScore in filter.js).
      metricsKnown: false,
      subreddit,
      origin: `r/${subreddit}`,
      author,
      selftext,
      created: published ? Math.floor(new Date(published).getTime() / 1000) : 0
    };
  });
}

async function fetchSubredditRss(subreddit, { sort, timeWindow, limit, retries, backoffMs }) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (sort === 'top') params.set('t', timeWindow);
  const url = `https://www.reddit.com/r/${subreddit}/${sort}/.rss?${params}`;

  // Reddit rate-limits anonymous RSS; retry a few times with backoff on 429/5xx.
  // The backoff has to match the real throttle window (~30s) — a 3s retry just
  // burns an attempt and comes back 429.
  const maxAttempts = retries || Number(process.env.REDDIT_RSS_RETRIES || 3);
  const baseBackoff = backoffMs || 30000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/atom+xml' },
      signal: AbortSignal.timeout(20000)
    });
    if (res.ok) {
      const xml = await res.text();
      return parseAtom(xml, subreddit).slice(0, limit);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
      const retryAfter = parseFloat(res.headers.get('retry-after') || '0');
      const wait = retryAfter > 0 ? retryAfter * 1000 : baseBackoff * attempt;
      console.log(`[${SOURCE}] r/${subreddit} ${res.status}; retrying in ${wait}ms`);
      await sleep(wait);
      continue;
    }
    throw new Error(`HTTP ${res.status} for r/${subreddit} (rss)`);
  }
  throw new Error(`HTTP 429 for r/${subreddit} (rss, exhausted retries)`);
}

// ── Archive mode (Arctic Shift) ──────────────────────────────────
//
// Reddit closed both anonymous RSS (404 for every subreddit) and self-service
// API apps. Arctic Shift (https://arctic-shift.photon-reddit.com) is a free,
// public Reddit archive that needs no key and serves full posts: text, the
// external link, score and comment count.
//
// The catch is that it records a post minutes after it is created (score 1)
// and refreshes the score only a day or two later. So the window ends
// `lagHours` ago: the digest shows posts once their scores are real, and each
// post falls in exactly one daily window.

const ARCHIVE_API = 'https://arctic-shift.photon-reddit.com/api/posts/search';

export function normalizeArchivePost(d, subreddit) {
  const permalink = `https://www.reddit.com${d.permalink}`;
  const selftext = /^\[(removed|deleted)\]$/.test(d.selftext || '') ? '' : d.selftext || '';
  return {
    source: SOURCE,
    id: `${SOURCE}:${d.id}`,
    title: decodeAllEntities(d.title || '').trim(),
    url: d.is_self || !d.url ? permalink : d.url,
    permalink,
    score: d.score || 0,
    numComments: d.num_comments || 0,
    metricsKnown: true,
    subreddit: d.subreddit || subreddit,
    origin: `r/${d.subreddit || subreddit}`,
    author: d.author || 'unknown',
    selftext: decodeAllEntities(selftext).slice(0, 1200),
    created: d.created_utc || 0
  };
}

async function fetchSubredditArchive(subreddit, { limit, minScore = 0, lagHours = 36, maxPages = 60 }) {
  const lookbackDays = Number(process.env.DIGEST_LOOKBACK_DAYS) || 1;
  const end = Math.floor(Date.now() / 1000) - lagHours * 3600;
  let after = end - lookbackDays * 86400;
  const posts = [];

  // The API returns at most 100 posts per call, oldest first: page forward
  // from the last timestamp seen until the window is covered.
  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({
      subreddit,
      after: String(after),
      before: String(end),
      limit: '100',
      sort: 'asc'
    });
    // The archive answers 422 when a query times out on its side, and 429/5xx
    // under load. Those pass on a retry; anything else is a real failure.
    // Network errors and timeouts are retried the same way.
    let res;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        res = await fetch(`${ARCHIVE_API}?${params}`, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(30000)
        });
        if (res.ok || ![422, 429, 500, 502, 503, 504].includes(res.status)) break;
      } catch (err) {
        if (attempt === 3) throw new Error(`r/${subreddit} (archive): ${err.message}`);
      }
      await sleep(2000 * attempt);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} for r/${subreddit} (archive)`);
    const json = await res.json();
    if (json.error) throw new Error(`archive error for r/${subreddit}: ${json.error}`);
    const rows = json.data || [];
    posts.push(...rows);
    if (rows.length < 100) break;
    if (page === maxPages - 1) {
      console.warn(`[${SOURCE}] r/${subreddit}: stopped after ${maxPages * 100} posts; later posts in the window were not read.`);
    }
    after = rows.at(-1).created_utc;
    await sleep(300);
  }

  const seen = new Set();
  return posts
    .filter(d => d && !d.over_18 && !d.stickied && !d.removed_by_category && d.title)
    .filter(d => (seen.has(d.id) ? false : seen.add(d.id)))
    .filter(d => (d.score || 0) >= minScore)
    .sort((a, b) => (b.score || 0) - (a.score || 0))
    .slice(0, limit)
    .map(d => normalizeArchivePost(d, subreddit));
}

/** True when Reddit OAuth credentials are configured (richer data, no throttling). */
function hasOAuth() {
  return Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET);
}

// ── Public collect() ─────────────────────────────────────────────

/**
 * A 404 can also mean a private or banned subreddit. Before giving up on
 * Reddit entirely, check a feed that always exists.
 */
async function isRssBlocked(timeWindow) {
  try {
    await fetchSubredditRss('popular', { sort: 'top', timeWindow, limit: 1, retries: 0 });
    return false;
  } catch (err) {
    return /HTTP 404/.test(err.message);
  }
}

export async function collect(config) {
  if (!config?.enabled) {
    console.log(`[${SOURCE}] disabled in config; skipping.`);
    return [];
  }

  const {
    subreddits = [],
    sort = 'top',
    timeWindow: configuredWindow = 'day',
    limitPerSubreddit = 25,
    minScore = 0,
    // Pacing overrides. Anonymous RSS only allows ~1 request per ~30s, so these
    // let a caller trade runtime for coverage.
    delayMs,
    rssRetries,
    rssBackoffMs,
    max429Failures
  } = config;

  // A multi-day digest (DIGEST_LOOKBACK_DAYS > 1) needs Reddit's wider "top" window.
  const lookbackDays = Number(process.env.DIGEST_LOOKBACK_DAYS) || 1;
  const timeWindow = lookbackDays > 1 ? (lookbackDays <= 7 ? 'week' : 'month') : configuredWindow;
  const cutoff = lookbackDays > 1 ? Math.floor(Date.now() / 1000) - lookbackDays * 86400 : 0;

  const useOAuth = hasOAuth();
  // Without credentials, the archive is the default: Reddit's anonymous RSS
  // now answers 404. `anonymousMode: "rss"` keeps the old path available.
  const useArchive = !useOAuth && (config.anonymousMode || 'archive') === 'archive';
  const fetchOne = useOAuth
    ? fetchSubredditOAuth
    : useArchive
      ? (sub, opts) => fetchSubredditArchive(sub, { ...opts, minScore, lagHours: config.archiveLagHours })
      : fetchSubredditRss;
  console.log(
    `[${SOURCE}] mode: ${useOAuth ? 'OAuth (JSON)' : useArchive ? 'Arctic Shift archive' : 'RSS (no auth, limited data)'}`
  );

  // Space anonymous RSS requests out (with jitter) to avoid Reddit rate limits.
  // Measured behaviour: anonymous RSS allows roughly one request per ~30s per IP,
  // so a short gap gets ~1-2 subreddits before Reddit starts returning 429 for the
  // rest of the run. Being patient is what buys full coverage; OAuth (100 req/min)
  // needs none of this.
  const gapMs =
    delayMs ??
    (useArchive
      ? Number(config.archiveDelayMs ?? 500)
      : useOAuth
      ? Number(process.env.REDDIT_DELAY_MS || 600)
      : Number(process.env.REDDIT_DELAY_MS || 30000));
  // 0 (or a negative value) means "never stop early". Anonymous RSS 429s are a
  // pacing signal rather than a hard failure, so stopping early just guarantees
  // partial coverage; wait the throttle out instead.
  const max429SubredditFailures =
    max429Failures ?? Number(process.env.REDDIT_RSS_MAX_429_SUBS || 0);

  // In RSS mode Reddit hard-throttles by IP, so only a few subreddits get through
  // per run. Shuffle the order so coverage rotates across daily runs instead of
  // always favoring the first few in the list.
  const order = [...subreddits];
  if (!useOAuth && !useArchive) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  }

  const all = [];
  const covered = [];
  const failed = [];
  let rss429Failures = 0;
  let consecutive404 = 0;
  for (const sub of order) {
    try {
      const posts = await fetchOne(sub, {
        sort,
        timeWindow,
        limit: limitPerSubreddit,
        retries: rssRetries,
        backoffMs: rssBackoffMs
      });
      // Only apply the min-score gate when scores are actually known (OAuth).
      // Reddit's "week"/"month" listings are wider than a 2-6 day digest, so
      // posts are also cut to the exact lookback window.
      const kept = posts.filter(
        p => (p.score === 0 || p.score >= minScore) &&
          (useArchive || !cutoff || !p.created || p.created >= cutoff)
      );
      all.push(...kept);
      covered.push(sub);
      console.log(`[${SOURCE}] r/${sub}: ${kept.length} posts`);
      rss429Failures = 0;
      consecutive404 = 0;
      await sleep(gapMs + Math.floor(Math.random() * 700));
    } catch (err) {
      failed.push(sub);
      console.error(`[${SOURCE}] r/${sub} failed: ${err.message}`);
      // Reddit answers 404 for every subreddit when it blocks the caller's IP
      // (GitHub Actions runners, for anonymous RSS). Waiting cannot fix that.
      consecutive404 = /HTTP 404/.test(err.message) ? consecutive404 + 1 : 0;
      if (!useOAuth && !useArchive && consecutive404 >= 3 && (await isRssBlocked(timeWindow))) {
        console.warn(
          `[${SOURCE}] ${consecutive404} subreddits in a row returned 404: Reddit is blocking anonymous RSS from this IP. Set REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET to use the API. Skipping Reddit.`
        );
        break;
      }
      if (!useOAuth && !useArchive && /HTTP 429/.test(err.message)) {
        rss429Failures += 1;
        if (max429SubredditFailures > 0 && rss429Failures >= max429SubredditFailures) {
          console.warn(
            `[${SOURCE}] too many RSS 429 failures (${rss429Failures}); stopping early to keep runtime reasonable.`
          );
          break;
        }
        await sleep(gapMs);
      }
    }
  }

  const seen = new Set();
  const unique = all.filter(p => (seen.has(p.id) ? false : seen.add(p.id)));
  console.log(`[${SOURCE}] collected ${unique.length} unique posts.`);
  // Attached (non-enumerable) so the array still behaves like a plain post list.
  Object.defineProperty(unique, 'coverage', {
    value: { covered, failed, requested: subreddits.length },
    enumerable: false
  });
  return unique;
}

export const source = SOURCE;
