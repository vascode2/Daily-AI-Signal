/**
 * filter.js — relevance filtering, ranking, and topic grouping.
 *
 * Keeps the MVP simple and deterministic (no LLM needed here):
 *   1. Match each post to topics via keyword lookup.
 *   2. Drop posts that match no topic (noise).
 *   3. Score usefulness/novelty/practical value with a lightweight heuristic.
 *   4. Group by topic and keep the top N per topic.
 *
 * The relevance step can later be upgraded to an LLM classifier without
 * changing the interface: `filterAndGroup(posts, topicsConfig) -> grouped`.
 */

/** Words that hint at practical, hands-on value. */
const PRACTICAL_HINTS = [
  'how to', 'guide', 'tutorial', 'built', 'i made', 'i built', 'open source',
  'open-source', 'released', 'comparison', 'workflow', 'setup',
  'tip', 'lesson', 'demo', 'example', 'template', 'free'
];

/** Real-world stories (who built/used what, with what result) outrank tech talk. */
const USE_CASE_HINTS = [
  'i built', 'i made', 'i created', 'how i', 'i use', 'my first', 'launched',
  'saved me', 'saves me', 'customers', 'revenue', 'case study', 'in production',
  'real world', 'real-world', 'for my', 'my wife', 'my dad', 'my kids', 'my team',
  'show hn'
];

/** Implementation-level jargon: useful to engineers, a slog for everyone else. */
const TECH_HINTS = [
  'quantiz', 'gguf', 'vram', 'benchmark', 'perplexity', 'cuda', 'kernel', 'tok/s',
  'tokens/s', 'llama.cpp', 'arxiv', 'transformer', 'attention', 'lora', 'inference',
  'fine-tun', 'weights', 'parameters'
];

/** Words that usually signal low-signal / noise for an engineering audience. */
const NOISE_HINTS = [
  'meme', 'shitpost', 'lol', 'rant', 'drama', 'clickbait', 'hot take',
  'unpopular opinion', 'poll', 'meta'
];

import { AI_RELEVANCE } from './collectors/rss.js';

/**
 * General-interest sources (Hacker News, r/selfhosted, ...) post plenty that
 * is not about AI, and broad topic keywords ("classroom", "business", "show hn")
 * would let it through. Posts from origins listed in `requireAiTermFrom` must
 * mention AI explicitly.
 */
function passesAiGate(post, requireFrom) {
  if (!requireFrom.has(post.origin || `r/${post.subreddit}`) && !requireFrom.has(post.source)) {
    return true;
  }
  // A passing mention in a long body is not enough: the title must be about
  // AI, or the body must keep coming back to it.
  if (AI_RELEVANCE.test(post.title)) return true;
  const hits = (post.selftext || '').match(new RegExp(AI_RELEVANCE.source, 'gi')) || [];
  return hits.length >= 3;
}

function matchTopics(post, topics) {
  // A feed can pin its posts to one topic (e.g. an investing newsletter), which
  // keeps them out of keyword-matched sections that would misframe them.
  if (post.topicHint && topics.some(t => t.name === post.topicHint)) {
    return [post.topicHint];
  }
  const text = `${post.title} ${post.selftext}`.toLowerCase();
  const matched = [];
  for (const topic of topics) {
    if (topic.keywords.some(kw => text.includes(kw.toLowerCase()))) {
      matched.push(topic.name);
    }
  }
  return matched;
}

/**
 * Engagement + discussion signal, or `null` when the source cannot report it.
 *
 * Reddit's public RSS feed omits scores and comment counts entirely (they arrive
 * as 0). Treating those zeros as real would rank every RSS post below every
 * Hacker News post before content is even considered, because HN posts clear a
 * 30-point floor and bank ~25-40 points here.
 */
function popularityScore(post) {
  const known = post.metricsKnown ?? (post.score > 0 || post.numComments > 0);
  if (!known) return null;
  return (
    Math.log10(Math.max(post.score, 1)) * 10 + Math.log10(Math.max(post.numComments, 1)) * 6
  );
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Heuristic usefulness score combining engagement, discussion depth,
 * practical signal, and a noise penalty. Higher is better.
 *
 * @param {object} post
 * @param {number} unknownPopularity - stand-in used when the source reports no
 *   engagement data, so such posts compete on content instead of being zeroed.
 */
function usefulnessScore(post, unknownPopularity = 0) {
  const text = `${post.title} ${post.selftext}`.toLowerCase();

  const popularity = popularityScore(post) ?? unknownPopularity;
  const hasBody = post.selftext.length > 200 ? 4 : 0;

  const practical = PRACTICAL_HINTS.reduce(
    (acc, hint) => (text.includes(hint) ? acc + 3 : acc),
    0
  );
  const useCase = USE_CASE_HINTS.reduce(
    (acc, hint) => (text.includes(hint) ? acc + 5 : acc),
    0
  );
  const tech = TECH_HINTS.reduce(
    (acc, hint) => (text.includes(hint) ? acc - 4 : acc),
    0
  );
  const noise = NOISE_HINTS.reduce(
    (acc, hint) => (text.includes(hint) ? acc - 6 : acc),
    0
  );

  return Math.round(popularity + hasBody + practical + useCase + tech + noise);
}

/**
 * @param {Array} posts - normalized posts from collectors
 * @param {object} topicsConfig - parsed config/topics.json
 * @returns {Array<{topic: string, posts: Array}>} groups ordered by topic config
 */
/**
 * Order candidates so sources take turns: every source's best post, then every
 * source's second-best, and so on.
 *
 * Usefulness is only meaningful *within* a source. Reddit RSS posts have no
 * popularity data and are self-posts (earning the `hasBody` and "i built"
 * bonuses), while Hacker News posts are mostly bare links. Sorting the merged
 * pool by raw usefulness therefore lets whichever source contributed more posts
 * crowd the other out entirely. Comparing like-for-like rank keeps the digest a
 * genuine mix.
 */
function interleaveBySource(candidates) {
  const bySource = new Map();
  for (const post of candidates) {
    if (!bySource.has(post.source)) bySource.set(post.source, []);
    bySource.get(post.source).push(post);
  }

  const ranked = [];
  for (const list of bySource.values()) {
    list.sort((a, b) => b.usefulness - a.usefulness);
    list.forEach((post, rank) => ranked.push({ post, rank }));
  }

  // Same rank -> fall back to usefulness so the stronger source leads each round.
  ranked.sort((a, b) => a.rank - b.rank || b.post.usefulness - a.post.usefulness);
  return ranked.map(r => r.post);
}

export function filterAndGroup(posts, topicsConfig, { reserve = 0 } = {}) {
  const topics = topicsConfig.topics || [];
  const maxPerTopic = topicsConfig.maxPostsPerTopic || 5;

  // Posts from sources that report no engagement (Reddit RSS) are scored against
  // the median of the posts that do, so they neither dominate nor get buried.
  const unknownPopularity = median(
    posts.map(popularityScore).filter(v => v !== null)
  );

  // Attach topic matches + score; drop non-matching (noise) posts.
  const enriched = [];
  const requireFrom = new Set(topicsConfig.requireAiTermFrom || []);
  for (const post of posts) {
    if (!passesAiGate(post, requireFrom)) continue;
    const matched = matchTopics(post, topics);
    if (matched.length === 0) continue;
    enriched.push({
      ...post,
      topics: matched,
      usefulness: usefulnessScore(post, unknownPopularity)
    });
  }

  // Group by topic, preserving the order topics appear in config.
  const groups = [];
  const usedIds = new Set();
  for (const topic of topics) {
    const inTopic = interleaveBySource(
      enriched.filter(p => p.topics.includes(topic.name))
    );

    // Prefer to show each post under a single (best) topic to reduce repeats.
    const picked = [];
    for (const p of inTopic) {
      if (usedIds.has(p.id)) continue;
      picked.push(p);
      // Reserves (past the topic's limit) stay available to later topics; the
      // final cross-topic de-dup happens after enrichment (src/index.js).
      if (picked.length <= (topic.max || maxPerTopic)) usedIds.add(p.id);
      if (picked.length >= (topic.max || maxPerTopic) + reserve) break;
    }

    if (picked.length > 0) {
      groups.push({ topic: topic.name, posts: picked, note: topic.prompt, limit: topic.max || maxPerTopic });
    }
  }

  const total = groups.reduce((n, g) => n + g.posts.length, 0);
  console.log(`[filter] kept ${total} posts across ${groups.length} topics.`);
  return groups;
}
