const PRIORITY_ORDER = ["realtime", "interactive", "io", "background"];

export function createScheduler() {
  const queues = new Map(PRIORITY_ORDER.map((p) => [p, []]));
  let backgroundPauseDepth = 0;
  let pumpScheduled = false;

  function nextTask() {
    for (const tier of PRIORITY_ORDER) {
      if (tier === "background" && backgroundPauseDepth > 0) continue;
      const q = queues.get(tier);
      if (q.length > 0) return q.shift();
    }
    return null;
  }

  function pump() {
    pumpScheduled = false;
    while (true) {
      const task = nextTask();
      if (!task) break;
      Promise.resolve()
        .then(() => task.fn())
        .then(task.resolve, task.reject);
    }
  }

  function requestPump() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(pump);
  }

  function schedule(priority, fn, meta = {}) {
    const tier = queues.has(priority) ? priority : "background";
    return new Promise((resolve, reject) => {
      queues.get(tier).push({ fn, resolve, reject, meta });
      requestPump();
    });
  }

  return Object.freeze({
    schedule,
    setBackgroundPaused(paused) {
      backgroundPauseDepth = Math.max(0, backgroundPauseDepth + (paused ? 1 : -1));
      if (backgroundPauseDepth === 0) requestPump();
    },
    stats() {
      return Object.fromEntries(PRIORITY_ORDER.map((p) => [p, queues.get(p).length]));
    },
  });
}
