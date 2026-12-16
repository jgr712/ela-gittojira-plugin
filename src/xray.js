/** Minimal Xray Cloud REST v2 client. */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function post(url, init, { timeout, retryIf, retryDelay }) {
  for (let attempt = 1; ; attempt++) {
    let res, text, error;
    try {
      res = await fetch(url, { method: 'POST', ...init, signal: AbortSignal.timeout(timeout) });
      text = await res.text();
      if (res.ok) return text;
    } catch (e) {
      error = e;
    }
    if (attempt < 3 && retryIf(error ? null : res.status)) {
      await sleep(retryDelay * attempt);
      continue;
    }
    if (error) throw new Error(`no response (${error.cause?.message ?? error.message})`);
    throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 2000)}`), { status: res.status });
  }
}

export async function authenticate({ xrayUrl, clientId, clientSecret, retryDelay = 2000 }) {
  let text;
  try {
    text = await post(
      `${xrayUrl}/api/v2/authenticate`,
      {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
      },
      { timeout: 30_000, retryDelay, retryIf: (status) => status === null || status === 429 || status >= 500 },
    );
  } catch (e) {
    throw new Error(`Xray authentication failed: ${e.message}`);
  }
  return text.trim().replace(/^"|"$/g, '');
}

/** Always creates a new Test Execution: no existing execution key is ever sent. */
export async function createTestExecution({ xrayUrl, token, report, info, retryDelay = 2000 }) {
  const form = new FormData();
  const ext = report.type === 'application/json' ? 'json' : 'xml';
  form.append('info', new Blob([JSON.stringify(info)], { type: 'application/json' }), 'info.json');
  form.append('results', new Blob([report.body], { type: report.type }), `results.${ext}`);

  let text;
  try {
    text = await post(
      `${xrayUrl}/api/v2/import/execution${report.path}/multipart`,
      { headers: { Authorization: `Bearer ${token}` }, body: form },
      // Only rate limiting is retried. After a timeout or 5xx the execution may
      // already exist, and a retry would create a duplicate.
      { timeout: 300_000, retryDelay, retryIf: (status) => status === 429 },
    );
  } catch (e) {
    const unsure = !e.status || e.status >= 500;
    throw new Error(`Xray import failed: ${e.message}${unsure ? ' - check Jira before re-running, the Test Execution may have been created.' : ''}`);
  }
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    // handled below
  }
  if (!result?.key) throw new Error(`Unexpected response from Xray: ${text.slice(0, 2000)}`);
  return result;
}
