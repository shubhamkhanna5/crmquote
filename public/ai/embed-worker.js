// Module worker: runs the MiniLM model off the main thread. Same-origin assets only.
import * as T from '/ai/transformers.min.js';
let ex = null;
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      T.env.allowRemoteModels = false; T.env.allowLocalModels = true; T.env.localModelPath = '/ai/models/'; T.env.useBrowserCache = true;
      const w = T.env.backends.onnx.wasm; w.numThreads = 1;
      w.wasmPaths = { wasm: '/ai/ort-wasm-simd-threaded.wasm', mjs: '/ai/ort-wasm-simd-threaded.mjs' };
      ex = await T.pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { dtype: 'q8', device: 'wasm' });
      self.postMessage({ type: 'ready' });
    } else if (m.type === 'embed') {
      const out = [];
      for (const t of m.texts) out.push(new Float32Array((await ex(t, { pooling: 'mean', normalize: true })).data));
      self.postMessage({ type: 'vecs', id: m.id, vecs: out }, out.map((v) => v.buffer));
    }
  } catch (err) {
    self.postMessage({ type: m.type === 'init' ? 'failed' : 'error', id: m.id, error: String(err).slice(0, 200) });
  }
};
