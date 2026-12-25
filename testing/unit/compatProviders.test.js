/**
 * OpenAI-compatible providers resolve to their base URL and default model, and
 * calls go to /chat/completions there.
 *
 *   node --test testing/unit/compatProviders.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const ai = require('../../public/aiProviders');

test('telnyx resolves from a saved key to its base URL and default model', () => {
  assert.deepStrictEqual(ai.resolveProviderEntry('telnyx', { telnyx: 'k' }), {
    apiKey: 'k',
    baseURL: 'https://api.telnyx.com/v2/ai/openai',
    model: 'moonshotai/Kimi-K2.6',
  });
  assert.strictEqual(ai.resolveProviderEntry('telnyx', { telnyx: { baseURL: 'https://api.telnyx.com/v2/ai/openai' } }), null, 'a key is required');
});

test('telnyx calls /chat/completions with the key and max_tokens', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url.endsWith('/models')
        ? { object: 'list', data: [] }
        : { choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const reply = await ai.callAI('hello', {
    provider: 'telnyx',
    model: 'moonshotai/Kimi-K2.6',
    apiKey: 'test-key',
    maxTokens: 100,
    baseURL: `http://127.0.0.1:${server.address().port}/v2/ai/openai`,
  });

  assert.strictEqual(reply, 'hi');
  const chat = seen.find((r) => r.url === '/v2/ai/openai/chat/completions');
  assert.strictEqual(chat.auth, 'Bearer test-key');
  assert.strictEqual(chat.body.model, 'moonshotai/Kimi-K2.6');
  assert.strictEqual(chat.body.max_tokens, 100);
});
