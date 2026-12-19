import { test } from 'node:test';
import assert from 'node:assert/strict';

import { repairLinks } from '../src/summarize.js';

test('repairLinks restores a mangled URL and leaves others alone', () => {
  const known = ['https://www.theverge.com/ai/1059712/openai-chatgpt-skydive-windows-voice-control', 'https://x.test/b'];
  const md = '- **[A](https://www.theverge.com/ai/1059712/openai-chatgpt-skydive-windows-voice control)** (V)\n- **[B](https://x.test/b)**\n- [C](https://other.example/zzz)';
  const out = repairLinks(md, known);
  assert.ok(out.includes('](https://www.theverge.com/ai/1059712/openai-chatgpt-skydive-windows-voice-control)'));
  assert.ok(out.includes('](https://x.test/b)'));
  assert.ok(out.includes('](https://other.example/zzz)'));
});

test('repairLinks leaves same-site and ambiguous URLs unchanged', () => {
  const known = ['https://aa.test/articles/model-one', 'https://aa.test/articles/model-two'];
  assert.equal(repairLinks('[x](https://aa.test/articles/unrelated)', known), '[x](https://aa.test/articles/unrelated)');
  // "model-onw" is 1 edit from model-one but 3 from model-two: unique -> repaired
  assert.equal(repairLinks('[x](https://aa.test/articles/model-onw)', known), '[x](https://aa.test/articles/model-one)');
  // "model-t" is equally far from both -> ambiguous -> unchanged
  const amb = ['https://aa.test/a1', 'https://aa.test/a2'];
  assert.equal(repairLinks('[x](https://aa.test/a)', amb), '[x](https://aa.test/a)');
});
