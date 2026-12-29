// Pure helpers shared by the page, the worker and the tests.

/**
 * Combines the results of the chosen formats into one row state.
 * A missing result means that format still has to be made.
 */
export function rowState(results, formats) {
  const chosen = formats.map((format) => results[format]);
  if (chosen.some((r) => !r)) return { state: 'pending', reason: '' };
  const made = chosen.filter((r) => r.blob);
  const failed = chosen.filter((r) => r.state === 'fail');
  const reasons = (list) => [...new Set(list.map((r) => r.reason).filter(Boolean))].join(', ');
  if (!made.length) return { state: failed.length ? 'fail' : 'skip', reason: reasons(failed.length ? failed : chosen) };
  const problems = [...made.filter((r) => r.state === 'check'), ...failed];
  return { state: problems.length ? 'check' : 'done', reason: reasons(problems) };
}

/** Splits "folder/sub/name.hwp" and normalises names typed on macOS. */
export function splitPath(path) {
  const parts = path.normalize('NFC').split('/').filter((p) => p && p !== '.' && p !== '..');
  return { name: parts.pop() ?? '', dir: parts.join('/') };
}

/** Reserves an unused name with `extension` inside `dir`, adding " (1)", " (2)" on a clash. */
export function reserveName(used, dir, sourceName, extension) {
  const base = sourceName.replace(/\.hwpx?$/i, '');
  const key = (name) => `${dir}/${name}`.toLowerCase();
  let name = `${base}.${extension}`;
  for (let i = 1; used.has(key(name)); i++) name = `${base} (${i}).${extension}`;
  used.add(key(name));
  return name;
}

const SIGNATURE = new TextEncoder().encode('HWP Document File\0');

/**
 * Returns why a file must be skipped, or null when it can be converted.
 * The HWP 5 FileHeader keeps its flags 36 bytes after the signature, inside the
 * same 64-byte sector, so it can be read without parsing the whole container.
 */
export function skipReason(bytes) {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return '이미 HWPX';
  const isContainer = bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
  if (!isContainer) return null;
  for (let at = 512; at + 40 <= bytes.length; at += 64) {
    if (!SIGNATURE.every((b, i) => bytes[at + i] === b)) continue;
    return bytes[at + 36] & 0b010 ? '암호 문서' : null;
  }
  return null;
}

export function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
