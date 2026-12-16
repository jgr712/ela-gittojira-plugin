import path from 'node:path';

/**
 * Finds the screenshots Cypress took when a test failed. Cypress saves them as
 *   <spec>/<suite> -- <test> (failed).png
 *   <spec>/<suite> -- <test> (failed) (attempt 2).png
 *   <spec>/<suite> -- <test> -- before each hook (failed).png
 * and removes characters such as " / < > from the titles.
 */

// Compare letters and digits only, as separators and special characters differ.
const normalize = (s) => s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// Cypress cuts long file names, which also removes "(failed)".
const CUT_LENGTH = 150;

function possibleTitles(testName) {
  // JUnit name of a failed hook: suite "before each" hook: hook name for "test"
  const hook = testName.match(/^(.*?)\s*"((?:before|after) (?:each|all))" hook(?:: (.*?))?(?: for "(.*)")?$/s);
  if (!hook) return [normalize(testName)];
  const [, suite, kind, hookName = '', test = ''] = hook;
  return [normalize(suite + test), normalize(`${suite}${test}${kind}hook${hookName}`)];
}

/**
 * @param files screenshot paths relative to the screenshots folder
 * @param specs all spec files in the reports, e.g. cypress/e2e/login.cy.js
 * @returns (spec, testName) => matching entries of `files`
 */
export function screenshotMatcher(files, specs) {
  const shortestFirst = [...new Set(specs)].sort((a, b) => a.length - b.length);
  const bySpec = new Map();
  for (const file of files) {
    // Folder names omit the part of the path that all specs share. If "a.cy.js"
    // fits both e2e/a.cy.js and e2e/sub/a.cy.js, it belongs to the shorter one.
    const folder = path.posix.dirname(file);
    const spec = shortestFirst.find((s) => s === folder || s.endsWith(`/${folder}`));
    if (!spec) continue;
    const stem = path.posix.basename(file, '.png');
    const failed = stem.match(/^(.*) \(failed\)(?: \(attempt \d+\))?$/s);
    if (!failed && stem.length < CUT_LENGTH) continue; // taken by cy.screenshot()
    const title = normalize(failed ? failed[1] : stem.replace(/(?: \((?:attempt )?\d+\))+$/, ''));
    if (!bySpec.has(spec)) bySpec.set(spec, []);
    bySpec.get(spec).push({ file, title, cut: !failed });
  }
  return (spec, testName) => {
    const titles = possibleTitles(testName);
    return (bySpec.get(spec) ?? [])
      .filter((s) => titles.some((t) => (s.cut ? t.startsWith(s.title) : t === s.title)))
      .map((s) => s.file);
  };
}
