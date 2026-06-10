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
