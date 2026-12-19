/**
 * test/enrich.test.js — offline tests for article text extraction.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { extractArticleText, isPrivateAddress } from '../src/enrich.js';

test('extractArticleText prefers description and article paragraphs', () => {
  const html = `<html><head>
    <meta property="og:description" content="A nurse used ChatGPT to cut charting time &amp; stress.">
  </head><body>
    <nav><p>Home · About · Subscribe to our newsletter for daily updates today</p></nav>
    <article>
      <p>By Jane</p>
      <p>The hospital piloted an AI scribe for three months across two wards and nurses logged fewer overtime hours.</p>
      <p>The hospital piloted an AI scribe for three months across two wards and nurses logged fewer overtime hours.</p>
    </article></body></html>`;
  const text = extractArticleText(html);
  const lines = text.split('\n');
  assert.equal(lines[0], 'A nurse used ChatGPT to cut charting time & stress.');
  assert.equal(lines.length, 2, 'short bylines, nav text outside <article>, and duplicates are dropped');
  assert.match(lines[1], /AI scribe/);
});

test('extractArticleText returns empty for junk', () => {
  assert.equal(extractArticleText(undefined), '');
  assert.equal(extractArticleText('<html><body>hi</body></html>'), '');
});

test('isPrivateAddress blocks internal targets and allows public ones', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '172.20.0.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::a00:1', 'not-an-ip']) {
    assert.ok(isPrivateAddress(ip), ip);
  }
  for (const ip of ['8.8.8.8', '151.101.1.69', '2606:4700::1111']) {
    assert.ok(!isPrivateAddress(ip), ip);
  }
});

test("meta values may contain the other quote character", () => {
  const html = `<meta name="description" content="Today's AI news: a long enough description for the reader here.">`;
  assert.equal(extractArticleText(html), "Today's AI news: a long enough description for the reader here.");
});
