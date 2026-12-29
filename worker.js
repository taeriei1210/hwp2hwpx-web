import init, { HwpDocument } from './vendor/rhwp/rhwp.js';
import { skipReason } from './lib.js?v=e3396776';
import { imagePdf } from './pdf.js?v=e3396776';

const PDF_DPI = 200;
const JPEG_QUALITY = 0.9;

// rhwp asks the host for text widths while it lays out pages.
const context = new OffscreenCanvas(1, 1).getContext('2d');
let lastFont = '';
globalThis.measureTextWidth = (font, text) => {
  if (font !== lastFont) { context.font = font; lastFont = font; }
  return context.measureText(text).width;
};

// ---------- Fonts ----------

// Records the first font of every request rhwp makes while drawing: the one the document names.
let drawnFonts = null;
const prototype = OffscreenCanvasRenderingContext2D.prototype;
const nativeFont = Object.getOwnPropertyDescriptor(prototype, 'font');
Object.defineProperty(prototype, 'font', {
  ...nativeFont,
  set(value) {
    if (drawnFonts) { const name = /"([^"]+)"/.exec(value)?.[1]; if (name) drawnFonts.add(name); }
    nativeFont.set.call(this, value);
  },
});

const installed = new Map();
/** An installed font changes the text width compared with at least one generic font. */
function isInstalled(name) {
  if (!installed.has(name)) {
    const width = (family) => { context.font = `72px ${family}`; return context.measureText('mmiWQ@ 0123 가나다').width; };
    installed.set(name, ['serif', 'sans-serif', 'monospace'].some((generic) => width(`"${name}", ${generic}`) !== width(generic)));
    lastFont = '';
  }
  return installed.get(name);
}

function missingFonts(doc, names) {
  const aliases = new Map(JSON.parse(doc.getDocumentFontSelectionPlan()).requests.map((r) => [r.source, r.primary]));
  return [...names].filter((name) => ![name, ...(aliases.get(name) ?? [])].some(isInstalled));
}

// ---------- Pictures ----------

// Workers cannot decode every picture type (SVG, for example), so the page does it.
let answerPicture = null;
function decodePicture(mime, bytes, placement) {
  return new Promise((resolve) => {
    answerPicture = resolve;
    self.postMessage({ picture: new Blob([new Uint8Array(bytes)], { type: mime }), placement });
  });
}

/** Draws one page. Returns how many pictures could not be shown. */
async function drawPage(doc, page, canvas) {
  const supplied = new Set();
  let lost = 0;
  try {
    for (;;) {
      try {
        doc.renderPageToCanvas(page, canvas, PDF_DPI / 96);
        return lost;
      } catch (error) {
        // rhwp throws [[key, mime, bytes, placement], ...] when it needs the host to draw
        // pictures. Each one must come back already placed and scaled for this page.
        if (!Array.isArray(error) || !error.length || error.every(([key]) => supplied.has(key))) throw error;
        for (const [key, mime, bytes, json] of error) {
          const placement = JSON.parse(json);
          const bitmap = await decodePicture(mime, bytes, placement);
          const picture = new OffscreenCanvas(placement.width, placement.height);
          const target = picture.getContext('2d');
          if (bitmap) { target.drawImage(bitmap, 0, 0); bitmap.close(); } else lost++;
          doc.supplyViewportImage(key, picture);
          supplied.add(key);
        }
      }
    }
  } finally {
    for (const key of supplied) doc.supplyViewportImage(key);
  }
}

// ---------- Conversion ----------

const list = (names) => names.length > 3 ? `${names.slice(0, 3).join(', ')} 외 ${names.length - 3}개` : names.join(', ');

function result(blob, after, problems) {
  return { state: problems.length ? 'check' : 'done', reason: problems.join(', '), after, blob };
}

function toHwpx(doc, before) {
  let exported, reopened;
  try {
    exported = doc.exportHwpxWithReport();
    const losses = JSON.parse(exported.contentLoss()).count;
    const output = exported.takeBytes();
    const problems = [];
    let after = null;
    try {
      reopened = new HwpDocument(output);
      after = reopened.pageCount();
      if (after !== before) problems.push(`쪽수 ${before} → ${after}`);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) throw error;
      problems.push('변환된 파일을 다시 열지 못함');
    }
    if (losses > 0) problems.push(`내용 손실 ${losses}건`);
    return result(new Blob([output], { type: 'application/hwp+zip' }), after, problems);
  } finally {
    release(exported, reopened);
  }
}

async function toPdf(doc, count) {
  const canvas = new OffscreenCanvas(1, 1);
  const pages = [];
  let lost = 0;
  drawnFonts = new Set();
  try {
    for (let i = 0; i < count; i++) {
      lost += await drawPage(doc, i, canvas);
      const { width, height } = JSON.parse(doc.getPageInfo(i));
      const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
      pages.push({
        jpeg: new Uint8Array(await jpeg.arrayBuffer()),
        pixelWidth: canvas.width, pixelHeight: canvas.height,
        width: width * 0.75, height: height * 0.75,
      });
    }
    const names = drawnFonts;
    drawnFonts = null;
    const missing = missingFonts(doc, names);
    const problems = [];
    if (missing.length) problems.push(`없는 글꼴 ${list(missing)}`);
    if (lost) problems.push(`표시하지 못한 그림 ${lost}개`);
    return result(imagePdf(pages), count, problems);
  } finally {
    drawnFonts = null;
  }
}

function release(...documents) {
  for (const item of documents) {
    try { item?.free(); } catch { /* the engine crashed; the page replaces this worker */ }
  }
}

function failure(error) {
  const text = String(error);
  if (/암호 문서|비밀번호/.test(text)) return { state: 'skip', reason: '암호 문서' };
  if (/EMPTY_FILE/.test(text)) return { state: 'fail', reason: '빈 파일' };
  if (/UNSUPPORTED_FILE_FORMAT|지원하지 않는/.test(text)) return { state: 'fail', reason: '지원하지 않는 형식' };
  return { state: 'fail', reason: '손상되었거나 읽을 수 없는 파일' };
}

async function convert(file, formats) {
  const results = {};
  const rest = (value) => { for (const format of formats) results[format] ??= value; };
  let broken = false;
  const note = (error) => { console.error(error); broken ||= error instanceof WebAssembly.RuntimeError; };

  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    rest({ state: 'fail', reason: '파일을 읽을 수 없음' });
    return { results };
  }
  const skip = /\.hwpx$/i.test(file.name) ? '이미 HWPX' : skipReason(bytes);
  if (skip === '암호 문서') rest({ state: 'skip', reason: skip });
  else if (skip && formats.includes('hwpx')) results.hwpx = { state: 'skip', reason: skip };
  if (formats.every((format) => results[format])) return { results };

  let doc, before;
  try {
    doc = new HwpDocument(bytes);
    before = doc.pageCount();
    for (const format of formats) {
      if (results[format]) continue;
      try {
        results[format] = format === 'hwpx' ? toHwpx(doc, before) : await toPdf(doc, before);
      } catch (error) {
        note(error);
        results[format] = { state: 'fail', reason: `${format.toUpperCase()}로 변환하지 못함` };
        if (broken) break;
      }
    }
  } catch (error) {
    note(error);
    rest(failure(error));
  } finally {
    release(doc);
  }
  rest({ state: 'fail', reason: '변환 엔진 오류' });
  return { results, before, broken };
}

let ready;
self.onmessage = async ({ data }) => {
  if (data.module) { ready = init({ module_or_path: data.module }); return; }
  if ('bitmap' in data) { answerPicture?.(data.bitmap); return; }
  await ready;
  self.postMessage(await convert(data.file, data.formats));
};
