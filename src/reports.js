/** Turns report files into the single payload that is sent to Xray. */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { screenshotMatcher } from './screenshots.js';

const XML = 'text/xml';
const JSON_TYPE = 'application/json';

// `path` is appended to /api/v2/import/execution. Formats without `merge` accept one file only.
export const FORMATS = {
  junit: { path: '/junit', type: XML, merge: mergeJunit },
  cucumber: { path: '/cucumber', type: JSON_TYPE, merge: mergeJsonArrays },
  behave: { path: '/behave', type: JSON_TYPE, merge: mergeJsonArrays },
  xray: { path: '', type: JSON_TYPE, merge: mergeXray },
  testng: { path: '/testng', type: XML },
  nunit: { path: '/nunit', type: XML },
  xunit: { path: '/xunit', type: XML },
  robot: { path: '/robot', type: XML },
};

// Keeps mass failures from producing an upload that is too large to import.
const MAX_SCREENSHOT_BYTES = 50 * 1024 * 1024;

/**
 * @param files [{ name, data: Buffer }]
 * @param screenshots { dir, files } with paths relative to dir (JUnit only)
 * @returns { path, type, body, attached, skipped } - the last two count screenshots
 */
export function buildReport(format, files, screenshots = { dir: '.', files: [] }) {
  const spec = Object.hasOwn(FORMATS, format) ? FORMATS[format] : null;
  if (!spec) throw new Error(`Unknown format "${format}". Use one of: ${Object.keys(FORMATS).join(', ')}.`);
  if (spec.merge === mergeJunit) return { ...spec, ...mergeJunit(files, screenshots) };
  if (spec.merge) return { ...spec, body: spec.merge(files) };
  if (files.length > 1) {
    throw new Error(`Format "${format}" supports one report file per run, but ${files.length} matched.`);
  }
  return { ...spec, body: files[0].data };
}

function parseJson({ name, data }) {
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch (e) {
    throw new Error(`${name} is not valid JSON: ${e.message}`);
  }
}

function mergeJsonArrays(files) {
  const features = files.flatMap((file) => {
    const json = parseJson(file);
    if (!Array.isArray(json)) throw new Error(`${file.name} is not a JSON report: expected an array of features.`);
    return json;
  });
  if (!features.length) throw new Error('The reports contain no test results.');
  return JSON.stringify(features);
}

function mergeXray(files) {
  // Only `tests` is kept. This drops `testExecutionKey`, which would make Xray
  // write into an existing Test Execution instead of creating a new one.
  const tests = files.flatMap((file) => {
    const json = parseJson(file);
    if (!Array.isArray(json?.tests)) throw new Error(`${file.name} is not an Xray JSON report: "tests" is missing.`);
    return json.tests;
  });
  if (!tests.length) throw new Error('The reports contain no test results.');
  return JSON.stringify({ tests });
}

const ATTRS = `(?:"[^"]*"|'[^']*'|[^>"'])*?`;

function decodeXml(data) {
  const head = data.subarray(0, 200).toString('latin1');
  const encoding = head.match(/<\?xml[^>]*encoding=["']([\w.:-]+)["']/)?.[1] ?? 'utf-8';
  return new TextDecoder(encoding).decode(data);
}

const unescapeXml = (s) => s.replace(/&(?:#x([\da-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (_, hex, dec, name) =>
  name ? { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[name.toLowerCase()] : String.fromCodePoint(hex ? parseInt(hex, 16) : +dec));
const escapeXml = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function attribute(attrs, name) {
  const m = attrs.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return m ? unescapeXml(m[1] ?? m[2]) : '';
}

function mergeJunit(files, screenshots) {
  const reports = files.map((file) => {
    // Hide CDATA and comments, so XML-like text in logs is never mistaken for markup.
    const hidden = [];
    let xml = decodeXml(file.data).replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, (m) => `\0${hidden.push(m) - 1}\0`);
    xml = xml.replace(/<\?xml[^>]*\?>/, '').replace(/<!DOCTYPE[^>]*>/i, '').trim();

    const root = xml.match(/<(testsuites?)(?=[\s/>])/);
    if (!root) throw new Error(`${file.name} is not a JUnit report: no <testsuites> or <testsuite> element.`);
    if (root[1] === 'testsuites') {
      xml = xml
        .replace(new RegExp(`<testsuites(?=[\\s/>])${ATTRS}/?>`), '')
        .replace(/<\/testsuites\s*>/, '');
    }
    return { xml, hidden };
  });
  if (!reports.some(({ xml }) => /<testcase(?=[\s/>])/.test(xml))) throw new Error('The reports contain no test results.');

  const evidence = evidenceCollector(reports, screenshots);
  const suites = reports.map(({ xml, hidden }) =>
    addProperties(xml, evidence.forTest).replace(/\0(\d+)\0/g, (_, i) => hidden[i]));
  return {
    body: `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join('\n')}\n</testsuites>\n`,
    attached: evidence.attached,
    skipped: evidence.skipped,
  };
}

const SUITE = `<testsuite(?=[\\s/>])(${ATTRS})/?>`;
const TESTCASE = `<testcase(?=[\\s/>])(${ATTRS})(?:/>|>([\\s\\S]*?)</testcase\\s*>)`;
const specOf = (suiteAttrs) => attribute(suiteAttrs, 'file').replaceAll('\\', '/');

function evidenceCollector(reports, { dir, files }) {
  const specs = reports.flatMap(({ xml }) => [...xml.matchAll(new RegExp(SUITE, 'g'))].map((m) => specOf(m[1])).filter(Boolean));
  const match = screenshotMatcher(files, specs);
  let bytes = 0;
  const collector = {
    attached: 0,
    skipped: 0,
    forTest(spec, name) {
      const items = [];
      for (const file of match(spec, name)) {
        const full = path.join(dir, file);
        const { size } = statSync(full);
        if (bytes + size > MAX_SCREENSHOT_BYTES) {
          collector.skipped++;
          continue;
        }
        bytes += size;
        collector.attached++;
        items.push(`<item name="${escapeXml(path.basename(file))}">${readFileSync(full).toString('base64')}</item>`);
      }
      return items.join('');
    },
  };
  return collector;
}

/**
 * Adds the properties Xray reads from a test case:
 * - test_key: a test named "... @SDW-169" is reported against the existing test SDW-169.
 * - testrun_evidence: screenshots of a failed test.
 */
function addProperties(xml, evidenceFor) {
  let spec = '';
  return xml.replace(new RegExp(`${SUITE}|${TESTCASE}`, 'g'), (whole, suiteAttrs, attrs, inner = '') => {
    if (attrs === undefined) {
      // Cypress names the spec file once, on the first suite of the report.
      spec = specOf(suiteAttrs) || spec;
      return whole;
    }
    const has = (property) => new RegExp(`<property\\s[^>]*name\\s*=\\s*["']${property}["']`).test(inner);
    const name = attribute(attrs, 'name');
    let added = '';

    const key = name.match(/(?:^|\s|")@(?:TEST_)?([A-Z][A-Z0-9_]*-\d+)(?![\w-])/)?.[1];
    if (key && !has('test_(?:key|id)')) added += `<property name="test_key" value="${key}"/>`;

    if (/<(?:failure|error)(?=[\s/>])/.test(inner) && !has('testrun_evidence')) {
      const items = evidenceFor(spec, name);
      if (items) added += `<property name="testrun_evidence">${items}</property>`;
    }

    if (!added) return whole;
    const body = /<properties\s*>/.test(inner)
      ? inner.replace(/<properties\s*>/, (m) => m + added)
      : `<properties>${added}</properties>${inner.replace(/<properties\s*\/>/, '')}`;
    return `<testcase${attrs}>${body}</testcase>`;
  });
}
