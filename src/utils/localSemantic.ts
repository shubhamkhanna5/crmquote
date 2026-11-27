// Local, on-device semantic ranking for the quotation search.
// Model: Xenova/all-MiniLM-L6-v2 (int8 ONNX). Runtime, model and wasm are self-hosted under /ai/ (pinned,
// see public/ai/MANIFEST.sha256), loaded in the background and cached by the browser. Queries and client data
// never leave the device: remote model loading is disabled. If anything fails, callers get null and the
// existing exact search is untouched. The model only ORDERS results. It never writes data.
export type SemanticState = 'idle' | 'loading' | 'ready' | 'failed';
type Extractor = (t: string, o: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: Float32Array }>;

let worker: Worker | null = null;
let loading: Promise<void> | null = null;
let state: SemanticState = 'idle';
const listeners = new Set<(s: SemanticState) => void>();
const vecCache = new Map<string, Float32Array>();
const pending = new Map<number, { res: (v: Float32Array[]) => void; rej: (e: Error) => void }>();
let seq = 0;
let attempts = 0;
const MAX_ATTEMPTS = 2; // per page session: a failed load is retried at most once

function failAll(msg: string) {
  pending.forEach((p) => p.rej(new Error(msg)));
  pending.clear();
  if (worker) { worker.terminate(); worker = null; }
}

const set = (s: SemanticState) => { state = s; listeners.forEach((l) => l(s)); };
export const getSemanticState = () => state;
export function onSemanticState(l: (s: SemanticState) => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

// Idempotent. Call when the app is idle. Never throws, never blocks the UI: the model runs in a Web Worker.
export function startSemanticModelDownload(): Promise<void> {
  if (loading) return loading;
  if (attempts >= MAX_ATTEMPTS) { set('failed'); return Promise.resolve(); }
  attempts++;
  set('loading');
  loading = new Promise<void>((resolve) => {
    try {
      const w = new Worker('/ai/embed-worker.js', { type: 'module' });
      worker = w;
      w.onmessage = (e: MessageEvent) => {
        const m = e.data;
        if (m.type === 'ready') { set('ready'); resolve(); }
        else if (m.type === 'failed') { console.warn('Local search model unavailable, using exact search only', m.error); failAll('model failed'); loading = null; set('failed'); resolve(); }
        else if (m.type === 'vecs') { pending.get(m.id)?.res(m.vecs); pending.delete(m.id); }
        else if (m.type === 'error') { pending.get(m.id)?.rej(new Error(m.error)); pending.delete(m.id); }
      };
      w.onerror = () => { failAll('worker crashed'); loading = null; set('failed'); resolve(); };
      w.postMessage({ type: 'init' });
    } catch {
      loading = null; set('failed'); resolve();
    }
  });
  return loading;
}

const cos = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

function embedMany(texts: string[]): Promise<Float32Array[]> {
  return new Promise((res, rej) => {
    if (!worker) return rej(new Error('no worker'));
    const id = ++seq;
    pending.set(id, { res, rej });
    worker.postMessage({ type: 'embed', id, texts });
  });
}

async function vectorsFor(texts: string[]): Promise<Float32Array[]> {
  if (vecCache.size > 2000) vecCache.clear(); // evict BEFORE the call, never in the middle of one
  const local = new Map<string, Float32Array>();
  const missing: string[] = [];
  for (const t of new Set(texts)) {
    const hit = vecCache.get(t);
    if (hit) local.set(t, hit); else missing.push(t);
  }
  const CH = 20; // chunks keep each worker task short so a newer query can supersede
  for (let i = 0; i < missing.length; i += CH) {
    const part = missing.slice(i, i + CH);
    const v = await embedMany(part);
    part.forEach((t, k) => { local.set(t, v[k]); vecCache.set(t, v[k]); });
  }
  return texts.map((t) => local.get(t)!);
}

export interface SemanticDoc { id: string; text: string }

// Returns ordered matches, or null if the model is not ready or the call was superseded (isStale() true).
export async function semanticRank(
  query: string,
  docs: SemanticDoc[],
  isStale: () => boolean,
  opts: { minScore?: number; band?: number; limit?: number } = {},
): Promise<{ id: string; score: number }[] | null> {
  const q = query.trim();
  if (state !== 'ready' || !worker || q.length < 3) return null;
  try {
    const [qv] = await vectorsFor([q]);
    if (isStale()) return null;
    const dv: Float32Array[] = [];
    for (let i = 0; i < docs.length; i += 20) {
      if (isStale()) return null;
      dv.push(...(await vectorsFor(docs.slice(i, i + 20).map((d) => d.text))));
    }
    if (isStale()) return null;
    const out = docs.map((d, i) => ({ id: d.id, score: cos(qv, dv[i]) }));
    // Precision over recall: absolute floor AND within a band of the best score, small list.
    // Floor/band chosen from 14 hand-picked queries on the live names (nonsense queries must return nothing).
    out.sort((a, b) => b.score - a.score);
    if (!out.length) return [];
    const floor = Math.max(opts.minScore ?? 0.28, out[0].score - (opts.band ?? 0.1));
    return out.filter((x) => x.score >= floor).slice(0, opts.limit ?? 5);
  } catch {
    return null;
  }
}
