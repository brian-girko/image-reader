import {env, AutoProcessor, AutoModelForVision2Seq, Tensor, TextStreamer, cat, load_image} from './transformers.js';
import {doclingToHtml} from './parser.js';

// Keep the vision encoder memory bounded by processing a few page tiles per ONNX run.
const TILE_BATCH = 2;
let tileStats = null;

const installTileBatching = instance => {
  if (instance.__tileBatching) {
    return;
  }
  instance.__tileBatching = true;
  const encodeImage = instance.encode_image.bind(instance);

  instance.encode_image = async ({pixel_values, pixel_attention_mask}) => {
    const tiles = pixel_values.dims[1];
    if (!tiles) {
      return encodeImage({pixel_values, pixel_attention_mask});
    }

    const start = performance.now();
    self.postMessage({
      type: 'REPORT',
      status: `Reading image: 0 of ${tiles} tiles`,
      progress: 0,
      progressType: 'recognize'
    });

    const chunks = [];
    try {
      for (let i = 0; i < tiles; i += TILE_BATCH) {
        const end = Math.min(i + TILE_BATCH, tiles);
        const chunkPixels = pixel_values.slice(null, [i, end]);
        const chunkMask = pixel_attention_mask ? pixel_attention_mask.slice(null, [i, end]) : null;
        try {
          const features = await encodeImage({
            pixel_values: chunkPixels,
            ...(chunkMask ? {pixel_attention_mask: chunkMask} : {})
          });
          const data = features.location === 'cpu' ? features.data : await features.getData();
          chunks.push(new Tensor(features.type, data.slice(), features.dims));
          features.dispose();
        }
        finally {
          chunkPixels.dispose();
          chunkMask?.dispose();
        }
        self.postMessage({
          type: 'REPORT',
          status: `Reading image: ${end} of ${tiles} tiles`,
          progress: end / tiles,
          progressType: 'recognize'
        });
      }

      // The vision encoder returns [tiles, image_seq_len, hidden], so
      // concatenate the per-batch outputs along the tile dimension.
      const features = chunks.length === 1 ? chunks[0] : cat(chunks, 0);
      if (chunks.length > 1) {
        for (const chunk of chunks) {
          chunk.dispose();
        }
      }
      tileStats = {
        tiles,
        batch: TILE_BATCH,
        batches: Math.ceil(tiles / TILE_BATCH),
        visionMs: performance.now() - start
      };
      return features;
    }
    catch (err) {
      for (const chunk of chunks) {
        chunk.dispose();
      }
      throw err;
    }
  };
};

env.useBrowserCache = false;
env.useFSCache = false;
env.useCustomCache = true;
env.telemetry = false;
env.backends.onnx.wasm = {
  wasmPaths: {
    'ort-wasm-simd-threaded.jsep.wasm': 'ort-wasm-simd-threaded.jsep.wasm',
    'ort-wasm-simd-threaded.jsep.js': 'ort-wasm-simd-threaded.jsep.js'
  }
};

const progresses = new Map();

env.customCache = {
  async match(request) {
    const cache = await caches.open('hf-model-cache');
    const key = typeof request === 'string' ? request : request.url;
    const fixedUrl = key.replace(/^\/models\/([^/]+\/[^/]+)\/(.*)$/, 'https://huggingface.co/$1/resolve/main/$2');

    const cached = await cache.match(fixedUrl);
    if (cached) {
      const response = cached.clone();

      self.postMessage({
        type: 'PROGRESS',
        progress: 1,
        status: 'Loading ' + fixedUrl
      });
      return response;
    }

    const response = await fetch(fixedUrl);
    if (!response.ok) throw new Error(`Fetch failed: ${response.status}`);

    const contentLength = response.headers.get('Content-Length');
    const total = contentLength ? parseInt(contentLength, 10) : 0;
    let loaded = 0;

    const reader = response.body.getReader();
    const chunks = [];

    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      progresses.set(fixedUrl, {loaded, total});

      let a = 0;
      let b = 0;
      for (const {loaded, total} of progresses.values()) {
        if (total) {
          a += loaded;
          b += total;
        }
      }
      self.postMessage({
        type: 'PROGRESS',
        progress: a / b,
        status: 'Loading ' + fixedUrl
      });
    }

    const blob = new Blob(chunks);
    const finalResponse = new Response(blob, {headers: response.headers});
    await cache.put(fixedUrl, finalResponse.clone());
    return finalResponse;
  },
  put() {}
};

let processor = null;
let model = null;

// Function to lazy-load model & processor
async function loadModel() {
  if (!processor) {
    processor = await AutoProcessor.from_pretrained('onnx-community/granite-docling-258M-ONNX');
  }
  if (!model) {
    try {
      model = await AutoModelForVision2Seq.from_pretrained('onnx-community/granite-docling-258M-ONNX', {
        dtype: {
          embed_tokens: 'fp16',
          vision_encoder: 'fp32',
          decoder_model_merged: 'fp32'
        },
        device: 'webgpu'
      });
      installTileBatching(model);
      return 'webgpu';
    }
    catch (e) {
      model = await AutoModelForVision2Seq.from_pretrained('onnx-community/granite-docling-258M-ONNX', {
        dtype: {
          embed_tokens: 'fp32', // WASM CPU inference often works better with fp32
          vision_encoder: 'fp32',
          decoder_model_merged: 'fp32'
        },
        device: 'wasm'
      });
      installTileBatching(model);

      return 'wasm';
    }
  }
}
self.onmessage = async event => {
  const {type, src} = event.data;

  if (type === 'PROCESS_FILE') {
    try {
      // Load model lazily on first request
      const loadStart = performance.now();
      const device = await loadModel();
      const loadMs = performance.now() - loadStart;
      const inferenceStart = performance.now();

      self.postMessage({
        type: 'REPORT',
        status: 'Constructing Prompt...'
      });

      const imageStart = performance.now();
      const image = await load_image(src);
      const imageMs = performance.now() - imageStart;

      const processorStart = performance.now();
      const messages = [{
        role: 'user',
        content: [{
          type: 'image'
        },
        {
          type: 'text',
          text: 'Convert this page to docling.'
        }]
      }];

      const text = processor.apply_chat_template(messages, {add_generation_prompt: true});
      const inputs = await processor(text, [image], {do_image_splitting: true});
      const processorMs = performance.now() - processorStart;

      const status = device === 'webgpu' ? 'Processing...' :
        `"WebGPU" is not accessible. Using the "WASM" fallback instead. Expect reduced performance. Processing...`;
      self.postMessage({
        type: 'REPORT',
        status
      });

      let content = '';
      let tokens = 0;
      tileStats = null;
      const generateStart = performance.now();
      await model.generate({
        ...inputs,
        max_new_tokens: 4096,
        streamer: new TextStreamer(processor.tokenizer, {
          skip_prompt: true,
          skip_special_tokens: false,
          callback_function(streamedText) {
            tokens += 1;
            self.postMessage({
              type: 'STREAM',
              chunk: streamedText,
              progress: Math.min(tokens / 4096, 1)
            });
            content += streamedText;
          }
        })
      });
      const generateMs = performance.now() - generateStart;

      self.postMessage({
        type: 'DONE',
        text: content,
        html: doclingToHtml(content.replace(/<\|end_of_text\|>$/, '')),
        timings: {
          loadMs,
          inferenceMs: performance.now() - inferenceStart,
          device,
          stages: {
            imageMs,
            processorMs,
            visionMs: tileStats?.visionMs,
            tiles: tileStats?.tiles,
            tileBatch: tileStats?.batch,
            generateMs,
            tokens
          }
        }
      });
    }
    catch (err) {
      self.postMessage({type: 'ERROR', error: err.message});
    }
  }
};
