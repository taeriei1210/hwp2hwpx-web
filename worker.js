import init, { HwpDocument } from './vendor/rhwp/rhwp.js';
import { skipReason } from './lib.js?v=e0d1acf5';

// rhwp asks the host for text widths while it lays out pages.
const context = new OffscreenCanvas(1, 1).getContext('2d');
let lastFont = '';
globalThis.measureTextWidth = (font, text) => {
  if (font !== lastFont) { context.font = font; lastFont = font; }
  return context.measureText(text).width;
};

let ready;

function convert(bytes, name) {
  const skip = /\.hwpx$/i.test(name) ? '이미 HWPX' : skipReason(bytes);
  if (skip) return { state: 'skip', reason: skip };

  let source, exported, result;
  try {
    source = new HwpDocument(bytes);
    const before = source.pageCount();
    exported = source.exportHwpxWithReport();
    const losses = JSON.parse(exported.contentLoss()).count;
    const output = exported.takeBytes();

    const problems = [];
    let after = null;
    try {
      result = new HwpDocument(output);
      after = result.pageCount();
      if (after !== before) problems.push(`쪽수 ${before} → ${after}`);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) throw error;
      problems.push('변환된 파일을 다시 열지 못함');
    }
    if (losses > 0) problems.push(`내용 손실 ${losses}건`);
    return { state: problems.length ? 'check' : 'done', reason: problems.join(', '), before, after, output };
  } finally {
    for (const item of [source, exported, result]) {
      try { item?.free(); } catch { /* the engine crashed; the page replaces this worker */ }
    }
  }
}

function failReason(error) {
  const text = String(error);
  if (/암호 문서|비밀번호/.test(text)) return { state: 'skip', reason: '암호 문서' };
  if (/EMPTY_FILE/.test(text)) return { state: 'fail', reason: '빈 파일' };
  if (/UNSUPPORTED_FILE_FORMAT|지원하지 않는/.test(text)) return { state: 'fail', reason: '지원하지 않는 형식' };
  return { state: 'fail', reason: '손상되었거나 읽을 수 없는 파일' };
}

self.onmessage = async ({ data }) => {
  if (data.module) {
    ready = init({ module_or_path: data.module });
    return;
  }
  let reply;
  let broken = false;
  try {
    await ready;
    let bytes;
    try {
      bytes = new Uint8Array(await data.file.arrayBuffer());
    } catch {
      reply = { state: 'fail', reason: '파일을 읽을 수 없음' };
    }
    if (bytes) reply = convert(bytes, data.file.name);
  } catch (error) {
    console.error(error);
    reply = failReason(error);
    broken = error instanceof WebAssembly.RuntimeError;
  }
  const { output, ...rest } = reply;
  if (output) rest.blob = new Blob([output], { type: 'application/hwp+zip' });
  self.postMessage({ ...rest, broken });
};
