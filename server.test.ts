import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { createApp, loadServerConfig, parsePort } from './server';
import { erpStore } from './src/lib/erpStore';
import { apiGet, apiPost, apiRequest } from './src/lib/api';

describe('RAZD POS & ERP Backend Server & API Layer', () => {
  let server: http.Server;
  let port: number;
  let baseUrl: string;
  let tmpDataDir: string;
  let tmpBackupDir: string;
  let originalDataDir: string | undefined;
  let originalBackupDir: string | undefined;
  let originalLogLevel: string | undefined;

  before(async () => {
    originalLogLevel = process.env.LOG_LEVEL;
    originalDataDir = process.env.DATA_DIR;
    originalBackupDir = process.env.BACKUP_DIR;
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'razd-test-data-'));
    tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'razd-test-backups-'));
    process.env.LOG_LEVEL = 'silent';
    process.env.DATA_DIR = tmpDataDir;
    process.env.BACKUP_DIR = tmpBackupDir;
    erpStore.resetDemo();
    const app = await createApp({
      isProd: true,
      enableVite: false,
      corsOrigins: 'https://pos.razd.test',
      distDir: path.resolve(process.cwd(), 'dist-nonexistent-for-test'),
    });
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    if (originalBackupDir === undefined) delete process.env.BACKUP_DIR;
    else process.env.BACKUP_DIR = originalBackupDir;
    if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = originalLogLevel;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    fs.rmSync(tmpBackupDir, { recursive: true, force: true });
  });

  it('GET /api/health returns 200 JSON with hardened security headers and no X-Powered-By', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.ok(res.headers.get('content-security-policy')?.includes("default-src 'self'"));

    const body = (await res.json()) as { status: string; version: string; timestamp: string };
    assert.equal(body.status, 'ok');
    assert.equal(body.version, '8.1.0');
    assert.ok(Date.parse(body.timestamp) > 0);
  });

  it('CORS allows configured origin, sets Vary: Origin, and blocks disallowed preflight', async () => {
    const allowed = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://pos.razd.test' },
    });
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://pos.razd.test');
    assert.equal(allowed.headers.get('access-control-allow-credentials'), null);
    assert.ok(allowed.headers.get('vary')?.includes('Origin'));

    const disallowed = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(disallowed.status, 403);
    assert.equal(disallowed.headers.get('access-control-allow-origin'), null);

    const cap = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'http://localhost' },
    });
    assert.equal(cap.headers.get('access-control-allow-origin'), 'http://localhost');
  });

  it('GET /api/bootstrap returns state, trialBalance, and summary', async () => {
    const data = await apiGet<{
      state: { products: Array<{ id: string; priceMinor: number }>; users: Array<{ id: string }> };
      trialBalance: { isBalanced: boolean };
      summary: { grossSalesMinor: number };
    }>(`${baseUrl}/api/bootstrap`);

    assert.ok(Array.isArray(data.state.products) && data.state.products.length > 0);
    assert.equal(typeof data.trialBalance.isBalanced, 'boolean');
    assert.equal(typeof data.summary.grossSalesMinor, 'number');
  });

  it('POST /api/checkout and POST /api/invoices/:id/credit-note succeed, then reject duplicate with 409 and unknown with 404', async () => {
    const bootstrap = await apiGet<{
      state: { products: Array<{ id: string; priceMinor: number; stockQty: number }> };
    }>(`${baseUrl}/api/bootstrap`);
    const product = bootstrap.state.products.find((p) => p.stockQty >= 2);
    assert.ok(product, 'Expected at least one in-stock product in seed state');

    const checkoutRes = await apiPost<{
      invoice: { id: string; totalMinor: number };
      state: { invoices: Array<{ id: string }> };
    }>(`${baseUrl}/api/checkout`, {
      userId: 'u-owner',
      items: [{ productId: product.id, qty: 1 }],
      payments: [{ method: 'CASH', amountMinor: product.priceMinor * 2 }],
      orderType: 'TAKEAWAY',
      subtype: 'B2C',
    });

    assert.ok(checkoutRes.invoice.id);
    assert.ok(checkoutRes.invoice.totalMinor > 0);

    const creditRes = await apiPost<{ creditNote: { id: string; origInvoiceId: string } }>(
      `${baseUrl}/api/invoices/${checkoutRes.invoice.id}/credit-note`,
      { reason: 'تالف', refundMethod: 'CASH', userId: 'u-owner' }
    );
    assert.equal(creditRes.creditNote.origInvoiceId, checkoutRes.invoice.id);

    const dupRes = await fetch(`${baseUrl}/api/invoices/${checkoutRes.invoice.id}/credit-note`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'مكرر', userId: 'u-owner' }),
    });
    assert.equal(dupRes.status, 409);

    const missingRes = await fetch(`${baseUrl}/api/invoices/inv-does-not-exist/credit-note`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'اختبار', userId: 'u-owner' }),
    });
    assert.equal(missingRes.status, 404);
  });

  it('POST /api/held-carts and POST /api/held-carts/:id/resume work end-to-end and return 404 on double resume', async () => {
    const bootstrap = await apiGet<{ state: { products: Array<{ id: string }> } }>(
      `${baseUrl}/api/bootstrap`
    );
    const productId = bootstrap.state.products[0].id;

    const heldRes = await apiPost<{ held: { id: string; label: string } }>(
      `${baseUrl}/api/held-carts`,
      {
        label: 'طلب اختبار',
        orderType: 'TAKEAWAY',
        discountMinor: 0,
        items: [{ productId, qty: 1, lineDiscountMinor: 0 }],
      }
    );
    assert.ok(heldRes.held.id);

    const resumed = await apiPost<{ held: { id: string } }>(
      `${baseUrl}/api/held-carts/${heldRes.held.id}/resume`
    );
    assert.equal(resumed.held.id, heldRes.held.id);

    const secondResume = await fetch(`${baseUrl}/api/held-carts/${heldRes.held.id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(secondResume.status, 404);
  });

  it('Invalid JSON body returns 400 JSON instead of HTML stack trace', async () => {
    const res = await fetch(`${baseUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken": ',
    });
    assert.equal(res.status, 400);
    assert.ok(res.headers.get('content-type')?.includes('application/json'));
    const body = (await res.json()) as { error: string };
    assert.equal(typeof body.error, 'string');
    assert.ok(!body.error.includes('SyntaxError'));
  });

  it('Rejects non-object JSON bodies, malformed payloads, and strips prototype-pollution keys', async () => {
    const arrayBody = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ sku: 'X' }]),
    });
    assert.equal(arrayBody.status, 400);

    const badCheckout = await fetch(`${baseUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [], payments: [] }),
    });
    assert.equal(badCheckout.status, 400);

    const badProduct = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sku: 'SKU-NEG', nameAr: 'اختبار', priceMinor: -50 }),
    });
    assert.equal(badProduct.status, 400);

    const badKds = await fetch(`${baseUrl}/api/kds/kds-1/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'INVALID_STATUS' }),
    });
    assert.equal(badKds.status, 400);

    // Prototype pollution attempt in payload must not pollute Object.prototype
    const pollutedPayload =
      '{"mode":"IDLE","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}}}';
    const syncRes = await fetch(`${baseUrl}/api/display/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: pollutedPayload,
    });
    assert.equal(syncRes.status, 200);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).polluted2, undefined);
  });

  it('Unknown /api/* routes return 404 JSON instead of SPA fallback', async () => {
    const res = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(res.status, 404);
    assert.ok(res.headers.get('content-type')?.includes('application/json'));
    const body = (await res.json()) as { error: string };
    assert.ok(body.error.length > 0);
  });

  it('Blocks raw path traversal and handles missing dist/index.html cleanly in prod mode', async () => {
    // Use raw http.request so WHATWG URL normalization does not strip /%2e%2e/ before sending
    const traversalStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/%2e%2e/package.json', method: 'GET' },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(traversalStatus, 400);

    const missingSpa = await fetch(`${baseUrl}/dashboard`);
    assert.equal(missingSpa.status, 503);
    assert.ok(missingSpa.headers.get('content-type')?.includes('application/json'));
  });

  it('parsePort validates ports properly', () => {
    assert.equal(parsePort(undefined, 3000), 3000);
    assert.equal(parsePort('8080'), 8080);
    assert.throws(() => parsePort('abc'));
    assert.throws(() => parsePort('0'));
    assert.throws(() => parsePort('70000'));
  });

  it('apiRequest safely handles non-JSON HTML error responses without throwing SyntaxError', async () => {
    const htmlErrorServer = http.createServer((_req, res) => {
      res.writeHead(502, 'Bad Gateway', { 'Content-Type': 'text/html', Connection: 'close' });
      res.end('<html><body>502 Bad Gateway</body></html>');
    });
    await new Promise<void>((resolve) => htmlErrorServer.listen(0, '127.0.0.1', () => resolve()));
    const { port: errPort } = htmlErrorServer.address() as AddressInfo;
    try {
      await assert.rejects(
        () => apiRequest(`http://127.0.0.1:${errPort}/api/health`),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(!(err instanceof SyntaxError));
          assert.ok(err.message.includes('502'));
          return true;
        }
      );
    } finally {
      htmlErrorServer.closeAllConnections();
      await new Promise<void>((resolve) => htmlErrorServer.close(() => resolve()));
    }
  });
  it('Gzip compression reduces /api/bootstrap wire size by >60% and sets Vary: Accept-Encoding', async () => {
    const fetchRaw = (acceptEncoding: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        http
          .get(
            {
              hostname: '127.0.0.1',
              port,
              path: '/api/bootstrap',
              headers: { 'Accept-Encoding': acceptEncoding },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
              );
            }
          )
          .on('error', reject);
      });

    const plain = await fetchRaw('identity');
    const gzipped = await fetchRaw('gzip, deflate');

    assert.equal(plain.status, 200);
    assert.equal(gzipped.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(gzipped.headers['content-encoding'], 'gzip');
    assert.ok(String(gzipped.headers['vary'] ?? '').toLowerCase().includes('accept-encoding'));

    const reductionPct = (1 - gzipped.body.length / plain.body.length) * 100;
    assert.ok(
      reductionPct > 60,
      `Expected >60% gzip reduction, got ${reductionPct.toFixed(1)}% (${plain.body.length} -> ${gzipped.body.length} bytes)`
    );

    const decoded = JSON.parse(gunzipSync(gzipped.body).toString('utf8')) as {
      state: { products: unknown[] };
    };
    assert.ok(Array.isArray(decoded.state.products) && decoded.state.products.length > 0);
  });

  it('Attaches X-Request-Id (generated & sanitized) and Server-Timing headers on every response', async () => {
    const autoRes = await fetch(`${baseUrl}/api/health`);
    assert.ok(autoRes.headers.get('x-request-id'));
    assert.match(autoRes.headers.get('server-timing') ?? '', /^app;dur=\d+(\.\d+)?$/);

    const customRes = await fetch(`${baseUrl}/api/health`, {
      headers: { 'X-Request-Id': 'req-abc_123.test' },
    });
    assert.equal(customRes.headers.get('x-request-id'), 'req-abc_123.test');
    assert.match(customRes.headers.get('server-timing') ?? '', /^app;dur=\d+(\.\d+)?$/);

    const dirtyRes = await fetch(`${baseUrl}/api/does-not-exist`, {
      headers: { 'X-Request-Id': 'bad id/with spaces!' },
    });
    assert.equal(dirtyRes.status, 404);
    assert.equal(dirtyRes.headers.get('x-request-id'), 'badidwithspaces');
    assert.match(dirtyRes.headers.get('server-timing') ?? '', /^app;dur=\d+(\.\d+)?$/);
  });

  it('GET /api/metrics returns valid request, error, latency, uptime, and rssMb counters', async () => {
    const metrics = await apiGet<{
      uptime: number;
      totalRequests: number;
      error4xx: number;
      error5xx: number;
      avgLatencyMs: number;
      p95LatencyMs: number;
      rssMb: number;
    }>(`${baseUrl}/api/metrics`);

    assert.ok(typeof metrics.uptime === 'number' && metrics.uptime >= 0);
    assert.ok(typeof metrics.totalRequests === 'number' && metrics.totalRequests > 0);
    assert.ok(typeof metrics.error4xx === 'number' && metrics.error4xx > 0);
    assert.ok(typeof metrics.error5xx === 'number' && metrics.error5xx >= 0);
    assert.ok(typeof metrics.avgLatencyMs === 'number' && metrics.avgLatencyMs >= 0);
    assert.ok(typeof metrics.p95LatencyMs === 'number' && metrics.p95LatencyMs >= metrics.avgLatencyMs * 0.5);
    assert.ok(typeof metrics.rssMb === 'number' && metrics.rssMb > 0);
  });

  it('GET /api/bootstrap and state-returning endpoints never leak any non-empty user.pin', async () => {
    const bootstrap = await apiGet<{
      state: { users: Array<{ id: string; pin: string }> };
    }>(`${baseUrl}/api/bootstrap`);

    assert.ok(bootstrap.state.users.length > 0);
    for (const user of bootstrap.state.users) {
      assert.equal(user.pin, '', `Expected redacted empty pin for user ${user.id}`);
    }

    const configRes = await apiPost<{ state: { users: Array<{ id: string; pin: string }> } }>(
      `${baseUrl}/api/config`,
      {}
    );
    for (const user of configRes.state.users) {
      assert.equal(user.pin, '', `Expected redacted empty pin after POST /api/config for ${user.id}`);
    }
  });

  it('POST /api/auth/verify-pin verifies valid PIN, rejects wrong PIN with 401, and rate-limits with 429', async () => {
    // Use an isolated app instance so rate-limit state does not affect other tests
    const rlApp = await createApp({
      isProd: true,
      enableVite: false,
      distDir: path.resolve(process.cwd(), 'dist-nonexistent-for-test'),
    });
    const rlServer = await new Promise<http.Server>((resolve) => {
      const s = rlApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const rlPort = (rlServer.address() as AddressInfo).port;
    const rlUrl = `http://127.0.0.1:${rlPort}`;

    try {
      const okRes = await fetch(`${rlUrl}/api/auth/verify-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'u-owner', pin: '1234' }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { ok: boolean; user: { id: string; pin: string } };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.user.id, 'u-owner');
      assert.equal(okBody.user.pin, '');

      const badRes = await fetch(`${rlUrl}/api/auth/verify-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'u-owner', pin: '0000' }),
      });
      assert.equal(badRes.status, 401);

      // Exhaust remaining attempts (20/min limit; 2 already used -> 18 more return 401, 21st returns 429)
      for (let i = 0; i < 18; i++) {
        const res = await fetch(`${rlUrl}/api/auth/verify-pin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: 'u-owner', pin: '9999' }),
        });
        assert.equal(res.status, 401);
      }

      const throttled = await fetch(`${rlUrl}/api/auth/verify-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'u-owner', pin: '1234' }),
      });
      assert.equal(throttled.status, 429);
      assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
    } finally {
      rlServer.closeAllConnections();
      await new Promise<void>((resolve) => rlServer.close(() => resolve()));
    }
  });

  it('apiGet retries once on 503 and supports AbortSignal; apiPost never retries 503', async () => {
    let getHits = 0;
    let postHits = 0;
    const flakyServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/flaky') {
        getHits += 1;
        if (getHits === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'temporarily unavailable' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, attempt: getHits }));
        return;
      }
      if (req.method === 'POST' && req.url === '/flaky-post') {
        postHits += 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => flakyServer.listen(0, '127.0.0.1', () => resolve()));
    const { port: flakyPort } = flakyServer.address() as AddressInfo;

    try {
      const data = await apiGet<{ ok: boolean; attempt: number }>(`http://127.0.0.1:${flakyPort}/flaky`);
      assert.equal(data.ok, true);
      assert.equal(data.attempt, 2);
      assert.equal(getHits, 2);

      await assert.rejects(() => apiPost(`http://127.0.0.1:${flakyPort}/flaky-post`, { a: 1 }));
      assert.equal(postHits, 1);

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(() => apiGet(`http://127.0.0.1:${flakyPort}/flaky`, ac.signal));
      assert.equal(getHits, 2);
    } finally {
      flakyServer.closeAllConnections();
      await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
    }
  });

  it('loadServerConfig validates env defaults, logLevel, production sessionSecret, and allowDemoReset', () => {
    const devCfg = loadServerConfig({});
    assert.equal(devCfg.port, 3000);
    assert.equal(devCfg.host, '0.0.0.0');
    assert.equal(devCfg.isProd, false);
    assert.equal(devCfg.logLevel, 'info');
    assert.equal(devCfg.authRequired, false);
    assert.equal(devCfg.trustProxy, false);
    assert.equal(devCfg.allowDemoReset, true);

    const prodCfg = loadServerConfig({
      NODE_ENV: 'production',
      PORT: '8080',
      HOST: '127.0.0.1',
      LOG_LEVEL: 'warn',
      AUTH_REQUIRED: 'true',
      SESSION_SECRET: '0123456789abcdef',
      TRUST_PROXY: 'true',
    });
    assert.equal(prodCfg.port, 8080);
    assert.equal(prodCfg.host, '127.0.0.1');
    assert.equal(prodCfg.isProd, true);
    assert.equal(prodCfg.logLevel, 'warn');
    assert.equal(prodCfg.authRequired, true);
    assert.equal(prodCfg.trustProxy, true);
    assert.equal(prodCfg.allowDemoReset, false);

    assert.equal(
      loadServerConfig({ NODE_ENV: 'production', ALLOW_DEMO_RESET: 'true' }).allowDemoReset,
      true
    );
    assert.throws(() => loadServerConfig({ PORT: '99999' }));
    assert.throws(() => loadServerConfig({ LOG_LEVEL: 'verbose' }));
    assert.throws(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AUTH_REQUIRED: 'true',
        SESSION_SECRET: 'too-short',
      })
    );
  });

  it('GET /api/ready returns 503 when prod dist/index.html is missing and 200 when present', async () => {
    const notReady = await fetch(`${baseUrl}/api/ready`);
    assert.equal(notReady.status, 503);
    const notReadyBody = (await notReady.json()) as { ready: boolean; reason: string };
    assert.equal(notReadyBody.ready, false);
    assert.ok(notReadyBody.reason.length > 0);

    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'razd-dist-'));
    fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><html></html>', 'utf8');
    const readyApp = await createApp({ isProd: true, enableVite: false, distDir: tmpDist });
    const readyServer = await new Promise<http.Server>((resolve) => {
      const s = readyApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const readyPort = (readyServer.address() as AddressInfo).port;
    try {
      const okRes = await fetch(`http://127.0.0.1:${readyPort}/api/ready`);
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as { ready: boolean; version: string };
      assert.deepEqual(okBody, { ready: true, version: '8.1.0' });
    } finally {
      readyServer.closeAllConnections();
      await new Promise<void>((resolve) => readyServer.close(() => resolve()));
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });

  it('Sets Strict-Transport-Security over x-forwarded-proto: https in prod and omits it over plain HTTP', async () => {
    const httpRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(httpRes.headers.get('strict-transport-security'), null);

    const httpsRes = await fetch(`${baseUrl}/api/health`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    assert.equal(
      httpsRes.headers.get('strict-transport-security'),
      'max-age=31536000; includeSubDomains'
    );
  });

  it('Gates POST /api/demo/reset behind allowDemoReset and exposes POST /api/backup', async () => {
    const resetRes = await fetch(`${baseUrl}/api/demo/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(resetRes.status, 403);
    const resetBody = (await resetRes.json()) as { error: string };
    assert.equal(resetBody.error, 'Workspace reset is disabled in production');

    const backupRes = await fetch(`${baseUrl}/api/backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(backupRes.status, 200);
    const backupBody = (await backupRes.json()) as { ok: boolean; backup: { filePath: string; bytes: number } };
    assert.equal(backupBody.ok, true);
    assert.ok(backupBody.backup.filePath.startsWith(tmpBackupDir));
    assert.ok(fs.existsSync(backupBody.backup.filePath));
  });

  it('CSRF guard rejects cross-origin mutating requests with 403 and allows same-host or configured CORS Origin', async () => {
    const blocked = await fetch(`${baseUrl}/api/display/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ mode: 'IDLE' }),
    });
    assert.equal(blocked.status, 403);

    const sameHost = await fetch(`${baseUrl}/api/display/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ mode: 'IDLE' }),
    });
    assert.equal(sameHost.status, 200);

    const allowedCors = await fetch(`${baseUrl}/api/display/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://pos.razd.test',
      },
      body: JSON.stringify({ mode: 'IDLE' }),
    });
    assert.equal(allowedCors.status, 200);
  });

  it('Signed session auth flow (AUTH_REQUIRED=true): 401 unauthenticated, verify-pin -> cookie -> /me -> mutation -> logout', async () => {
    const authApp = await createApp({
      isProd: true,
      enableVite: false,
      distDir: path.resolve(process.cwd(), 'dist-nonexistent-for-test'),
      authRequired: true,
      sessionSecret: 'razd-test-session-secret-32chars',
      disableRateLimit: true,
    });
    const authServer = await new Promise<http.Server>((resolve) => {
      const s = authApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const authPort = (authServer.address() as AddressInfo).port;
    const authUrl = `http://127.0.0.1:${authPort}`;

    try {
      const meBefore = await fetch(`${authUrl}/api/auth/me`);
      assert.equal(meBefore.status, 200);
      assert.deepEqual(await meBefore.json(), { authenticated: false, user: null });

      const unauthMut = await fetch(`${authUrl}/api/display/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'IDLE' }),
      });
      assert.equal(unauthMut.status, 401);

      const loginRes = await fetch(`${authUrl}/api/auth/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({ userId: 'u-owner', pin: '1234' }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      assert.ok(setCookie.startsWith('razd_session='));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Lax'));
      assert.ok(setCookie.includes('Max-Age=43200'));
      assert.ok(setCookie.includes('Secure'));

      const cookiePair = setCookie.split(';')[0];

      const meAfter = await fetch(`${authUrl}/api/auth/me`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(meAfter.status, 200);
      const meAfterBody = (await meAfter.json()) as {
        authenticated: boolean;
        user: { id: string; pin: string } | null;
      };
      assert.equal(meAfterBody.authenticated, true);
      assert.equal(meAfterBody.user?.id, 'u-owner');
      assert.equal(meAfterBody.user?.pin, '');

      // Tampered cookie must be rejected
      const tamperedRes = await fetch(`${authUrl}/api/display/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${cookiePair}tampered`,
        },
        body: JSON.stringify({ mode: 'IDLE' }),
      });
      assert.equal(tamperedRes.status, 401);

      // Authenticated mutation succeeds and binds userId to session user (ignoring spoofed userId)
      const clockRes = await fetch(`${authUrl}/api/attendance/toggle`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
        },
        body: JSON.stringify({ userId: 'u-spoofed-other' }),
      });
      assert.equal(clockRes.status, 200);
      const clockBody = (await clockRes.json()) as {
        log?: { userId: string };
        record?: { userId: string };
      };
      const recordUserId = clockBody.log?.userId ?? clockBody.record?.userId;
      if (recordUserId) {
        assert.equal(recordUserId, 'u-owner');
      }

      const logoutRes = await fetch(`${authUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookiePair },
      });
      assert.equal(logoutRes.status, 200);
      const clearCookie = logoutRes.headers.get('set-cookie') ?? '';
      assert.ok(clearCookie.includes('razd_session='));
      assert.ok(clearCookie.includes('Max-Age=0'));
    } finally {
      authServer.closeAllConnections();
      await new Promise<void>((resolve) => authServer.close(() => resolve()));
    }
  });

  it('POST /api/products/import, /api/customers/import, and /api/onboarding/clean-start work end-to-end', async () => {
    const prodImport = await fetch(`${baseUrl}/api/products/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rows: [{ sku: 'SRV-IMP-1', nameAr: 'منتج مستورد', priceMinor: 1500, stockQty: 10 }],
      }),
    });
    assert.equal(prodImport.status, 200);
    const prodData = (await prodImport.json()) as { added: number; state: { products: Array<{ sku: string }> } };
    assert.equal(prodData.added, 1);
    assert.ok(prodData.state.products.some((p) => p.sku === 'SRV-IMP-1'));

    const custImport = await fetch(`${baseUrl}/api/customers/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rows: [{ name: 'عميل مستورد', phone: '0599998888' }],
      }),
    });
    assert.equal(custImport.status, 200);
    const custData = (await custImport.json()) as { added: number };
    assert.equal(custData.added, 1);

    const cleanRes = await fetch(`${baseUrl}/api/onboarding/clean-start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sellerName: 'متجر نظيف', country: 'KSA' }),
    });
    assert.equal(cleanRes.status, 200);
    const cleanData = (await cleanRes.json()) as {
      state: { config: { sellerName: string }; products: unknown[]; invoices: unknown[] };
    };
    assert.equal(cleanData.state.config.sellerName, 'متجر نظيف');
    assert.equal(cleanData.state.products.length, 0);
    assert.equal(cleanData.state.invoices.length, 0);

    // SQLite DB should exist in DATA_DIR and reflect clean state
    const dbPath = path.join(tmpDataDir, 'razd.db');
    assert.ok(fs.existsSync(dbPath), 'razd.db should be created on persistence');
    const db = new DatabaseSync(dbPath);
    try {
      const row = db.prepare('SELECT state_json FROM erp_store WHERE id = ?').get('main') as { state_json: string };
      assert.ok(row.state_json.includes('متجر نظيف'));
    } finally {
      db.close();
    }
  });

  it('persists thermal printer config and sends ESC/POS receipt/test payloads over TCP', async () => {
    const receivedChunks: Buffer[] = [];
    let resolveSocketEnd!: () => void;
    const socketEnded = new Promise<void>((resolve) => {
      resolveSocketEnd = resolve;
    });
    const mockPrinter = net.createServer((socket) => {
      socket.on('data', (chunk) => receivedChunks.push(chunk));
      socket.on('end', () => resolveSocketEnd());
    });
    await new Promise<void>((resolve) => mockPrinter.listen(0, '127.0.0.1', () => resolve()));
    const printerPort = (mockPrinter.address() as AddressInfo).port;

    try {
      const cfgRes = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          printerIp: '127.0.0.1',
          printerPort,
          openDrawerOnCash: true,
        }),
      });
      assert.equal(cfgRes.status, 200);

      const testRes = await fetch(`${baseUrl}/api/print/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as { ok: boolean; host: string; port: number; bytes: number };
      assert.equal(testJson.ok, true);
      assert.equal(testJson.port, printerPort);
      assert.ok(testJson.bytes > 20);

      await socketEnded;
      const testPayload = Buffer.concat(receivedChunks);
      assert.equal(testPayload[0], 0x1b); // ESC
      assert.equal(testPayload[1], 0x40); // @ init
      assert.ok(testPayload.toString('ascii').includes('RAZD POS'));
    } finally {
      await new Promise<void>((resolve) => mockPrinter.close(() => resolve()));
    }
  });

  it('POST /api/backup/restore restores state safely and preserves staff PIN hashes', async () => {
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    const boot = (await bootRes.json()) as { state: { config: { sellerName: string }; users: Array<{ id: string; pin: string }> } };
    const modifiedSnapshot = structuredClone(boot.state);
    modifiedSnapshot.config.sellerName = 'متجر مستعاد';

    const restoreRes = await fetch(`${baseUrl}/api/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot: modifiedSnapshot }),
    });
    assert.equal(restoreRes.status, 200);
    const restored = (await restoreRes.json()) as { ok: boolean; state: { config: { sellerName: string } } };
    assert.equal(restored.ok, true);
    assert.equal(restored.state.config.sellerName, 'متجر مستعاد');

    // Existing owner PIN still verifies even though backup snapshot had redacted empty pins
    const pinRes = await fetch(`${baseUrl}/api/auth/verify-pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u-owner', pin: '1234' }),
    });
    assert.equal(pinRes.status, 200);
  });

  it('creates compressed SQLite .db.gz backups, downloads them, and restores from binary .db.gz', async () => {
    const createRes = await fetch(`${baseUrl}/api/backup/sqlite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as {
      ok: boolean;
      backup: { filename: string; bytes: number };
      storage: { engine: string; backupCount: number };
    };
    assert.equal(created.ok, true);
    assert.ok(created.backup.filename.endsWith('.db.gz'));
    assert.ok(created.backup.bytes > 0);
    assert.equal(created.storage.engine, 'sqlite-wal');
    assert.ok(created.storage.backupCount >= 1);

    const dlRes = await fetch(`${baseUrl}/api/backups/${encodeURIComponent(created.backup.filename)}/download`);
    assert.equal(dlRes.status, 200);
    const gzBuffer = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(gzBuffer[0], 0x1f);
    assert.equal(gzBuffer[1], 0x8b);

    // Mutate state then restore from downloaded compressed .db.gz binary
    await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sellerName: 'تغيير مؤقت' }),
    });

    const restoreRes = await fetch(`${baseUrl}/api/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sqliteBase64: gzBuffer.toString('base64') }),
    });
    assert.equal(restoreRes.status, 200);
    const restored = (await restoreRes.json()) as { ok: boolean; state: { config: { sellerName: string } } };
    assert.equal(restored.ok, true);
    assert.equal(restored.state.config.sellerName, 'متجر مستعاد');
  });
});
