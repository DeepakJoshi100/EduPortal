// OpenAI chat helper with hard timeouts. Degrades gracefully when no key is set.
import { HttpError } from './http.js';

export class AiNotConfigured extends HttpError {
  constructor() { super(503, 'AI is not configured. Add OPENAI_API_KEY in the server environment.'); }
}

export function aiConfigured() {
  return Boolean(process.env.OPENAI_API_KEY);
}

const DEFAULT_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

/**
 * Call OpenAI chat completions.
 * @param {Array<{role:string,content:string}>} messages
 * @param {{json?:boolean, model?:string, maxTokens?:number, temperature?:number, timeoutMs?:number}} opts
 */
export async function chat(messages, opts = {}) {
  if (!aiConfigured()) throw new AiNotConfigured();
  const {
    json: wantJson = false,
    model = DEFAULT_MODEL,
    maxTokens = 3000,
    temperature = 0.4,
    timeoutMs = 52000 // keep comfortably under Netlify's 60s sync limit
  } = opts;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        ...(wantJson ? { response_format: { type: 'json_object' } } : {})
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.error('OpenAI error', res.status, detail.slice(0, 500));
      if (/credit_balance_exhausted|insufficient_quota|no credits/i.test(detail)) {
        throw new HttpError(502, 'The OpenAI account has no credits remaining — add credits at platform.openai.com/settings/organization/billing, then retry.');
      }
      if (res.status === 401) throw new HttpError(502, 'OPENAI_API_KEY was rejected by OpenAI — check the key in your environment.');
      if (res.status === 429) throw new HttpError(502, 'AI rate limit reached — wait a minute and try again.');
      throw new HttpError(502, `AI request failed (${res.status}). Please try again.`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content ?? '';
    if (wantJson) {
      return extractJson(content);
    }
    return content;
  } catch (e) {
    if (e.name === 'AbortError') throw new HttpError(504, 'AI request timed out. Please try again.');
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, 'AI service unreachable. Please try again.');
  } finally {
    clearTimeout(timer);
  }
}

/** Tolerant JSON extraction (model may wrap output in prose or code fences). */
export function extractJson(text) {
  if (!text) throw new HttpError(502, 'AI returned an empty response');
  let t = String(text).trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end === -1) throw new HttpError(502, 'AI returned an unreadable response');
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    throw new HttpError(502, 'AI returned malformed JSON. Please try again.');
  }
}
