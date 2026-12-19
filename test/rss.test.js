/**
 * test/rss.test.js — offline tests for the RSS/Atom collector and topic pinning.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseFeed, toPlainText, isAiRelevant } from '../src/collectors/rss.js';
import { filterAndGroup } from '../src/filter.js';

const RSS = `<?xml version="1.0"?><rss><channel><title>Feed</title>
<item><title><![CDATA[Teachers & AI]]></title><link>https://x.test/a</link>
<pubDate>Fri, 18 Dec 2026 12:00:00 GMT</pubDate>
<description>&lt;p&gt;A teacher saved &lt;b&gt;5 hours&lt;/b&gt; a week.&lt;/p&gt;</description></item>
<item><title>No link</title></item></channel></rss>`;

const ATOM = `<feed><title>Blog</title>
<entry><title>Built a thing</title>
<link rel="self" href="https://x.test/self"/><link rel="alternate" href="https://x.test/b?x=1&amp;y=2"/>
<published>2026-12-18T10:00:00Z</published><summary>It works.</summary></entry></feed>`;

test('parseFeed reads RSS items and strips markup', () => {
  const [a, ...rest] = parseFeed(RSS);
  assert.equal(rest.length, 0, 'items without a link are dropped');
  assert.equal(a.title, 'Teachers & AI');
  assert.equal(a.link, 'https://x.test/a');
  assert.equal(a.summary, 'A teacher saved 5 hours a week.');
  assert.equal(a.published, Date.parse('2026-12-18T12:00:00Z'));
});

test('parseFeed reads Atom entries and prefers the alternate link', () => {
  const [e] = parseFeed(ATOM);
  assert.equal(e.link, 'https://x.test/b?x=1&y=2');
  assert.equal(e.published, Date.parse('2026-12-18T10:00:00Z'));
});

test('toPlainText survives junk input', () => {
  assert.equal(toPlainText(undefined), '');
  assert.equal(toPlainText('<script>x()</script>hi &#169;'), 'hi ©');
});

test('a topicHint pins a post to that topic only', () => {
  const post = {
    source: 'rss', id: 'r1', title: 'Agents and capex', url: 'u', permalink: 'u', score: 0,
    numComments: 0, metricsKnown: false, origin: 'SemiAnalysis', author: 'a',
    selftext: 'agent', created: 0, topicHint: 'Trend'
  };
  const groups = filterAndGroup([post], {
    maxPostsPerTopic: 5,
    topics: [
      { name: 'Agents', keywords: ['agent'] },
      { name: 'Trend', keywords: [], prompt: 'be plain' }
    ]
  });
  assert.deepEqual(groups.map(g => g.topic), ['Trend']);
  assert.equal(groups[0].note, 'be plain');
});

test('isAiRelevant keeps AI posts and drops unrelated ones', () => {
  assert.ok(isAiRelevant({ title: 'Why Nvidia GPUs matter', summary: '' }));
  assert.ok(isAiRelevant({ title: 'Weekly update', summary: 'Teachers use AI to grade.' }));
  assert.ok(!isAiRelevant({ title: 'Widgets and Workbenches', summary: 'Apple said the said paid maintain.' }));
  assert.ok(!isAiRelevant({ title: 'Real estate agents', summary: 'Potato chips and generative grammar.' }));
  assert.ok(!isAiRelevant({ title: 'Solar supremacy', summary: 'The tail end of raising capital.' }));
});
