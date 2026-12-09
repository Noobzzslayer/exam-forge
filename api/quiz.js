// Exam Forge server function (Vercel). Holds the Gemini key so the page never sees it.
// Settings (Vercel > Project > Settings > Environment Variables):
//   GEMINI_API_KEY        required
//   GEMINI_MODEL          optional, default below. Check the current model name in Google AI Studio.
//   RATE_LIMIT_PER_HOUR   optional, requests per visitor per hour, default 12

const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const MAX_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR || 12);

const SYSTEM =
  'You are the engine of a study-quiz website. You only do two jobs: ' +
  '(1) write multiple-choice exam-prep quizzes from the student\'s study material or topic, ' +
  '(2) coach the student on mistakes they made in such a quiz. ' +
  'Follow the output format the request asks for exactly. ' +
  'For anything else, reply with only this line: {"error":"off_topic"}';

// Best-effort limit. Serverless instances do not share memory, so also set a spend cap in Google AI Studio.
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  if (recent.length >= MAX_PER_HOUR) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    res.status(500).json({ error: 'server_not_configured' });
    return;
  }
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) {
    res.status(429).json({ error: 'rate_limited' });
    return;
  }

  const body = req.body || {};
  const prompt = String(body.prompt || '').slice(0, 20000);
  const images = Array.isArray(body.images) ? body.images.slice(0, 6) : [];
  if (!prompt) {
    res.status(400).json({ error: 'bad_request' });
    return;
  }

  const parts = [{ text: prompt }];
  for (const im of images) {
    if (im && typeof im.data === 'string' && im.data.length < 2000000 && /^image\/(jpeg|png|webp)$/.test(im.mime)) {
      parts.push({ inline_data: { mime_type: im.mime, data: im.data } });
    }
  }

  let upstream;
  try {
    upstream = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':streamGenerateContent?alt=sse',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents: [{ role: 'user', parts }],
          generationConfig: { temperature: 0.7, maxOutputTokens: 8192 },
        }),
      }
    );
  } catch (e) {
    res.status(502).json({ error: 'upstream_error' });
    return;
  }
  if (!upstream.ok || !upstream.body) {
    res.status(upstream.status === 429 ? 429 : 502).json({ error: upstream.status === 429 ? 'rate_limited' : 'upstream_error' });
    return;
  }

  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('cache-control', 'no-store');

  const reader = upstream.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const json = line.slice(5).trim();
        if (!json || json === '[DONE]') continue;
        try {
          const o = JSON.parse(json);
          const ps = (o.candidates && o.candidates[0] && o.candidates[0].content && o.candidates[0].content.parts) || [];
          const text = ps.map((p) => p.text || '').join('');
          if (text) res.write(text);
        } catch (e) {
          /* skip a bad chunk */
        }
      }
    }
  } catch (e) {
    /* stream cut: end what we have */
  }
  res.end();
};
