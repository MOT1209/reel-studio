// Worker thread for one reference analysis: the per-frame maths is synchronous CPU work, so it runs here and the
// HTTP server (and the render pipeline) stay responsive. Messages to the parent: progress, pid (ffmpeg), done, error.
import { parentPort, workerData } from 'node:worker_threads';
import { analyzeFile } from './analyze.mjs';

const ctrl = new AbortController();
parentPort.on('message', (m) => { if (m === 'cancel') ctrl.abort(); });
try {
  const a = await analyzeFile(workerData.file, workerData.info, {
    signal: ctrl.signal,
    onProgress: (p) => parentPort.postMessage({ type: 'progress', p }),
    onChild: (pid) => parentPort.postMessage({ type: 'pid', pid }),
  });
  parentPort.postMessage({ type: 'done', a });
} catch (e) {
  parentPort.postMessage({ type: 'error', message: String(e?.message || e), status: e?.status || null });
} finally {
  parentPort.close(); // the terminal message is sent: let the thread exit (the cancel listener is no longer needed)
}
