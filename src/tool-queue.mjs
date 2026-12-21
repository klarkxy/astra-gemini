export function createToolQueue() {
  const waiting = new Set();
  let readers = 0;
  let writing = false;

  function drain() {
    for (const job of waiting) {
      if (writing || readers === 4 || (!job.readOnly && readers)) return;
      waiting.delete(job);
      job.signal?.removeEventListener("abort", job.cancel);
      if (job.readOnly) readers++;
      else writing = true;
      run(job);
    }
  }

  async function run(job) {
    try {
      job.resolve(await job.invoke());
    } catch (error) {
      job.reject(error);
    } finally {
      if (job.readOnly) readers--;
      else writing = false;
      queueMicrotask(drain);
    }
  }

  return (readOnly, invoke, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const job = { readOnly, invoke, resolve, reject, signal };
    job.cancel = () => {
      waiting.delete(job);
      reject(signal.reason);
      drain();
    };
    signal?.addEventListener("abort", job.cancel, { once: true });
    waiting.add(job);
    drain();
  });
}
