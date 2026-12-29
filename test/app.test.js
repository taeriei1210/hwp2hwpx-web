// Runs the real page in Chromium. Every fixture is generated here, so no real document is stored in the repository.
// Set SAMPLES=/path/to/folder to also convert your own .hwp files.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import init, { HwpDocument } from '../vendor/rhwp/rhwp.js';
import { unzipSync } from '../vendor/fflate/fflate.js';
import { reserveName, rowState, skipReason, splitPath } from '../lib.js';
import { stampedFiles } from '../stamp.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = path.resolve(import.meta.dirname, '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
let server, browser, origin, dir;

function makeHwp(text) {
  const doc = HwpDocument.createEmpty();
  doc.createBlankDocument();
  doc.insertText(0, 0, 0, text);
  const bytes = doc.exportHwp();
  doc.free();
  return bytes;
}
function withFlag(bytes, flag) {
  const copy = Buffer.from(bytes);
  const at = copy.indexOf('HWP Document File\0');
  assert.ok(at > 0);
  copy[at + 36] |= flag;
  return copy;
}
const write = (name, bytes) => { const p = path.join(dir, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, bytes); return p; };

before(async () => {
  globalThis.measureTextWidth = (_font, text) => text.length * 10;
  await init({ module_or_path: gunzipSync(fs.readFileSync(`${ROOT}/vendor/rhwp/rhwp_bg.wasm.gz`)) });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hwp2hwpx-'));
  server = http.createServer((req, res) => {
    const file = path.join(ROOT, req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]));
    if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  // Without a UTF-8 locale Chromium drops files with Korean names.
  browser = await chromium.launch({ env: { ...process.env, LC_ALL: 'C.UTF-8' } });
});
after(async () => { await browser?.close(); server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function open(options = {}) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  page.setDefaultTimeout(8000);
  page.problems = [];
  page.on('pageerror', (error) => page.problems.push(String(error)));
  page.on('request', (request) => { if (!request.url().startsWith(origin) && !request.url().startsWith('blob:')) page.problems.push(`outside request: ${request.url()}`); });
  if (options.block) await page.route(options.block, (route) => route.abort());
  await page.goto(origin);
  return page;
}
const finished = (page) => page.waitForFunction(() => !document.querySelector('[data-state=pending],[data-state=running]'), null, { timeout: 120_000 });
const statuses = (page) => page.$$eval('#rows tr', (rows) => rows.map((r) => [r.cells[0].firstChild.data, r.querySelector('.status').textContent]));
async function download(page, selector) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
  return { name: file.suggestedFilename(), bytes: new Uint8Array(fs.readFileSync(await file.path())) };
}
function textOf(hwpx) {
  const xml = Buffer.from(unzipSync(hwpx)['Contents/section0.xml']).toString();
  return [...xml.matchAll(/<hp:t[^>]*>([^<]*)<\/hp:t>/g)].map((m) => m[1]).join('');
}

test('helpers', () => {
  assert.deepEqual(splitPath('/가/나/문서.hwp'), { name: '문서.hwp', dir: '가/나' });
  const used = new Set();
  assert.equal(reserveName(used, '', '문서.hwp', 'hwpx'), '문서.hwpx');
  assert.equal(reserveName(used, '', '문서.HWP', 'hwpx'), '문서 (1).hwpx');
  assert.equal(reserveName(used, '가', '문서.hwp', 'hwpx'), '문서.hwpx');
  assert.equal(reserveName(used, '', '문서.hwpx', 'pdf'), '문서.pdf');
  const done = { state: 'done', reason: '', blob: {} };
  const skip = { state: 'skip', reason: '이미 HWPX' };
  assert.equal(rowState({ hwpx: done }, ['hwpx', 'pdf']).state, 'pending');
  assert.equal(rowState({ hwpx: skip, pdf: done }, ['hwpx', 'pdf']).state, 'done');
  assert.deepEqual(rowState({ hwpx: skip }, ['hwpx']), { state: 'skip', reason: '이미 HWPX' });
  assert.deepEqual(rowState({ hwpx: done, pdf: { state: 'fail', reason: '실패함' } }, ['hwpx', 'pdf']), { state: 'check', reason: '실패함' });
  assert.equal(skipReason(new Uint8Array([0x50, 0x4b, 3, 4])), '이미 HWPX');
  assert.equal(skipReason(makeHwp('가')), null);
  assert.equal(skipReason(withFlag(makeHwp('가'), 2)), '암호 문서');
  assert.equal(skipReason(withFlag(makeHwp('가'), 4)), null, 'distribution documents are converted');
});

test('links carry the current version, so cached files never mix', () => {
  for (const [name, text] of stampedFiles()) {
    assert.equal(fs.readFileSync(`${ROOT}/${name}`, 'utf8'), text, `${name}: run "npm run stamp"`);
  }
});

test('mixed files: converts, skips and fails each one with its reason', async () => {
  const good = makeHwp('안녕하세요 변환 시험');
  const encrypted = (() => { const d = new HwpDocument(good); return d.exportHwpWithPassword('1234'); })();
  const paths = [
    write('정상.hwp', good), write('암호.hwp', encrypted),
    write('이미.hwpx', new HwpDocument(good).exportHwpx()), write('손상.hwp', good.slice(0, 1500)),
    write('빈.hwp', ''), write('가짜.hwp', 'hello'), write('끝.hwp', makeHwp('마지막 파일')),
  ];
  const page = await open();
  assert.equal(await page.isDisabled('#start'), true);
  await page.setInputFiles('#files', paths);
  assert.ok((await statuses(page)).every(([, s]) => s === '대기'), 'nothing starts before the button');
  await page.click('#start');
  await finished(page);
  assert.deepEqual(await statuses(page), [
    ['정상.hwp', '완료'], ['암호.hwp', '건너뜀: 암호 문서'],
    ['이미.hwpx', '건너뜀: 이미 HWPX'], ['손상.hwp', '실패: 손상되었거나 읽을 수 없는 파일'],
    ['빈.hwp', '실패: 빈 파일'], ['가짜.hwp', '실패: 지원하지 않는 형식'], ['끝.hwp', '완료'],
  ]);
  assert.equal(await page.textContent('#summary'), '2개 변환 완료, 5개 변환 안 됨');
  const one = await download(page, '.get');
  assert.equal(one.name, '정상.hwpx');
  assert.equal(textOf(one.bytes), '안녕하세요 변환 시험');
  await page.click('[data-filter=none]');
  assert.equal(await page.locator('#rows tr:visible').count(), 5);
  await page.click('[data-filter=check]');
  assert.equal(await page.isVisible('#no-match'), true);
  const zip = await download(page, '#zip');
  assert.equal(zip.name, 'HWP 변환기.zip');
  assert.deepEqual(Object.keys(unzipSync(zip.bytes)), ['정상.hwpx', '끝.hwpx']);
  await page.click('#clear');
  assert.equal(await page.isVisible('#empty'), true);
  assert.deepEqual(page.problems, []);
  await page.close();
});

test('folder of 120 files keeps its structure and only warns about the limit', async () => {
  for (let i = 0; i < 120; i++) write(`학교/${i % 2 ? '가' : '나/다'}/문서${i >> 1}.hwp`, makeHwp(`본문 ${i}`));
  write('학교/사진.jpg', 'x');
  const page = await open();
  await page.setInputFiles('#folder', path.join(dir, '학교'));
  const notice = await page.textContent('#notice');
  assert.match(notice, /100개를 넘었습니다/);
  assert.match(notice, /HWP 파일이 아닌 1개/);
  await page.click('#start');
  await finished(page);
  const files = unzipSync((await download(page, '#zip')).bytes);
  assert.equal(Object.keys(files).length, 120);
  assert.equal(textOf(files['학교/가/문서3.hwpx']), '본문 7');
  assert.equal(textOf(files['학교/나/다/문서3.hwpx']), '본문 6');
  assert.deepEqual(page.problems, []);
  await page.close();
});

test('same names are numbered, and files added later wait for the next start', async () => {
  const path1 = write('중복/a/문서.hwp', makeHwp('하나'));
  const path2 = write('중복/b/문서.hwp', makeHwp('둘'));
  const page = await open();
  await page.setInputFiles('#files', [path1]);
  await page.click('#start');
  await finished(page);
  await page.setInputFiles('#files', [path2]);
  assert.equal(await page.textContent('#summary'), '1개 변환 완료, 1개 대기');
  await page.click('#start');
  await finished(page);
  const files = unzipSync((await download(page, '#zip')).bytes);
  assert.equal(textOf(files['문서.hwpx']), '하나');
  assert.equal(textOf(files['문서 (1).hwpx']), '둘');
  await page.close();
});

test('clicking the empty area opens the file picker', async () => {
  const page = await open();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#empty')]);
  assert.equal(chooser.isMultiple(), true);
  await chooser.setFiles([write('클릭.hwp', makeHwp('클릭'))]);
  assert.deepEqual(await statuses(page), [['클릭.hwp', '대기']]);
  assert.equal(await page.isVisible('#empty'), false);
  await page.close();
});

test('a dropped folder and file are added with their structure', async () => {
  write('드롭/안쪽/문서.hwp', makeHwp('폴더 안'));
  const files = [path.join(dir, '드롭'), write('낱개.hwp', makeHwp('낱개'))];
  const page = await open();
  const session = await page.context().newCDPSession(page);
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await session.send('Input.dispatchDragEvent', { type, x: 600, y: 400, data: { items: [], files, dragOperationsMask: 1 } });
  }
  await page.waitForSelector('#rows tr:nth-child(2)');
  await page.click('#start');
  await finished(page);
  const zip = unzipSync((await download(page, '#zip')).bytes);
  assert.deepEqual(Object.keys(zip).sort(), ['낱개.hwpx', '드롭/안쪽/문서.hwpx'].sort());
  assert.deepEqual(page.problems, []);
  await page.close();
});

test('a result that needs checking is marked and can still be downloaded', async () => {
  const page = await open();
  await page.route('**/worker.js?*', (route) => route.fulfill({ contentType: 'text/javascript', body:
    "onmessage = ({ data }) => data.file && postMessage({ before: 3, results: { hwpx: { state: 'check', reason: '쪽수 3 → 4', after: 4, blob: new Blob(['x']) } } });" }));
  await page.setInputFiles('#files', [write('확인.hwp', makeHwp('확인'))]);
  await page.click('#start');
  await finished(page);
  assert.deepEqual(await statuses(page), [['확인.hwp', '확인 필요: 쪽수 3 → 4']]);
  await page.click('[data-filter=check]');
  assert.equal(await page.locator('#rows tr:visible').count(), 1);
  assert.equal((await download(page, '.get')).name, '확인.hwpx');
  await page.close();
});

const pdfPages = (bytes) => Number(/\/Count (\d+)/.exec(Buffer.from(bytes).toString('latin1'))[1]);
const choose = (page, value) => page.check(`[name=format][value="${value}"]`, { force: true });

test('both formats: two buttons, and the ZIP holds them side by side', async () => {
  const page = await open();
  const hwp = makeHwp('둘 다');
  await page.setInputFiles('#files', [write('둘다.hwp', hwp), write('원래.hwpx', (() => { const d = new HwpDocument(hwp); return d.exportHwpx(); })()), write('깨짐.hwp', 'hello')]);
  await choose(page, 'hwpx,pdf');
  assert.equal(await page.evaluate(() => { document.querySelector('#start').click(); return document.querySelector('#formats').disabled; }), true);
  await finished(page);
  assert.deepEqual(await page.$$eval('#rows tr', (rows) => rows.map((r) => [...r.querySelectorAll('.get')].map((b) => b.textContent).join())), ['HWPX,PDF', '다운로드', '']);
  // The test machine may lack the document's fonts, which is reported for the PDF.
  for (const [name, status] of (await statuses(page)).slice(0, 2)) assert.match(status, /^(완료|확인 필요: 없는 글꼴 .+)$/, name);
  assert.equal((await statuses(page))[2][1], '실패: 지원하지 않는 형식');
  const files = unzipSync((await download(page, '#zip')).bytes);
  assert.deepEqual(Object.keys(files), ['둘다.hwpx', '둘다.pdf', '원래.pdf']);
  assert.equal(pdfPages(files['둘다.pdf']), 1);
  assert.deepEqual(page.problems, []);
  await page.close();
});

test('changing the format later makes only what is missing', async () => {
  const page = await open();
  await page.setInputFiles('#files', [write('나중.hwp', makeHwp('나중'))]);
  await page.click('#start');
  await finished(page);
  await choose(page, 'pdf');
  assert.deepEqual(await statuses(page), [['나중.hwp', '대기']]);
  await page.click('#start');
  await finished(page);
  assert.deepEqual(Object.keys(unzipSync((await download(page, '#zip')).bytes)), ['나중.hwpx', '나중.pdf']);
  await choose(page, 'hwpx');
  assert.deepEqual(await statuses(page), [['나중.hwp', '완료']]);
  await page.close();
});

test('pictures the engine cannot decode itself are drawn, and lost ones are reported', async () => {
  const withSvg = (svg) => {
    const doc = HwpDocument.createEmpty();
    doc.createBlankDocument();
    doc.insertPicture(0, 0, 0, '', new TextEncoder().encode(svg), 30000, 30000, 300, 300, 'svg', 'x');
    return doc.exportHwp();
  };
  const page = await open();
  await page.setInputFiles('#files', [
    write('그림.hwp', withSvg('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#dc0000"/></svg>')),
    write('깨진그림.hwp', withSvg('<svg xmlns="http://www.w3.org/2000/svg" width="300"><rect')),
  ]);
  await choose(page, 'pdf');
  await page.click('#start');
  await finished(page);
  const [good, bad] = await statuses(page);
  assert.doesNotMatch(good[1], /그림/);
  assert.match(bad[1], /표시하지 못한 그림 1개/);
  const pdf = Buffer.from((await download(page, '.get')).bytes);
  const from = pdf.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
  const red = await page.evaluate(async (base64) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let count = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] > 180 && data[i + 1] < 60) count++;
    return count;
  }, pdf.subarray(from, pdf.lastIndexOf('endstream')).toString('base64'));
  // 30000 HWPUNIT is 833 pixels at 200 dpi.
  assert.ok(Math.abs(Math.sqrt(red) - 833) < 5, `side of the red square: ${Math.sqrt(red)}`);
  await page.close();
});

test('engine download failure is reported and files stay in the list', async () => {
  const page = await open({ block: '**/rhwp_bg.wasm.gz' });
  await page.setInputFiles('#files', [write('재시도.hwp', makeHwp('재시도'))]);
  await page.click('#start');
  await page.waitForSelector('#notice:has-text("불러오지 못했습니다")');
  await page.unroute('**/rhwp_bg.wasm.gz');
  await page.click('#start');
  await finished(page);
  assert.deepEqual(await statuses(page), [['재시도.hwp', '완료']]);
  await page.close();
});

test('own samples', { skip: !process.env.SAMPLES }, async () => {
  const names = fs.readdirSync(process.env.SAMPLES).filter((n) => n.endsWith('.hwp'));
  const page = await open();
  await page.setInputFiles('#files', names.map((n) => path.join(process.env.SAMPLES, n)));
  await choose(page, 'hwpx,pdf');
  const started = Date.now();
  await page.click('#start');
  await finished(page);
  console.log(`${names.length} files in ${Date.now() - started} ms`, await page.$$eval('#rows tr', (rows) => rows.map((r) => r.innerText.replace(/\s+/g, ' '))));
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, (await download(page, '#zip')).bytes);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  assert.deepEqual(page.problems, []);
  await page.close();
});
