'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

process.env.VERCEL = '1';
const { handler } = require('../server');

function request(method, url, body) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  if (body !== undefined) req.body = body;
  const res = {
    headers: {},
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    write(data) { this.body = (this.body || '') + data; },
    end(data = '') { this.body = (this.body || '') + data; this.ended = true; }
  };
  const done = new Promise((resolve, reject) => {
    res.end = (data = '') => {
      res.body = (res.body || '') + data;
      res.ended = true;
      resolve(res);
    };
    try {
      const result = handler(req, res);
      if (result?.catch) result.catch(reject);
    } catch (error) {
      reject(error);
    }
  });
  return done;
}

test('Función Vercel atiende API y finaliza el stream con un snapshot', async () => {
  const config = await request('GET', '/api/config');
  assert.equal(config.statusCode, 200);
  assert.equal(JSON.parse(config.body).serverless, true);

  const health = await request('GET', '/api/health');
  assert.equal(JSON.parse(health.body).mode, 'demo-temporal');

  const reset = await request('POST', '/api/demo/reiniciar', {});
  assert.equal(JSON.parse(reset.body).ok, true);

  const invalid = await request('POST', '/api/demo/reiniciar', '{');
  assert.equal(invalid.statusCode, 400);
  assert.equal(JSON.parse(invalid.body).error, 'JSON inválido');

  const stream = await request('GET', '/api/stream');
  assert.equal(stream.statusCode, 200);
  assert.match(stream.body, /data: \{"ahora":/);
  assert.equal(stream.ended, true);

  const logic = await request('GET', '/lib/estado-chaleco.js');
  assert.equal(logic.statusCode, 200);
  assert.match(logic.body, /EstadoChaleco/);
});
