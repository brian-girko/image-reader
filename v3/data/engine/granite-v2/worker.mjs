import {Docling} from './docling.js';
import {preprocess, promptIds} from './preprocess.js';
import {Detok} from './tokenizer.js';
import {parse, renderHTML} from './doclang.js';

const PACK_ROOT = 'https://pub-38421218e82c4d4ba2bc53974c28b55d.r2.dev/models/docling-v2-pack/';
const MAX_NEW_TOKENS = 8192;
const CACHE_NAME = 'granite-v2-pack';

const report = (status, progress, type = 'recognize') => {
  const report = {type: 'REPORT', status};
  if (Number.isFinite(progress)) {
    report.progress = progress;
    report.progressType = type;
  }
  self.postMessage(report);
};

async function loadModel() {
  if (!navigator.gpu) {
    throw new Error('IBM Granite V2 High Accuracy requires WebGPU, which is not available in this browser. Choose another engine.');
  }
  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: 'high-performance'
  });
  if (!adapter) {
    throw new Error('IBM Granite V2 High Accuracy requires WebGPU, but no graphics adapter is available. Choose another engine.');
  }
  const limits = adapter.limits;
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: limits.maxStorageBufferBindingSize,
      maxBufferSize: limits.maxBufferSize
    }
  });
  // The full-precision pack needs a 274 MB token table in one buffer. Use
  // int8 on adapters that cannot bind it; it is still the V2 500M model.
  const pack = limits.maxStorageBufferBindingSize >= 274e6 ? 'bf16' : 'int8';
  const model = await Docling.load(device, PACK_ROOT + pack + '/', {
    cache: CACHE_NAME,
    onProgress(loaded, total) {
      report(
        `Loading IBM Granite V2 model: ${Math.round(loaded / 1e6)} of ${Math.round(total / 1e6)} MB (cached after first use)`,
        total ? loaded / total : 0,
        'lang'
      );
    }
  });
  return {model, device, pack};
}

async function decodeImage(src) {
  const blob = await (await fetch(src)).blob();
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none'
  });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d', {
    willReadFrequently: true
  });
  context.drawImage(bitmap, 0, 0);
  const width = bitmap.width;
  const height = bitmap.height;
  bitmap.close();
  const rgba = context.getImageData(0, 0, width, height).data;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  return {rgb, width, height};
}

self.onmessage = async event => {
  const {type, src} = event.data;

  if (type === 'PROCESS_FILE') {
    try {
      report('Loading IBM Granite V2 model...', 0, 'lang');
      const loadStart = performance.now();
      const {model, device, pack} = await loadModel();
      const loadMs = performance.now() - loadStart;
      const inferenceStart = performance.now();

      report('Preparing image...');
      const imageStart = performance.now();
      const image = await decodeImage(src);
      const imageMs = performance.now() - imageStart;
      const preprocessStart = performance.now();
      const prepared = preprocess(image.rgb, image.width, image.height, {
        image_processor: model.m.processor.image_processor,
        patch_size: model.cfg.vision_config.patch_size
      });
      const preprocessMs = performance.now() - preprocessStart;

      report(`Reading image: 0 of ${prepared.tiles} tiles`, 0);
      const visionStart = performance.now();
      const vision = await model.vision(prepared, {
        route: 'auto',
        onProgress(done, total) {
          report(`Reading image: ${done} of ${total} tiles`, total ? done / total : 0);
        }
      });
      const visionMs = performance.now() - visionStart;

      const {map} = promptIds(model.vocab, prepared, '<doclang>', vision.fine, model.m.processor.image_seq_len || 64);
      const detokenizer = new Detok(model.vocab);
      let text = '';
      let firstToken = true;

      report('Writing text...', 0);
      const generateStart = performance.now();
      const result = await model.generate(map, {
        maxNew: MAX_NEW_TOKENS,
        onTokens(all, fresh) {
          if (firstToken) {
            firstToken = false;
            report('Streaming...', 0);
          }
          const chunk = detokenizer.push(fresh);
          text += chunk;
          self.postMessage({
            type: 'STREAM',
            chunk,
            progress: Math.min(all.length / MAX_NEW_TOKENS, 1)
          });
        }
      });
      const generateMs = performance.now() - generateStart;
      text = (text + detokenizer.flush()).replace(/<\|end_of_text\|>$/, '');

      let notice;
      if (result.reason === 'length') {
        notice = 'The result reached the output limit and may be incomplete.';
      }
      else if (result.reason === 'repetition') {
        notice = 'The model started repeating itself and was stopped; the result may be incomplete.';
      }

      self.postMessage({
        type: 'DONE',
        text,
        html: renderHTML(parse(text)),
        notice,
        timings: {
          loadMs,
          inferenceMs: performance.now() - inferenceStart,
          pack,
          stages: {
            imageMs,
            preprocessMs,
            visionMs,
            prefillMs: result.prefillMs,
            decodeMs: result.decodeMs,
            generateMs,
            tiles: prepared.tiles,
            route: vision.fine ? 'fine' : 'coarse',
            promptTokens: result.promptTokens,
            tokens: result.ids.length
          }
        }
      });

      // The parent terminates this worker after DONE. Release the GPU
      // resources here as well so a lost result message cannot retain them.
      model.destroy();
      device.destroy();
    }
    catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err?.message || String(err)
      });
    }
  }
};
