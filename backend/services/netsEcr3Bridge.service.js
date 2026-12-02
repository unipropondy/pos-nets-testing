const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

class NetsEcr3BridgeService {
  constructor(getConfigFn) {
    this._getConfig = getConfigFn;
    this._process = null;
    this._startPromise = null;
    this._healthPromise = null;
    this._lastHealthResult = null;
    this._lastHealthAt = 0;
    this.ownsProcess = false;
    this._mutexQueue = Promise.resolve();
    this.isProcessing = false;
    this._unresolvedFilePath = path.resolve(__dirname, '../config/netsEcr3Unresolved.json');
    this.lastUnresolved = this._loadUnresolved();
    this.lastCompletedResults = new Map();
  }

  _loadUnresolved() {
    try {
      if (!fs.existsSync(this._unresolvedFilePath)) return null;
      const raw = fs.readFileSync(this._unresolvedFilePath, 'utf8').trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (err) {
      console.error(`[NetsEcr3Bridge] Failed to load unresolved state: ${err.message}`);
      return null;
    }
  }

  _saveUnresolved(record) {
    this.lastUnresolved = record;
    try {
      const tmp = `${this._unresolvedFilePath}.tmp`;
      if (record === null) {
        if (fs.existsSync(this._unresolvedFilePath)) fs.unlinkSync(this._unresolvedFilePath);
      } else {
        fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
        fs.renameSync(tmp, this._unresolvedFilePath);
      }
    } catch (err) {
      console.error(`[NetsEcr3Bridge] Failed to persist unresolved state: ${err.message}`);
    }
  }

  _resolveExePath(configuredPath) {
    const packagedPath = path.resolve(__dirname, '../../ecr3-bridge/NetsEcrBridge.exe');
    const repoReleasePath = path.resolve(__dirname, '../../nets-terminal-tester/NetsEcrBridge/bin/Release/NetsEcrBridge.exe');
    const repoDebugPath = path.resolve(__dirname, '../../nets-terminal-tester/NetsEcrBridge/bin/Debug/NetsEcrBridge.exe');

    const raw = configuredPath ? String(configuredPath).trim() : '';
    const isDevMachinePath = /pos-nets-testing/i.test(raw);

    if (raw && !isDevMachinePath && fs.existsSync(raw)) {
      return raw;
    }
    if (fs.existsSync(packagedPath)) {
      return packagedPath;
    }
    if (fs.existsSync(repoReleasePath)) {
      return repoReleasePath;
    }
    if (fs.existsSync(repoDebugPath)) {
      return repoDebugPath;
    }
    if (raw && fs.existsSync(raw)) {
      return raw;
    }
    return fs.existsSync(path.dirname(packagedPath)) ? packagedPath : repoReleasePath;
  }

  _bridgeConfig() {
    const cfg = (this._getConfig && this._getConfig()) || {};
    const b = cfg.ecr3Bridge || {};
    const port = Number(b.port) || 8787;
    return {
      url: (b.url || `http://127.0.0.1:${port}`).replace(/\/+$/, ''),
      exePath: this._resolveExePath(b.exePath),
      port,
      autoStart: b.autoStart !== false,
      timeoutMs: Number(b.timeoutMs) || 120000,
      healthTimeoutMs: 3000,
      healthCacheMs: 2500,
    };
  }

  async _fetchJson(endpoint, { method = 'GET', body = null, timeoutMs = 10000 } = {}) {
    const { url } = this._bridgeConfig();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${url}${endpoint}`, {
        method,
        headers: body !== null ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== null ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch (_) {
        parsed = { ok: false, outcome: 'UNKNOWN', message: text || 'Invalid JSON from ECR3 bridge' };
      }
      return { httpStatus: res.status, data: parsed };
    } finally {
      clearTimeout(timer);
    }
  }

  async getHealth({ force = false } = {}) {
    const { url, healthTimeoutMs, healthCacheMs } = this._bridgeConfig();
    if (!force && this._lastHealthResult && this._lastHealthResult.reachable && (Date.now() - this._lastHealthAt) < healthCacheMs) {
      return this._lastHealthResult;
    }
    if (this._healthPromise) {
      return await this._healthPromise;
    }
    this._healthPromise = (async () => {
      console.log(`[ECR3_BRIDGE_HEALTH_CHECK] Checking ${url}/api/health (timeout=${healthTimeoutMs}ms)`);
      try {
        const { data } = await this._fetchJson('/api/health', { method: 'GET', timeoutMs: healthTimeoutMs });
        const result = { reachable: Boolean(data && data.ok && data.service === 'NetsEcrBridge'), ...data };
        if (result.reachable) {
          this._lastHealthResult = result;
          this._lastHealthAt = Date.now();
        }
        return result;
      } catch (err) {
        this._lastHealthResult = null;
        return { reachable: false, ok: false, error: err.message };
      } finally {
        this._healthPromise = null;
      }
    })();
    return await this._healthPromise;
  }

  async ensureBridgeRunning() {
    const health = await this.getHealth();
    if (health.reachable) {
      if (!this._process) this.ownsProcess = false;
      console.log(`[ECR3_BRIDGE_REUSE_EXISTING] Reusing existing NetsEcrBridge on port ${health.port || this._bridgeConfig().port} (ownsProcess=${this.ownsProcess})`);
      return health;
    }

    const { exePath, port, autoStart } = this._bridgeConfig();
    if (!autoStart) {
      const err = new Error(`ECR3 Bridge is not reachable at port ${port} and autoStart is disabled.`);
      err.code = 'EBRIDGE_UNAVAILABLE';
      err.notSent = true;
      throw err;
    }

    if (this._startPromise) {
      return await this._startPromise;
    }

    this._startPromise = (async () => {
      const recheck = await this.getHealth();
      if (recheck.reachable) {
        if (!this._process) this.ownsProcess = false;
        console.log(`[ECR3_BRIDGE_REUSE_EXISTING] Reusing existing NetsEcrBridge on port ${port} (ownsProcess=${this.ownsProcess})`);
        return recheck;
      }

      if (!fs.existsSync(exePath)) {
        const err = new Error(`ECR3 Bridge executable not found at: ${exePath}`);
        err.code = 'EBRIDGE_UNAVAILABLE';
        err.notSent = true;
        throw err;
      }
      console.log(`[ECR3_BRIDGE_START_NEW] Starting ${exePath} on port ${port} (nobrowser)...`);
      const child = spawn(exePath, [String(port), 'nobrowser'], {
        cwd: path.dirname(exePath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this._process = child;
      this.ownsProcess = true;
      child.stdout?.on('data', (d) => console.log(`[ECR3Bridge] ${String(d).trim()}`));
      child.stderr?.on('data', (d) => console.error(`[ECR3Bridge ERR] ${String(d).trim()}`));
      child.on('exit', (code) => {
        console.warn(`[NetsEcr3Bridge] Bridge process exited with code ${code}`);
        if (this._process === child) {
          this._process = null;
          this.ownsProcess = false;
        }
      });

      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 400));
        const h = await this.getHealth({ force: true });
        if (h.reachable) {
          console.log(`[ECR3_BRIDGE_READY] NetsEcrBridge ready on port ${port} (ownsProcess=${this.ownsProcess})`);
          return h;
        }
      }
      const err = new Error(`ECR3 Bridge failed to become healthy on port ${port} within 10s.`);
      err.code = 'EBRIDGE_UNAVAILABLE';
      err.notSent = true;
      throw err;
    })();

    try {
      return await this._startPromise;
    } finally {
      this._startPromise = null;
    }
  }

  async getReadiness() {
    const health = await this.getHealth();
    const hasUnresolved = Boolean(this.lastUnresolved);
    const ready = Boolean(health.reachable && !this.isProcessing && !hasUnresolved);
    return {
      success: ready,
      terminalType: 'ECR3',
      commState: health.reachable ? 'READY' : 'DISCONNECTED',
      uiStatus: hasUnresolved ? 'UNRESOLVED_TRANSACTION' : (health.reachable ? 'READY' : 'DISCONNECTED'),
      isRecoveryActive: false,
      hasUnresolved,
      unresolvedCount: hasUnresolved ? 1 : 0,
      currentUnresolved: this.lastUnresolved,
      blockedReason: hasUnresolved
        ? 'Previous ECR3 transaction has UNKNOWN outcome and requires manual verification.'
        : (!health.reachable ? 'ECR3 Bridge is not reachable.' : null),
      bridge: health,
    };
  }

  _runSerialized(fn) {
    const run = this._mutexQueue.then(fn, fn);
    this._mutexQueue = run.catch(() => {});
    return run;
  }

  async logon() {
    return this._runSerialized(async () => {
      await this.ensureBridgeRunning();
      const { data } = await this._fetchJson('/api/logon', { method: 'POST', body: {}, timeoutMs: 30000 });
      return data;
    });
  }

  async resetSequence() {
    return this._runSerialized(async () => {
      await this.ensureBridgeRunning();
      const { data } = await this._fetchJson('/api/reset', { method: 'POST', body: {}, timeoutMs: 15000 });
      return data;
    });
  }

  _mapMode(mode) {
    const norm = String(mode || '').trim().toUpperCase();
    if (norm === 'NETS_QR') {
      return { endpoint: '/api/qr', paymode: 'NETSQR', paymentMethod: 'NETS_QR' };
    }
    if (norm === 'NETS_FLASHPAY') {
      return { endpoint: '/api/payment', paymode: 'FLASHPAY', paymentMethod: 'NETS_FLASHPAY' };
    }
    if (norm === 'NETS_CARDS') {
      return { endpoint: '/api/payment', paymode: 'NETS', paymentMethod: 'NETS_CARDS' };
    }
    throw new Error(`Unsupported ECR3 payment mode: ${mode}`);
  }

  async executePayment({ mode, amount, ecrRef }) {
    const numAmt = Number(amount);
    if (!Number.isFinite(numAmt) || numAmt <= 0) {
      const err = new Error('Invalid ECR3 payment amount: must be greater than zero.');
      err.code = 'EINVALID_AMOUNT';
      throw err;
    }
    if (this.lastUnresolved) {
      const err = new Error('Previous ECR3 transaction outcome is UNKNOWN. Manual verification required.');
      err.code = 'EUNRESOLVED_TRANSACTION';
      err.unresolved = this.lastUnresolved;
      throw err;
    }

    const cleanRef = String(ecrRef || `POS${Date.now()}`).replace(/^POS_|^QS_|^SPLIT_/, '').slice(-12);
    const { endpoint, paymode, paymentMethod } = this._mapMode(mode);
    const { timeoutMs } = this._bridgeConfig();

    return this._runSerialized(async () => {
      this.isProcessing = true;
      let dispatchedToBridge = false;
      const startedAtMs = Date.now();
      try {
        await this.ensureBridgeRunning();
        const reqPayload = { amount: numAmt, paymode, reference: cleanRef };
        console.log(`[ECR3_BRIDGE_PAYMENT_DISPATCH] ${new Date(startedAtMs).toISOString()} Endpoint=${endpoint}, TimeoutMs=${timeoutMs}, Payload=${JSON.stringify(reqPayload)}`);
        dispatchedToBridge = true;
        const { data } = await this._fetchJson(endpoint, {
          method: 'POST',
          body: reqPayload,
          timeoutMs,
        });
        const elapsedMs = Date.now() - startedAtMs;
        console.log(`[ECR3_BRIDGE_PAYMENT_RESPONSE] ElapsedMs=${elapsedMs}, Endpoint=${endpoint}, Response=${JSON.stringify(data)}`);
        this.lastCompletedResults.set(cleanRef, { data, elapsedMs, completedAt: new Date().toISOString() });

        const outcome = String(data?.outcome || 'UNKNOWN').toUpperCase();
        const hostCode = String(data?.hostCode || '').trim();
        const approvalCode = String(data?.approvalCode || '').trim();
        const isConclusiveApproval = outcome === 'APPROVED' && (hostCode === '00' || approvalCode.length > 0);

        if (isConclusiveApproval) {
          return {
            isApproved: true,
            terminalType: 'ECR3',
            paymentType: paymentMethod,
            amount: numAmt,
            ecrRef: data.merchantRef || cleanRef,
            approvalCode,
            hostResponseCode: hostCode || '00',
            responseCode: hostCode || '00',
            responseDescription: data.message || 'Approved',
            rrn: data.rrn || '',
            stan: data.stan || '',
            terminalId: data.tid || '',
            merchantId: data.mid || '',
            cardLabel: data.cardName || '',
            fields: data.fields || {},
            rawReply: data.replyJson || '',
            rawHex: '',
          };
        }

        if (outcome === 'DECLINED') {
          return {
            isApproved: false,
            terminalType: 'ECR3',
            paymentType: paymentMethod,
            amount: numAmt,
            ecrRef: data.merchantRef || cleanRef,
            approvalCode: '',
            hostResponseCode: hostCode,
            responseCode: hostCode || 'DECLINED',
            responseDescription: data.message || 'Transaction Declined',
            approvalReason: data.message || 'Transaction Declined',
            rrn: data.rrn || '',
            stan: data.stan || '',
            terminalId: data.tid || '',
            merchantId: data.mid || '',
            fields: data.fields || {},
            rawReply: data.replyJson || '',
            rawHex: '',
          };
        }

        // UNKNOWN or ERROR -> never treat as DECLINED, never retry automatically
        this._saveUnresolved({
          terminalType: 'ECR3',
          paymentType: paymentMethod,
          amount: numAmt,
          ecrRef: data?.merchantRef || cleanRef,
          outcome,
          message: data?.message || 'Unknown ECR3 terminal outcome',
          timestamp: new Date().toISOString(),
        });
        const unkErr = new Error(this.lastUnresolved.message);
        unkErr.code = 'ERECONCILIATIONREQUIRED';
        unkErr.isUncertain = true;
        unkErr.unresolved = this.lastUnresolved;
        throw unkErr;
      } catch (err) {
        if (err.code === 'ERECONCILIATIONREQUIRED') throw err;
        if (!dispatchedToBridge) {
          console.warn(`[ECR3_BRIDGE_NOT_SENT] Payment NOT_SENT (${err.message}).`);
          err.code = err.code || 'EBRIDGE_UNAVAILABLE';
          err.notSent = true;
          err.status = 'NOT_SENT';
          throw err;
        }
        // Network/abort/bridge error after dispatch -> UNKNOWN
        this._saveUnresolved({
          terminalType: 'ECR3',
          paymentType: paymentMethod,
          amount: numAmt,
          ecrRef: cleanRef,
          outcome: 'UNKNOWN',
          message: err.message || 'ECR3 Bridge communication error',
          timestamp: new Date().toISOString(),
        });
        const unkErr = new Error(this.lastUnresolved.message);
        unkErr.code = 'ERECONCILIATIONREQUIRED';
        unkErr.isUncertain = true;
        unkErr.unresolved = this.lastUnresolved;
        throw unkErr;
      } finally {
        this.isProcessing = false;
      }
    });
  }
  getLastCompletedResult(ecrRef) {
    const cleanRef = String(ecrRef || '').replace(/^POS_|^QS_|^SPLIT_/, '').slice(-12);
    return this.lastCompletedResults.get(cleanRef) || null;
  }
}

module.exports = NetsEcr3BridgeService;
