/** Turns report files into the single payload that is sent to Xray. */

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

/** @param files [{ name, data: Buffer }] */
export function buildReport(format, files) {
  const spec = Object.hasOwn(FORMATS, format) ? FORMATS[format] : null;
  if (!spec) throw new Error(`Unknown format "${format}". Use one of: ${Object.keys(FORMATS).join(', ')}.`);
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

function mergeJunit(files) {
  let count = 0;
  const suites = files.map((file) => {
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
    count += xml.match(/<testcase(?=[\s/>])/g)?.length ?? 0;
    return addTestKeys(xml).replace(/\0(\d+)\0/g, (_, i) => hidden[i]);
  });
  if (!count) throw new Error('The reports contain no test results.');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join('\n')}\n</testsuites>\n`;
}

/**
 * A test named "... @SDW-169" is reported against the existing Xray test SDW-169.
 * Xray reads that from a `test_key` property, which most JUnit reporters cannot write.
 */
function addTestKeys(xml) {
  const testcase = new RegExp(`<testcase(?=[\\s/>])(${ATTRS})(?:/>|>([\\s\\S]*?)</testcase\\s*>)`, 'g');
  return xml.replace(testcase, (whole, attrs, inner = '') => {
    const name = attrs.match(/\sname\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    const key = (name?.[1] ?? name?.[2])?.match(/(?:^|\s)@(?:TEST_)?([A-Z][A-Z0-9_]*-\d+)(?![\w-])/)?.[1];
    if (!key || /<property\s[^>]*name\s*=\s*["']test_(?:key|id)["']/.test(inner)) return whole;
    const property = `<property name="test_key" value="${key}"/>`;
    const body = /<properties\s*>/.test(inner)
      ? inner.replace(/<properties\s*>/, (m) => m + property)
      : `<properties>${property}</properties>${inner.replace(/<properties\s*\/>/, '')}`;
    return `<testcase${attrs}>${body}</testcase>`;
  });
}
