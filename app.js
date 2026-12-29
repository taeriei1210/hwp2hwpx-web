import { splitPath, reserveName, formatSize, rowState } from './lib.js?v=7755783a';
import { Zip, ZipPassThrough } from './vendor/fflate/fflate.js';

const MAX_FILES = 100;
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_BYTES = 4 * 1024 ** 3 - 64 * 1024 ** 2; // fflate writes no ZIP64 archives.
const TIMEOUT_MS = 5 * 60 * 1000;
const WORKERS = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));

const $ = (id) => document.getElementById(id);
const LABEL = { pending: '대기', running: '변환 중', done: '완료', check: '확인 필요', skip: '건너뜀', fail: '실패' };
const FILTERS = {
  all: () => true,
  check: (item) => item.state === 'check',
  none: (item) => item.state === 'skip' || item.state === 'fail',
};

let items = [];
let usedNames = new Set();
let filter = 'all';
let formats = ['hwpx'];
let running = false;
let zipping = false;
let batch = [];

// ---------- Engine ----------

async function loadEngine() {
  const response = await fetch('vendor/rhwp/rhwp_bg.wasm.gz');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const packed = await response.blob();
  const head = new Uint8Array(await packed.slice(0, 2).arrayBuffer());
  // Some servers unpack .gz files on the way, so check before unpacking here.
  const isGzip = head[0] === 0x1f && head[1] === 0x8b;
  const stream = isGzip ? packed.stream().pipeThrough(new DecompressionStream('gzip')) : packed.stream();
  return WebAssembly.compile(await new Response(stream).arrayBuffer());
}
let engine = loadEngine();
engine.catch(() => {}); // Reported when the user starts a conversion.

function createWorker(module) {
  const worker = new Worker('worker.js?v=7755783a', { type: 'module' });
  worker.postMessage({ module });
  return worker;
}

/** Draws a picture where the worker's page needs it. Pictures cannot load anything from outside. */
async function drawPicture(blob, { left, top, width, height, matrix, src, dst, smoothing, quality }) {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    context.imageSmoothingEnabled = smoothing;
    context.imageSmoothingQuality = quality;
    const [a, b, c, d, e, f] = matrix;
    context.setTransform(a, b, c, d, e - left, f - top);
    context.drawImage(image, ...(src ?? []), ...dst);
    return canvas.transferToImageBitmap();
  } catch (error) {
    console.error(error);
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function runOne(worker, file, wanted) {
  return new Promise((resolve) => {
    const fail = (reason) => finish({ broken: true, results: Object.fromEntries(wanted.map((format) => [format, { state: 'fail', reason }])) });
    const finish = (result) => { clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => fail('5분 안에 끝나지 않음'), TIMEOUT_MS);
    worker.onmessage = async ({ data }) => {
      if (!data.picture) { finish(data); return; }
      const bitmap = await drawPicture(data.picture, data.placement);
      worker.postMessage({ bitmap }, bitmap ? [bitmap] : []);
    };
    worker.onerror = () => fail('변환 엔진 오류');
    worker.postMessage({ file, formats: wanted });
  });
}

async function start() {
  running = true;
  batch = items.filter((item) => item.state === 'pending');
  notify('');
  refresh();

  let module;
  try {
    engine ??= loadEngine();
    module = await engine;
  } catch (error) {
    console.error(error);
    running = false;
    engine = null; // The next start downloads it again.
    notify('변환 엔진을 불러오지 못했습니다. 인터넷 연결을 확인하고 변환 시작을 다시 눌러 주세요.');
    refresh();
    return;
  }

  const queue = [...batch];
  const lane = async () => {
    let worker = createWorker(module);
    for (let item = queue.shift(); item; item = queue.shift()) {
      update(item, { state: 'running' });
      const { broken, results, before } = await runOne(worker, item.file, formats.filter((format) => !item.results[format]));
      Object.assign(item.results, results);
      update(item, { before: before ?? item.before, ...rowState(item.results, formats) });
      if (broken) { worker.terminate(); worker = createWorker(module); }
    }
    worker.terminate();
  };
  await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, lane));
  running = false;
  refresh();
}

// ---------- Adding files ----------

function addFiles(entries) {
  let ignored = 0;
  const added = [];
  for (const { file, path } of entries) {
    if (!/\.hwpx?$/i.test(file.name)) { ignored++; continue; }
    const { name, dir } = splitPath(path);
    const names = { pdf: reserveName(usedNames, dir, name, 'pdf') };
    if (/\.hwp$/i.test(name)) names.hwpx = reserveName(usedNames, dir, name, 'hwpx');
    const item = { file, name, dir, names, results: {}, state: 'pending', reason: '' };
    item.row = createRow(item);
    added.push(item);
  }
  items.push(...added);
  $('rows').append(...added.map((item) => item.row));

  const messages = [];
  const large = items.filter((item) => item.file.size > MAX_BYTES).length;
  if (items.length > MAX_FILES) messages.push(`파일이 ${MAX_FILES}개를 넘었습니다. 계속할 수 있지만 PC 메모리가 부족하면 느려지거나 실패할 수 있습니다.`);
  if (large) messages.push(`50MB를 넘는 파일이 ${large}개 있습니다. 계속할 수 있지만 변환이 느리거나 실패할 수 있습니다.`);
  if (ignored) messages.push(`HWP 파일이 아닌 ${ignored}개는 목록에 넣지 않았습니다.`);
  notify(messages.join('\n'));
  refresh();
}

async function readEntry(entry, found) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    found.push({ file, path: entry.fullPath });
    return;
  }
  const reader = entry.createReader();
  // readEntries returns at most 100 entries per call.
  for (;;) {
    const children = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!children.length) return;
    for (const child of children) await readEntry(child, found);
  }
}

let dragDepth = 0;
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (event) => { if (hasFiles(event)) { dragDepth++; document.body.classList.add('dragging'); } });
addEventListener('dragleave', (event) => { if (hasFiles(event) && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
addEventListener('drop', async (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  // Entries must be taken before the first await; the browser clears them after it.
  const entries = [...event.dataTransfer.items].map((item) => item.webkitGetAsEntry()).filter(Boolean);
  const found = [];
  let unreadable = false;
  for (const entry of entries) {
    try { await readEntry(entry, found); } catch (error) { console.error(error); unreadable = true; }
  }
  addFiles(found);
  if (unreadable) notify([$('notice').textContent, '읽을 수 없는 파일이나 폴더가 있어 일부를 넣지 못했습니다.'].filter(Boolean).join('\n'));
});

for (const [button, input] of [['pick-files', 'files'], ['empty', 'files'], ['pick-folder', 'folder']]) {
  $(button).onclick = () => $(input).click();
  $(input).onchange = ({ target }) => {
    const chosen = [...target.files].map((file) => ({ file, path: file.webkitRelativePath || file.name }));
    target.value = '';
    if (chosen.length) addFiles(chosen);
  };
}

// ---------- Downloads ----------

/** Every file made from this item, HWPX first. */
function outputsOf(item) {
  return ['hwpx', 'pdf'].filter((format) => item.results[format]?.blob)
    .map((format) => ({ format, blob: item.results[format].blob, name: item.names[format], dir: item.dir }));
}

function save(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

async function saveZip() {
  const outputs = items.flatMap(outputsOf);
  if (outputs.reduce((sum, { blob }) => sum + blob.size, 0) > MAX_ZIP_BYTES) {
    notify('변환된 파일이 4GB에 가까워 ZIP 하나로 묶을 수 없습니다. 파일별로 다운로드해 주세요.');
    return;
  }
  zipping = true;
  refresh();
  try {
    const parts = [];
    const zip = new Zip((error, chunk) => { if (error) throw error; parts.push(new Blob([chunk])); });
    for (const { blob, dir, name } of outputs) {
      const entry = new ZipPassThrough(dir ? `${dir}/${name}` : name);
      zip.add(entry);
      entry.push(new Uint8Array(await blob.arrayBuffer()), true);
    }
    zip.end();
    save(new Blob(parts, { type: 'application/zip' }), 'HWP2HWPX.zip');
  } catch (error) {
    console.error(error);
    notify('ZIP을 만들지 못했습니다. 파일별로 다운로드해 주세요.');
  }
  zipping = false;
  refresh();
}

// ---------- Screen ----------

function createRow(item) {
  const row = document.createElement('tr');
  const cell = (className = '') => { const td = document.createElement('td'); td.className = className; row.append(td); return td; };
  const name = cell();
  name.append(item.name);
  if (item.dir) { const dir = document.createElement('small'); dir.textContent = item.dir; name.append(dir); }
  cell('num').textContent = formatSize(item.file.size);
  item.cells = { before: cell('num'), after: cell('num'), status: cell('status'), action: cell() };
  drawRow(item, row);
  return row;
}

function drawRow(item, row = item.row) {
  const { before, after, status, action } = item.cells;
  row.dataset.state = item.state;
  before.textContent = item.before ?? '';
  after.textContent = item.results.hwpx?.after ?? item.results.pdf?.after ?? '';
  status.textContent = item.reason ? `${LABEL[item.state]}: ${item.reason}` : LABEL[item.state];
  const outputs = outputsOf(item);
  if (action.childElementCount === outputs.length) return;
  action.replaceChildren(...outputs.map(({ format, blob, name }) => {
    const button = document.createElement('button');
    button.className = 'get';
    button.textContent = outputs.length > 1 ? format.toUpperCase() : '다운로드';
    button.setAttribute('aria-label', `${name} 다운로드`);
    button.onclick = () => save(blob, name);
    return button;
  }));
}

function update(item, change) {
  Object.assign(item, change);
  drawRow(item);
  refresh();
}

function notify(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

function summary() {
  if (!items.length) return '파일 없음';
  if (running) {
    const finished = batch.filter((item) => item.state !== 'pending' && item.state !== 'running').length;
    if (!finished && batch.every((item) => item.state === 'pending')) return '변환 엔진 준비 중';
    return `${batch.length}개 중 ${finished}개 처리`;
  }
  const converted = items.filter((item) => item.state === 'done' || item.state === 'check').length;
  const failed = items.filter(FILTERS.none).length;
  const pending = items.filter((item) => item.state === 'pending').length;
  if (pending === items.length) return `파일 ${pending}개`;
  return [`${converted}개 변환 완료`, failed && `${failed}개 변환 안 됨`, pending && `${pending}개 대기`].filter(Boolean).join(', ');
}

function refresh() {
  const any = items.length > 0;
  const pending = items.some((item) => item.state === 'pending');
  const converted = items.some((item) => outputsOf(item).length);
  const scope = running ? batch : items;

  $('empty').hidden = any;
  $('table').hidden = !any;
  $('filters').hidden = !any;
  $('clear').disabled = running || zipping;

  let shown = 0;
  for (const item of items) { item.row.hidden = !FILTERS[filter](item); if (!item.row.hidden) shown++; }
  $('no-match').hidden = !any || shown > 0;
  for (const button of document.querySelectorAll('[data-filter]')) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    button.querySelector('span').textContent = items.filter(FILTERS[button.dataset.filter]).length;
  }

  // Only one button is primary: start while files wait, ZIP once all are handled.
  const zipIsNext = converted && !pending && !running;
  $('formats').disabled = running || zipping;
  $('start').hidden = zipIsNext;
  $('start').disabled = running || !pending;
  $('start').textContent = running ? '변환 중' : '변환 시작';
  $('zip').hidden = !converted || running;
  $('zip').disabled = zipping;
  $('zip').textContent = zipping ? 'ZIP 만드는 중' : 'ZIP으로 모두 받기';
  $('zip').classList.toggle('primary', zipIsNext);

  $('progress').max = scope.length || 1;
  $('progress').value = scope.filter((item) => item.state !== 'pending' && item.state !== 'running').length;
  const text = summary();
  if ($('summary').textContent !== text) $('summary').textContent = text;
}

for (const button of document.querySelectorAll('[data-filter]')) {
  button.onclick = () => { filter = button.dataset.filter; refresh(); };
}
for (const input of document.querySelectorAll('[name=format]')) {
  input.onchange = () => {
    formats = input.value.split(',');
    // Files made earlier stay; only formats that are still missing wait for the next start.
    for (const item of items) { Object.assign(item, rowState(item.results, formats)); drawRow(item); }
    refresh();
  };
}
document.querySelector('[name=format]').checked = true; // Browsers may restore an old choice on reload.
$('start').onclick = start;
$('zip').onclick = saveZip;
$('clear').onclick = () => {
  items = [];
  usedNames = new Set();
  filter = 'all';
  $('rows').replaceChildren();
  notify('');
  refresh();
};
refresh();
