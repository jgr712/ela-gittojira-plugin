import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Runs the real entry point against a fake Xray server.
const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));
let server, xrayUrl, dir, imports, authCalls, authStatuses, importStatuses;

before(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.url === '/api/v2/authenticate') {
      authCalls.push(JSON.parse(body));
      res.statusCode = authStatuses.shift() ?? 200;
      return res.end(res.statusCode === 200 ? '"tok123"' : 'auth problem');
    }
    const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
    imports.push({
      url: req.url,
      auth: req.headers.authorization,
      parts: [...form.keys()],
      info: JSON.parse(await form.get('info').text()),
      results: await form.get('results').text(),
    });
    res.statusCode = importStatuses.shift() ?? 200;
    res.end(res.statusCode === 200 ? JSON.stringify({ id: '1', key: `SDW-${900 + imports.length}`, self: 'x' }) : '{"error":"bad import"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  xrayUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(async () => {
  imports = []; authCalls = []; authStatuses = []; importStatuses = [];
  dir = await mkdtemp(path.join(tmpdir(), 'xray-'));
});

async function put(name, content) {
  const file = path.join(dir, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function exec(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd: dir, env: { PATH: process.env.PATH, ...env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

afterEach(() => rm(dir, { recursive: true, force: true }));

const runAction = (inputs = {}) => {
  const all = {
    'client-id': 'id', 'client-secret': 'shh', 'project-key': 'SDW', results: 'r/**/*.xml',
    'xray-url': xrayUrl, 'jira-url': 'https://jira.example/', ...inputs,
  };
  return exec([], {
    GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'E2E', GITHUB_RUN_NUMBER: '7', GITHUB_RUN_ID: '42',
    GITHUB_REF_NAME: 'main', GITHUB_REPOSITORY: 'o/r', GITHUB_SERVER_URL: 'https://github.com', GITHUB_SHA: 'abc',
    GITHUB_OUTPUT: path.join(dir, 'output'), GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
    ...Object.fromEntries(Object.entries(all).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
  });
};
const suite = (name) => `<?xml version="1.0"?><testsuites tests="1"><testsuite name="s"><testcase classname="c" name="${name}"/></testsuite></testsuites>`;

test('merges all JUnit files of a run into one new execution', async () => {
  await put('r/a.xml', suite('first'));
  await put('r/sub/b.xml', suite('second'));
  const { code, out } = await runAction({ 'test-plan-key': 'SDW-5', 'test-environments': 'chrome, staging', 'extra-fields': '{"labels":["ci"]}' });
  assert.equal(code, 0, out);
  assert.deepEqual(authCalls, [{ client_id: 'id', client_secret: 'shh' }]);
  assert.equal(imports.length, 1);
  const [r] = imports;
  assert.equal(r.url, '/api/v2/import/execution/junit/multipart');
  assert.equal(r.auth, 'Bearer tok123');
  assert.deepEqual(r.parts, ['info', 'results']);
  assert.match(r.results, /first[\s\S]*second/);
  assert.equal(r.results.match(/<testsuites/g).length, 1);
  assert.equal(r.results.match(/<\/testsuites/g).length, 1);
  assert.equal(r.info.fields.summary, 'E2E #7 (main)');
  assert.deepEqual(r.info.fields.project, { key: 'SDW' });
  assert.deepEqual(r.info.fields.issuetype, { name: 'Test Execution' });
  assert.deepEqual(r.info.fields.labels, ['ci']);
  assert.match(r.info.fields.description, /actions\/runs\/42/);
  assert.deepEqual(r.info.xrayFields, { testPlanKey: 'SDW-5', environments: ['chrome', 'staging'] });
  assert.equal(await readFile(path.join(dir, 'output'), 'utf8'), 'test-execution-key=SDW-901\ntest-execution-url=https://jira.example/browse/SDW-901\n');
});

test('every run creates another execution', async () => {
  await put('r/a.xml', suite('x'));
  assert.match((await runAction()).out, /SDW-901/);
  assert.match((await runAction()).out, /SDW-902/);
});

test('maps @KEY in test names, leaving other keys, CDATA and explicit properties alone', async () => {
  const log = '<![CDATA[<testcase name="@SDW-9"/></testcase></testsuites>]]>';
  await put('r/a.xml', `<testsuite>
    <testcase name="a &gt; b > c @SDW-169" classname="k"><failure>${log}</failure></testcase>
    <testcase name="Test SDW-158 AK3"/>
    <testcase name="mail me@SDW-1"/>
    <testcase name="@SDW-3 own"><properties><property name="test_key" value="SDW-4"/></properties></testcase>
    <testcase name="@TEST_SDW-6"><properties><property name="z" value="1"/></properties></testcase>
  </testsuite>`);
  assert.equal((await runAction()).code, 0);
  const xml = imports[0].results;
  assert.deepEqual([...xml.matchAll(/name="test_key" value="([^"]+)"/g)].map((m) => m[1]), ['SDW-169', 'SDW-4', 'SDW-6']);
  assert.ok(xml.includes(`<properties><property name="test_key" value="SDW-169"/></properties><failure>${log}</failure></testcase>`));
});

test('converts non-UTF-8 reports', async () => {
  await put('r/a.xml', Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><testsuite><testcase name="Prüfung"/></testsuite>', 'latin1'));
  assert.equal((await runAction()).code, 0);
  assert.match(imports[0].results, /encoding="UTF-8"[\s\S]*Prüfung/);
});

test('merges Cucumber reports', async () => {
  await put('r/a.json', '[{"id":"a"}]');
  await put('r/b.json', '[{"id":"b"}]');
  assert.equal((await runAction({ format: 'cucumber', results: 'r/a.json\nr/b.json' })).code, 0);
  assert.equal(imports[0].url, '/api/v2/import/execution/cucumber/multipart');
  assert.deepEqual(JSON.parse(imports[0].results), [{ id: 'a' }, { id: 'b' }]);
});

test('never writes into an existing execution named in Xray JSON', async () => {
  await put('r/a.json', '{"testExecutionKey":"SDW-1","tests":[{"testKey":"SDW-2","status":"PASSED"}]}');
  assert.equal((await runAction({ format: 'xray', results: 'r/*.json' })).code, 0);
  assert.equal(imports[0].url, '/api/v2/import/execution/multipart');
  assert.deepEqual(JSON.parse(imports[0].results), { tests: [{ testKey: 'SDW-2', status: 'PASSED' }] });
});

test('retries authentication and rate limits, but not a failed import', async () => {
  await put('r/a.xml', suite('x'));
  authStatuses = [503];
  importStatuses = [429];
  assert.equal((await runAction()).code, 0);
  assert.equal(authCalls.length, 2);
  assert.equal(imports.length, 2);
  importStatuses = [500];
  const { code, out } = await runAction();
  assert.equal(code, 1);
  assert.equal(imports.length, 3);
  assert.match(out, /::error.*may have been created/);
});

test('fails clearly on bad input without calling Xray', async () => {
  assert.match((await runAction()).out, /No report file matches/);
  await put('r/a.xml', '<testsuites/>');
  assert.match((await runAction()).out, /no test results/);
  assert.match((await runAction({ 'client-secret': '' })).out, /"client-secret" is missing.*forks/);
  assert.match((await runAction({ format: 'tap' })).out, /Unknown format/);
  assert.equal(authCalls.length, 0);
});

test('reports Xray errors', async () => {
  await put('r/a.xml', suite('x'));
  importStatuses = [400];
  const { code, out } = await runAction();
  assert.equal(code, 1);
  assert.match(out, /HTTP 400: \{"error":"bad import"\}/);
});

test('works as a CLI', async () => {
  await put('r/a.xml', suite('x'));
  const { code, out } = await exec(
    ['--project-key', 'SDW', '--results', 'r/a.xml', '--summary', 'Local', '--xray-url', xrayUrl],
    { XRAY_CLIENT_ID: 'id', XRAY_CLIENT_SECRET: 's' },
  );
  assert.equal(code, 0, out);
  assert.equal(imports[0].info.fields.summary, 'Local');
});

// File names and XML as written by Cypress 16.6.
const failing = (name) => `<testcase name="${name}" classname="x"><failure message="m"><![CDATA[boom]]></failure></testcase>`;
const cypressReport = (spec, ...cases) =>
  `<testsuites><testsuite name="Root Suite" file="${spec}" tests="0"></testsuite><testsuite name="s">${cases.join('')}</testsuite></testsuites>`;
const evidence = (xml) => Object.fromEntries(
  [...xml.matchAll(/<testcase name="([^"]*)"[\s\S]*?<\/testcase>/g)].map(([tc, name]) => [
    name, [...tc.matchAll(/<item name="([^"]*)">([^<]*)<\/item>/g)].map((m) => Buffer.from(m[2], 'base64').toString()),
  ]));

test('attaches Cypress screenshots to the failed test they belong to', async () => {
  const long = 'x'.repeat(260);
  await put('r/a.xml', cypressReport('cypress/e2e/a.cy.js',
    '<testcase name="site flaky"></testcase>',
    failing('site same title'),
    failing('site Prüfung: &quot;a/b&quot; &lt;c&gt; &amp; d? @SDW-2'),
    failing('site manual'),
    failing(`site nested ${long}`),
    failing('hooked &quot;before each&quot; hook: bad for &quot;never runs @SDW-3&quot;')));
  await put('r/b.xml', cypressReport('cypress/e2e/sub/a.cy.js', failing('site same title')));
  for (const name of [
    'a.cy.js/site -- flaky (failed).png',
    'a.cy.js/site -- same title (failed).png',
    'a.cy.js/site -- same title (failed) (attempt 2).png',
    'a.cy.js/site -- Prüfung ab c & d @SDW-2 (failed).png',
    'a.cy.js/my-own.png',
    `a.cy.js/site -- nested -- ${'x'.repeat(200)}.png`,
    `a.cy.js/site -- nested -- ${'x'.repeat(200)} (1).png`,
    'a.cy.js/hooked -- never runs @SDW-3 (failed).png',
    'a.cy.js/hooked -- never runs @SDW-3 -- before each hook bad (failed) (attempt 2).png',
    'sub/a.cy.js/site -- same title (failed).png',
  ]) await put(`cypress/screenshots/${name}`, name);

  const { code, out } = await runAction();
  assert.equal(code, 0, out);
  assert.match(out, /Attaching 8 screenshot/);
  const [first, second] = imports[0].results.split('file="cypress/e2e/sub/a.cy.js"');
  assert.deepEqual(Object.values(evidence(first)).map((e) => e.length), [0, 2, 1, 0, 2, 2]);
  assert.deepEqual(evidence(second), { 'site same title': ['sub/a.cy.js/site -- same title (failed).png'] });
  assert.match(first, /value="SDW-2"\/><property name="testrun_evidence"><item name="site -- Prüfung ab c &#38; d @SDW-2 \(failed\)\.png">/);
  assert.match(first, /value="SDW-3"/);
});

test('screenshots can be turned off', async () => {
  await put('r/a.xml', cypressReport('cypress/e2e/a.cy.js', failing('s t')));
  await put('cypress/screenshots/a.cy.js/s -- t (failed).png', 'img');
  assert.equal((await runAction({ screenshots: 'false' })).code, 0);
  assert.doesNotMatch(imports[0].results, /evidence/);
});
