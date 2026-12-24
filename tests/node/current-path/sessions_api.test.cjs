const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ANTHROPIC_BETA,
  buildAuthHeaders,
  buildCurlConfig,
  buildCurlRequestArgs,
  CURL_CONNECT_TIMEOUT_SECONDS,
  CURL_MAX_TIME_SECONDS,
  createSessionsApi,
  readAuthTokenFromFileDescriptor,
} = require('../../../stubs/cowork/sessions_api.js');

test('ensureSession reuses fully persisted remote identity without issuing a request', () => {
  let requestCount = 0;
  const sessionsApi = createSessionsApi({
    authToken: 'oauth-token',
    requestSync: () => {
      requestCount += 1;
      return { statusCode: 500, body: '{}' };
    },
  });

  const result = sessionsApi.ensureSession({
    localSessionId: 'local_demo_session',
    remoteSessionAccessToken: 'bridge-token',
    remoteSessionId: 'remote-existing',
  });

  assert.equal(result.success, true);
  assert.equal(result.remoteSessionId, 'remote-existing');
  assert.equal(result.sessionAccessToken, 'bridge-token');
  assert.equal(result.source, 'metadata');
  assert.equal(requestCount, 0);
});

test('ensureSession looks up a partial remote mapping before falling back to create', () => {
  const seenRequests = [];
  const sessionsApi = createSessionsApi({
    authToken: 'oauth-token',
    organizationUuid: 'org-uuid',
    requestSync: (request) => {
      seenRequests.push(request);
      if (request.method === 'GET') {
        return {
          statusCode: 404,
          body: JSON.stringify({ error: 'not found' }),
        };
      }
      if (request.method === 'POST') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            id: 'remote-created',
            session_access_token: 'bridge-token',
          }),
        };
      }
      throw new Error('Unexpected request: ' + request.method + ' ' + request.url);
    },
  });

  const result = sessionsApi.ensureSession({
    cwd: '/home/zack/dev/claude-cowork-linux',
    localSessionId: 'local_demo_session',
    model: 'claude-opus-4-6',
    remoteSessionId: 'remote-stale',
    userSelectedFolders: ['/home/zack/dev/claude-cowork-linux'],
  });

  assert.equal(result.success, true);
  assert.equal(result.remoteSessionId, 'remote-created');
  assert.equal(result.sessionAccessToken, 'bridge-token');
  assert.equal(result.source, 'created');
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0].method, 'GET');
  assert.match(seenRequests[0].url, /^https:\/\/api\.anthropic\.com\/v1\/sessions\/remote-stale$/);
  assert.equal(seenRequests[0].headers.Authorization, 'Bearer oauth-token');
  assert.equal(seenRequests[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(seenRequests[0].headers['anthropic-beta'], 'oauth-2025-04-20,ccr-byoc-2025-07-29');
  assert.equal(seenRequests[0].headers['x-organization-uuid'], 'org-uuid');
  assert.equal(seenRequests[1].method, 'POST');
  assert.equal(seenRequests[1].headers.Authorization, 'Bearer oauth-token');
  assert.equal(seenRequests[1].headers['x-organization-uuid'], 'org-uuid');
  assert.deepEqual(JSON.parse(seenRequests[1].body), {
    title: 'claude-cowork-linux',
    events: [],
    permission_mode: 'default',
    session_context: {
      model: 'claude-opus-4-6',
      outcomes: [],
      sources: [],
    },
    source: 'remote-control',
    workspace_roots: ['/home/zack/dev/claude-cowork-linux'],
  });
});

test('ensureSession reads desktop auth from the inherited file descriptor and falls back to that token', () => {
  const seenRequests = [];
  const readPaths = [];
  const sessionsApi = createSessionsApi({
    authFileDescriptor: '9',
    organizationUuid: 'org-uuid',
    readTextFileSync: (targetPath, encoding) => {
      readPaths.push({ targetPath, encoding });
      return 'fd-token\n';
    },
    requestSync: (request) => {
      seenRequests.push(request);
      return {
        statusCode: 200,
        body: JSON.stringify({
          id: 'remote-created',
        }),
      };
    },
  });

  const result = sessionsApi.ensureSession({
    cwd: '/home/zack/dev/claude-cowork-linux',
    localSessionId: 'local_demo_session',
    model: 'claude-opus-4-6',
    organizationUuid: 'org-uuid',
  });

  assert.equal(result.success, true);
  assert.equal(result.remoteSessionId, 'remote-created');
  assert.equal(result.sessionAccessToken, 'fd-token');
  assert.equal(readPaths.length >= 1, true);
  assert.equal(readPaths[0].targetPath, '/proc/self/fd/9');
  assert.equal(seenRequests[0].headers.Authorization, 'Bearer fd-token');
});

test('ensureSession falls back to the default Sessions API base URL when the caller passes null', () => {
  const seenRequests = [];
  const sessionsApi = createSessionsApi({
    authToken: 'oauth-token',
    baseUrl: null,
    requestSync: (request) => {
      seenRequests.push(request);
      return {
        statusCode: 200,
        body: JSON.stringify({
          id: 'remote-created',
          session_access_token: 'bridge-token',
        }),
      };
    },
  });

  const result = sessionsApi.ensureSession({
    cwd: '/home/zack/dev/claude-cowork-linux',
    localSessionId: 'local_demo_session',
  });

  assert.equal(result.success, true);
  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].url, 'https://api.anthropic.com/v1/sessions');
});

test('buildCurlRequestArgs applies bounded network timeouts', () => {
  const args = buildCurlRequestArgs({
    method: 'POST',
    url: 'https://api.anthropic.com/v1/sessions',
    headers: {
      Authorization: 'Bearer oauth-token',
    },
    body: JSON.stringify({ title: 'demo' }),
  });

  assert.equal(CURL_CONNECT_TIMEOUT_SECONDS, 2);
  assert.equal(CURL_MAX_TIME_SECONDS, 5);
  assert.deepEqual(args.slice(0, 7), [
    '-sS',
    '--connect-timeout',
    '2',
    '--max-time',
    '5',
    '-X',
    'POST',
  ]);
});

test('updateAuthToken', () => {
  const api = createSessionsApi({ baseUrl: 'https://api.example.com' });
  assert.ok(!api.isConfigured());
  api.updateAuthToken('test-token-value');
  assert.ok(api.isConfigured());
});

test('updateAuthToken ignores empty strings', () => {
  const api = createSessionsApi({ baseUrl: 'https://api.example.com' });
  api.updateAuthToken('');
  assert.ok(!api.isConfigured());
});

test('updateAuthToken ignores non-string values', () => {
  const api = createSessionsApi({ baseUrl: 'https://api.example.com' });
  api.updateAuthToken(42);
  assert.ok(!api.isConfigured());
});

test('postEvents sends correct request shape', () => {
  let capturedRequest = null;
  const api = createSessionsApi({
    authToken: 'test-token',
    baseUrl: 'https://api.example.com',
    requestSync: (req) => {
      capturedRequest = req;
      return { body: '{"ok":true}', statusCode: 200 };
    },
  });
  api.postEvents('session-123', [{ type: 'assistant', content: 'hello' }]);
  assert.ok(capturedRequest);
  assert.strictEqual(capturedRequest.method, 'POST');
  assert.ok(capturedRequest.url.includes('/v1/sessions/session-123/events'));
  const body = JSON.parse(capturedRequest.body);
  assert.ok(Array.isArray(body.events));
  assert.strictEqual(body.events.length, 1);
});

test('postEvents rejects missing remoteSessionId', () => {
  const api = createSessionsApi({ authToken: 'test-token' });
  const result = api.postEvents('', []);
  assert.strictEqual(result.success, false);
});

test('buildAuthHeaders CRLF guard rejects tokens with CRLF', () => {
  const headers = buildAuthHeaders('token-with\r\ninjection', null);
  assert.deepStrictEqual(headers, {});
});

test('buildAuthHeaders CRLF guard rejects tokens with null bytes', () => {
  const headers = buildAuthHeaders('token-with\0null', null);
  assert.deepStrictEqual(headers, {});
});

test('invalid auth tokens fail fast before any sessions API request is attempted', () => {
  let requestCount = 0;
  const api = createSessionsApi({
    authToken: 'token-with\r\ninjection',
    baseUrl: 'https://api.example.com',
    requestSync: () => {
      requestCount += 1;
      return { body: '{"ok":true}', statusCode: 200 };
    },
  });

  assert.equal(api.isConfigured(), false);
  const result = api.postEvents('session-123', [{ type: 'assistant', content: 'hello' }]);
  assert.equal(result.success, false);
  assert.equal(result.error, 'Sessions API auth token is invalid');
  assert.equal(result.skipped, true);
  assert.equal(requestCount, 0);
});

test('readAuthTokenFromFileDescriptor rejects fd > 9', () => {
  assert.strictEqual(readAuthTokenFromFileDescriptor(10), null);
  assert.strictEqual(readAuthTokenFromFileDescriptor(9999), null);
});

test('readAuthTokenFromFileDescriptor rejects fd < 3', () => {
  assert.strictEqual(readAuthTokenFromFileDescriptor(0), null);
  assert.strictEqual(readAuthTokenFromFileDescriptor(2), null);
});

test('combined beta header contains both beta flags', () => {
  assert.ok(ANTHROPIC_BETA.includes('oauth-2025-04-20'));
  assert.ok(ANTHROPIC_BETA.includes('ccr-byoc-2025-07-29'));
});

// The auth token and the request body used to be curl arguments, and every
// local user can read another process's argv through /proc/<pid>/cmdline.
// They now travel to curl over stdin as a config file.
test('buildCurlRequestArgs keeps the token and body out of argv', () => {
  const request = {
    method: 'POST',
    url: 'https://api.anthropic.com/v1/sessions',
    headers: buildAuthHeaders('sk-ant-oat01-secret-token', 'org-uuid'),
    body: JSON.stringify({ title: 'private session title' }),
  };
  const argv = buildCurlRequestArgs(request).join('\n');

  assert.ok(!argv.includes('secret-token'), 'the token must not be an argument');
  assert.ok(!argv.includes('private session title'), 'the body must not be an argument');
  assert.ok(!argv.includes('-H'), 'no header may be passed as an argument');
  assert.match(argv, /--config\n-/, 'curl must read the rest from stdin');

  const config = buildCurlConfig(request);
  assert.ok(config.includes('header = "Authorization: Bearer sk-ant-oat01-secret-token"'));
  assert.ok(config.includes('data-raw = "{\\"title\\":\\"private session title\\"}"'));
});

test('buildCurlConfig escapes what curl config quoting needs', () => {
  const config = buildCurlConfig({
    method: 'POST',
    url: 'https://example.invalid/',
    headers: {},
    body: 'a"b\\c\td\ne\rf',
  });
  // One logical line per option: raw newlines would start a new option.
  const dataLine = config.split('\n').find((line) => line.startsWith('data-raw = '));
  assert.equal(dataLine, 'data-raw = "a\\"b\\\\c\\td\\ne\\rf"');
});

// End to end against a real curl: the config must reach the server intact.
// execFileSync blocks this process's event loop, so the echo server runs in
// a child process.
test('defaultRequestSync delivers headers and body through curl stdin', async (t) => {
  const { spawn, execFileSync } = require('child_process');
  try {
    execFileSync('curl', ['--version'], { stdio: 'ignore' });
  } catch (_) {
    t.skip('curl is not installed');
    return;
  }

  const serverSource = `
    const http = require('http');
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ method: req.method, headers: req.headers, body }));
      });
    });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `;
  const server = spawn(process.execPath, ['-e', serverSource], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => server.kill());
  const port = await new Promise((resolve, reject) => {
    server.stdout.once('data', (chunk) => resolve(Number(String(chunk).trim())));
    server.once('error', reject);
  });

  const api = createSessionsApi({
    baseUrl: `http://127.0.0.1:${port}`,
    authToken: 'sk-ant-oat01-secret-token',
    organizationUuid: 'org-uuid',
  });
  const payload = { title: 'Quote " backslash \\ umlaut ä', nested: { tab: 'a\tb' } };
  const result = api.requestJson('POST', '/v1/sessions', payload);

  assert.equal(result.success, true, result.error);
  const echoed = result.response;
  assert.equal(echoed.method, 'POST');
  assert.equal(echoed.headers.authorization, 'Bearer sk-ant-oat01-secret-token');
  assert.equal(echoed.headers['x-organization-uuid'], 'org-uuid');
  assert.equal(echoed.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(echoed.body), payload);
});

test('a failed curl reports only its exit status', () => {
  const api = createSessionsApi({
    // Port 9 (discard) on loopback is closed on any sane test host.
    baseUrl: 'http://127.0.0.1:9',
    authToken: 'sk-ant-oat01-secret-token',
  });
  const result = api.requestJson('POST', '/v1/sessions', { title: 'private session title' });

  assert.equal(result.success, false);
  assert.match(result.error, /^POST \/v1\/sessions: curl request failed \(exit \d+\)$/);
  assert.ok(!result.error.includes('secret-token'));
});

// execFileSync copies a child's stderr to ours unless told not to, and drops
// the reason when curl never ran.
test('a failed curl prints nothing and a missing one is named', () => {
  const script = `
    const { createSessionsApi } = require(${JSON.stringify(require.resolve('../../../stubs/cowork/sessions_api.js'))});
    const api = createSessionsApi({ baseUrl: 'http://127.0.0.1:9', authToken: 'sk-ant-oat01-secret-token' });
    const refused = api.requestJson('GET', '/x').error;
    process.env.PATH = '/nonexistent';
    console.log(JSON.stringify([refused, api.requestJson('GET', '/x').error]));
  `;
  const child = require('child_process').spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  const [refused, missing] = JSON.parse(child.stdout);
  assert.match(refused, /\(exit \d+\)$/);
  assert.match(missing, /\(ENOENT\)$/);
  assert.equal(child.stderr, '');
});
