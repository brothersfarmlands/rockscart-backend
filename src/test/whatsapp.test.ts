import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { sendWhatsAppCloud } from '../notify/notify';

test('WhatsApp Cloud API: text and template messages', async () => {
  const seen: { url: string; auth: string; body: any }[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', auth: String(req.headers.authorization), body: JSON.parse(raw) });
      const fail = seen.length === 3;
      res.writeHead(fail ? 400 : 200, { 'content-type': 'application/json' })
        .end(JSON.stringify(fail ? { error: { code: 131030 } } : { messages: [{ id: `wamid.${seen.length}` }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v23.0`;
  const base = { token: 'tkn', phoneNumberId: '12345', apiBase, templateLang: 'en_US', templateParams: false };
  try {
    const text = await sendWhatsAppCloud(base, '+919811122233', 'Order #12 is on the way', 'Arriving in 20 minutes');
    assert.deepEqual(text, { ok: true, id: 'wamid.1' });
    assert.equal(seen[0]!.url, '/v23.0/12345/messages');
    assert.equal(seen[0]!.auth, 'Bearer tkn');
    assert.deepEqual(seen[0]!.body, { messaging_product: 'whatsapp', to: '919811122233', type: 'text', text: { body: '*Order #12 is on the way*\nArriving in 20 minutes' } });

    await sendWhatsAppCloud({ ...base, template: 'order_update', templateParams: true }, '+919811122233', 'T', 'B');
    assert.deepEqual(seen[1]!.body.template, {
      name: 'order_update', language: { code: 'en_US' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'T' }, { type: 'text', text: 'B' }] }],
    });

    assert.deepEqual(await sendWhatsAppCloud(base, '+919811122233', 'T', 'B'), { ok: false, error: 'whatsapp_131030' });
  } finally {
    await new Promise((r) => server.close(r));
  }
});
