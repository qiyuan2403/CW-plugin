const PRIORITY_ORDER = ["realtime", "interactive", "io", "background"];

export function createScheduler() {
  const queues = new Map(PRIORITY_ORDER.map((p) => [p, []]));
  let backgroundPauseDepth = 0, pumpScheduled = false;

  const nextTask = () => {
    for (const tier of PRIORITY_ORDER) {
      if (tier === "background" && backgroundPauseDepth > 0) continue;
      const q = queues.get(tier);
      if (q.length) return q.shift();
    }
    return null;
  };

  function pump() {
    pumpScheduled = false;
    for (let task; (task = nextTask());) Promise.resolve().then(() => task.fn()).then(task.resolve, task.reject);
  }

  const requestPump = () => { if (!pumpScheduled) { pumpScheduled = true; queueMicrotask(pump); } };

  return Object.freeze({
    schedule: (priority, fn, meta = {}) => new Promise((resolve, reject) => {
      queues.get(queues.has(priority) ? priority : "background").push({ fn, resolve, reject, meta });
      requestPump();
    }),
    setBackgroundPaused(paused) {
      backgroundPauseDepth = Math.max(0, backgroundPauseDepth + (paused ? 1 : -1));
      if (backgroundPauseDepth === 0) requestPump();
    },
    stats: () => Object.fromEntries(PRIORITY_ORDER.map((p) => [p, queues.get(p).length])),
  });
}
