import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import ReplicateDownloader from '../index.js';

// Minimal local API stand-in: handler decides response per request
function startServer(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('buildMetadata counts statuses with real API status names', () => {
  const d = new ReplicateDownloader('test-token');
  d.allPredictions = [
    { id: 'abc12345', model: 'owner/flux-dev', status: 'succeeded', created_at: '2026-01-01T00:00:00Z', input: { prompt: 'a cat' }, output: ['https://example.com/y.png'] },
    { id: 'def12345', model: 'owner/flux-dev', status: 'succeeded', created_at: '2026-01-02T00:00:00Z', input: { prompt: 'a dog' }, output: ['https://example.com/z.png'] },
    { id: 'ghi12345', model: 'owner/flux-dev', status: 'failed', created_at: '2026-01-03T00:00:00Z', input: {} },
    { id: 'jkl12345', model: 'owner/flux-dev', status: 'processing', created_at: '2026-01-04T00:00:00Z', input: {} },
  ];

  const meta = d.buildMetadata();
  const stats = meta.model_stats['flux-dev'];

  assert.equal(stats.total, 4);
  assert.equal(stats.succeeded, 2);
  assert.equal(stats.failed, 1);
  assert.equal(stats.canceled, 0);
  assert.equal(stats.processing, 1);
  // No NaN anywhere
  for (const [key, value] of Object.entries(stats)) {
    assert.ok(Number.isFinite(value), `stat "${key}" should be a finite number, got ${value}`);
  }
});

test('getDateFilterParams uses documented created_after/created_before params', () => {
  const d = new ReplicateDownloader('test-token', {
    since: '2026-01-15T00:00:00Z',
    until: '2026-02-01T00:00:00Z'
  });

  const params = new URLSearchParams(d.getDateFilterParams());

  // 1s buffer is subtracted from since
  assert.equal(params.get('created_after'), '2026-01-14T23:59:59.000Z');
  assert.equal(params.get('created_before'), '2026-02-01T00:00:00.000Z');
  assert.equal(params.get('created_at.gte'), null, 'legacy undocumented param should be gone');
  assert.equal(params.get('created_at.lte'), null, 'legacy undocumented param should be gone');
});

test('extractOutputUrls collects URLs from all common output shapes', () => {
  const d = new ReplicateDownloader('test-token');
  const cases = [
    // [output, expected urls]
    ['https://example.com/a.png', ['https://example.com/a.png']],
    [['https://example.com/a.png', 'https://example.com/b.png'], ['https://example.com/a.png', 'https://example.com/b.png']],
    [{ image: 'https://example.com/a.png' }, ['https://example.com/a.png']],
    // The shape 2.0.x silently skipped: arrays nested inside objects
    [{ images: ['https://example.com/a.png', 'https://example.com/b.png'] }, ['https://example.com/a.png', 'https://example.com/b.png']],
    // Deeper nesting
    [{ result: { files: ['https://example.com/a.png'] } }, ['https://example.com/a.png']],
    // Non-URL strings and other values are ignored
    [{ text: 'just some text', count: 3, url: 'https://example.com/a.png' }, ['https://example.com/a.png']],
    ['plain text output', []],
    [null, []],
  ];

  for (const [output, expected] of cases) {
    assert.deepEqual(
      d.extractOutputUrls({ output }),
      expected,
      `output shape ${JSON.stringify(output)} should yield ${JSON.stringify(expected)}`
    );
  }
});

test('extensionFromUrl extracts sane extensions and rejects garbage', () => {
  const d = new ReplicateDownloader('test-token');
  assert.equal(d.extensionFromUrl('https://replicate.delivery/pbxt/abc/out.png'), 'png');
  assert.equal(d.extensionFromUrl('https://replicate.delivery/pbxt/abc/out.png?expires=123'), 'png');
  assert.equal(d.extensionFromUrl('https://replicate.delivery/pbxt/abc/out.WEBP'), 'webp');
  // No extension: must NOT return hostname/path garbage like "delivery/pbxt/abc123"
  assert.equal(d.extensionFromUrl('https://replicate.delivery/pbxt/abc123'), null);
  // Dot in path but absurd "extension"
  assert.equal(d.extensionFromUrl('https://example.com/v1.2/file_without_ext'), null);
});

test('source option adds the documented source query param', () => {
  const web = new ReplicateDownloader('test-token', { source: 'web' });
  assert.equal(new URLSearchParams(web.getDateFilterParams()).get('source'), 'web');

  const api = new ReplicateDownloader('test-token', { source: 'api' });
  assert.equal(new URLSearchParams(api.getDateFilterParams()).get('source'), 'api');

  const none = new ReplicateDownloader('test-token');
  assert.equal(new URLSearchParams(none.getDateFilterParams()).get('source'), null);
});

test('makeRequest authenticates with the documented Bearer scheme', async () => {
  let receivedAuth = null;
  const { server, url } = await startServer((req, res) => {
    receivedAuth = req.headers.authorization;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: [], next: null }));
  });

  try {
    const d = new ReplicateDownloader('r8_test_token');
    const response = await d.makeRequest(`${url}/v1/predictions`);
    assert.equal(receivedAuth, 'Bearer r8_test_token');
    assert.deepEqual(response.results, []);
  } finally {
    server.close();
  }
});

test('makeRequest throws on HTTP errors instead of returning the error body', async () => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Invalid token.' }));
  });

  try {
    const d = new ReplicateDownloader('bad-token');
    await assert.rejects(
      () => d.makeRequest(`${url}/v1/predictions`),
      err => {
        assert.match(err.message, /401/);
        assert.match(err.message, /Invalid token/);
        return true;
      }
    );
  } finally {
    server.close();
  }
});

test('downloadFile rejects on HTTP errors and leaves no file behind', async () => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: 'gone' }));
  });

  try {
    await runInTempDir(async (tmpDir, fs) => {
      const d = new ReplicateDownloader('test-token');
      await assert.rejects(() => d.downloadFile(`${url}/missing.png`, '.', 'out'), /404/);
      assert.deepEqual(fs.readdirSync('.'), [], 'no partial/error file should remain');
    });
  } finally {
    server.close();
  }
});

test('downloadFile follows redirects and reports actual bytes written', async () => {
  const body = 'real file content';
  const { server, url } = await startServer((req, res) => {
    if (req.url === '/start.png') {
      res.writeHead(302, { Location: `${url}/final.png` });
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'image/png' }); // no content-length: chunked
      res.end(body);
    }
  });

  try {
    await runInTempDir(async (tmpDir, fs) => {
      const d = new ReplicateDownloader('test-token');
      const result = await d.downloadFile(`${url}/start.png`, '.', 'out');
      assert.equal(fs.readFileSync(result.filepath, 'utf8'), body);
      assert.equal(result.size, Buffer.byteLength(body), 'size should be bytes written, not content-length header');
    });
  } finally {
    server.close();
  }
});

test('downloadFile falls back to Content-Type for extensionless URLs', async () => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end('jpeg bytes');
  });

  try {
    await runInTempDir(async (tmpDir, fs) => {
      const d = new ReplicateDownloader('test-token');
      const result = await d.downloadFile(`${url}/pbxt/abc123noext`, '.', 'out');
      assert.ok(result.filepath.endsWith('out.jpg'), `expected out.jpg, got ${result.filepath}`);
      assert.ok(fs.existsSync(result.filepath));
    });
  } finally {
    server.close();
  }
});

function predictionFixture(id) {
  return {
    id: `${id}00000000`,
    model: 'owner/test-model',
    status: 'succeeded',
    created_at: '2026-01-01T00:00:00Z',
    input: { prompt: 'test prompt' },
    output: 'plain text output, nothing to download'
  };
}

async function runInTempDir(fn) {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpd-test-'));
  const oldCwd = process.cwd();
  process.chdir(tmpDir);
  try {
    return await fn(tmpDir, fs);
  } finally {
    process.chdir(oldCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('run() does not save last-run state when the fetch was incomplete', async () => {
  const { server, url } = await startServer((req, res) => {
    if (req.url.includes('page2')) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'server exploded' }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [predictionFixture('aaa')], next: `${url}/v1/predictions?page2` }));
    }
  });

  try {
    await runInTempDir(async (tmpDir, fs) => {
      const d = new ReplicateDownloader('r8_test_token');
      d.baseUrl = `${url}/v1`;
      await d.run();
      assert.equal(d.fetchComplete, false);
      assert.equal(fs.existsSync('.replicate-downloader-state.json'), false,
        'state must not be saved after an incomplete fetch');
    });
  } finally {
    server.close();
  }
});

test('run() sets a failure exit code when the fetch fails entirely', async () => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ detail: 'You did not pass a valid authentication token' }));
  });

  try {
    await runInTempDir(async () => {
      const d = new ReplicateDownloader('bad-token');
      d.baseUrl = `${url}/v1`;
      const oldExitCode = process.exitCode;
      await d.run();
      assert.equal(process.exitCode, 1, 'a run that fetched nothing due to an error should fail');
      process.exitCode = oldExitCode;
    });
  } finally {
    server.close();
  }
});

test('downloads run concurrently with a bounded pool', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const preds = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map(id => predictionFixture(id));

  const { server, url } = await startServer((req, res) => {
    if (req.url.startsWith('/v1/predictions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: preds, next: null }));
    } else {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('png bytes');
      }, 80);
    }
  });
  preds.forEach((p, i) => { p.output = `${url}/file/${i}.png`; });

  try {
    await runInTempDir(async (tmpDir, fs) => {
      const d = new ReplicateDownloader('r8_test_token');
      d.baseUrl = `${url}/v1`;
      await d.run();

      assert.ok(maxInFlight > 1, `downloads should overlap, max in-flight was ${maxInFlight}`);
      assert.ok(maxInFlight <= 4, `pool should be bounded at 4, max in-flight was ${maxInFlight}`);

      const outputDirs = fs.readdirSync('.').filter(f => f.startsWith('replicate_outputs_'));
      const files = fs.readdirSync(`${outputDirs[0]}/by-model/test-model`);
      assert.equal(files.filter(f => f.endsWith('.png')).length, 6, 'all 6 outputs should download');
    });
  } finally {
    server.close();
  }
});

test('run() saves the fetch start time as the last-run watermark on a complete fetch', async () => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: [predictionFixture('bbb')], next: null }));
  });

  try {
    await runInTempDir(async (tmpDir, fs) => {
      const before = new Date().toISOString();
      const d = new ReplicateDownloader('r8_test_token');
      d.baseUrl = `${url}/v1`;
      await d.run();
      assert.equal(d.fetchComplete, true);
      const state = JSON.parse(fs.readFileSync('.replicate-downloader-state.json', 'utf8'));
      assert.equal(state.lastSuccessfulRun, d.fetchStartTime,
        'watermark must be the fetch start time, not end-of-run');
      assert.ok(state.lastSuccessfulRun >= before, 'watermark should be set during this run');
    });
  } finally {
    server.close();
  }
});
