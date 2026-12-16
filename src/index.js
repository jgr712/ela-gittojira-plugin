#!/usr/bin/env node
import { appendFile, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { findFiles, findScreenshots } from './files.js';
import { buildReport } from './reports.js';
import { authenticate, createTestExecution } from './xray.js';

const env = process.env;
const inActions = env.GITHUB_ACTIONS === 'true';

const OPTIONS = [
  'project-key', 'results', 'format', 'summary', 'description', 'test-plan-key',
  'test-environments', 'issue-type', 'extra-fields', 'jira-url', 'xray-url',
  'screenshots',
];

// Inputs come from the action (INPUT_*) or, when run as a CLI, from --flags.
// Credentials are never flags, because those are visible in process lists.
function readInputs() {
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries(OPTIONS.map((name) => [name, { type: 'string' }])),
      results: { type: 'string', multiple: true },
    },
  });
  const get = (name, fallback = '') =>
    ([values[name]].flat().filter(Boolean).join('\n') || env[`INPUT_${name.toUpperCase()}`] || '').trim() || fallback;
  const required = (name, value, hint = '') => {
    if (!value) throw new Error(`"${name}" is missing.${hint}`);
    return value;
  };
  const secretHint = inActions
    ? ' Check the repository secret. Secrets are not available to pull requests from forks.'
    : ' Set XRAY_CLIENT_ID and XRAY_CLIENT_SECRET.';
  return {
    clientId: required('client-id', get('client-id', env.XRAY_CLIENT_ID), secretHint),
    clientSecret: required('client-secret', get('client-secret', env.XRAY_CLIENT_SECRET), secretHint),
    projectKey: required('project-key', get('project-key')),
    results: required('results', get('results')),
    format: get('format', 'junit').toLowerCase(),
    screenshots: get('screenshots', 'cypress/screenshots'),
    summary: get('summary'),
    description: get('description'),
    testPlanKey: get('test-plan-key'),
    environments: get('test-environments').split(',').map((e) => e.trim()).filter(Boolean),
    issueType: get('issue-type', 'Test Execution'),
    extraFields: get('extra-fields'),
    jiraUrl: get('jira-url').replace(/\/+$/, ''),
    xrayUrl: get('xray-url', 'https://xray.cloud.getxray.app').replace(/\/+$/, ''),
  };
}

function buildInfo(input) {
  let extra = {};
  if (input.extraFields) {
    try {
      extra = JSON.parse(input.extraFields);
    } catch (e) {
      throw new Error(`"extra-fields" is not valid JSON: ${e.message}`);
    }
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new Error('"extra-fields" must be a JSON object.');
  }
  const branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME;
  const summary = input.summary || (env.GITHUB_RUN_NUMBER
    ? `${env.GITHUB_WORKFLOW} #${env.GITHUB_RUN_NUMBER} (${branch})`
    : `Test run ${new Date().toISOString()}`);
  const description = input.description || (env.GITHUB_RUN_ID
    ? [
        `Repository: ${env.GITHUB_REPOSITORY}`,
        `Branch: ${branch}`,
        `Commit: ${env.GITHUB_SHA}`,
        `Triggered by: ${env.GITHUB_ACTOR} (${env.GITHUB_EVENT_NAME})`,
        `Run: ${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT ?? 1}`,
      ].join('\n')
    : undefined);
  const xrayFields = {
    ...(input.testPlanKey && { testPlanKey: input.testPlanKey }),
    ...(input.environments.length && { environments: input.environments }),
  };
  return {
    fields: {
      description,
      ...extra,
      project: { key: input.projectKey },
      summary: summary.replace(/\s+/g, ' ').slice(0, 255), // Jira's limit
      issuetype: { name: input.issueType },
    },
    ...(Object.keys(xrayFields).length && { xrayFields }),
  };
}

async function main() {
  const input = readInputs();
  const info = buildInfo(input);
  const names = await findFiles(input.results);
  const files = await Promise.all(names.map(async (name) => ({ name, data: await readFile(name) })));
  const screenshots = input.screenshots === 'false' ? undefined : await findScreenshots(input.screenshots);
  const report = buildReport(input.format, files, screenshots);
  console.log(`Uploading ${names.length} ${input.format} report(s):\n${names.map((n) => `  ${n}`).join('\n')}`);
  if (report.attached) console.log(`Attaching ${report.attached} screenshot(s) of failed tests.`);
  if (report.skipped) {
    const message = `${report.skipped} screenshot(s) were not uploaded because the total exceeds 50 MB.`;
    console.log(inActions ? `::warning title=Xray upload::${message}` : `Warning: ${message}`);
  }

  const token = await authenticate(input);
  if (inActions) console.log(`::add-mask::${token}`);
  const { key } = await createTestExecution({ ...input, token, report, info });

  const url = input.jiraUrl && `${input.jiraUrl}/browse/${key}`;
  console.log(`Created Test Execution ${key}${url && `: ${url}`}`);
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `test-execution-key=${key}\ntest-execution-url=${url}\n`);
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, `**Xray Test Execution:** ${url ? `[${key}](${url})` : key}\n`);
  }
}

main().catch((e) => {
  const escaped = e.message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.error(inActions ? `::error title=Xray upload::${escaped}` : `Error: ${e.message}`);
  process.exitCode = 1;
});
