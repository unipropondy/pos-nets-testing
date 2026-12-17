const { performance } = require("perf_hooks");

const MAX_SAMPLES = 500;
const startedAt = new Date().toISOString();

function createPoolBucket() {
  return {
    count: 0,
    successCount: 0,
    failureCount: 0,
    samples: [],
  };
}

const buckets = {
  local: createPoolBucket(),
  remote: createPoolBucket(),
};

function recordSample(bucket, durationMs, ok) {
  bucket.count++;
  if (ok) {
    bucket.successCount++;
  } else {
    bucket.failureCount++;
  }
  if (bucket.samples.length >= MAX_SAMPLES) {
    bucket.samples.shift();
  }
  bucket.samples.push(Math.round(durationMs * 100) / 100);
}

async function measureDbRequest(operationName, fn, { poolType = "local" } = {}) {
  const bucket = poolType === "remote" ? buckets.remote : buckets.local;
  const start = performance.now();
  let ok = false;
  try {
    const result = await fn();
    ok = true;
    return result;
  } finally {
    recordSample(bucket, performance.now() - start, ok);
  }
}

function summarizeBucket(bucket) {
  const sorted = [...bucket.samples].sort((a, b) => a - b);
  const pct = (q) => (sorted.length ? sorted[Math.floor((sorted.length - 1) * q)] : 0);
  return {
    count: bucket.count,
    successCount: bucket.successCount,
    failureCount: bucket.failureCount,
    durationMs: {
      samples: sorted.length,
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      max: sorted.length ? sorted[sorted.length - 1] : 0,
    },
  };
}

function getDbRequestMetrics() {
  return {
    startedAt,
    timestamp: new Date().toISOString(),
    local: summarizeBucket(buckets.local),
    remote: summarizeBucket(buckets.remote),
  };
}

module.exports = {
  measureDbRequest,
  getDbRequestMetrics,
};
