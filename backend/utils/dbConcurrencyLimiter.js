/**
 * Shared bounded in-memory concurrency semaphore for DB-heavy POS routes
 * (POST /api/orders/send and POST /api/sales/save).
 */
class DbConcurrencyLimiter {
  constructor({ maxConcurrent = 70, maxQueueSize = 300, queueTimeoutMs = 15000 } = {}) {
    this.maxConcurrent = maxConcurrent;
    this.maxQueueSize = maxQueueSize;
    this.queueTimeoutMs = queueTimeoutMs;
    this.active = 0;
    this.maxObserved = 0;
    this.queue = [];
    this.totalAcquired = 0;
    this.timeoutCount = 0;
    this.waitSamples = [];
    this.maxSamples = 500;
  }

  _recordWait(ms) {
    if (this.waitSamples.length >= this.maxSamples) {
      this.waitSamples.shift();
    }
    this.waitSamples.push(ms);
  }

  _makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this._drain();
    };
  }

  _drain() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next.settled) continue;
      next.settled = true;
      clearTimeout(next.timer);
      this._recordWait(Date.now() - next.enqueuedAt);
      this.active++;
      this.totalAcquired++;
      if (this.active > this.maxObserved) this.maxObserved = this.active;
      next.resolve(this._makeRelease());
    }
  }

  acquire() {
    if (this.active < this.maxConcurrent) {
      this.active++;
      this.totalAcquired++;
      this._recordWait(0);
      if (this.active > this.maxObserved) this.maxObserved = this.active;
      return Promise.resolve(this._makeRelease());
    }

    if (this.queue.length >= this.maxQueueSize) {
      const err = new Error("Server busy: database concurrency queue full");
      err.statusCode = 503;
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, settled: false, timer: null, enqueuedAt: Date.now() };
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        this.timeoutCount++;
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) this.queue.splice(idx, 1);
        const err = new Error("Server busy: database concurrency queue timeout");
        err.statusCode = 503;
        reject(err);
      }, this.queueTimeoutMs);
      this.queue.push(entry);
    });
  }

  getStats() {
    const sorted = [...this.waitSamples].sort((a, b) => a - b);
    const pct = (q) => (sorted.length ? sorted[Math.floor((sorted.length - 1) * q)] : 0);
    return {
      maxConcurrent: this.maxConcurrent,
      active: this.active,
      waiting: this.queue.length,
      maxObserved: this.maxObserved,
      totalAcquired: this.totalAcquired,
      timeoutCount: this.timeoutCount,
      waitMs: {
        samples: sorted.length,
        p50: pct(0.5),
        p95: pct(0.95),
        p99: pct(0.99),
      },
    };
  }
}

module.exports = new DbConcurrencyLimiter({
  maxConcurrent: 70,
  maxQueueSize: 300,
  queueTimeoutMs: 15000,
});
