// Puts one version, taken from the file contents, on every link between the app's own files.
// GitHub Pages lets browsers cache each file for 10 minutes. Without this, a new page can load
// an old script or stylesheet. Run "npm run stamp" after changing any of these files.
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const ROOT = new URL('./', import.meta.url);
const FILES = ['index.html', 'style.css', 'app.js', 'lib.js', 'pdf.js', 'worker.js'];
const LINK = /((?:style\.css|app\.js|lib\.js|pdf\.js|worker\.js))(?:\?v=\w*)?(?=['"])/g;

export function stampedFiles() {
  const plain = FILES.map((name) => [name, fs.readFileSync(new URL(name, ROOT), 'utf8').replace(LINK, '$1')]);
  const version = createHash('sha256').update(JSON.stringify(plain)).digest('hex').slice(0, 8);
  return plain.map(([name, text]) => [name, text.replace(LINK, `$1?v=${version}`)]);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  for (const [name, text] of stampedFiles()) fs.writeFileSync(new URL(name, ROOT), text);
}
