const BASE_URL = process.env.LLM_BASE_URL || 'http://10.0.0.157:8888/v1';
const MODEL = process.env.LLM_MODEL || 'unsloth/Inkling-2-Mini-GGUF';
const API_KEY = process.env.LLM_API_KEY || '';
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 120000);
// Retries on transient failures (network errors, timeouts, 408/429/5xx) with backoff.
const MAX_ATTEMPTS = Number(process.env.LLM_MAX_ATTEMPTS || 3);
const RETRY_BASE_MS = Number(process.env.LLM_RETRY_BASE_MS || 400);
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

const SYSTEM = `You are a gas station receipt parser. Given a fuel receipt image, extract structured data and respond with ONLY a JSON object, no markdown fences, no commentary.
Schema:
{"vendor":string,"date":string|null,"receiptNumber":string|null,"currency":string,"fuelType":string|null,"gallons":number|null,"pricePerGallon":number|null,"subtotal":number|null,"tax":number|null,"total":number|null,"paymentMethod":string|null,"items":[{"description":string,"qty":number|null,"unitPrice":number|null,"amount":number|null}]}
Rules:
- fuelType: the fuel product, e.g. "Unleaded", "Diesel", "Regular", "Premium", or "E10"; use null if unclear.
- gallons: the total fuel volume in gallons (number, no unit). In items, qty is the gallons per line.
- pricePerGallon: the displayed price per gallon (number) if shown; else unitPrice in the items.
- If a value is not visible, use null. Numbers must be plain numbers without currency symbols.`;

function extractJson(text) {
  const trimmed = text.trim();
  // strip markdown fences if present
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON object found in LLM response');
  return JSON.parse(candidate.slice(start, end + 1));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function backoffMs(attempt) {
  // ~400ms, ~800ms, ~1600ms ... with jitter
  return RETRY_BASE_MS * 2 ** (attempt - 1) * (0.5 + Math.random());
}

class LlmError extends Error {
  constructor(message, retryable, status) {
    super(message);
    this.retryable = retryable;
    this.status = status;
  }
}

// Retries transient LLM responses (network errors, timeouts, 408/429/5xx) without
// re-uploading the image: the image data is already held in memory for this call.
async function chatCompletion(bodyObj, context) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}),
        },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return await res.json();
      const detail = await res.text();
      const retryable = RETRYABLE_STATUS.has(res.status);
      throw new LlmError(`LLM error ${res.status}: ${detail}`, retryable, res.status);
    } catch (err) {
      if (err instanceof LlmError && !err.retryable) throw err; // 4xx errors are not retryable
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) {
        const delay = backoffMs(attempt);
        console.warn(`LLM ${context} attempt ${attempt} failed (${err.message}); retrying in ${Math.round(delay)}ms...`);
        await sleep(delay);
      }
    }
  }
  throw lastErr;
}

async function parseReceiptImage(dataUri) {
  const data = await chatCompletion({
    model: MODEL,
    messages: [
      { role: 'system', content: SYSTEM },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Extract this gas station receipt into the JSON schema.' },
          { type: 'image_url', image_url: { url: dataUri } },
        ],
      },
    ],
    temperature: 0.1,
    response_format: { type: 'json_object' },
  }, 'image parse');
  const content = data.choices?.[0]?.message?.content ?? '';
  return extractJson(content);
}

async function parseReceiptText(text) {
  const data = await chatCompletion({
    model: MODEL,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `Extract this gas station receipt into the JSON schema:\n\n${text}` },
    ],
    temperature: 0.1,
    response_format: { type: 'json_object' },
  }, 'text parse');
  const content = data.choices?.[0]?.message?.content ?? '';
  return extractJson(content);
}

module.exports = { parseReceiptImage, parseReceiptText, BASE_URL, MODEL };
