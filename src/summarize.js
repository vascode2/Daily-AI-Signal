/**
 * summarize.js — Gemini summarization for each topic group.
 *
 * Mirrors the raw-HTTP Gemini pattern used in the sibling digest projects:
 * no SDK, a primary model plus a fallback chain (on 404/429), and a simple
 * response-text extractor. If no API key is set, it degrades gracefully to a
 * non-AI fallback so the pipeline still produces a digest.
 */

import { initNotifyState, recordFailure, flushNotifyState } from '../scripts/notify-state.js';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

// GitHub Copilot chat completions API (OpenAI-compatible). Authenticated with a
// GitHub OAuth/PAT token tied to a Copilot subscription.
const COPILOT_ENDPOINT = 'https://api.githubcopilot.com';

function getCopilotConfig() {
  const token = process.env.COPILOT_API_TOKEN || process.env.GH_TOKEN;
  if (!token) return null;
  const models = (process.env.COPILOT_MODEL || 'gpt-5.4-mini')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return { token, models };
}

async function callCopilot(model, prompt, token, timeoutMs) {
  const res = await fetch(`${COPILOT_ENDPOINT}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/json',
      'Editor-Version': 'vscode/1.99.0',
      'Editor-Plugin-Version': 'copilot-chat/1.250.0'
    },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      max_tokens: 2048
    })
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Copilot ${model} failed (${res.status}): ${body.slice(0, 300)}`);
    err.status = res.status;
    err.retryAfter = parseFloat(res.headers.get('retry-after') || '0');
    throw err;
  }
  return await res.json().then(d => d?.choices?.[0]?.message?.content?.trim()) || '';
}

/**
 * Try Copilot model chain first (if configured). Each model is retried once on
 * 429 with Retry-After; advances to the next model on 404/429/5xx.
 */
async function generateWithFallback(prompt, apiKey, timeoutMs, label) {
  const copilot = getCopilotConfig();
  if (copilot) {
    let copilotLastErr;
    for (let modelIndex = 0; modelIndex < copilot.models.length; modelIndex++) {
      const model = copilot.models[modelIndex];
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const text = await callCopilot(model, prompt, copilot.token, timeoutMs);
          if (text) return text;
          recordFailure(label, {
            model: `copilot/${model}`,
            attempt: modelIndex + 1,
            message: 'empty response'
          });
          break;
        } catch (err) {
          copilotLastErr = err;
          if (err.status === 429 && attempt === 1) {
            const wait = Math.min((err.retryAfter || 8) * 1000, 20000);
            console.warn(`[summarize] copilot/${model} rate-limited (429); waiting ${wait}ms then retrying.`);
            await sleep(wait);
            continue;
          }
          recordFailure(label, {
            model: `copilot/${model}`,
            attempt: modelIndex + 1,
            status: err.status,
            message: err.message
          });
          if (err.status === 404 || err.status === 429 || err.status >= 500) {
            console.warn(`[summarize] copilot/${model} unavailable (${err.status}); trying next model.`);
            break;
          }
          if (err.status === 400 && /unsupported_api_for_model|model_not_supported/.test(err.message)) {
            console.warn(`[summarize] copilot/${model} not supported on this endpoint; trying next model.`);
            break;
          }
          throw err;
        }
      }
    }
    console.warn(`[summarize] Copilot chain failed (${copilotLastErr?.message || 'all empty'}); falling back to Gemini.`);
  }

  const models = getModels();
  let lastErr;
  for (const model of models) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const text = await callGemini(model, prompt, apiKey, timeoutMs);
        if (text) return text;
        recordFailure(label, {
          model: `gemini/${model}`,
          attempt: 3,
          message: 'empty response'
        });
        break; // empty text — try next model
      } catch (err) {
        lastErr = err;
        if (err.status === 429 && attempt === 1) {
          const wait = Math.min((err.retryAfter || 8) * 1000, 20000);
          console.warn(`[summarize] ${model} rate-limited (429); waiting ${wait}ms then retrying.`);
          await sleep(wait);
          continue; // retry same model
        }
        recordFailure(label, {
          model: `gemini/${model}`,
          attempt: 3,
          status: err.status,
          message: err.message
        });
        if (err.status === 404 || err.status === 429 || err.status >= 500) {
          console.warn(`[summarize] ${model} unavailable (${err.status}); trying next model.`);
          break; // next model
        }
        throw err;
      }
    }
  }
  throw lastErr || new Error('All Gemini models failed');
}

function getModels() {
  const primary = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
  const fallbacks = (process.env.GEMINI_MODEL_FALLBACKS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return [...new Set([primary, ...fallbacks])];
}

function extractText(data) {
  return (data?.candidates || [])
    .flatMap(c => c.content?.parts || [])
    .map(p => p.text || '')
    .join('\n')
    .trim();
}

async function callGemini(model, prompt, apiKey, timeoutMs) {
  const url = `${ENDPOINT}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.3, topP: 0.9 }
    })
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Gemini ${model} failed (${res.status}): ${body.slice(0, 300)}`);
    err.status = res.status;
    err.retryAfter = parseFloat(res.headers.get('retry-after') || '0');
    throw err;
  }
  return extractText(await res.json());
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Gemini sometimes emits near-valid links like `[title] (https://...)`.
 * Normalize them to strict markdown `[title](https://...)` so downstream
 * Notion conversion preserves clickable links.
 */
function normalizeMarkdownLinks(text) {
  if (!text) return text;
  return text
    .replace(/\[([^\]]+)\]\s+\((https?:\/\/[^)]+)\)/g, '[$1]($2)')
    .replace(/\*\*\[([^\]]+)\]\s+\((https?:\/\/[^)]+)\)\*\*/g, '**[$1]($2)**')
    .replace(/\[([^\]]+)\]\s*\n\s*\((https?:\/\/[^)]+)\)/g, '[$1]($2)')
    .replace(/\*\*\[([^\]]+)\]\s*\n\s*\((https?:\/\/[^)]+)\)\*\*/g, '**[$1]($2)**');
}

function buildPrompt(topic, posts, note) {
  const lang = (process.env.DIGEST_LANGUAGE || 'ko').toLowerCase();
  const isKorean = lang.startsWith('ko');
  const list = posts
    .map((p, i) => {
      const body = p.selftext ? `\n   Body: ${p.selftext.slice(0, 1200)}` : '';
      const article = p.articleText ? `\n   Linked article: ${p.articleText.slice(0, 2500)}` : '';
      const origin = p.origin || `r/${p.subreddit}`;
      const engagement = p.score > 0 ? `, ${p.score} points, ${p.numComments} comments` : '';
      return `${i + 1}. (${origin}${engagement})\n   Title: ${p.title}${body}${article}\n   Link: ${p.permalink}`;
    })
    .join('\n\n');

  const langLine = isKorean
    ? 'Write the ENTIRE output in Korean (한국어), including titles, even though the posts are in English.\n'
    : '';
  return `${langLine}You are an AI-signal curator writing a daily digest for a smart NON-engineer
who is curious about how real people use AI in everyday life, work, and side projects.
Topic: "${topic}"

Below are posts already filtered to this topic, gathered from multiple sources
(e.g. Reddit, Hacker News, and X/Twitter). Write a short, easy-to-read Markdown section.

Rules:
- Start with ONE short sentence (plain text, no heading) on today's theme for this topic.
- Then a Markdown bullet list, one bullet per post, in this exact format:
  - **[<short plain title>](<link>)** — 1-2 sentences: WHO used AI to do WHAT, and what came out of it (the result, time saved, money made, or lesson). (<source>)
- Focus on real use cases and stories: what was built, how it is used, what the outcome was.
  If the post is a news item, say what changed and what it means for an ordinary user.
- Write in plain everyday language. Avoid jargon (quantization, VRAM, tokens/s, GGUF, RAG,
  embeddings, benchmarks...). If a technical term is unavoidable, explain it in a few
  words in parentheses. Never explain how the code or model works internally.
- Base every bullet on the Body / Linked article text, with concrete details from it
  (what exactly was built or announced, who uses it, the outcome or numbers).
- NEVER write that only the title is available, that details are unknown, or that the
  reader should check the original. If a post has no content beyond its title, or you
  cannot say anything concrete about it, OMIT that post entirely.
- SKIP posts that are purely technical (hardware tuning, model internals, debugging,
  benchmark numbers) with no real-world story. Fewer bullets is better than padding.
- The <source> tag MUST be included at the END of each bullet, exactly as provided
  (e.g. "r/LocalLLaMA", "Hacker News", "X/@OpenAI").
- Keep it factual. Use only what the post says; do not invent results or numbers.
  No hype, no filler, no emojis.
- Do NOT add a topic heading (it is added by the renderer).${note ? `\n- Topic-specific guidance: ${note}` : ''}
- Output language: ${isKorean ? 'Korean (한국어) only, natural written Korean; translate every title and sentence, keep only product and company names (ChatGPT, Claude, OpenAI) in English' : 'English'}.

Posts:
${list}`;
}

function fallbackSection(posts) {
  const lang = (process.env.DIGEST_LANGUAGE || 'ko').toLowerCase();
  const isKorean = lang.startsWith('ko');
  const intro = isKorean
    ? 'AI 요약을 생성하지 못해, 이 토픽의 상위 포스트를 표시합니다.'
    : 'AI summary unavailable — showing top posts for this topic.';
  const bullets = posts
    .map(p => {
      const origin = p.origin || `r/${p.subreddit}`;
      const engagement = p.score > 0 ? ` — ${p.score} points, ${p.numComments} comments` : '';
      return `- **[${p.title}](${p.permalink})**${engagement} (${origin})`;
    })
    .join('\n');
  return `${intro}\n\n${bullets}`;
}

/** Edit distance, capped: returns max + 1 as soon as it is exceeded. */
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * The model occasionally mangles a URL it copies (a hyphen turned into a
 * space, a dropped character). Point a link back at the URL that was actually
 * given, but only when exactly one given URL is within a couple of edits;
 * anything else is left as written rather than risk citing the wrong source.
 */
export function repairLinks(markdown, knownUrls, maxEdits = 2) {
  const known = [...new Set(knownUrls.filter(Boolean))];
  if (!markdown || known.length === 0) return markdown;
  return markdown.replace(/\]\(([^)\n]+)\)/g, (match, url) => {
    const trimmed = url.trim();
    if (known.includes(trimmed)) return `](${trimmed})`;
    const close = known.filter(k => editDistance(k, trimmed, maxEdits) <= maxEdits);
    return close.length === 1 ? `](${close[0]})` : match;
  });
}

/**
 * @param {Array<{topic, posts}>} groups
 * @returns {Promise<Array<{topic, section}>>} markdown section per topic
 */
export async function summarizeGroups(groups, date) {
  initNotifyState(date);
  const apiKey = process.env.GEMINI_API_KEY;
  const timeoutMs = Number(process.env.GEMINI_REQUEST_TIMEOUT_MS || 120000);
  const delayMs = Number(process.env.GEMINI_DELAY_MS || 1500);
  const hasProvider = Boolean(apiKey || getCopilotConfig());

  if (!hasProvider) {
    console.warn('[summarize] No AI provider configured (Copilot or GEMINI_API_KEY); using non-AI fallback sections.');
    recordFailure('all', { model: 'none', attempt: 99, message: 'No AI provider configured; using non-AI fallback sections.' });
    flushNotifyState();
    return groups.map(g => ({ topic: g.topic, section: fallbackSection(g.posts) }));
  }

  const results = [];
  for (const g of groups) {
    try {
      const section = await generateWithFallback(
        buildPrompt(g.topic, g.posts, g.note),
        apiKey,
        timeoutMs,
        g.topic
      );
      results.push({
        topic: g.topic,
        section: repairLinks(
          normalizeMarkdownLinks(section || fallbackSection(g.posts)),
          g.posts.map(p => p.permalink)
        )
      });
      console.log(`[summarize] ${g.topic}: done.`);
    } catch (err) {
      console.error(`[summarize] ${g.topic} failed: ${err.message}`);
      recordFailure(g.topic, { model: 'all', attempt: 99, message: err.message });
      results.push({ topic: g.topic, section: fallbackSection(g.posts) });
    }
    flushNotifyState();
    await new Promise(r => setTimeout(r, delayMs));
  }
  return results;
}

/**
 * Prompt for the Artificial Analysis articles section.
 *
 * Each article already ships an editorial summary (`og:description`); the body
 * text is a best-effort bonus. Gemini's job is to say what changed and why it
 * matters, not to restate the headline.
 */
function buildArticlesPrompt(articles) {
  const lang = (process.env.DIGEST_LANGUAGE || 'ko').toLowerCase();
  const isKorean = lang.startsWith('ko');

  const blocks = articles
    .map((a, i) => {
      const body = a.body ? `\n   Article text: ${a.body.slice(0, 2000)}` : '';
      return `${i + 1}. ${a.title}
   Published: ${a.published}
   Link: ${a.url}
   Summary: ${a.description || '(none provided)'}${body}`;
    })
    .join('\n\n');

  return `You are an AI news explainer. Artificial Analysis (an independent site that
compares AI models) published the following ${articles.length} article(s).

Write a short briefing for a smart NON-engineer who wants to know what these
news items mean in practice: which AI got better, cheaper, or faster, and
whether it changes what ordinary people can do with AI.

Rules:
- Output ONLY a Markdown list, one item per article, in this exact shape:
  - **[<plain-language title>](<link>)** — <1-2 sentences: what happened, in everyday words>
    - **쉽게 말해:** <one sentence on what this means for someone who just uses AI tools>
- Keep the links exactly as given. You may translate the title into plain language.
- Avoid jargon and raw scores (Elo, index points, parameters, tokens). If a number
  helps, give it with a comparison anyone understands ("10점 높아짐" -> "이전 버전보다 확실히 똑똑해짐").
- Use only facts present below. Never invent scores, prices, or dates.
- No headings, no preamble, no emojis.
- Output language: ${isKorean ? 'Korean (한국어), natural spoken-style written Korean; keep product names in English' : 'English'}.

Articles:
${blocks}`;
}

/** Non-AI fallback: the site's own summaries, linked. */
function fallbackArticlesSection(articles) {
  return articles
    .map(a => {
      const desc = a.description ? ` — ${a.description}` : '';
      return `- **[${a.title}](${a.url})**${desc}`;
    })
    .join('\n');
}

/**
 * Summarize newly published Artificial Analysis articles.
 * @param {Array} articles - records from src/monitors/artificial-analysis.js
 * @returns {Promise<string>} markdown list (no heading), '' when nothing is new
 */
export async function summarizeArticles(articles, date) {
  if (!articles?.length) return '';

  initNotifyState(date);
  const apiKey = process.env.GEMINI_API_KEY;
  const timeoutMs = Number(process.env.GEMINI_REQUEST_TIMEOUT_MS || 120000);

  if (!apiKey && !getCopilotConfig()) {
    console.warn('[summarize] No AI provider configured (Copilot or GEMINI_API_KEY); using non-AI articles section.');
    recordFailure('articles', { model: 'none', attempt: 99, message: 'No AI provider configured; using non-AI articles section.' });
    flushNotifyState();
    return fallbackArticlesSection(articles);
  }

  try {
    const text = await generateWithFallback(buildArticlesPrompt(articles), apiKey, timeoutMs, 'articles');
    console.log('[summarize] articles: done.');
    return repairLinks(
      normalizeMarkdownLinks(text || fallbackArticlesSection(articles)),
      articles.map(a => a.url)
    );
  } catch (err) {
    console.error(`[summarize] articles failed: ${err.message}`);
    recordFailure('articles', { model: 'all', attempt: 99, message: err.message });
    return fallbackArticlesSection(articles);
  } finally {
    flushNotifyState();
  }
}
