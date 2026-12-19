/**
 * collectors/rss.js — generic RSS / Atom collector (blogs and newsletters).
 *
 * No dependencies: feeds are parsed with small regex helpers, which is enough
 * for the <item>/<entry> fields we need. A broken or paywalled feed is logged
 * and skipped; it never fails the run.
 *
 * "New" is a time window (hoursBack), not stored state, because CI runners
 * persist nothing. Feeds report no engagement, so `metricsKnown` is false.
 *
 * Each feed may carry a `topic` (a topic name from config/topics.json). It is
 * attached as `topicHint` so newsletter posts land in the right section even
 * when none of the topic keywords appear in the text.
 */

const SOURCE = 'rss';

// Some hosts (Substack) refuse unknown bot agents from cloud IPs.
export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, g) => {
    if (g[0] === '#') {
      const code = g[1].toLowerCase() === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[g.toLowerCase()] ?? m;
  });
}

/** Strip CDATA wrappers, tags and entities; collapse whitespace. */
export function toPlainText(html) {
  const unwrapped = String(html || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  // Decode first so entity-encoded markup (&lt;p&gt;) is stripped too.
  const decoded = decodeEntities(unwrapped);
  return decodeEntities(
    decoded
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function tagText(block, names) {
  for (const name of names) {
    const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
    if (m && m[1].trim()) return m[1];
  }
  return '';
}

function linkOf(block) {
  // Atom: <link rel="alternate" href="..."/>; RSS: <link>url</link>
  const atom = [...block.matchAll(/<link\b([^>]*)>/gi)]
    .map(m => m[1])
    .find(attrs => /href=/i.test(attrs) && !/rel=["'](?:self|enclosure|replies)["']/i.test(attrs));
  if (atom) return decodeEntities(atom.match(/href=["']([^"']+)["']/i)[1]);
  const text = toPlainText(tagText(block, ['link']));
  return text || toPlainText(tagText(block, ['guid']));
}

/**
 * Parse an RSS 2.0 or Atom document into raw entries.
 * @returns {Array<{title, link, published, summary}>}
 */
export function parseFeed(xml) {
  const blocks = [
    ...String(xml || '').matchAll(/<item\b[\s\S]*?<\/item>|<entry\b[\s\S]*?<\/entry>/gi)
  ].map(m => m[0]);

  return blocks
    .map(block => {
      const published = Date.parse(
        toPlainText(tagText(block, ['pubDate', 'published', 'updated', 'dc:date']))
      );
      return {
        title: toPlainText(tagText(block, ['title'])),
        link: linkOf(block),
        published: Number.isFinite(published) ? published : NaN,
        summary: toPlainText(tagText(block, ['content:encoded', 'content', 'description', 'summary']))
      };
    })
    .filter(e => e.title && e.link);
}

/**
 * Broad feeds (business, general tech) publish plenty that has nothing to do
 * with AI. A topicHint bypasses keyword matching, so relevance is checked here,
 * on the title and the summary, before a post is allowed into the pool.
 */
export const AI_RELEVANCE =
  /\b(ai|a\.i\.|llms?|gpts?|chatgpt|openai|anthropic|claude|gemini|copilot|grok|deepseek|machine learning|neural|chatbots?|agentic|nvidia|gpus?|tpus?|data ?centers?|datacenters?|semiconductors?)\b/i;

export function isAiRelevant(entry) {
  return AI_RELEVANCE.test(`${entry.title} ${entry.summary}`);
}

/**
 * @param {object} config - the `rss` section of config/sources.json
 * @returns {Promise<Array>} normalized posts
 */
export async function collect(config) {
  if (!config?.enabled) {
    console.log(`[${SOURCE}] disabled in config; skipping.`);
    return [];
  }
  const { feeds = [], hoursBack = 30, maxPerFeed = 5, bodyChars = 1500, timeoutMs = 20000 } = config;
  const lookbackDays = Number(process.env.DIGEST_LOOKBACK_DAYS) || 1;
  const windowHours = Math.max(hoursBack, lookbackDays * 24 + 6);
  const since = Date.now() - windowHours * 3600 * 1000;
  const posts = [];

  for (const feed of feeds) {
    try {
      const res = await fetch(feed.url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/rss+xml, application/atom+xml, text/xml, */*' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const fresh = parseFeed(await res.text())
        .filter(e => Number.isFinite(e.published) && e.published >= since)
        .filter(isAiRelevant)
        .sort((a, b) => b.published - a.published)
        .slice(0, feed.maxPerFeed || maxPerFeed);

      for (const e of fresh) {
        posts.push({
          source: SOURCE,
          id: `${SOURCE}:${e.link}`,
          title: e.title,
          url: e.link,
          permalink: e.link,
          score: 0,
          numComments: 0,
          metricsKnown: false,
          subreddit: feed.name,
          origin: feed.name,
          author: feed.name,
          selftext: e.summary.slice(0, bodyChars),
          created: Math.floor(e.published / 1000),
          topicHint: feed.topic
        });
      }
      console.log(`[${SOURCE}] ${feed.name}: ${fresh.length} new (last ${windowHours}h).`);
    } catch (err) {
      console.error(`[${SOURCE}] ${feed.name} failed: ${err.message}`);
    }
  }
  return posts;
}

export const source = SOURCE;
