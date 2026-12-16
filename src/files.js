import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      re += '.*';
      i += 1;
    } else if (glob[i] === '*') re += '[^/]*';
    else if (glob[i] === '?') re += '[^/]';
    else re += glob[i].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

async function* walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  });
  for (const entry of entries) {
    const full = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git') yield* walk(full);
    } else if (entry.isFile()) yield full;
  }
}

/** Resolves newline-separated paths/globs to a sorted, de-duplicated list of files. */
export async function findFiles(patterns) {
  const found = new Set();
  for (const raw of patterns.split('\n').map((p) => p.trim()).filter(Boolean)) {
    const pattern = path.posix.normalize(raw.replaceAll(path.sep, '/'));
    const matches = [];
    if (/[*?]/.test(pattern)) {
      // Start walking at the deepest directory that contains no wildcard.
      const fixed = pattern.slice(0, pattern.search(/[*?]/));
      const base = fixed.slice(0, fixed.lastIndexOf('/') + 1) || '.';
      const re = globToRegExp(pattern);
      for await (const file of walk(base)) if (re.test(file)) matches.push(file);
    } else if ((await stat(pattern).catch(() => null))?.isFile()) {
      matches.push(pattern);
    }
    // A missing report means missing results: never ignore that silently.
    if (!matches.length) throw new Error(`No report file matches "${raw}" (in ${process.cwd()}).`);
    matches.forEach((m) => found.add(m));
  }
  return [...found].sort();
}

/** Lists *.png files below a folder, relative to it. A missing folder is fine: nothing failed. */
export async function findScreenshots(dir) {
  const root = path.posix.normalize(dir.replaceAll(path.sep, '/'));
  const files = [];
  for await (const file of walk(root)) if (file.endsWith('.png')) files.push(path.posix.relative(root, file));
  return { dir: root, files: files.sort() };
}
