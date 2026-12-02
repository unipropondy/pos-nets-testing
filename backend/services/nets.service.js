const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
const { getPool, poolPromise } = require('../config/db');
const {
  buildNetsFrame,
  parseNetsFrame,
  calculateLrc,
  formatAmount,
  fromBcd2,
  getNetsResponseDescription,
  sanitizeFieldsForLogging,
  sanitizeRawHex,
} = require('../utils/netsProtocol');

const CONFIG_FILE_PATH = path.join(__dirname, '../config/netsConfig.json');
const ECN_FILE_PATH = path.join(__dirname, '../config/netsEcn.json');
const UNRESOLVED_FILE_PATH = process.env.NETS_UNRESOLVED_FILE_PATH || path.join(__dirname, '../config/netsUnresolved.json');
const AUDIT_FILE_PATH = process.env.NETS_AUDIT_FILE_PATH || path.join(__dirname, '../config/netsAuditHistory.json');

// POS-013 / POS-014 Dual Independent State Machines
const COMM_STATES = {
  CONNECTED: 'CONNECTED',
  DISCONNECTED: 'DISCONNECTED',
  RECONNECTING: 'RECONNECTING',
  TCP_REACHABLE: 'TCP_REACHABLE',
  RECONCILING: 'RECONCILING',
  ECR_NOT_READY: 'ECR_NOT_READY',
  VERIFYING_ECR: 'VERIFYING_ECR',
  READY: 'READY',
  UNRESOLVED_TRANSACTION: 'UNRESOLVED_TRANSACTION',
  FAILED: 'FAILED',
};

const RECON_STATES = {
  PAYMENT_PENDING: 'PAYMENT_PENDING',
  PAYMENT_UNRESOLVED: 'PAYMENT_UNRESOLVED',
  RECONCILIATION_PENDING: 'RECONCILIATION_PENDING',
  RECONCILING_POS013: 'RECONCILING_POS013',
  RECONCILING_POS014: 'RECONCILING_POS014',
  APPROVED: 'APPROVED',
  DECLINED: 'DECLINED',
  CANCELLED: 'CANCELLED',
  UNRESOLVED: 'UNRESOLVED',
};

class NetsService {
  constructor() {
    this.config = this.loadConfig();
    this.currentEcn = this.loadEcn();
    this.unresolvedTransactions = this.loadUnresolvedTransactions();
    // Maintain unresolvedTransaction getter/setter compatibility pointing to latest unresolved record
    this.activeSocket = null;
    this.isProcessing = false;
    this.isRecoveryInProgress = false;
    this.lastTransaction = null;
    this.ecnLock = false;
    this._socketMutexQueue = Promise.resolve();

    // Independent Communication State Machine
    this.commState = COMM_STATES.READY;
    this.commDetails = {
      state: COMM_STATES.READY,
      lastDisconnectedAt: null,
      lastConnectedAt: new Date().toISOString(),
      disconnectReason: null,
      fc55ValidatedAt: null,
    };
    this.isCommRecoveryInProgress = false;
    this._commRecoveryPromise = null;
    this._autoLinkRecoveryPromise = null;
    this._persistentLinkTimer = null;
    if (process.env.NODE_ENV !== 'test') {
      this.startPersistentLinkMonitor();
    }
    this.lastFc55ErrorCode = null;
    this.onCommStateChange = null;

    // Independent Payment Reconciliation State Machine
    this.reconState = RECON_STATES.UNRESOLVED;
    this.reconDetails = {
      state: RECON_STATES.UNRESOLVED,
      ecn: null,
      ecrRef: null,
      amount: null,
      updatedAt: new Date().toISOString(),
    };

    // POS-001: Automatic TMS Trigger & Terminal Lifecycle State
    // Status can be: 'idle' | 'pending' | 'triggered' | 'terminal_rebooting' | 'ready' | 'failed' | 'timed_out'
    this.tmsStatus = {
      status: 'idle', // 'idle' | 'pending' | 'triggered' | 'terminal_rebooting' | 'ready' | 'failed' | 'timed_out'
      statusText: 'Terminal Ready',
      lastSettlementEcn: null,
      lastSettlementTime: null,
      tmsEcn: null,
      tmsTriggerTime: null,
      terminalRebootStartTime: null,
      terminalReadyTime: null,
      pollCount: 0,
      error: null,
      terminalInfo: null,
    };
    this.isTmsUpdating = false;
    this.tmsPollTimeoutTimer = null;
    this.onTmsStateChange = null;

    // Log startup diagnostics
    this.logStartupDiagnostics();

    // Startup Auto-Recovery: If persisted unresolved transactions exist on server start,
    // schedule transparent automatic reconciliation once network/terminal is ready
    if (this.unresolvedTransactions && this.unresolvedTransactions.length > 0 && process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'physical_test') {
      console.warn(`[NetsService] [STARTUP_AUTO_RECOVERY] Found ${this.unresolvedTransactions.length} unresolved transaction(s). Scheduling automatic recovery in 3000ms...`);
      setTimeout(() => {
        this.reconcileTransactionAutomatically().catch((err) => {
          console.warn(`[NetsService] [STARTUP_AUTO_RECOVERY] Background recovery attempt: ${err.message}`);
        });
      }, 3000);
    }
  }

  /**
   * Logs runtime diagnostics describing the active workspace process,
   * config paths, timeouts, and recovery engine versions.
   */
  logStartupDiagnostics() {
    const pkgVersion = (() => {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
        return pkg.version || 'unknown';
      } catch {
        return 'unknown';
      }
    })();

    console.log('================================================================');
    console.log('🚀 [NetsService] Active Workspace Runtime Diagnostics');
    console.log(`   - Backend Source Dir       : ${__dirname}`);
    console.log(`   - Application Version      : v${pkgVersion}`);
    console.log(`   - NETS Config File Path    : ${CONFIG_FILE_PATH}`);
    console.log(`   - Terminal IP / Port       : ${this.config.terminalIp}:${this.config.terminalPort}`);
    console.log(`   - Financial Timeout        : ${this.config.financialTimeoutMs}ms (${this.config.financialTimeoutMs / 1000}s)`);
    console.log(`   - Admin Timeout            : ${this.config.adminTimeoutMs}ms (${this.config.adminTimeoutMs / 1000}s)`);
    console.log(`   - ECR Ref Field Code       : ${this.config.ecrRefFieldCode || 'HD'}`);
    console.log(`   - POS-014 Same-ECN Recovery: ${this.config.autoRetryWithSameEcn ? 'ENABLED (Primary)' : 'DISABLED'}`);
    console.log(`   - POS-013 FC56 Recovery    : ${this.config.lastApprovedQueryOnTimeout ? 'ENABLED (Fallback)' : 'DISABLED'}`);
    console.log(`   - Active Unresolved Records: ${this.unresolvedTransactions.length}`);
    console.log(`   - Current Persisted ECN    : ${this.getCurrentEcn()}`);
    console.log('================================================================');
  }

  loadConfig() {
    let cfg = {};
    try {
      if (fs.existsSync(CONFIG_FILE_PATH)) {
        const raw = fs.readFileSync(CONFIG_FILE_PATH, 'utf8');
        cfg = JSON.parse(raw);
      }
    } catch (err) {
      console.error('[NetsService] Error loading config:', err.message);
    }
    // Default UAT / LAN settings
    // Ensure config from file has valid numeric financialTimeoutMs of at least 90000ms
    if (cfg && cfg.financialTimeoutMs && (typeof cfg.financialTimeoutMs !== 'number' || cfg.financialTimeoutMs < 90000)) {
      console.warn('[NetsService] [CONFIG WARNING] Loaded financialTimeoutMs was below required 90000ms. Overriding to 90000ms.');
      cfg.financialTimeoutMs = 90000;
    }
    const merged = {
      terminalIp: '192.168.9.38',
      terminalPort: 7500,
      financialTimeoutMs: 90000, // 90 seconds for payment/pin entry (POS-013 / POS-014)
      adminTimeoutMs: 35000,       // 35 seconds for admin/status
      connectionTimeoutMs: 10000,  // 10s TCP connect timeout
      merchantId: '',
      terminalId: '',
      ecrRefFieldCode: 'HS',       // Mandatory 'HS' per DBS UAT requirement (configurable to 'HD')
      autoRetryWithSameEcn: true,
      lastApprovedQueryOnTimeout: true,
      // POS-013: Bounded LAN recovery settings
      recoveryInitialDelayMs: 4000, // 4s wait to allow LAN link restoration and terminal ECR reset
      recoveryRetryDelayMs: 2000,   // 2s between connection retries
      recoveryMaxRetries: 2,         // Maximum 2 additional retries (3 attempts total)
      ...cfg,
    };

    // Explicit UAT-only environment override for controlled timeout testing
    if (process.env.NETS_UAT_FINANCIAL_TIMEOUT_MS) {
      const uatTimeout = parseInt(process.env.NETS_UAT_FINANCIAL_TIMEOUT_MS, 10);
      if (!isNaN(uatTimeout) && uatTimeout > 0) {
        console.warn(`[NetsService] [UAT OVERRIDE] Active financialTimeoutMs overridden by env NETS_UAT_FINANCIAL_TIMEOUT_MS: ${uatTimeout}ms (Config was: ${merged.financialTimeoutMs}ms)`);
        merged.financialTimeoutMs = uatTimeout;
      }
    }

    return merged;
  }

  /**
   * Identifies the network interface used to communicate with the Ingenico terminal.
   * Matches local IPv4 network interfaces against the subnet of terminalIp.
   * On Windows, also tracks physical adapter names (e.g. Ethernet, Wi-Fi).
   */
  getTerminalNetworkInterface() {
    const terminalIp = this.config.terminalIp || '192.168.0.170';
    const ipParts = terminalIp.split('.');
    const subnetPrefix3 = ipParts.slice(0, 3).join('.'); // e.g. '192.168.0'
    const subnetPrefix2 = ipParts.slice(0, 2).join('.'); // e.g. '192.168'

    const ifaces = os.networkInterfaces();
    let bestMatch = null;

    // Check for exact /24 subnet match
    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!Array.isArray(addrs)) continue;
      for (const a of addrs) {
        if (a.family === 'IPv4' && !a.internal) {
          if (a.address.startsWith(subnetPrefix3)) {
            return {
              name,
              ip: a.address,
              netmask: a.netmask,
              mac: a.mac,
              subnet: subnetPrefix3,
            };
          } else if (a.address.startsWith(subnetPrefix2) && !bestMatch) {
            bestMatch = {
              name,
              ip: a.address,
              netmask: a.netmask,
              mac: a.mac,
              subnet: subnetPrefix2,
            };
          }
        }
      }
    }

    if (bestMatch) return bestMatch;

    // If no subnet match found, fallback to first non-internal IPv4 interface or default Ethernet/Wi-Fi
    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!Array.isArray(addrs)) continue;
      for (const a of addrs) {
        if (a.family === 'IPv4' && !a.internal) {
          return {
            name,
            ip: a.address,
            netmask: a.netmask,
            mac: a.mac,
            subnet: 'default',
          };
        }
      }
    }

    return { name: 'Ethernet', ip: 'unknown', netmask: 'unknown', mac: 'unknown', subnet: 'unknown' };
  }

  /**
   * Starts real-time physical link-state monitoring during an in-flight financial payment.
   * Returns a linkController with:
   * - isDisconnectObserved(): boolean
   * - stop(): function
   * - getDisconnectDetails(): Object
   */
  startPaymentLinkMonitor({ ecn, ecrRef, requestId, adapterName, onDisconnectObserved }) {
    const targetAdapter = adapterName || this.getTerminalNetworkInterface().name;
    let disconnectObserved = false;
    let disconnectEvent = null;
    let isStopped = false;

    console.log(`[${new Date().toISOString()}] [LINK_MONITOR_START] Payment RequestID=${requestId}, ECN=${ecn}, Ref=${ecrRef}, TargetAdapter=${targetAdapter}`);

    // Initial state check
    const checkState = () => {
      try {
        const ifaces = os.networkInterfaces();
        const activeAddrs = ifaces[targetAdapter];
        // If the adapter is unplugged or down, activeAddrs will either be undefined or have no IPv4 address
        const hasIpv4 = Array.isArray(activeAddrs) && activeAddrs.some(a => a.family === 'IPv4' && !a.internal);
        return { isUp: hasIpv4, activeAddrs };
      } catch (err) {
        return { isUp: false, error: err.message };
      }
    };

    let lastKnownUp = checkState().isUp;

    const intervalTimer = setInterval(() => {
      if (isStopped) return;
      const { isUp } = checkState();

      if (lastKnownUp && !isUp) {
        // Physical link down detected!
        lastKnownUp = false;
        if (!disconnectObserved) {
          disconnectObserved = true;
          disconnectEvent = {
            timestamp: new Date().toISOString(),
            adapter: targetAdapter,
            ecn,
            ecrRef,
            requestId,
          };
          console.error(`[${new Date().toISOString()}] [NETWORK_LINK_DOWN] Payment RequestID=${requestId}, ECN=${ecn}, Ref=${ecrRef}, Adapter=${targetAdapter}: Physical link-down / disconnect detected!`);
          console.error(`[${new Date().toISOString()}] [PAYMENT_DISCONNECT_LATCHED] Payment RequestID=${requestId}, ECN=${ecn}, Ref=${ecrRef}, Adapter=${targetAdapter}: Permanent disconnectObserved flag latched true.`);
          if (onDisconnectObserved) {
            try { onDisconnectObserved(disconnectEvent); } catch (_) { }
          }
        }
      } else if (!lastKnownUp && isUp) {
        // Link up detected (reconnection)
        lastKnownUp = true;
        console.warn(`[${new Date().toISOString()}] [NETWORK_LINK_UP] Payment RequestID=${requestId}, ECN=${ecn}, Ref=${ecrRef}, Adapter=${targetAdapter}: Physical link-up / reconnect detected.`);
        setImmediate(() => this.handleNetworkLinkRestored('PAYMENT_LINK_MONITOR').catch(() => {}));
      }
    }, 250); // High-frequency 250ms polling

    return {
      get isDisconnectObserved() {
        return disconnectObserved;
      },
      setDisconnectObserved(val, reason = 'EXTERNAL_SIGNAL') {
        if (!disconnectObserved && val) {
          disconnectObserved = true;
          disconnectEvent = {
            timestamp: new Date().toISOString(),
            adapter: targetAdapter,
            ecn,
            ecrRef,
            requestId,
            reason,
          };
          console.error(`[${new Date().toISOString()}] [NETWORK_LINK_DOWN] [${reason}] Payment RequestID=${requestId}, ECN=${ecn}, Ref=${ecrRef}, Adapter=${targetAdapter}: Link-down detected!`);
          console.error(`[${new Date().toISOString()}] [PAYMENT_DISCONNECT_LATCHED] [${reason}] Payment RequestID=${requestId}, ECN=${ecn}, Ref=${ecrRef}, Adapter=${targetAdapter}: Permanent disconnectObserved flag latched true.`);
          if (onDisconnectObserved) {
            try { onDisconnectObserved(disconnectEvent); } catch (_) { }
          }
        }
      },
      getDisconnectDetails() {
        return disconnectEvent;
      },
      stop() {
        isStopped = true;
        clearInterval(intervalTimer);
        console.log(`[${new Date().toISOString()}] [LINK_MONITOR_STOP] Payment RequestID=${requestId}, ECN=${ecn}, Ref=${ecrRef}, Final disconnectObserved=${disconnectObserved}`);
      },
    };
  }

  saveConfig(newConfig) {
    this.config = { ...this.config, ...newConfig };
    try {
      const dir = path.dirname(CONFIG_FILE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(CONFIG_FILE_PATH, JSON.stringify(this.config, null, 2), 'utf8');
      console.log('[NetsService] Configuration updated:', this.config);
      return this.config;
    } catch (err) {
      console.error('[NetsService] Error saving config:', err.message);
      throw err;
    }
  }

  loadEcn() {
    try {
      if (fs.existsSync(ECN_FILE_PATH)) {
        const raw = fs.readFileSync(ECN_FILE_PATH, 'utf8');
        const data = JSON.parse(raw);
        return parseInt(data.ecn, 10) || 1;
      }
    } catch (err) {
      console.error('[NetsService] Error loading ECN:', err.message);
    }
    return 1;
  }

  saveEcn(ecn) {
    this.currentEcn = ecn;
    try {
      const dir = path.dirname(ECN_FILE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(ECN_FILE_PATH, JSON.stringify({ ecn, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
    } catch (err) {
      console.error('[NetsService] Error saving ECN:', err.message);
    }
  }

  getUnresolvedFilePath() {
    return process.env.NETS_UNRESOLVED_FILE_PATH || path.join(__dirname, '../config/netsUnresolved.json');
  }

  getAuditFilePath() {
    return process.env.NETS_AUDIT_FILE_PATH || path.join(__dirname, '../config/netsAuditHistory.json');
  }

  /**
   * Appends a transaction record to the permanent NETS audit history.
   * Preserves confirmed cancellations, reconciled transactions, and resolved locks.
   *
   * @param {Object} record
   */
  recordAuditHistory(record) {
    if (!record) return;
    try {
      const filePath = this.getAuditFilePath();
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      let history = [];
      if (fs.existsSync(filePath)) {
        try {
          const raw = fs.readFileSync(filePath, 'utf8');
          history = JSON.parse(raw);
          if (!Array.isArray(history)) history = [];
        } catch (_) {
          history = [];
        }
      }

      const entry = {
        ...record,
        recordedAt: new Date().toISOString(),
      };

      // Keep latest 500 audit entries
      history.unshift(entry);
      if (history.length > 500) history.pop();

      fs.writeFileSync(filePath, JSON.stringify(history, null, 2), 'utf8');
      console.log(`[NetsService] [AUDIT] Transaction recorded in audit history: ECN=${entry.ecn || entry.originalEcn}, Status=${entry.status || (entry.isApproved ? 'APPROVED' : 'DECLINED/CANCELLED')}, Ref=${entry.ecrRef}`);
    } catch (err) {
      console.error('[NetsService] Error recording audit history:', err.message);
    }
  }

  /**
   * Retrieves permanent NETS audit history.
   */
  getAuditHistory() {
    try {
      const filePath = this.getAuditFilePath();
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf8');
        const history = JSON.parse(raw);
        return Array.isArray(history) ? history : [];
      }
    } catch (err) {
      console.error('[NetsService] Error reading audit history:', err.message);
    }
    return [];
  }

  get unresolvedTransaction() {
    if (!this.unresolvedTransactions || this.unresolvedTransactions.length === 0) return null;
    return this.unresolvedTransactions[0];
  }

  set unresolvedTransaction(val) {
    if (!val) {
      this.unresolvedTransactions = [];
    } else {
      if (!Array.isArray(this.unresolvedTransactions)) this.unresolvedTransactions = [];
      const idx = this.unresolvedTransactions.findIndex(t => t.ecn === val.ecn || t.originalEcn === val.originalEcn);
      if (idx >= 0) {
        this.unresolvedTransactions[idx] = val;
      } else {
        this.unresolvedTransactions.unshift(val);
      }
    }
  }

  loadUnresolvedTransactions() {
    try {
      const filePath = this.getUnresolvedFilePath();
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf8').trim();
        if (!raw) {
          console.warn(`[NetsService] Warning: ${filePath} is empty. Retaining cached in-memory unresolved records if any.`);
          return Array.isArray(this.unresolvedTransactions) ? [...this.unresolvedTransactions] : [];
        }

        let data;
        try {
          data = JSON.parse(raw);
        } catch (parseErr) {
          console.error(`[NetsService] [CRITICAL_CORRUPT_JSON] Failed to parse ${filePath}: ${parseErr.message}`);
          console.error(`[NetsService] [SAFETY_LOCK] Corrupted JSON MUST NOT be silently treated as empty! Retaining cached unresolved records.`);
          // Check for backup file if available
          const backupPath = filePath + '.bak';
          if (fs.existsSync(backupPath)) {
            try {
              const bakRaw = fs.readFileSync(backupPath, 'utf8').trim();
              if (bakRaw) {
                const bakData = JSON.parse(bakRaw);
                console.warn(`[NetsService] [SAFETY_LOCK] Restored unresolved records from valid backup ${backupPath}.`);
                data = bakData;
              }
            } catch (bakErr) {
              console.error(`[NetsService] Backup file also invalid: ${bakErr.message}`);
            }
          }

          if (!data) {
            // Retain in-memory cache to never lose unresolved status or bypass payment barrier
            if (Array.isArray(this.unresolvedTransactions) && this.unresolvedTransactions.length > 0) {
              return [...this.unresolvedTransactions];
            }
            // Return synthetic lock to prevent financial payment bypass until manual review
            return [{
              ecn: 'CORRUPTED_FILE_LOCK',
              status: 'UNRESOLVED',
              unresolvedReason: `Unresolved records file ${filePath} is corrupted: ${parseErr.message}. Payments locked for safety.`,
            }];
          }
        }

        if (Array.isArray(data)) {
          const valid = data.filter(d => d && d.ecn && (d.status === 'UNRESOLVED' || d.status === 'RECOVERY_IN_PROGRESS'));
          if (valid.length > 0) {
            console.warn(`[NetsService] Loaded ${valid.length} PERSISTED unresolved transaction record(s)`);
          }
          this.unresolvedTransactions = valid;
          return valid;
        } else if (data && data.ecn && (data.status === 'UNRESOLVED' || data.status === 'RECOVERY_IN_PROGRESS')) {
          console.warn(`[NetsService] Loaded single PERSISTED unresolved transaction lock: ECN=${data.ecn}`);
          this.unresolvedTransactions = [data];
          return [data];
        }
      }
    } catch (err) {
      console.error('[NetsService] Error loading unresolved transactions:', err.message);
      if (Array.isArray(this.unresolvedTransactions) && this.unresolvedTransactions.length > 0) {
        return [...this.unresolvedTransactions];
      }
    }
    return [];
  }

  loadUnresolvedTransaction() {
    const list = this.loadUnresolvedTransactions();
    return list.length > 0 ? list[0] : null;
  }

  saveUnresolvedTransactions(unresolvedList) {
    this.unresolvedTransactions = Array.isArray(unresolvedList) ? unresolvedList : (unresolvedList ? [unresolvedList] : []);
    try {
      const filePath = this.getUnresolvedFilePath();
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

      const tempFilePath = `${filePath}.tmp.${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const backupFilePath = `${filePath}.bak`;

      if (this.unresolvedTransactions.length > 0) {
        const serialized = JSON.stringify(this.unresolvedTransactions, null, 2);
        // Pre-validate serialization before writing
        JSON.parse(serialized);

        // Atomic write: write to temp file first, fsync, then rename
        fs.writeFileSync(tempFilePath, serialized, 'utf8');

        // Maintain backup of previous valid file
        if (fs.existsSync(filePath)) {
          try {
            fs.copyFileSync(filePath, backupFilePath);
          } catch (_) { }
        }

        fs.renameSync(tempFilePath, filePath);
        console.warn(`[NetsService] [POS-013] [ATOMIC_PERSIST] Persisted ${this.unresolvedTransactions.length} unresolved transaction record(s) via atomic rename. Latest ECN=${this.unresolvedTransactions[0]?.ecn}`);
      } else {
        // Safe clear: write empty array atomically instead of unlinking to preserve file existence
        const serialized = JSON.stringify([], null, 2);
        fs.writeFileSync(tempFilePath, serialized, 'utf8');
        fs.renameSync(tempFilePath, filePath);
        console.log(`[NetsService] [POS-013] [ATOMIC_PERSIST] Unresolved transaction state CLEARED from persistence (empty array written atomically).`);
      }
    } catch (err) {
      console.error('[NetsService] [ATOMIC_PERSIST_ERROR] Error persisting unresolved transactions:', err.message);
    }
  }

  saveUnresolvedTransaction(unresolvedData) {
    if (!unresolvedData) {
      this.saveUnresolvedTransactions([]);
      return;
    }
    const currentList = this.loadUnresolvedTransactions();
    const existingIndex = currentList.findIndex(t => (t.ecn && t.ecn === unresolvedData.ecn) || (t.originalEcn && t.originalEcn === unresolvedData.originalEcn));
    if (existingIndex >= 0) {
      currentList[existingIndex] = unresolvedData;
    } else {
      currentList.unshift(unresolvedData);
    }
    this.saveUnresolvedTransactions(currentList);
  }

  getUnresolvedTransactions() {
    return Array.isArray(this.unresolvedTransactions) ? [...this.unresolvedTransactions] : [];
  }

  getUnresolvedTransaction() {
    return this.unresolvedTransaction ? { ...this.unresolvedTransaction } : null;
  }

  /**
   * Verified administrative reconciliation clearing method.
   * Requires verified reconciliation evidence (e.g. matching terminal slip or confirmed approval code).
   * Supports targetEcn to clear a specific record when multiple exist.
   */
  clearUnresolvedTransactionWithEvidence(evidence = {}) {
    const currentList = this.loadUnresolvedTransactions();
    if (!currentList || currentList.length === 0) {
      return { success: true, message: 'No active unresolved transaction.' };
    }

    let targetRecord = null;
    let targetIndex = -1;

    if (evidence.targetEcn) {
      targetIndex = currentList.findIndex(t => t.ecn === evidence.targetEcn || t.originalEcn === evidence.targetEcn);
      if (targetIndex < 0) {
        throw new Error(`Target ECN mismatch: no unresolved transaction found with ECN=${evidence.targetEcn}`);
      }
      targetRecord = currentList[targetIndex];
    } else {
      targetIndex = 0;
      targetRecord = currentList[0];
    }

    if (!evidence || (!evidence.approvalCode && !evidence.reconciliationReason && !evidence.supervisorApproval)) {
      throw new Error('Administrative clearing requires verified reconciliation evidence (approvalCode, reconciliationReason, or supervisorApproval).');
    }

    console.log(`[NetsService] [POS-013] Clearing unresolved transaction ECN=${targetRecord.ecn} with evidence:`, evidence);
    this.recordAuditHistory({
      ...targetRecord,
      status: 'ADMIN_CLEARED_WITH_EVIDENCE',
      evidence,
      clearedAt: new Date().toISOString(),
    });

    currentList.splice(targetIndex, 1);
    this.saveUnresolvedTransactions(currentList);

    return {
      success: true,
      message: `Unresolved transaction ECN=${targetRecord.ecn} cleared successfully with evidence.`,
      clearedTransaction: targetRecord,
      remainingCount: currentList.length,
      evidence,
      clearedAt: new Date().toISOString(),
    };
  }

  /**
   * Multi-process & multi-instance safe atomic ECN generator.
   * Utilizes Microsoft SQL Server SEQUENCE / atomic counter table when database is online.
   * Preserves exact 12-digit zero-padded format.
   * Fails closed if SQL Server is unreachable, ensuring zero cross-process collision risk.
   * Never silently resets or rolls over.
   */
  async getNextEcnAsync() {
    let pool = getPool();
    if (!pool || !pool.connected) {
      try {
        pool = await poolPromise;
      } catch (_) { }
    }

    if (!pool || !pool.connected) {
      const dbErr = new Error('NETS ECN generation failed: Database connection is unavailable. Cannot guarantee cross-process unique ECN.');
      dbErr.code = 'ERR_NETS_ECN_DB_UNAVAILABLE';
      throw dbErr;
    }

    try {
      const query = `
        BEGIN TRANSACTION;
        DECLARE @nextEcn BIGINT;

        IF EXISTS (SELECT * FROM sys.sequences WHERE name = 'NetsEcnSequence')
        BEGIN
          SELECT @nextEcn = NEXT VALUE FOR dbo.NetsEcnSequence;
          UPDATE dbo.NetsEcnCounter
          SET CurrentEcn = @nextEcn, UpdatedAt = GETDATE()
          WHERE Id = 1;
        END
        ELSE
        BEGIN
          UPDATE dbo.NetsEcnCounter WITH (UPDLOCK, HOLDLOCK)
          SET CurrentEcn = CurrentEcn + 1,
              UpdatedAt = GETDATE()
          WHERE Id = 1;

          SELECT @nextEcn = CurrentEcn FROM dbo.NetsEcnCounter WHERE Id = 1;
        END

        COMMIT TRANSACTION;
        SELECT @nextEcn AS ecn;
      `;
      const res = await pool.request().query(query);
      if (res.recordset && res.recordset.length > 0 && res.recordset[0].ecn != null) {
        const val = parseInt(res.recordset[0].ecn, 10);
        if (val > 999999999999) {
          const limitErr = new Error('NETS ECN sequence has reached its maximum limit (999999999999). Rollover requires manual administrative authorization.');
          limitErr.code = 'ERR_NETS_ECN_MAX_LIMIT';
          throw limitErr;
        }
        this.saveEcn(val);
        return val.toString().padStart(12, '0');
      }
      throw new Error('Database returned empty or null ECN result');
    } catch (err) {
      if (err.message && err.message.includes('has reached its minimum or maximum value')) {
        const rolloverErr = new Error('NETS ECN sequence limit reached (999999999999). Rollover blocked to prevent duplicate ECN reuse.');
        rolloverErr.code = 'ERR_NETS_ECN_ROLLOVER_BLOCKED';
        throw rolloverErr;
      }
      throw new Error(`NETS atomic ECN generation failed: ${err.message}`);
    }
  }

  /**
   * Thread-safe sequential ECN generator for isolated test or single-process recovery.
   * Atomically increments ECN and persists it.
   */
  getNextEcn() {
    let next = (this.currentEcn >= 999999999999) ? 1 : this.currentEcn + 1;
    this.saveEcn(next);
    return next.toString().padStart(12, '0');
  }

  getCurrentEcn() {
    return this.currentEcn.toString().padStart(12, '0');
  }

  /**
   * Sends a framed packet over TCP to the NETS Ingenico DESK/5000 terminal and awaits full response.
   * Handles:
   * - 2-byte BCD length framing over Ethernet
   * - 0x15 NAK detection (Terminal Busy)
   * - Timeout and connection lifecycle
   *
   * @param {Buffer} frameBuffer
   * @param {number} timeoutMs
   * @param {Function} onProgress
   * @returns {Promise<{parsed: Object, rawHex: string}>}
   */
  async sendPacket(frameBuffer, timeoutMs = 35000, onProgress = null, context = {}) {
    // POS-014 Spec Enforcement: If this is a financial transaction or financial recovery,
    // strictly enforce that timeoutMs cannot be less than configured financialTimeoutMs (90000ms).
    const isFinancialTxn = context.isFinancial ||
      context.isRecovery ||
      ['01', '04', 'I0', '30'].includes(context.txnType) ||
      ['purchaseCard', 'purchaseQr', 'purchaseCreditCard', '_recoverWithSameEcn'].includes(context.flowName);

    if (isFinancialTxn && this.config.financialTimeoutMs) {
      if (timeoutMs < this.config.financialTimeoutMs) {
        console.warn('[' + new Date().toISOString() + '] [NETS Socket Lifecycle] Overriding timeoutMs ' + timeoutMs + 'ms to configured financialTimeoutMs ' + this.config.financialTimeoutMs + 'ms for financial context (' + (context.flowName || 'financial') + ')');
        timeoutMs = this.config.financialTimeoutMs;
      }
    }

    const { terminalIp, terminalPort, connectionTimeoutMs } = this.config;

    // Mutex Serialization: Ingenico ECR server is single-threaded on port 3000.
    // Ensure all sendPacket dispatches execute strictly one at a time.
    const executePacket = () => new Promise((resolve, reject) => {
      const socket = new net.Socket();
      this.activeSocket = socket;
      let responseBuffer = Buffer.alloc(0);
      let expectedTotalLength = null;
      let timer = null;
      let connectTimer = null;
      let isResolved = false;
      let requestDispatched = false;
      const startTime = Date.now();
      const timeoutDeadline = startTime + timeoutMs;
      const socketId = `SOCK_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      console.log('[' + new Date().toISOString() + '] [NETS Socket Lifecycle] [' + socketId + '] Init sendPacket: Flow=' + (context.flowName || 'N/A') + ', ECN=' + (context.ecn || 'N/A') + ', Ref=' + (context.ecrRef || 'N/A') + ', Amount=' + (context.amount || 'N/A') + ', TxnType=' + (context.txnType || 'N/A') + ', ConfiguredTimeoutMs=' + (this.config.financialTimeoutMs || 'N/A') + ', EffectiveTimeoutMs=' + timeoutMs + ', AbsoluteDeadline=' + new Date(timeoutDeadline).toISOString() + ' (' + timeoutDeadline + ')');

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (connectTimer) clearTimeout(connectTimer);
        try {
          socket.removeAllListeners();
          socket.destroy();
        } catch (_) { }
        if (this.activeSocket === socket) {
          this.activeSocket = null;
        }
      };

      const finishSuccess = (buf, remainingBuf = Buffer.alloc(0)) => {
        if (isResolved) return;
        isResolved = true;
        const duration = Date.now() - startTime;
        console.log(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] finishSuccess: duration=${duration}ms, bytes=${buf.length}, remaining=${remainingBuf.length}, ECN=${context.ecn || 'N/A'}, Ref=${context.ecrRef || 'N/A'}`);
        console.log(`[${new Date().toISOString()}] [NETS Socket] RX Frame Complete (${buf.length} bytes, remaining=${remainingBuf.length} bytes, duration=${duration}ms): ${sanitizeRawHex(buf.toString('hex'))}`);
        cleanup();
        try {
          const parsed = parseNetsFrame(buf, { context });
          resolve({ parsed, rawHex: buf.toString('hex'), remainingBytes: remainingBuf, socketId, duration });
        } catch (err) {
          console.error(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] RX Frame Parse Error: ${err.message}`);
          err.isUncertain = requestDispatched;
          err.requestDispatched = requestDispatched;
          reject(err);
        }
      };

      const finishError = (err) => {
        if (isResolved) return;
        isResolved = true;
        const duration = Date.now() - startTime;
        console.error(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] finishError: (${err.code || 'UNKNOWN'}, duration=${duration}ms, dispatched=${requestDispatched}, ECN=${context.ecn || 'N/A'}, Ref=${context.ecrRef || 'N/A'}): ${err.message}`);
        console.error(`[${new Date().toISOString()}] [NETS Socket] Error (${err.code || 'UNKNOWN'}, duration=${duration}ms, dispatched=${requestDispatched}): ${err.message}`);
        cleanup();
        err.requestDispatched = requestDispatched;
        reject(err);
      };

      // Connect timeout
      connectTimer = setTimeout(() => {
        const connErr = new Error(`Connection to NETS terminal at ${terminalIp}:${terminalPort} timed out after ${connectionTimeoutMs / 1000}s`);
        connErr.code = 'ETIMEDOUT';
        connErr.isConnectTimeout = true;
        connErr.requestDispatched = false;
        finishError(connErr);
      }, connectionTimeoutMs);

      // Total transaction timeout
      timer = setTimeout(() => {
        const elapsed = Date.now() - startTime;
        const timeoutErr = new Error(`Terminal communication timed out after ${timeoutMs / 1000} seconds (real elapsed: ${elapsed}ms)`);
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.isTimeout = true;
        timeoutErr.requestDispatched = requestDispatched;
        console.warn(`[${new Date().toISOString()}] [ORIGINAL_TIMEOUT] [${socketId}] ECN=${context.ecn || 'N/A'}, Ref=${context.ecrRef || 'N/A'}: Fired after ${elapsed}ms (configured: ${timeoutMs}ms, deadline was ${new Date(timeoutDeadline).toISOString()})`);
        finishError(timeoutErr);
      }, timeoutMs);

      socket.connect(terminalPort, terminalIp, () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }

        const connectDuration = Date.now() - startTime;
        console.log(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Event: 'connect' - TCP connection ESTABLISHED to ${terminalIp}:${terminalPort} (localPort=${socket.localPort}, took ${connectDuration}ms)`);
        console.log(`[${new Date().toISOString()}] [NETS Socket] Connected to terminal at ${terminalIp}:${terminalPort} (took ${connectDuration}ms)`);

        // Enable TCP Keep-Alive so network breaks / unplugged cables are detected by the OS stack quickly
        try {
          socket.setKeepAlive(true, 5000);
          socket.setNoDelay(true);
        } catch (kaErr) {
          console.warn(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Failed to setKeepAlive: ${kaErr.message}`);
        }

        // Keep socket timeout active for stalled responses instead of clearing it to 0
        socket.setTimeout(timeoutMs);

        if (onProgress) onProgress({ status: 'connected', message: `Connected to NETS terminal at ${terminalIp}:${terminalPort}` });

        socket.write(frameBuffer, (err) => {
          if (err) {
            const writeErr = new Error(`Failed to send data to terminal: ${err.message}`);
            writeErr.requestDispatched = false;
            console.error(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Write failed: ${err.message}`);
            console.error(`[${new Date().toISOString()}] [NETS Socket] Write failed: ${err.message}`);
            finishError(writeErr);
          } else {
            requestDispatched = true;
            console.log(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Event: 'write_success' - TX Buffer Dispatched (${frameBuffer.length} bytes) to ${terminalIp}:${terminalPort}, requestDispatched=true`);
            console.log(`[${new Date().toISOString()}] [NETS Socket] TX Buffer Dispatched (${frameBuffer.length} bytes) to ${terminalIp}:${terminalPort}`);
            if (onProgress) {
              const isRecoveryFlow = Boolean(context.isRecovery || context.triggerSource === 'AUTO_RECONCILIATION');
              onProgress({
                status: isRecoveryFlow ? 'recovering' : (isFinancialTxn ? 'waiting_card' : 'sent'),
                flowName: context.flowName,
                ecn: context.ecn,
                isFinancial: Boolean(isFinancialTxn),
                message: isRecoveryFlow
                  ? 'Checking Previous Transaction...'
                  : (isFinancialTxn
                    ? (context.isQr
                      ? 'Presenting QR code on terminal...'
                      : context.flowName === 'NETS Credit Card'
                        ? 'Please insert, swipe or tap Credit Card (Visa/Master/AMEX) on terminal...'
                        : context.flowName === 'NETS FlashPay'
                          ? 'Please tap NETS FlashPay card on terminal...'
                          : 'Please tap, insert NETS card on terminal...')
                    : 'Frame dispatched to terminal, awaiting response'),
              });
            }
          }
        });
      });

      socket.on('timeout', () => {
        const elapsed = Date.now() - startTime;
        console.warn(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Event: 'timeout' - Socket idle after ${elapsed}ms (configured=${timeoutMs}ms, requestDispatched=${requestDispatched})`);
        const timeoutErr = new Error(`NETS Terminal socket idle timed out after ${timeoutMs / 1000} seconds (real elapsed: ${elapsed}ms)`);
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.isTimeout = true;
        timeoutErr.requestDispatched = requestDispatched;
        console.warn(`[${new Date().toISOString()}] [ORIGINAL_TIMEOUT] [Socket Idle] ECN=${context.ecn || 'N/A'}, Ref=${context.ecrRef || 'N/A'}: Fired after ${elapsed}ms (configured: ${timeoutMs}ms, requestDispatched=${requestDispatched})`);
        finishError(timeoutErr);
      });

      socket.on('data', (chunk) => {
        responseBuffer = Buffer.concat([responseBuffer, chunk]);
        console.log(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Event: 'data' - Chunk received (+${chunk.length} bytes, cumulative=${responseBuffer.length} bytes, duration=${Date.now() - startTime}ms)`);
        console.log(`[${new Date().toISOString()}] [NETS Socket] RX chunk received (+${chunk.length} bytes, total=${responseBuffer.length} bytes)`);

        // CRITICAL SPEC REQUIREMENT: Section 2.2.2.2 - NAK Handling on Ethernet Mode
        // If terminal is busy, it returns a 1-byte 0x15 (NAK)
        if (responseBuffer.length === 1 && responseBuffer[0] === 0x15) {
          const nakErr = new Error('Terminal Busy (NAK 0x15 received from terminal)');
          nakErr.code = 'ETERMINALBUSY';
          nakErr.isNak = true;
          nakErr.requestDispatched = false;
          console.warn(`[${new Date().toISOString()}] [NETS Socket] NAK 0x15 received from terminal (Terminal Busy)`);
          return finishError(nakErr);
        }

        // BCD Length Header Parsing (First 2 bytes)
        // Uses protocol fromBcd2 helper for robust BCD decoding across all frame sizes (e.g. 1527 bytes for QR)
        if (expectedTotalLength === null && responseBuffer.length >= 2) {
          const bodyAndLrcLen = fromBcd2(responseBuffer, 0);
          if (bodyAndLrcLen > 0) {
            expectedTotalLength = bodyAndLrcLen + 2;
            console.log(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] BCD header parsed: bodyAndLrcLen=${bodyAndLrcLen}, expectedTotalLength=${expectedTotalLength}`);
            console.log(`[${new Date().toISOString()}] [NETS Socket] BCD header parsed: bodyAndLrcLen=${bodyAndLrcLen}, expectedTotalLength=${expectedTotalLength}`);
          }
        }

        // Complete Frame Received
        // Validate that full frame is present before passing to finishSuccess
        // Also checks if buffer has valid terminal frame terminating with LRC
        let isFrameComplete = false;
        let completeFrame = null;
        let remainingBuffer = Buffer.alloc(0);

        if (expectedTotalLength !== null && responseBuffer.length >= expectedTotalLength) {
          // If responseBuffer has reached or exceeded expectedTotalLength, check if LRC matches at expected or total
          const expectedSlice = responseBuffer.slice(0, expectedTotalLength);
          const expectedLrc = expectedSlice[expectedSlice.length - 1];
          const expectedCalcLrc = calculateLrc(expectedSlice.slice(2, expectedSlice.length - 1));

          if (expectedLrc === expectedCalcLrc) {
            isFrameComplete = true;
            completeFrame = expectedSlice;
            remainingBuffer = responseBuffer.slice(expectedTotalLength);
          } else {
            // Check if terminal included 1-2 extra bytes (e.g. 858 vs 856 BCD count) with LRC at end
            const totalLrc = responseBuffer[responseBuffer.length - 1];
            const totalCalcLrc = calculateLrc(responseBuffer.slice(2, responseBuffer.length - 1));
            if (totalLrc === totalCalcLrc) {
              isFrameComplete = true;
              completeFrame = responseBuffer;
              remainingBuffer = Buffer.alloc(0);
            } else if (responseBuffer.length >= expectedTotalLength + 2) {
              // Fallback to expectedTotalLength if extended check also fails
              isFrameComplete = true;
              completeFrame = expectedSlice;
              remainingBuffer = responseBuffer.slice(expectedTotalLength);
            }
          }
        }

        if (isFrameComplete && completeFrame) {
          if (remainingBuffer.length > 0) {
            console.log(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Preserved trailing ${remainingBuffer.length} bytes beyond complete frame`);
            console.log(`[${new Date().toISOString()}] [NETS Socket] Preserved trailing ${remainingBuffer.length} bytes beyond complete frame`);
          }
          finishSuccess(completeFrame, remainingBuffer);
        }
      });

      socket.on('end', () => {
        console.log(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Event: 'end' - Half-closed by remote terminal (received FIN), bufferLength=${responseBuffer.length}, duration=${Date.now() - startTime}ms`);
      });

      socket.on('error', (err) => {
        if (isResolved) return;
        console.error(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Event: 'error' - Code=${err.code || 'NONE'}, Message=${err.message}, duration=${Date.now() - startTime}ms, requestDispatched=${requestDispatched}`);
        if (!this.isCommRecoveryInProgress || ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(err.code)) {
          this.setCommState(COMM_STATES.DISCONNECTED, `Socket error ${err.code || 'UNKNOWN'}: ${err.message}`);
        } else {
          this.setCommState(COMM_STATES.ECR_NOT_READY, `Socket error during recovery ${err.code || 'UNKNOWN'}: ${err.message}`);
        }
        if (context && context.linkMonitor && requestDispatched) {
          context.linkMonitor.setDisconnectObserved(true, `SOCKET_ERROR_${err.code || 'UNKNOWN'}`);
        }
        const sockErr = new Error(`NETS Terminal socket error: ${err.message}`);
        sockErr.code = err.code || 'ESOCKET';
        sockErr.requestDispatched = requestDispatched;
        console.error(`[${new Date().toISOString()}] [ORIGINAL_SOCKET_ERROR] ECN=${context?.ecn || 'N/A'}, Ref=${context?.ecrRef || 'N/A'}: ${err.message} (code=${sockErr.code})`);
        finishError(sockErr);
      });

      socket.on('close', (hadError) => {
        if (isResolved) return;
        const duration = Date.now() - startTime;
        console.log(`[${new Date().toISOString()}] [NETS Socket Lifecycle] [${socketId}] Event: 'close' - hadError=${hadError}, bufferLength=${responseBuffer.length}, expectedTotalLength=${expectedTotalLength}, duration=${duration}ms, isResolved=${isResolved}`);
        console.log(`[${new Date().toISOString()}] [NETS Socket] Socket closed event: hadError=${hadError}, bufferLength=${responseBuffer.length}, expectedTotalLength=${expectedTotalLength}`);
        if (!isResolved) {
          if (!this.isCommRecoveryInProgress) {
            this.setCommState(COMM_STATES.DISCONNECTED, `Socket closed prematurely (hadError=${hadError})`);
          } else {
            this.setCommState(COMM_STATES.ECR_NOT_READY, `Socket closed prematurely during recovery (hadError=${hadError})`);
          }
        }
        if (context && context.linkMonitor && requestDispatched && !isResolved) {
          context.linkMonitor.setDisconnectObserved(true, 'SOCKET_CLOSED_PREMATURE');
        }
        if (!isResolved) {
          if (expectedTotalLength !== null && responseBuffer.length >= expectedTotalLength) {
            const completeFrame = responseBuffer.slice(0, expectedTotalLength);
            const remainingBuffer = responseBuffer.slice(expectedTotalLength);
            finishSuccess(completeFrame, remainingBuffer);
          } else {
            const closeErr = new Error(
              requestDispatched
                ? `Connection closed prematurely by NETS terminal after request dispatched (${responseBuffer.length} bytes received)`
                : 'Connection closed by terminal before request dispatched'
            );
            closeErr.code = 'EUNCERTAIN_SOCKET_CLOSED';
            closeErr.isPrematureClose = true;
            closeErr.requestDispatched = requestDispatched;
            finishError(closeErr);
          }
        }
      });
    });

    const runWithMutex = this._socketMutexQueue.then(executePacket, executePacket);
    this._socketMutexQueue = runWithMutex.catch(() => { });
    return runWithMutex;
  }

  /**
   * FC 55: Request Terminal Status
   */
  async requestTerminalStatus(options = {}) {
    if (this.isCommRecoveryInProgress) {
      const busyErr = new Error('Terminal communication recovery is currently active. Status request deferred.');
      busyErr.code = 'ECOMMRECOVERYACTIVE';
      throw busyErr;
    }

    if (this.commState !== COMM_STATES.READY) {
      const notReadyErr = new Error(`Terminal communication is not ready (current state: ${this.commState}). Status request blocked until verified via FC55 RC=00.`);
      notReadyErr.code = 'ECOMMUNICATIONNOTREADY';
      throw notReadyErr;
    }

    const ecn = await this.getNextEcnAsync();
    const frame = buildNetsFrame({
      ecn,
      functionCode: '55',
      versionCode: '01',
      fields: [],
    });

    const source = options.source || 'ADMIN_STATUS_POLL';
    const requestId = options.requestId || 'REQ_' + Date.now();
    console.log(`[${new Date().toISOString()}] [NetsService] Sending FC 55 (Status) ECN=${ecn}, Source=${source}, RequestID=${requestId}`);
    try {
      const res = await this.sendPacket(frame, this.config.adminTimeoutMs, null, {
        flowName: 'FC55_Terminal_Status',
        isFinancial: false,
        isAdministrative: true,
        ecn,
        source,
        requestId,
      });
      const isRcSuccess = res?.parsed?.responseCode === '00';
      const isFcMatch = res?.parsed?.functionCode === undefined || res?.parsed?.functionCode === '55';
      const isEcnMatch = res?.parsed?.ecn === undefined || res?.parsed?.ecn === ecn;
      const isLrcValid = res?.parsed?.isLrcValid !== undefined ? Boolean(res.parsed.isLrcValid) : true;
      const isReady = isRcSuccess && isFcMatch && isEcnMatch && isLrcValid;
      if (!isReady) {
        this.setCommState(COMM_STATES.ECR_NOT_READY, `FC55 returned RC=${res?.parsed?.responseCode}`);
      } else {
        this.setCommState(COMM_STATES.READY);
      }
      return {
        ecn,
        success: isReady,
        responseCode: res.parsed.responseCode,
        description: res.parsed.responseDescription,
        fields: res.parsed.fields,
        rawHex: res.rawHex,
        parsed: res.parsed,
      };
    } catch (err) {
      const isNetworkDown = err.isConnectTimeout || ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(err.code);
      this.setCommState(isNetworkDown ? COMM_STATES.DISCONNECTED : COMM_STATES.ECR_NOT_READY, err.message);
      throw err;
    }
  }

  /**
   * FC 56: Get Last Approved Transaction
   * Used for transaction inquiry and recovery
   * Allows passing an explicit ECN or generating a fresh atomic ECN
   */
  async getLastApprovedTransaction(explicitEcn = null, context = {}) {
    const ecn = explicitEcn || await this.getNextEcnAsync();
    const requestId = context.requestId || 'REQ_' + Date.now();
    const triggerSource = context.triggerSource || 'CASHIER_SECOND_PAY';
    const frame = buildNetsFrame({
      ecn,
      functionCode: '56',
      versionCode: '01',
      fields: [],
    });

    console.log(`[${new Date().toISOString()}] [RECOVERY_FC56_TX] Sending FC 56 (Last Approved) ECN=${ecn}, RequestID=${requestId}, Source=${triggerSource}`);
    const res = await this.sendPacket(frame, this.config.adminTimeoutMs, null, {
      flowName: 'FC56_Last_Approved',
      isFinancial: false,
      isRecovery: true,
      ecn,
      requestId,
      triggerSource,
    });
    return {
      ecn,
      success: res.parsed.responseCode === '00',
      responseCode: res.parsed.responseCode,
      description: res.parsed.responseDescription,
      approvalCode: res.parsed.approvalCode,
      fields: res.parsed.fields,
      rawHex: res.rawHex,
      parsed: res.parsed,
    };
  }

  /**
   * POS-014: On-Demand Pre-Purchase Reconciliation Check
   * When cashier initiates the next payment action:
   * 1. Inspect unresolved transaction records.
   * 2. If an unresolved transaction exists, reconcile it BEFORE creating/sending any new purchase.
   * 3. Uses same-ECN FC 30 retransmission (or FC 56) with original ECN, amount, and reference.
   * 4. If recovered as APPROVED:
   *    - Marks the original transaction APPROVED and clears unresolved state.
   *    - Returns the recovered approval immediately, preventing any second charge or duplicate purchase!
   * 5. If recovered as DECLINED / CANCELLED:
   *    - Clears the unresolved record so the cashier can proceed with the new payment.
   * 6. If terminal is unreachable or recovery fails with transport error:
   *    - Retains UNRESOLVED state and throws ERECONCILIATIONREQUIRED, blocking new payment.
   */
  /**
   * POS-014: Cashier-Initiated Pre-Purchase Reconciliation Check
   * When cashier explicitly clicks Pay again:
   * 1. Inspect unresolved transaction records.
   * 2. If an unresolved transaction exists:
   *    - Verify whether the incoming cashier payment context matches the unresolved transaction
   *      (e.g., matching ecrRef, matching tableId/orderId, or matching amount/source).
   *    - If it is for a completely DIFFERENT table or order, do NOT hijack into cashier second pay!
   *      Instead, return null so checkTerminalAvailabilityBeforePurchase blocks the new payment with
   *      EUNRESOLVED_TRANSACTION, preserving both records cleanly and directing the cashier/supervisor
   *      to the dedicated reconciliation workflow.
   * 3. Uses same-ECN FC 30 retransmission (or FC 56) with original ECN, amount, and reference.
   * 4. If recovered as APPROVED:
   *    - Marks the original transaction APPROVED and clears unresolved state.
   *    - Returns the recovered approval immediately, preventing any second charge or duplicate purchase!
   * 5. If recovered as DECLINED / CANCELLED:
   *    - Clears the unresolved record so the cashier can proceed with the new payment.
   * 6. If terminal is unreachable or recovery fails with transport error:
   *    - Retains UNRESOLVED state and throws ERECONCILIATIONREQUIRED, blocking new payment.
   */
  async reconcileUnresolvedBeforeNextPurchase(onProgress = null, context = {}) {
    const unresList = this.loadUnresolvedTransactions();
    if (!unresList || unresList.length === 0) {
      return null; // No unresolved transactions, proceed with new purchase
    }

    const pending = unresList[0];
    const originalEcn = pending.originalEcn || pending.ecn;
    const refNum = pending.ecrRef;
    const amount = pending.amount;
    const amountStr = pending.amountStr || formatAmount(amount);
    const flowName = pending.flowName || 'NETS Card';
    const txnType = pending.txnType || '01';
    const requestId = context.requestId || 'REQ_' + Date.now();
    const triggerSource = 'CASHIER_SECOND_PAY';
    const cashierActionToken = context.cashierActionToken || 'NONE';

    // Cross-Order & Cross-Table Hijack Protection:
    // Only attempt in-line Cashier Second-Pay reconciliation if the incoming payment request
    // actually corresponds to this unresolved transaction!
    // Check 1: ECR Reference matches
    const incomingRef = context.ecrRef ? String(context.ecrRef).trim() : '';
    const pendingRef = refNum ? String(refNum).trim() : '';
    const isSameRef = Boolean(incomingRef) && Boolean(pendingRef) && (
      incomingRef === pendingRef ||
      incomingRef.endsWith(pendingRef) ||
      pendingRef.endsWith(incomingRef)
    );

    // Check 2: Table ID matches (if tracked in unresolved record)
    const incomingTable = context.tableId ? String(context.tableId).trim() : '';
    const pendingTable = pending.tableId ? String(pending.tableId).trim() : '';
    const isSameTable = Boolean(incomingTable) && Boolean(pendingTable) && (incomingTable === pendingTable);

    // Check 3: Explicit test or same context flag
    const isExplicitReconcile = Boolean(context.reconcileTargetEcn === originalEcn);

    // If context specifies another order or table that does NOT match the pending record,
    // do NOT hijack into cashier second pay! Let checkTerminalAvailabilityBeforePurchase block it.
    const hasOrderContext = Boolean(incomingRef || incomingTable);
    const isContextMatched = isSameRef || isSameTable || isExplicitReconcile;

    if (hasOrderContext && !isContextMatched) {
      console.warn(`[${new Date().toISOString()}] [RECONCILIATION_ORDER_MISMATCH] New payment request (Ref=${incomingRef || 'NONE'}, Table=${incomingTable || 'NONE'}, Amt=${context.amount}) does not match unresolved transaction (ECN=${originalEcn}, Ref=${pendingRef}, Table=${pendingTable || 'NONE'}, Amt=${amount}). Bypassing CASHIER_SECOND_PAY hijack; blocking via EUNRESOLVED_TRANSACTION.`);
      return null;
    }

    console.log(`[${new Date().toISOString()}] [CASHIER_SECOND_PAY] RequestID=${requestId}, Source=${triggerSource}, Token=${cashierActionToken}, Amount=${amount}, ECRRef=${refNum}, ECN=${originalEcn}`);
    console.log(`[${new Date().toISOString()}] [MANUAL_RECONCILIATION_STARTED] RequestID=${requestId}, Source=${triggerSource}, Token=${cashierActionToken}: Detected pending unresolved transaction (ECN=${originalEcn}, Ref=${refNum}, Amt=${amount}). Initiating reconciliation before allowing new purchase...`);
    console.log(`[${new Date().toISOString()}] [CASHIER_EXPLICIT_PAY_CLICK] RequestID=${requestId}, Source=${triggerSource}, Token=${cashierActionToken}, Amount=${amount}, ECRRef=${refNum}, ECN=${originalEcn}`);
    console.log(`[${new Date().toISOString()}] [MANUAL_RECONCILIATION_START] RequestID=${requestId}, Source=${triggerSource}, Token=${cashierActionToken}: Detected pending unresolved transaction (ECN=${originalEcn}, Ref=${refNum}, Amt=${amount}). Initiating reconciliation before allowing new purchase...`);
    console.warn(`[${new Date().toISOString()}] [RECONCILIATION_TRIGGER] RequestID=${requestId}, Source=${triggerSource}, Token=${cashierActionToken}: Detected pending unresolved transaction (ECN=${originalEcn}, Ref=${refNum}, Amt=${amount}). Reconciling prior transaction before allowing new purchase...`);
    console.warn(`[${new Date().toISOString()}] [NetsService] [POS-014] Next payment action detected pending unresolved transaction (ECN=${originalEcn}, Ref=${refNum}, Amt=${amount}). Reconciling prior transaction before allowing new purchase...`);

    if (onProgress) {
      onProgress({
        status: 'recovery_wait',
        message: `Previous transaction (ECN ${originalEcn}) requires reconciliation. Verifying terminal status...`,
      });
    }

    // If lateResponse was preserved after a detected disconnect and was approved,
    // enforce mandatory strict identity validation exclusively from the actual parsed terminal response:
    // NEVER substitute values from pending, originalEcn, ecrRef, amountStr or stored transaction records.
    if (pending.lateResponse && pending.lateResponse.isApproved) {
      const late = pending.lateResponse;
      // Extract identity fields EXCLUSIVELY from the actual late terminal response:
      const lateEcn = (late.ecn || '').trim();
      const lateRef = (late.ecrRef || late.fields?.HD || late.fields?.HS || '').trim();
      const lateAmtStr = (late.amountStr || late.fields?.['40'] || '').trim();
      const lateFc = (late.functionCode || '').trim();
      const expectedFc = (txnType === 'I0' || flowName.toLowerCase().includes('credit')) ? 'I0' : '30';

      const isLateEcnMatch = Boolean(lateEcn) && (lateEcn === originalEcn);
      const isLateRefMatch = Boolean(lateRef) && (lateRef === refNum.trim());
      const isLateAmtMatch = Boolean(lateAmtStr) && (lateAmtStr.padStart(12, '0') === amountStr.padStart(12, '0')) && !/^0+$/.test(lateAmtStr);
      const isLateFcMatch = Boolean(lateFc) && (lateFc === expectedFc);

      if (!isLateEcnMatch || !isLateRefMatch || !isLateAmtMatch || !isLateFcMatch) {
        console.warn(`[${new Date().toISOString()}] [LATE_APPROVAL_MISMATCH] Preserved late response failed strict identity validation (ecnMatch=${isLateEcnMatch}, refMatch=${isLateRefMatch}, amtMatch=${isLateAmtMatch}, fcMatch=${isLateFcMatch}). Preserving UNRESOLVED.`);
      } else {
        console.log(`[${new Date().toISOString()}] [RECOVERED_APPROVED] [${flowName}] ECN=${originalEcn}, Ref=${refNum}, RequestID=${requestId}, Source=${triggerSource}: Reconciled from preserved late approval (Code=${pending.lateResponse.approvalCode})`);

        // Clear unresolved record from persistence
        const currentList = this.loadUnresolvedTransactions();
        const matchIdx = currentList.findIndex(t => t.ecn === originalEcn || t.originalEcn === originalEcn);
        if (matchIdx >= 0) {
          currentList.splice(matchIdx, 1);
          this.saveUnresolvedTransactions(currentList);
        }

        const recoveredResult = {
          ecn: originalEcn,
          recoveryEcn: originalEcn,
          isApproved: true,
          recovered: true,
          recoveryMethod: 'LATE_APPROVAL_RECONCILED',
          paymentType: flowName,
          txnType: txnType || '01',
          functionCode: expectedFc,
          approvalReason: 'Approved (Reconciled from terminal response after network link recovery)',
          responseCode: pending.lateResponse.responseCode || '00',
          approvalCode: pending.lateResponse.approvalCode,
          stan: pending.lateResponse.stan || '',
          rrn: pending.lateResponse.rrn || '',
          amount,
          ecrRef: refNum,
          fields: pending.lateResponse.fields || {},
          rawHex: pending.lateResponse.rawHex || '',
        };

        this.lastTransaction = recoveredResult;
        this.recordAuditHistory({
          ...recoveredResult,
          status: 'RECOVERED_APPROVED',
        });

        return {
          reconciled: true,
          isApproved: true,
          result: recoveredResult,
        };
      }
    }

    // Execute POS-014 recovery for the unresolved transaction
    let recoveryResult;
    try {
      try {
        if (this.config.autoRetryWithSameEcn) {
          recoveryResult = await this._recoverWithSameEcn({
            originalEcn,
            refNum,
            amount,
            amountStr,
            flowName,
            txnType,
            initialError: pending.lastTransportError || new Error('Previous transaction uncertain/timed out'),
            onProgress,
            context: {
              ...context,
              requestId,
              triggerSource,
            },
          });
        }
      } catch (sameEcnErr) {
        console.warn('[' + new Date().toISOString() + '] [NetsService] [POS-014] Same-ECN FC30 recovery did not receive terminal response (' + sameEcnErr.message + '). Querying terminal via FC 56 (Last Approved Transaction)...');
        if (this.config.lastApprovedQueryOnTimeout) {
          recoveryResult = await this._recoverWithLastApproved({
            originalEcn,
            refNum,
            amount,
            amountStr,
            flowName,
            txnType,
            initialError: sameEcnErr,
            onProgress,
            context: {
              ...context,
              requestId,
              triggerSource,
            },
          });
        } else {
          throw sameEcnErr;
        }
      }
      if (!recoveryResult) {
        if (this.config.lastApprovedQueryOnTimeout && !this.config.autoRetryWithSameEcn) {
          recoveryResult = await this._recoverWithLastApproved({
            originalEcn,
            refNum,
            amount,
            amountStr,
            flowName,
            txnType,
            initialError: pending.lastTransportError || new Error('Previous transaction uncertain/timed out'),
            onProgress,
            context: {
              ...context,
              requestId,
              triggerSource,
            },
          });
        } else if (!this.config.autoRetryWithSameEcn && !this.config.lastApprovedQueryOnTimeout) {
          const blockedErr = new Error('Unresolved transaction pending (ECN=' + originalEcn + '). Recovery is disabled in configuration. Manual resolution required.');
          blockedErr.code = 'ERECONCILIATIONREQUIRED';
          blockedErr.originalEcn = originalEcn;
          throw blockedErr;
        }
      }
    } catch (recErr) {
      // If recovery failed or threw ERECONCILIATIONREQUIRED / ETIMEDOUT, block new purchase!
      console.error(`[${new Date().toISOString()}] [NetsService] [POS-014] Reconciliation of unresolved transaction ECN=${originalEcn} failed: ${recErr.message}. Blocking new purchase.`);
      throw recErr;
    }

    if (recoveryResult && recoveryResult.isApproved) {
      console.log(`[${new Date().toISOString()}] [RECOVERED_APPROVED] [${flowName}] ECN=${originalEcn}, Ref=${refNum}, RequestID=${requestId}, Source=${triggerSource}: Recovered approval code=${recoveryResult.approvalCode}`);
      console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] Prior unresolved transaction ECN=${originalEcn} recovered as APPROVED! Returning approved transaction and stopping new purchase.`);
      return {
        reconciled: true,
        isApproved: true,
        result: recoveryResult,
      };
    }

    // If terminal confirmed DECLINED or CANCELLED, remove from unresolved list and allow new payment
    console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] Prior unresolved transaction ECN=${originalEcn} was conclusively ${recoveryResult?.status || 'DECLINED'}. Unresolved state cleared. Allowing new payment to proceed.`);
    return {
      reconciled: true,
      isApproved: false,
      result: recoveryResult,
    };
  }

  /**
   * POS-013 / POS-014: Automatic Payment Reconciliation Workflow
   * Transparently reconciles an unresolved payment in the background without requiring cashier
   * intervention, customer retry, or a second Pay click.
   *
   * Workflow:
   * 1. Inspects the pending unresolved transaction record.
   * 2. Checks/waits for terminal LAN connectivity (waitForTerminalLanConnectivity).
   * 3. Dispatches reconciliation using FC 56 Last Approved Transaction Inquiry (or Same-ECN if configured).
   * 4. Evaluates outcome strictly:
   *    - Conclusive Match (Approved): Clears unresolved state, records audit, returns { autoReconciled: true, isApproved: true, result }.
   *    - Conclusive Non-Match (Declined / Cancelled): Clears unresolved state, records audit, returns { autoReconciled: true, isApproved: false, result }.
   *    - Uncertain (US, TO, zero/empty fields, LAN unreachable): Retains UNRESOLVED state and throws ERECONCILIATIONREQUIRED.
   */
  async reconcileTransactionAutomatically({ unresolvedRecord = null, onProgress = null, context = {} } = {}) {
    if (this.isRecoveryInProgress) {
      console.warn(`[NetsService] [AUTO_RECONCILIATION] Recovery already in progress. Rejecting concurrent attempt.`);
      throw new Error(`Recovery already in progress for unresolved transaction.`);
    }

    const unresList = this.loadUnresolvedTransactions();
    const pending = unresolvedRecord || (unresList && unresList.length > 0 ? unresList[0] : null);

    if (!pending) {
      return null;
    }

    const originalEcn = pending.originalEcn || pending.ecn;
    const refNum = pending.ecrRef;
    const amount = pending.amount;
    const amountStr = pending.amountStr || formatAmount(amount);
    const flowName = pending.flowName || 'NETS Card';
    const txnType = pending.txnType || '01';
    const requestId = context.requestId || pending.requestId || ('REQ_' + Date.now());
    const triggerSource = 'AUTO_RECONCILIATION';

    console.log(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_START] RequestID=${requestId}, Source=${triggerSource}, Amount=${amount}, ECRRef=${refNum}, ECN=${originalEcn}`);
    console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] Starting transparent automatic reconciliation for ECN=${originalEcn} (Ref=${refNum}, Amt=${amount})...`);

    if (onProgress) {
      onProgress({
        status: 'auto_reconciling',
        message: 'Reconnecting to NETS Terminal...',
      });
    }

    // If lateResponse was preserved after a detected disconnect and was approved,
    // enforce mandatory strict identity validation exclusively from the actual parsed terminal response:
    // NEVER substitute values from pending, originalEcn, ecrRef, amountStr or stored transaction records.
    if (pending.lateResponse && pending.lateResponse.isApproved) {
      const late = pending.lateResponse;
      // Extract identity fields EXCLUSIVELY from the actual late terminal response:
      const lateEcn = (late.ecn || '').trim();
      const lateRef = (late.ecrRef || late.fields?.HD || late.fields?.HS || '').trim();
      const lateAmtStr = (late.amountStr || late.fields?.['40'] || '').trim();
      const lateFc = (late.functionCode || '').trim();
      const expectedFc = (txnType === 'I0' || flowName.toLowerCase().includes('credit')) ? 'I0' : '30';

      const isLateEcnMatch = Boolean(lateEcn) && (lateEcn === originalEcn);
      const isLateRefMatch = Boolean(lateRef) && (lateRef === refNum.trim());
      const isLateAmtMatch = Boolean(lateAmtStr) && (lateAmtStr.padStart(12, '0') === amountStr.padStart(12, '0')) && !/^0+$/.test(lateAmtStr);
      const isLateFcMatch = Boolean(lateFc) && (lateFc === expectedFc);

      if (!isLateEcnMatch || !isLateRefMatch || !isLateAmtMatch || !isLateFcMatch) {
        console.warn(`[${new Date().toISOString()}] [LATE_APPROVAL_MISMATCH] Preserved late response failed strict identity validation (ecnMatch=${isLateEcnMatch}, refMatch=${isLateRefMatch}, amtMatch=${isLateAmtMatch}, fcMatch=${isLateFcMatch}). Preserving UNRESOLVED.`);
      } else {
        console.log(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_RESOLVED] [${flowName}] ECN=${originalEcn}, Ref=${refNum}: Reconciled from preserved late approval (Code=${pending.lateResponse.approvalCode})`);

        const currentList = this.loadUnresolvedTransactions();
        const matchIdx = currentList.findIndex(t => t.ecn === originalEcn || t.originalEcn === originalEcn);
        if (matchIdx >= 0) {
          currentList.splice(matchIdx, 1);
          this.saveUnresolvedTransactions(currentList);
        }

        const recoveredResult = {
          ecn: originalEcn,
          recoveryEcn: originalEcn,
          isApproved: true,
          recovered: true,
          autoReconciled: true,
          recoveryMethod: 'LATE_APPROVAL_RECONCILED',
          paymentType: flowName,
          txnType: txnType || '01',
          functionCode: expectedFc,
          approvalReason: 'Approved (Automatically reconciled from preserved terminal response after link recovery)',
          responseCode: pending.lateResponse.responseCode || '00',
          approvalCode: pending.lateResponse.approvalCode,
          stan: pending.lateResponse.stan || '',
          rrn: pending.lateResponse.rrn || '',
          amount,
          ecrRef: refNum,
          fields: pending.lateResponse.fields || {},
          rawHex: pending.lateResponse.rawHex || '',
        };

        this.lastTransaction = recoveredResult;
        this.recordAuditHistory({
          ...recoveredResult,
          status: 'RECOVERED_APPROVED',
        });

        return {
          autoReconciled: true,
          isApproved: true,
          result: recoveredResult,
        };
      }
    }

    // Step 1: Wait for LAN connectivity before attempting FC56 / Same-ECN reconciliation.
    // Per NETS ECR II v1.27 (Section 4.3.2 & 3.1.3-3.1.5), FC56 and Same-ECN recovery do NOT
    // require FC55 to succeed first once TCP port 3000 is reachable. Only new purchases require READY.
    this.lastRecoveryTcpConfirmed = false;
    const maxLanWaitMs = this.config.recoveryLanMaxWaitMs !== undefined ? this.config.recoveryLanMaxWaitMs : 30000;
    const isCommRestored = await this.restoreTerminalCommunication(maxLanWaitMs, onProgress, { tcpOnly: true });
    const isTcpReachableAfterWait = Boolean(isCommRestored || this.lastRecoveryTcpConfirmed);
    if (!isTcpReachableAfterWait) {
      console.warn(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_LAN_UNREACHABLE] ECN=${originalEcn}: Terminal TCP link unavailable after ${maxLanWaitMs / 1000}s. Retaining UNRESOLVED state.`);
      const lanErr = new Error(`Terminal unreachable over LAN during automatic reconciliation for ${flowName} (ECN=${originalEcn}). Transaction remains UNRESOLVED.`);
      lanErr.code = 'ERECONCILIATIONREQUIRED';
      lanErr.originalEcn = originalEcn;
      lanErr.unresolved = pending;
      throw lanErr;
    }

    if (!isCommRestored && this.lastRecoveryTcpConfirmed) {
      this.setCommState(COMM_STATES.ECR_NOT_READY, 'TCP reachable but FC55 timed out; proceeding with FC56/Same-ECN reconciliation');
      console.warn(`[${new Date().toISOString()}] [FC55_TIMEOUT_FC56_PROCEED] ECN=${originalEcn}: TCP link is reachable (${this.config.terminalIp}:${this.config.terminalPort}) despite FC55 timeout. Proceeding to FC56/Same-ECN reconciliation while keeping new payments blocked.`);
    }

    if (onProgress) {
      onProgress({
        status: 'auto_reconciling',
        message: 'Checking Previous Transaction...',
      });
    }

    // Step 2: Execute recovery using verified terminal inquiry (FC 56) or Same-ECN
    let recoveryResult = null;
    try {
      if (this.config.autoRetryWithSameEcn) {
        try {
          recoveryResult = await this._recoverWithSameEcn({
            originalEcn,
            refNum,
            amount,
            amountStr,
            flowName,
            txnType,
            initialError: pending.lastTransportError || new Error('Original purchase timed out'),
            onProgress,
            context: {
              ...context,
              requestId,
              triggerSource,
            },
          });
        } catch (sameEcnErr) {
          console.warn(`[${new Date().toISOString()}] [NetsService] Same-ECN recovery failed (${sameEcnErr.message}). Falling back to FC 56 inquiry...`);
          if (this.config.lastApprovedQueryOnTimeout) {
            recoveryResult = await this._recoverWithLastApproved({
              originalEcn,
              refNum,
              amount,
              amountStr,
              flowName,
              txnType,
              initialError: sameEcnErr,
              onProgress,
              context: {
                ...context,
                requestId,
                triggerSource,
              },
            });
          } else {
            throw sameEcnErr;
          }
        }
      } else if (this.config.lastApprovedQueryOnTimeout) {
        try {
          recoveryResult = await this._recoverWithLastApproved({
            originalEcn,
            refNum,
            amount,
            amountStr,
            flowName,
            txnType,
            initialError: pending.lastTransportError || new Error('Original purchase timed out'),
            onProgress,
            context: {
              ...context,
              requestId,
              triggerSource,
            },
          });
        } catch (fc56Err) {
          const isNonMatch = fc56Err && (fc56Err.code === 'ERECONCILIATIONREQUIRED') && /non-matching/i.test(fc56Err.message || '');
          if (isNonMatch && this.config.sameEcnFallbackOnNonMatchingFc56 === true && pending.requestDispatched) {
            console.warn(`[${new Date().toISOString()}] [NetsService] [POS-013] FC56 returned non-matching transaction; sameEcnFallbackOnNonMatchingFc56=true -> trying Same-ECN fallback...`);
            recoveryResult = await this._recoverWithSameEcn({
              originalEcn,
              refNum,
              amount,
              amountStr,
              flowName,
              txnType,
              initialError: fc56Err,
              onProgress,
              context: {
                ...context,
                requestId,
                triggerSource,
              },
            });
          } else {
            throw fc56Err;
          }
        }
      }
    } catch (recErr) {
      console.warn(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_INCONCLUSIVE] ECN=${originalEcn}: Reconciliation ended with: ${recErr.message}. Preserving UNRESOLVED.`);
      throw recErr;
    }

    if (recoveryResult && recoveryResult.isApproved) {
      if (onProgress) {
        onProgress({
          status: 'auto_reconciling',
          message: 'Reconciling Payment...',
        });
      }
      console.log(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_APPROVED] [${flowName}] ECN=${originalEcn}, Ref=${refNum}, ApprovalCode=${recoveryResult.approvalCode}`);
      return {
        autoReconciled: true,
        isApproved: true,
        result: recoveryResult,
      };
    }

    if (onProgress) {
      onProgress({
        status: 'auto_reconciling',
        message: 'Reconciling Payment...',
      });
    }

    console.log(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_DECLINED] [${flowName}] ECN=${originalEcn}, Ref=${refNum}, Status=${recoveryResult?.status || 'DECLINED'}`);
    return {
      autoReconciled: true,
      isApproved: false,
      result: recoveryResult,
    };
  }

  /**
   * POS-013: Pre-purchase terminal availability check.
   * Ensures:
   * 1. Terminal is not busy with another operation in-memory (concurrency guard).
   * 2. No active background recovery loop is running.
   * 3. Terminal is reachable and actively responding via FC 55 (Terminal Status) or fast handshake,
   *    verifying genuine terminal protocol readiness rather than merely TCP socket connect.
   * 4. Decouples old unresolved transaction reconciliation from new purchase dispatch:
   *    Does NOT serially block new customer payments behind long FC 56 inquiry retries.
   * 5. If terminal returns NAK (0x15) or indicates busy, rejects with ETERMINALBUSY.
   */
  async checkTerminalAvailabilityBeforePurchase(flowName = 'NETS Payment') {
    const startTime = Date.now();
    if (this.isProcessing) {
      const err = new Error(`A payment transaction is already in progress on the terminal.`);
      err.code = 'ETERMINALBUSY';
      throw err;
    }

    if (this.isCommRecoveryInProgress) {
      const err = new Error(`Terminal communication recovery is actively in progress. Please wait for recovery to complete.`);
      err.code = 'ECOMMRECOVERYACTIVE';
      throw err;
    }

    if (this.isRecoveryInProgress) {
      const err = new Error(`Terminal recovery is actively in progress. Please wait for recovery to complete.`);
      err.code = 'ETERMINALBUSY';
      throw err;
    }

    if (this.isTmsUpdating) {
      const err = new Error(`NETS terminal is currently performing TMS update / reboot (${this.tmsStatus.statusText}). Payment commands are temporarily blocked.`);
      err.code = 'ETERMINALBUSY';
      throw err;
    }

    // Cashier Payment Barrier: Block any new purchase if an unresolved transaction exists
    const unres = this.loadUnresolvedTransactions();
    if (unres && unres.length > 0) {
      const pendingEcn = unres[0].originalEcn || unres[0].ecn;
      const unresErr = new Error(`Previous NETS transaction (ECN=${pendingEcn}) requires reconciliation. New payment is temporarily blocked.`);
      unresErr.code = 'EUNRESOLVED_TRANSACTION';
      unresErr.unresolved = unres[0];
      throw unresErr;
    }

    const isMockTestEnv = Boolean(this._mockSendPacketActive || process.env.NODE_ENV === 'test');
    if (!isMockTestEnv && this.commState !== COMM_STATES.READY) {
      const notReadyErr = new Error(`Terminal communication is not ready (${this.commState}). Verify terminal readiness via FC55 RC=00 before initiating payment.`);
      notReadyErr.code = 'ECOMMUNICATIONNOTREADY';
      throw notReadyErr;
    }

    // Fast protocol verification of terminal availability using FC 55 (bounded timeout e.g. 5s)
    // Ensures terminal ECR service is idle, responsive, and ready to receive a new transaction
    try {
      console.log(`[${new Date().toISOString()}] [NetsService] [POS-013] Verifying terminal availability before ${flowName}...`);
      const statusRes = await this.checkTerminalStatusQuick(5000);
      if (!isMockTestEnv && !statusRes.success) {
        this.setCommState(COMM_STATES.ECR_NOT_READY, `Pre-flight FC55 returned RC=${statusRes.responseCode}`);
        const notReadyErr = new Error(`Terminal ECR is not ready (FC55 RC=${statusRes.responseCode}).`);
        notReadyErr.code = 'ECOMMUNICATIONNOTREADY';
        throw notReadyErr;
      }
      const elapsed = Date.now() - startTime;
      console.log(`[${new Date().toISOString()}] [NetsService] [POS-013] Terminal availability confirmed (RC=${statusRes.responseCode}, took ${elapsed}ms). Ready for ${flowName}.`);
    } catch (statusErr) {
      const elapsed = Date.now() - startTime;
      if (statusErr.code === 'ETERMINALBUSY' || statusErr.isNak) {
        console.warn(`[${new Date().toISOString()}] [NetsService] [POS-013] Terminal is busy (NAK 0x15 received, took ${elapsed}ms)`);
        const busyErr = new Error('Terminal is currently busy. Please wait a moment and try again.');
        busyErr.code = 'ETERMINALBUSY';
        throw busyErr;
      }
      if (!isMockTestEnv || statusErr.code === 'ECOMMUNICATIONNOTREADY') {
        const isConnectErr = statusErr.isConnectTimeout || ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(statusErr.code);
        this.setCommState(isConnectErr ? COMM_STATES.DISCONNECTED : COMM_STATES.ECR_NOT_READY, statusErr.message);
        const notReadyErr = new Error(`Terminal not ready before ${flowName} (${statusErr.message}).`);
        notReadyErr.code = 'ECOMMUNICATIONNOTREADY';
        throw notReadyErr;
      }
      console.warn(`[${new Date().toISOString()}] [NetsService] [POS-013] Pre-flight status query warning (took ${elapsed}ms): ${statusErr.message}. Checking direct socket capability.`);
    }
  }

  /**
   * Fast FC 55 status query with short bounded timeout (default 5000ms)
   * Specifically for pre-flight availability checks to prevent blocking the cashier.
   */
  async checkTerminalStatusQuick(timeoutMs = 5000) {
    const ecn = await this.getNextEcnAsync();
    const frame = buildNetsFrame({
      ecn,
      functionCode: '55',
      versionCode: '01',
      fields: [],
    });

    const res = await this.sendPacket(frame, timeoutMs, null, {
      flowName: 'FC55_Terminal_Status',
      isFinancial: false,
      isAdministrative: true,
      ecn,
    });
    return {
      ecn,
      success: res.parsed.responseCode === '00',
      responseCode: res.parsed.responseCode,
      description: res.parsed.responseDescription,
      fields: res.parsed.fields,
      parsed: res.parsed,
    };
  }

  /**
   * Trigger non-blocking independent background reconciliation for unresolved transactions.
   * Can be triggered on timer or when terminal is idle, without delaying the current cashier payment.
   */
  async runBackgroundReconciliation() {
    if (this.isProcessing || this.isRecoveryInProgress || this.isTmsUpdating) {
      console.log(`[NetsService] [Reconciliation] Skipping background reconciliation: terminal currently busy.`);
      return;
    }

    const unresList = this.loadUnresolvedTransactions();
    if (!unresList || unresList.length === 0) return;

    console.log(`[NetsService] [Reconciliation] Starting independent background reconciliation for ${unresList.length} unresolved transaction(s)...`);
    const startTime = Date.now();

    try {
      this.isRecoveryInProgress = true;
      const inquiryEcn = await this.getNextEcnAsync();
      console.log(`[${new Date().toISOString()}] [NetsService] [Reconciliation] Dispatching FC 56 with ECN=${inquiryEcn}`);
      const inquiry = await this.getLastApprovedTransaction(inquiryEcn);
    } catch (err) {
      const elapsed = Date.now() - startTime;
      console.warn(`[${new Date().toISOString()}] [NetsService] [Reconciliation] FC 56 background inquiry ended with transport error (took ${elapsed}ms): ${err.message}. Unresolved records safely preserved.`);
    } finally {
      this.isRecoveryInProgress = false;
    }
  }
  _delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Bounded TCP probe to check if NETS terminal LAN port is reachable.
   * Does NOT send any application frame or generate any ECN.
   * Uses graceful FIN (`end()`) and waits for complete `'close'` before releasing the mutex
   * so Telium OS never sees a racing aborted socket right before FC55.
   *
   * @param {number} timeoutMs Connect probe timeout (default 2000ms)
   * @returns {Promise<boolean>}
   */
  async probeTerminalTcpConnection(timeoutMs = 2000) {
    // In mock testing environments where sendPacket is overridden, skip real socket probe
    if (this._mockSendPacketActive || process.env.NODE_ENV === 'test') {
      return true;
    }
    const { terminalIp, terminalPort } = this.config;

    const executeProbe = () => new Promise((resolve) => {
      const probeSocket = new net.Socket();
      let resolved = false;
      let closeFallbackTimer = null;

      const finish = (isSuccess) => {
        if (resolved) return;
        resolved = true;
        if (closeFallbackTimer) clearTimeout(closeFallbackTimer);
        probeSocket.removeAllListeners();
        probeSocket.destroy();
        resolve(isSuccess);
      };

      const gracefulClose = (isSuccess) => {
        if (resolved) return;
        probeSocket.once('close', () => finish(isSuccess));
        try {
          probeSocket.end();
        } catch (_) {
          finish(isSuccess);
          return;
        }
        closeFallbackTimer = setTimeout(() => finish(isSuccess), 300);
      };

      probeSocket.setTimeout(timeoutMs);
      probeSocket.on('timeout', () => finish(false));
      probeSocket.on('error', () => finish(false));
      probeSocket.connect(terminalPort, terminalIp, () => gracefulClose(true));
    });

    const runProbeWithMutex = this._socketMutexQueue.then(executeProbe, executeProbe);
    this._socketMutexQueue = runProbeWithMutex.catch(() => { });
    return runProbeWithMutex;
  }

  /**
   * Section 6: Verify NETS ECR application readiness using documented FC55.
   *
   * Workflow:
   * 1. Check TCP connection reachability.
   * 2. Ensure no concurrent FC55 or stale socket exists.
   * 3. Construct official FC55 packet with unique atomic ECN.
   * 4. Transmit FC55 and validate:
   *    - Message length and LRC
   *    - Returned ECN matches requested ECN
   *    - Function code is 55
   *    - Response code is 00 (Approved / Success)
   * 5. Transition commState to READY.
   *
   * @param {number} timeoutMs
   * @param {Object} [options={}]
   * @returns {Promise<boolean>}
   */
  async verifyEcrReadinessWithFc55(timeoutMs = 10000, options = {}) {
    const isRecoveryAttempt = Boolean(options.isRecoveryAttempt);
    this.lastFc55ErrorCode = null;
    if (!isRecoveryAttempt) {
      this.setCommState(COMM_STATES.VERIFYING_ECR);
    } else {
      this.setCommState(COMM_STATES.RECONCILING, 'Verifying terminal ECR readiness with FC55');
    }
    console.log(`[${new Date().toISOString()}] [FC55_SENT] Dispatching FC55 to terminal ${this.config.terminalIp}:${this.config.terminalPort} (timeout=${timeoutMs}ms, isRecoveryAttempt=${isRecoveryAttempt})`);

    try {
      const ecn = await this.getNextEcnAsync();
      const frame = buildNetsFrame({
        ecn,
        functionCode: '55',
        versionCode: '01',
        fields: [],
      });

      console.log(`[${new Date().toISOString()}] [FC55_DIAGNOSTICS_TX] ECN=${ecn}, FrameLen=${frame.length}, Hex=${frame.toString('hex')}`);

      const res = await this.sendPacket(frame, timeoutMs, null, {
        flowName: 'FC55_Readiness_Verification',
        isFinancial: false,
        isAdministrative: true,
        ecn,
      });

      console.log(`[${new Date().toISOString()}] [FC55_DIAGNOSTICS_RX] SocketId=${res?.socketId || 'N/A'}, Duration=${res?.duration || 'N/A'}ms, Bytes=${res?.rawHex ? res.rawHex.length / 2 : 0}, Hex=${res?.rawHex || 'NONE'}`);
      console.log(`[${new Date().toISOString()}] [FC55_RESPONSE_RECEIVED] RC=${res?.parsed?.responseCode}, FC=${res?.parsed?.functionCode}, ECN=${res?.parsed?.ecn}`);

      // Strict FC55 Protocol Validation: RC='00', FC='55', matching ECN, and valid LRC
      const isRcSuccess = res?.parsed?.responseCode === '00';
      const isFcMatch = res?.parsed?.functionCode === '55';
      const isEcnMatch = res?.parsed?.ecn === ecn;
      const isLrcValid = res?.parsed?.isLrcValid === true;

      console.log(`[${new Date().toISOString()}] [FC55_DIAGNOSTICS_VALIDATION] isRcSuccess=${isRcSuccess} (RC=${res?.parsed?.responseCode}), isFcMatch=${isFcMatch} (FC=${res?.parsed?.functionCode}), isEcnMatch=${isEcnMatch} (ECN=${res?.parsed?.ecn} vs ${ecn}), isLrcValid=${isLrcValid}`);

      if (isRcSuccess && isFcMatch && isEcnMatch && isLrcValid) {
        this.setCommState(COMM_STATES.READY);
        return true;
      } else {
        const failureReason = `Validation failed: FC_match=${isFcMatch}, ECN_match=${isEcnMatch}, RC_00=${isRcSuccess}, LRC_valid=${isLrcValid}`;
        this.lastFc55ErrorCode = 'EVALIDATION';
        this.setCommState(isRecoveryAttempt ? COMM_STATES.ECR_NOT_READY : COMM_STATES.FAILED, failureReason);
        return false;
      }
    } catch (err) {
      this.lastFc55ErrorCode = err.isConnectTimeout ? 'ECONNECTTIMEOUT' : (err.code || 'UNKNOWN');
      console.warn(`[${new Date().toISOString()}] [ECR_VERIFY_FAILED] FC55 verification error: ${err.message} (code=${this.lastFc55ErrorCode})`);
      const isNetworkDownErr = err.isConnectTimeout || ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(err.code);
      if (isRecoveryAttempt) {
        this.setCommState(isNetworkDownErr ? COMM_STATES.DISCONNECTED : COMM_STATES.ECR_NOT_READY, err.message);
      } else {
        this.setCommState(COMM_STATES.FAILED, err.message);
      }
      return false;
    }
  }

  /**
   * Automatic Communication Recovery Engine:
   * Reconnects LAN and establishes ECR readiness without manual terminal power cycling.
   *
   * Controlled single-flight workflow:
   * 1. Deduplicate concurrent calls by awaiting the active `_commRecoveryPromise`.
   * 2. Safely tear down any active/stale sockets.
   * 3. Probe TCP link ONLY while TCP reachability is unconfirmed (`!tcpConfirmed`).
   *    Once TCP is reachable (`TCP_REACHABLE`), apply stabilization cooldown so the Telium socket clears,
   *    then retry FC55 directly without hammering port 3000 with 0-byte connect/destroy probes.
   * 4. Use a 10s FC55 timeout so post-reconnect ARP + Telium session teardown does not prematurely abort.
   * 5. Keep state as `ECR_NOT_READY` / `RECONCILING` during retries; only transition to `READY` upon
   *    validated FC55 RC=00 with matching ECN & valid LRC, or `FAILED` if recovery window exhausts.
   *
   * @param {number} maxWaitMs
   * @param {Function} onProgress
   * @returns {Promise<boolean>}
   */
  async restoreTerminalCommunication(maxWaitMs = 60000, onProgress = null, options = {}) {
    const tcpOnly = Boolean(options && options.tcpOnly);
    if (this.isCommRecoveryInProgress && this._commRecoveryPromise) {
      console.log(`[${new Date().toISOString()}] [COMM_RECOVERY] Recovery already running. Awaiting existing single-flight recovery promise.`);
      return await this._commRecoveryPromise;
    }

    this.isCommRecoveryInProgress = true;

    const executeRecovery = async () => {
      this.setCommState(COMM_STATES.RECONCILING, 'Initiating terminal communication restoration');
      this.cleanupActiveSocket('RESTORE_TERMINAL_COMMUNICATION');
      this.lastRecoveryTcpConfirmed = false;

      const start = Date.now();
      let pollCount = 0;
      let tcpConfirmed = false;
      const probeTimeout = Math.min(2000, maxWaitMs);
      const probeInterval = 1000;
      // Bounded iteration cap so mocked-delay unit tests cannot spin indefinitely
      const maxAttempts = Math.max(5, Math.ceil(maxWaitMs / 1500));

      console.log(`[${new Date().toISOString()}] [COMM_RECOVERY_STARTED] Attempting to restore terminal communication (max ${maxWaitMs / 1000}s, tcpOnly=${tcpOnly})...`);

      try {
        while (Date.now() - start < maxWaitMs && pollCount < maxAttempts) {
          pollCount++;

          if (!tcpConfirmed) {
            const isTcpUp = await this.probeTerminalTcpConnection(probeTimeout);
            if (isTcpUp) {
              tcpConfirmed = true;
              this.lastRecoveryTcpConfirmed = true;
              console.log(`[${new Date().toISOString()}] [LAN_RECONNECTED] Terminal TCP link restored (poll #${pollCount}, took ${Date.now() - start}ms).`);
              this.setCommState(COMM_STATES.TCP_REACHABLE);

              if (onProgress) {
                onProgress({ status: 'tcp_reachable', message: 'Reconnecting to NETS Terminal...' });
              }

              // Clean cooldown after initial probe closure before opening next session
              const stabilizationDelayMs = tcpOnly ? 500 : 1500;
              console.log(`[${new Date().toISOString()}] [COMM_RECOVERY] Applying post-probe stabilization delay of ${stabilizationDelayMs}ms before ${tcpOnly ? 'reconciliation' : 'FC55'}`);
              await this._delay(stabilizationDelayMs);

              if (tcpOnly) {
                console.log(`[${new Date().toISOString()}] [TCP_REACHABLE_ONLY] TCP link confirmed for reconciliation without blocking on FC55.`);
                return true;
              }
            }
          }

          if (tcpConfirmed) {
            const remainingForFc55 = Math.max(0, maxWaitMs - (Date.now() - start));
            const fc55Timeout = Math.min(10000, Math.max(5000, remainingForFc55 || 5000));

            if (onProgress) {
              onProgress({ status: 'recovering', message: 'Reconnecting to NETS Terminal...' });
            }

            const isEcrReady = await this.verifyEcrReadinessWithFc55(fc55Timeout, { isRecoveryAttempt: true });
            if (isEcrReady) {
              this.lastRecoveryTcpConfirmed = true;
              console.log(`[${new Date().toISOString()}] [COMM_RECOVERY_COMPLETE] Terminal communication fully recovered and READY without terminal reboot!`);
              return true;
            }

            const connectErrCodes = ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNECTTIMEOUT'];
            if (connectErrCodes.includes(this.lastFc55ErrorCode)) {
              console.warn(`[${new Date().toISOString()}] [COMM_RECOVERY_POLL] TCP link lost during FC55 (${this.lastFc55ErrorCode}). Re-entering TCP probe loop...`);
              tcpConfirmed = false;
              this.lastRecoveryTcpConfirmed = false;
            } else {
              console.warn(`[${new Date().toISOString()}] [COMM_RECOVERY_POLL] TCP reachable but ECR not ready yet (${this.lastFc55ErrorCode || 'ETIMEDOUT'}). Cooling down before next FC55...`);
              this.cleanupActiveSocket('COMM_RECOVERY_POLL_RETRY');
            }
          }

          const remainingMs = maxWaitMs - (Date.now() - start);
          if (remainingMs <= 0) break;

          const backoffDelay = tcpConfirmed ? Math.min(2500, remainingMs) : Math.min(probeInterval, remainingMs);
          if (onProgress) {
            onProgress({
              status: 'recovering',
              message: 'Reconnecting to NETS Terminal...',
            });
          }
          await this._delay(backoffDelay);
        }

        console.error(`[${new Date().toISOString()}] [COMM_RECOVERY_TIMEOUT] Terminal communication restoration timed out after ${maxWaitMs / 1000}s.`);
        this.setCommState(COMM_STATES.FAILED, `Restoration timed out after ${maxWaitMs / 1000}s`);
        return false;
      } finally {
        this.isCommRecoveryInProgress = false;
        this._commRecoveryPromise = null;
    this._autoLinkRecoveryPromise = null;
    this._persistentLinkTimer = null;
    if (process.env.NODE_ENV !== 'test') {
      this.startPersistentLinkMonitor();
    }
      }
    };

    this._commRecoveryPromise = executeRecovery();
    return await this._commRecoveryPromise;
  }

  /**
   * Single-flight automatic recovery triggered on LAN link restoration.
   * Prioritizes unresolved reconciliation before FC55 readiness, and never runs
   * FC55 concurrently with FC56 or an active payment.
   */
  async handleNetworkLinkRestored(source = 'NETWORK_LINK_UP') {
    if (this._autoLinkRecoveryPromise) {
      console.log(`[${new Date().toISOString()}] [AUTO_RECOVERY_SKIPPED] Source=${source}: Auto-recovery already in progress.`);
      return await this._autoLinkRecoveryPromise;
    }
    if (this.isProcessing || this.isRecoveryInProgress || this.isCommRecoveryInProgress) {
      console.log(`[${new Date().toISOString()}] [AUTO_RECOVERY_SKIPPED] Source=${source}: Active operation in progress (processing=${this.isProcessing}, rec=${this.isRecoveryInProgress}, commRec=${this.isCommRecoveryInProgress}).`);
      return false;
    }

    this._autoLinkRecoveryPromise = (async () => {
      try {
        const unres = this.loadUnresolvedTransactions();
        if (unres && unres.length > 0) {
          const pending = unres[0];
          const pendingEcn = pending.originalEcn || pending.ecn;
          console.log(`[${new Date().toISOString()}] [AUTO_RECOVERY_STARTED] Source=${source}, Mode=RECONCILE_THEN_FC55, PendingECN=${pendingEcn}`);
          try {
            await this.reconcileTransactionAutomatically({
              unresolvedRecord: pending,
              context: { triggerSource: 'AUTO_LINK_RECOVERY' },
            });
          } catch (recErr) {
            console.warn(`[${new Date().toISOString()}] [AUTO_RECOVERY_FAILED] Source=${source}, Mode=RECONCILE_THEN_FC55, PendingECN=${pendingEcn}: ${recErr.message}`);
            return false;
          }
        } else {
          console.log(`[${new Date().toISOString()}] [AUTO_RECOVERY_STARTED] Source=${source}, Mode=FC55_READINESS`);
        }

        const ready = await this.restoreTerminalCommunication(60000);
        if (ready) {
          console.log(`[${new Date().toISOString()}] [AUTO_FC55_READY] Source=${source}: Terminal communication verified READY via FC55 RC=00.`);
          return true;
        }
        console.warn(`[${new Date().toISOString()}] [AUTO_RECOVERY_FAILED] Source=${source}: restoreTerminalCommunication(60000) did not reach READY.`);
        return false;
      } catch (err) {
        console.error(`[${new Date().toISOString()}] [AUTO_RECOVERY_FAILED] Source=${source}: ${err.message}`);
        return false;
      } finally {
        this._autoLinkRecoveryPromise = null;
      }
    })();

    return await this._autoLinkRecoveryPromise;
  }

  /**
   * Persistent background Ethernet link monitor so LAN reconnects are detected
   * even after the per-payment link monitor has stopped.
   */
  startPersistentLinkMonitor() {
    if (this._persistentLinkTimer) return;
    let lastEthUp = this._isAdapterUp ? this._isAdapterUp('Ethernet') : true;
    this._persistentLinkTimer = setInterval(() => {
      try {
        const isUp = this._isAdapterUp ? this._isAdapterUp('Ethernet') : true;
        if (lastEthUp && !isUp) {
          lastEthUp = false;
          this.setCommState(COMM_STATES.DISCONNECTED, 'Persistent monitor detected Ethernet link down');
        } else if (!lastEthUp && isUp) {
          lastEthUp = true;
          console.warn(`[${new Date().toISOString()}] [NETWORK_LINK_UP] [PERSISTENT_MONITOR] Ethernet link-up detected.`);
          if (this.commState !== COMM_STATES.READY) {
            this.handleNetworkLinkRestored('PERSISTENT_LINK_MONITOR').catch(() => {});
          }
        }
      } catch (_) {}
    }, 3000);
    if (this._persistentLinkTimer.unref) this._persistentLinkTimer.unref();
  }

  stopPersistentLinkMonitor() {
    if (this._persistentLinkTimer) {
      clearInterval(this._persistentLinkTimer);
      this._persistentLinkTimer = null;
    }
  }

  /**
   * Waits for terminal LAN connectivity with bounded backoff polling.
   * Avoids dispatching same-ECN recovery frames while physical LAN is unplugged.
   *
   * @param {number} maxWaitMs Maximum total time to wait for LAN (default 30000ms)
   * @param {Function} onProgress Progress callback for UI notification
   * @returns {Promise<boolean>}
   */
  async waitForTerminalLanConnectivity(maxWaitMs = 30000, onProgress = null) {
    const start = Date.now();
    let pollCount = 0;
    const probeTimeout = Math.min(2000, maxWaitMs);
    const probeInterval = 1000;

    console.log(`[${new Date().toISOString()}] [LAN_PROBE_STARTED] Waiting for terminal LAN link availability (max ${maxWaitMs / 1000}s)...`);

    while (true) {
      pollCount++;
      const isReachable = await this.probeTerminalTcpConnection(probeTimeout);
      if (isReachable) {
        const took = Date.now() - start;
        console.log(`[${new Date().toISOString()}] [LAN_AVAILABLE] Terminal LAN link is ACTIVE (reachable at ${this.config.terminalIp}:${this.config.terminalPort}, poll #${pollCount}, took ${took}ms).`);
        return true;
      }

      const elapsed = Date.now() - start;
      if (elapsed >= maxWaitMs) {
        break;
      }

      const remainingSec = Math.max(0, Math.round((maxWaitMs - elapsed) / 1000));
      if (onProgress) {
        onProgress({
          status: 'recovery_wait',
          message: `Terminal LAN is unreachable. Please reconnect LAN cable (waiting up to ${remainingSec}s)...`,
        });
      }
      console.warn(`[${new Date().toISOString()}] [NetsService] [POS-014] Terminal LAN probe failed (poll #${pollCount}). Retrying in ${probeInterval}ms... (${remainingSec}s remaining)`);
      const nextSleep = Math.min(probeInterval, Math.max(0, maxWaitMs - (Date.now() - start)));
      if (nextSleep > 0) {
        await this._delay(nextSleep);
      }
    }

    console.error(`[${new Date().toISOString()}] [NetsService] [POS-014] Terminal LAN wait timed out after ${maxWaitMs / 1000}s. Terminal remains unreachable.`);
    return false;
  }

  /**
   * POS-014: Same-ECN Recovery Handler.
   * Recovers an uncertain transaction by resending the request using the SAME original ECN,
   * original amount, and original ECR reference number without generating a new ECN.
   *
   * Validations enforced:
   * 1. Original ECN === Recovery ECN.
   * 2. Zero calls to ECN sequence generator.
   * 3. Terminal concurrency guard (isProcessing / isRecoveryInProgress).
   * 4. Scoped unresolved record clearing only upon confirmed matching approval.
   *
   * @private
   */
  async _recoverWithSameEcn({
    originalEcn,
    refNum,
    amount,
    amountStr,
    flowName,
    txnType,
    initialError,
    onProgress = null,
    context = {},
  }) {
    const requestId = context.requestId || 'REQ_' + Date.now();
    const triggerSource = context.triggerSource || 'CASHIER_ACTION';
    if (this.isRecoveryInProgress) {
      console.warn(`[NetsService] [POS-014] [${flowName}] Recovery already in progress for ECN=${originalEcn}. Rejecting concurrent recovery loop.`);
      throw new Error(`Recovery already in progress for this transaction (ECN=${originalEcn}).`);
    }

    const recoveryEcn = originalEcn;
    // CRITICAL VALIDATION: Original ECN === Recovery ECN
    if (!originalEcn || !recoveryEcn || originalEcn !== recoveryEcn) {
      const ecnMismatchErr = new Error(`POS-014 Pre-condition failed: Original ECN (${originalEcn}) does not match Recovery ECN (${recoveryEcn}). Aborting recovery.`);
      console.error(`[NetsService] [POS-014] ${ecnMismatchErr.message}`);
      throw ecnMismatchErr;
    }

    this.isRecoveryInProgress = true;
    const initialDelay = this.config.recoveryInitialDelayMs !== undefined ? this.config.recoveryInitialDelayMs : 4000;
    const startTime = Date.now();

    const recoveryAudit = {
      ecn: originalEcn,
      originalEcn,
      recoveryEcn,
      ecrRef: refNum,
      amount,
      amountStr,
      flowName,
      txnType,
      recoveryCommandType: txnType === 'I0' ? 'FC I0 (Same ECN)' : 'FC 30 (Same ECN)',
      initialErrorCode: initialError?.code || 'UNKNOWN',
      initialErrorMessage: initialError?.message || '',
      startedAt: new Date().toISOString(),
      recoveryAttempts: [],
      status: 'RECOVERY_IN_PROGRESS',
    };

    console.warn(`[${new Date().toISOString()}] [NetsService] [POS-014] [${flowName}] Initiating Same-ECN Recovery for ECN=${originalEcn} (Ref=${refNum}, Amt=${amount}, RequestID=${requestId}, Source=${triggerSource}). Waiting ${initialDelay}ms for link stabilization...`);

    if (onProgress) {
      onProgress({
        status: 'recovery_wait',
        message: 'Reconnecting to NETS Terminal...',
      });
    }

    if (initialDelay > 0) {
      await this._delay(initialDelay);
    }

    // POS-014: Check/Wait for LAN link availability before dispatching same-ECN recovery frame
    // Ensures POS does not dispatch into a dead socket or abort before the user plugs LAN back in
    const maxLanWaitMs = this.config.recoveryLanMaxWaitMs !== undefined ? this.config.recoveryLanMaxWaitMs : 30000;
    const isLanReachable = await this.waitForTerminalLanConnectivity(maxLanWaitMs, onProgress);
    if (!isLanReachable) {
      console.error(`[${new Date().toISOString()}] [NetsService] [POS-014] [${flowName}] Terminal unreachable over LAN after ${maxLanWaitMs / 1000}s. Aborting same-ECN dispatch. Preserving UNKNOWN.`);
      const lanUnreachableErr = new Error(`Terminal unreachable over LAN. Connection could not be re-established after ${maxLanWaitMs / 1000}s.`);
      lanUnreachableErr.code = 'ETIMEDOUT';
      this.isRecoveryInProgress = false;

      recoveryAudit.status = 'UNRESOLVED';
      recoveryAudit.unresolvedReason = `Same ECN recovery could not be dispatched: Terminal unreachable over LAN after ${maxLanWaitMs / 1000}s. Outcome is UNKNOWN.`;
      recoveryAudit.lastTransportError = {
        code: 'ETIMEDOUT',
        message: lanUnreachableErr.message,
      };
      this.saveUnresolvedTransaction(recoveryAudit);

      const unresErr = new Error(`Transaction outcome unknown for ${flowName} (ECN=${originalEcn}). Terminal unreachable after LAN disconnect. Manual reconciliation required. Do NOT recharge customer.`);
      unresErr.code = 'ERECONCILIATIONREQUIRED';
      unresErr.originalEcn = originalEcn;
      unresErr.recoveryEcn = recoveryEcn;
      unresErr.lastError = lanUnreachableErr;
      unresErr.unresolved = recoveryAudit;
      throw unresErr;
    }

    if (onProgress) {
      onProgress({
        status: 'recovering',
        message: `LAN active. Recovering transaction using original ECN ${originalEcn}...`,
      });
    }

    // Build frame with exact original parameters
    let frame;
    const isCreditCard = txnType === 'I0';
    if (isCreditCard) {
      frame = buildNetsFrame({
        ecn: originalEcn,
        functionCode: 'I0',
        versionCode: '01',
        fields: [
          { code: '40', value: amountStr },
          { code: 'HD', value: refNum },
        ],
      });
    } else {
      const refCode = (this.config.ecrRefFieldCode || 'HD').toUpperCase().slice(0, 2);
      frame = buildNetsFrame({
        ecn: originalEcn,
        functionCode: '30',
        versionCode: '01',
        fields: [
          { code: 'T2', value: txnType || '01' },
          { code: '40', value: amountStr },
          { code: refCode, value: refNum },
        ],
      });
    }

    const txHex = frame.toString('hex').toUpperCase();
    const packetType = isCreditCard ? 'FC I0 (Credit Sale Same-ECN)' : `FC 30 (Purchase Same-ECN T2=${txnType || '01'})`;
    console.log(`[${new Date().toISOString()}] [RECOVERY_FC30_TX] [${flowName}] Original ECN=${originalEcn}, Recovery ECN=${recoveryEcn}, Amount=${amount} (${amountStr}), Ref=${refNum}, RequestID=${requestId}, Source=${triggerSource}, PacketType=${packetType}`);
    console.log(`[${new Date().toISOString()}] [SAME_ECN_RECOVERY_TX] [${flowName}] Original ECN=${originalEcn}, Recovery ECN=${recoveryEcn}, Amount=${amount} (${amountStr}), Ref=${refNum}, RequestID=${requestId}, Source=${triggerSource}`);
    console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] [${flowName}] Recovery TX Raw Hex (${frame.length} bytes): ${txHex}`);

    let recoveryRes = null;
    let recoveryErr = null;

    const retryDelay = this.config.recoveryRetryDelayMs !== undefined ? this.config.recoveryRetryDelayMs : 2000;
    const maxRetries = this.config.recoveryMaxRetries !== undefined ? this.config.recoveryMaxRetries : 2;
    const totalAttempts = 1 + maxRetries;
    const recoveryTimeout = this.config.recoveryTimeoutMs || this.config.financialTimeoutMs || 90000;

    try {
      for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        console.log(`[${new Date().toISOString()}] [RECOVERY_ATTEMPT] [${flowName}] Attempt ${attempt}/${totalAttempts}: Dispatched ${packetType} (${frame.length} bytes), ECN=${recoveryEcn}, Ref=${refNum}, Amount=${amount}, Timeout=${recoveryTimeout}ms`);
        if (onProgress) {
          onProgress({
            status: 'recovering',
            message: 'Checking Previous Transaction...',
          });
        }

        try {
          recoveryRes = await this.sendPacket(frame, recoveryTimeout, onProgress, {
            isRecovery: true,
            isFinancial: true,
            amount,
            amountStr,
            isQr: txnType === '04',
            txnType: txnType || '01',
            flowName,
            ecn: recoveryEcn,
            ecrRef: refNum,
          });

          recoveryAudit.recoveryAttempts.push({
            attempt,
            packetType,
            recoveryEcn,
            timestamp: new Date().toISOString(),
            success: true,
            responseCode: recoveryRes?.parsed?.responseCode,
            approvalCode: recoveryRes?.parsed?.approvalCode,
          });

          // If terminal responded, break out of retry loop to process outcome
          break;
        } catch (err) {
          recoveryErr = err;
          const errCode = err.code || (err.message && err.message.includes('timed out') ? 'ETIMEDOUT' : 'UNKNOWN');
          console.warn(`[${new Date().toISOString()}] [RECOVERY_ATTEMPT_FAILED] [${flowName}] Attempt ${attempt}/${totalAttempts} (${packetType}) failed: ${err.message} (code=${errCode})`);

          recoveryAudit.recoveryAttempts.push({
            attempt,
            packetType,
            recoveryEcn,
            timestamp: new Date().toISOString(),
            success: false,
            errorCode: errCode,
            errorMessage: err.message,
          });

          const eligibleErrorCodes = ['ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'ESOCKET', 'EUNCERTAIN_SOCKET_CLOSED'];
          const isEligibleRetry = eligibleErrorCodes.some(c => errCode.includes(c) || err.message.includes(c));

          if (attempt < totalAttempts && isEligibleRetry) {
            console.log(`[${new Date().toISOString()}] [RECOVERY_RETRY_WAIT] Retrying same-ECN recovery in ${retryDelay}ms (Attempt ${attempt + 1}/${totalAttempts})...`);
            if (retryDelay > 0) {
              await this._delay(retryDelay);
            }
          } else {
            break;
          }
        }
      }
    } finally {
      this.isRecoveryInProgress = false;
    }

    const duration = Date.now() - startTime;

    if (recoveryRes && recoveryRes.parsed) {
      const rxHex = recoveryRes.rawHex ? recoveryRes.rawHex.toUpperCase() : '';
      const responseCode = recoveryRes.parsed.responseCode;
      const isApproved = recoveryRes.parsed.isApproved;

      console.log('[' + new Date().toISOString() + '] [RECOVERY_RX] [' + flowName + '] ECN=' + recoveryEcn + ', Ref=' + refNum + ', Amount=' + amount + ', SocketId=' + (recoveryRes.socketId || 'N/A') + ', TXBytes=' + frame.length + ', RXBytes=' + (rxHex ? rxHex.length / 2 : 0) + ', RC=' + responseCode + ' (' + (recoveryRes.parsed.responseDescription || 'N/A') + '), HostRC=' + (recoveryRes.parsed.hostResponseCode || 'N/A') + ', ApprovalCode=' + (recoveryRes.parsed.approvalCode || 'N/A') + ', isApproved=' + isApproved + ', took=' + duration + 'ms: ' + sanitizeRawHex(rxHex));

      if (isApproved) {
        // Strict POS-014 Identity Verification: Same-ECN response must match original ECN,
        // expected Function Code, non-zero ECR Reference (HD/HS), and non-zero Amount (40).
        const parsedFields = recoveryRes.parsed.fields || {};
        const resEcn = (recoveryRes.parsed.ecn || '').trim();
        const expectedFc = isCreditCard ? 'I0' : '30';
        const resFc = (recoveryRes.parsed.functionCode || '').trim();
        const resRef = (parsedFields['HD'] || parsedFields['HS'] || '').trim();
        const expectedRef = (refNum || '').trim();
        const resAmtStr = (parsedFields['40'] || '').trim();
        const expectedAmt12 = (amountStr || '').padStart(12, '0');
        const actualAmt12 = resAmtStr.padStart(12, '0');

        const isEcnMatched = Boolean(resEcn) && (resEcn === originalEcn);
        const isFcMatched = Boolean(resFc) && (resFc === expectedFc);
        const isRefMatched = Boolean(resRef) && !/^0+$/.test(resRef) && Boolean(expectedRef) && (resRef === expectedRef);
        const isAmountMatched = Boolean(resAmtStr) && !/^0+$/.test(actualAmt12) && (actualAmt12 === expectedAmt12);

        if (!isEcnMatched || !isFcMatched || !isRefMatched || !isAmountMatched) {
          console.warn(`[${new Date().toISOString()}] [SAME_ECN_IDENTITY_MISMATCH] [${flowName}] Expected(ECN=${originalEcn}, FC=${expectedFc}, Ref=${expectedRef}, Amt=${expectedAmt12}) != Actual(ECN=${resEcn}, FC=${resFc}, Ref=${resRef}, Amt=${actualAmt12}). Preserving UNRESOLVED.`);
          recoveryAudit.status = 'UNRESOLVED';
          recoveryAudit.unresolvedReason = `Same-ECN response identity mismatch (ECN=${resEcn}, FC=${resFc}, Ref=${resRef}, Amt=${actualAmt12}). Outcome remains UNKNOWN.`;
          this.saveUnresolvedTransaction(recoveryAudit);

          const mismatchErr = new Error(`Transaction outcome unknown for ${flowName} (ECN=${originalEcn}). Returned terminal transaction did not match expected details.`);
          mismatchErr.code = 'ERECONCILIATIONREQUIRED';
          mismatchErr.originalEcn = originalEcn;
          mismatchErr.recoveryEcn = recoveryEcn;
          mismatchErr.unresolved = recoveryAudit;
          throw mismatchErr;
        }

        if (onProgress) {
          onProgress({
            status: 'recovering',
            message: 'Reconciling Payment...',
          });
        }
        console.log(`[${new Date().toISOString()}] [RECOVERED_APPROVED] [${flowName}] ECN=${originalEcn}, Ref=${refNum}, ApprovalCode=${recoveryRes.parsed.approvalCode || parsedFields['01'] || ''}`);

        // Clear only this matching unresolved record from persistence
        const unresList = this.loadUnresolvedTransactions();
        const unresIdx = unresList.findIndex(t => t.ecn === originalEcn || t.originalEcn === originalEcn || t.ecrRef === refNum);
        if (unresIdx >= 0) {
          unresList.splice(unresIdx, 1);
          this.saveUnresolvedTransactions(unresList);
        }

        const approvedResult = {
          ecn: originalEcn,
          recoveryEcn,
          isApproved: true,
          recovered: true,
          recoveryMethod: 'SAME_ECN',
          paymentType: flowName,
          txnType: txnType || '01',
          functionCode: isCreditCard ? 'I0' : '30',
          approvalReason: `Approved (Conclusively recovered via same ECN retransmission for ${flowName})`,
          responseCode: recoveryRes.parsed.responseCode,
          hostResponseCode: recoveryRes.parsed.hostResponseCode,
          responseDescription: recoveryRes.parsed.responseDescription,
          approvalCode: recoveryRes.parsed.approvalCode || recoveryRes.parsed.fields['01'] || '',
          stan: recoveryRes.parsed.fields['65'] || recoveryRes.parsed.fields['30'] || '',
          rrn: recoveryRes.parsed.fields['D3'] || '',
          merchantId: recoveryRes.parsed.fields['D1'] || '',
          terminalId: recoveryRes.parsed.fields['16'] || '',
          cardLabel: recoveryRes.parsed.fields['L7'] || recoveryRes.parsed.fields['D8'] || recoveryRes.parsed.fields['D7'] || '',
          receiptData: recoveryRes.parsed.fields['RP'] || '',
          date: recoveryRes.parsed.fields['03'] || '',
          time: recoveryRes.parsed.fields['04'] || '',
          amount: amount,
          ecrRef: refNum,
          fields: recoveryRes.parsed.fields,
          rawHex: recoveryRes.rawHex,
          duration,
        };

        this.lastTransaction = approvedResult;
        this.recordAuditHistory({
          ...approvedResult,
          status: 'RECOVERED_APPROVED',
          txHex,
          rxHex,
        });

        return approvedResult;
      }

      // If terminal returns confirmed cancellation (RC=XX)
      if (responseCode === 'XX') {
        console.warn(`[NetsService] [POS-014] [${flowName}] Same ECN recovery confirmed transaction cancelled by user on terminal (RC=XX). Marking CANCELLED.`);
        const unresList = this.loadUnresolvedTransactions();
        const unresIdx = unresList.findIndex(t => t.ecn === originalEcn || t.originalEcn === originalEcn);
        if (unresIdx >= 0) {
          unresList.splice(unresIdx, 1);
          this.saveUnresolvedTransactions(unresList);
        }

        const cancelledResult = {
          ecn: originalEcn,
          recoveryEcn,
          isApproved: false,
          recovered: true,
          recoveryMethod: 'SAME_ECN',
          paymentType: flowName,
          txnType: txnType || '01',
          functionCode: isCreditCard ? 'I0' : '30',
          approvalReason: 'Transaction Cancelled on Terminal',
          responseCode: 'XX',
          responseDescription: recoveryRes.parsed.responseDescription || 'Transaction Cancelled',
          amount,
          ecrRef: refNum,
          duration,
          rawHex: recoveryRes.rawHex,
        };

        this.lastTransaction = cancelledResult;
        this.recordAuditHistory({
          ...cancelledResult,
          status: 'CANCELLED',
          txHex,
          rxHex,
        });

        return cancelledResult;
      }

      // If terminal returns uncertain / busy / timeout response code (e.g. US, TO, TB, CE)
      if (['US', 'TO', 'TB', 'CE'].includes(responseCode)) {
        console.warn('[NetsService] [POS-014] [' + flowName + '] Same ECN recovery returned uncertain status code ' + responseCode + ' (' + (recoveryRes.parsed.responseDescription || 'Uncertain') + '). Transaction remains UNRESOLVED.');
        const uncertainErr = new Error('Transaction outcome remains uncertain after same-ECN recovery (response code: ' + responseCode + '). Manual reconciliation required.');
        uncertainErr.code = 'ERECONCILIATIONREQUIRED';
        uncertainErr.originalEcn = originalEcn;
        uncertainErr.recoveryEcn = recoveryEcn;
        uncertainErr.responseCode = responseCode;
        throw uncertainErr;
      }

      // Other confirmed non-approved response code (e.g. definitive bank decline: 05, 51, 54, etc.)
      console.warn(`[NetsService] [POS-014] [${flowName}] Same ECN recovery returned terminal response code ${responseCode} (${recoveryRes.parsed.responseDescription}). Marking DECLINED.`);

      // Clear matching unresolved record from persistence upon definitive decline
      const unresList = this.loadUnresolvedTransactions();
      const unresIdx = unresList.findIndex(t => t.ecn === originalEcn || t.originalEcn === originalEcn);
      if (unresIdx >= 0) {
        unresList.splice(unresIdx, 1);
        this.saveUnresolvedTransactions(unresList);
      }

      const declinedResult = {
        ecn: originalEcn,
        recoveryEcn,
        isApproved: false,
        recovered: true,
        recoveryMethod: 'SAME_ECN',
        paymentType: flowName,
        txnType: txnType || '01',
        functionCode: isCreditCard ? 'I0' : '30',
        approvalReason: recoveryRes.parsed.approvalReason || `Declined (${responseCode})`,
        responseCode,
        responseDescription: recoveryRes.parsed.responseDescription,
        amount,
        ecrRef: refNum,
        duration,
        rawHex: recoveryRes.rawHex,
      };

      this.lastTransaction = declinedResult;
      this.recordAuditHistory({
        ...declinedResult,
        status: 'DECLINED',
        txHex,
        rxHex,
      });

      return declinedResult;
    }

    // Transport error during same ECN recovery: State remains UNKNOWN / UNRESOLVED
    console.error(`[${new Date().toISOString()}] [UNRESOLVED] [${flowName}] ECN=${originalEcn}, Ref=${refNum}: Recovery failed with transport error (${recoveryErr?.message}). Outcome remains UNKNOWN.`);

    recoveryAudit.status = 'UNRESOLVED';
    recoveryAudit.unresolvedReason = `Same ECN recovery failed (${recoveryErr?.message}). Terminal status could not be verified. Outcome is UNKNOWN.`;
    recoveryAudit.lastTransportError = {
      code: recoveryErr?.code || 'ETIMEDOUT',
      message: recoveryErr?.message || 'Terminal communication timed out during same ECN recovery',
    };
    recoveryAudit.duration = duration;

    this.saveUnresolvedTransaction(recoveryAudit);

    const recoveryExhaustedErr = new Error(`Transaction outcome unknown for ${flowName} (ECN=${originalEcn}). Terminal recovery attempt failed. Manual reconciliation required. Do NOT recharge customer.`);
    recoveryExhaustedErr.code = 'ERECONCILIATIONREQUIRED';
    recoveryExhaustedErr.originalEcn = originalEcn;
    recoveryExhaustedErr.recoveryEcn = recoveryEcn;
    recoveryExhaustedErr.lastError = recoveryErr;
    recoveryExhaustedErr.unresolved = recoveryAudit;
    throw recoveryExhaustedErr;
  }

  /**
   * POS-013: Bounded LAN Recovery and FC 56 Retry Handler
   * Encapsulates safe recovery with bounded backoff, retry loop for transport errors,
   * fresh atomic ECNs per attempt, and strict reconciliation matching.
   *
   * @private
   */
  async _recoverWithLastApproved({
    originalEcn,
    refNum,
    amount,
    amountStr,
    flowName,
    txnType,
    initialError,
    onProgress = null,
    context = {},
  }) {
    const requestId = context.requestId || 'REQ_' + Date.now();
    const triggerSource = context.triggerSource || 'CASHIER_SECOND_PAY';
    if (this.isRecoveryInProgress) {
      console.warn(`[NetsService] [POS-013] [${flowName}] Recovery already in progress for ECN=${originalEcn}. Rejecting concurrent recovery loop.`);
      throw new Error(`Recovery already in progress for this transaction (ECN=${originalEcn}).`);
    }

    this.isRecoveryInProgress = true;
    const initialDelay = this.config.recoveryInitialDelayMs !== undefined ? this.config.recoveryInitialDelayMs : 4000;
    const retryDelay = this.config.recoveryRetryDelayMs !== undefined ? this.config.recoveryRetryDelayMs : 2000;
    const maxRetries = this.config.recoveryMaxRetries !== undefined ? this.config.recoveryMaxRetries : 2;

    const recoveryAudit = {
      ecn: originalEcn,
      originalEcn,
      ecrRef: refNum,
      amount,
      amountStr,
      flowName,
      txnType,
      initialErrorCode: initialError?.code || 'UNKNOWN',
      initialErrorMessage: initialError?.message || '',
      startedAt: new Date().toISOString(),
      recoveryAttempts: [],
      status: 'RECOVERY_IN_PROGRESS',
    };

    console.warn(`[${new Date().toISOString()}] [NetsService] [POS-013] [${flowName}] Initiating safe LAN recovery for ECN=${originalEcn} (Ref=${refNum}, Amt=${amount}). Waiting ${initialDelay}ms for link stabilization...`);

    if (onProgress) {
      onProgress({
        status: 'recovery_wait',
        message: 'Reconnecting to NETS Terminal...',
      });
    }

    // Step 1: Bounded initial wait period to let POS LAN cable reconnect and terminal ECR reset
    if (initialDelay > 0) {
      await this._delay(initialDelay);
    }

    let inquiry = null;
    let lastInqErr = null;
    const eligibleErrorCodes = ['ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'ESOCKET'];

    // Step 2: Retry loop (Attempt 1 + up to maxRetries)
    // Per NETS POS-014 Specification: In reconciliation, reuse the exact original ECN on attempt 1.
    // If subsequent network retries are needed, fallback to fresh sequential ECN if required.
    const totalAttempts = 1 + maxRetries;
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      let recoveryEcn = null;
      try {
        recoveryEcn = originalEcn || await this.getNextEcnAsync();
        console.log(`[NetsService] [POS-013] [${flowName}] FC 56 recovery attempt ${attempt}/${totalAttempts} with ECN=${recoveryEcn} (Original=${originalEcn})`);

        if (onProgress) {
          onProgress({
            status: 'recovering',
            message: 'Checking Previous Transaction...',
          });
        }

        inquiry = await this.getLastApprovedTransaction(recoveryEcn, { requestId, triggerSource });
        recoveryAudit.recoveryAttempts.push({
          attempt,
          recoveryEcn,
          timestamp: new Date().toISOString(),
          success: true,
          responseCode: inquiry.responseCode,
          approvalCode: inquiry.approvalCode,
        });

        // FC 56 succeeded at transport level
        break;
      } catch (inqErr) {
        lastInqErr = inqErr;
        const errCode = inqErr.code || (inqErr.message.includes('timed out') ? 'ETIMEDOUT' : 'UNKNOWN');
        console.warn(`[NetsService] [POS-013] [${flowName}] FC 56 recovery attempt ${attempt}/${totalAttempts} failed: ${inqErr.message} (code=${errCode})`);

        recoveryAudit.recoveryAttempts.push({
          attempt,
          recoveryEcn,
          timestamp: new Date().toISOString(),
          success: false,
          errorCode: errCode,
          errorMessage: inqErr.message,
        });

        // Terminal socket error occurred during recovery attempt.
        // In strict compliance with official NETS ECR II v1.27.005 specification,
        // no undocumented or non-standard framing probes are transmitted to the payment terminal.

        const isEligibleRetry = eligibleErrorCodes.some(c => errCode.includes(c) || inqErr.message.includes(c));
        if (attempt < totalAttempts && isEligibleRetry) {
          console.log(`[NetsService] [POS-013] [${flowName}] Retrying FC 56 in ${retryDelay}ms...`);
          if (retryDelay > 0) await this._delay(retryDelay);
        } else if (!isEligibleRetry) {
          console.error(`[NetsService] [POS-013] [${flowName}] Non-transport error encountered. Aborting retries.`);
          break;
        }
      }
    }

    this.isRecoveryInProgress = false;

    // Step 3: Evaluate Inquiry Outcome
    if (inquiry) {
      // Check for uncertain or busy response codes from terminal (e.g. US, TO, TB, CE)
      const rc = (inquiry.responseCode || '').trim().toUpperCase();
      if (['US', 'TO', 'TB', 'CE'].includes(rc)) {
        console.warn(`[NetsService] [POS-013] [${flowName}] FC 56 returned uncertain response code '${rc}' (${inquiry.description || 'Uncertain'}). Terminal status remains UNKNOWN. Retaining UNRESOLVED state.`);
        recoveryAudit.status = 'UNRESOLVED';
        recoveryAudit.unresolvedReason = `FC 56 returned uncertain response code '${rc}' (${inquiry.description || 'Uncertain'}). Outcome is UNKNOWN. Retaining UNRESOLVED state.`;
        recoveryAudit.lastTransportError = {
          code: 'EUNCERTAIN_FC56',
          message: `FC 56 returned uncertain response code ${rc}`,
        };
        this.saveUnresolvedTransaction(recoveryAudit);

        const uncertainErr = new Error(`Transaction outcome unknown for ${flowName} (ECN=${originalEcn}). Terminal returned uncertain code ${rc}. Manual reconciliation required.`);
        uncertainErr.code = 'ERECONCILIATIONREQUIRED';
        uncertainErr.originalEcn = originalEcn;
        uncertainErr.recoveryAttempts = recoveryAudit.recoveryAttempts;
        uncertainErr.unresolved = recoveryAudit;
        throw uncertainErr;
      }

      // Strict Multi-Field Matching in compliance with NETS POS-013 / POS-014:
      // Approval-recovery requires that EVERY required identity field matches strictly:
      // 1. Original ECN (nested ECN in FC56 must match original purchase ECN; mandatory)
      // 2. Original ECR reference (HD or HS, strict equality after normalization; mandatory)
      // 3. Original transaction amount (40, strict 12-digit normalized string equality; mandatory)
      // 4. Original function code (nested FC must match '30' or 'I0'; mandatory)
      const inqRef = (inquiry.fields['HD'] || inquiry.fields['HS'] || '').trim();
      const refNumTrim = (refNum || '').trim();
      const isRefMatched = Boolean(inqRef) && Boolean(refNumTrim) && (inqRef === refNumTrim);

      const inqAmountStr = (inquiry.fields['40'] || '').trim();
      const expectedAmount12 = (amountStr || '').padStart(12, '0');
      const actualAmount12 = inqAmountStr.padStart(12, '0');
      const isAmountMatched = Boolean(inqAmountStr) && (actualAmount12 === expectedAmount12) && !/^0+$/.test(actualAmount12);

      // Mandatory nested ECN extraction from documented TD nested structure only (Section 4.3.2):
      // Outer FC56 ECN must NEVER be substituted for the original nested FC30 ECN.
      const nestedEcn = (inquiry.parsed?.nestedTransaction?.ecn || '').trim();
      const isEcnMatched = Boolean(nestedEcn) && (nestedEcn === originalEcn);

      // Mandatory nested Function Code extraction from documented TD nested structure only:
      // Outer FC56 function code ('56') must NEVER be substituted for original nested purchase FC ('30' or 'I0').
      const expectedFc = (txnType === 'I0' || flowName.toLowerCase().includes('credit')) ? 'I0' : '30';
      const nestedFc = (inquiry.parsed?.nestedTransaction?.functionCode || '').trim();
      const isFcMatched = Boolean(nestedFc) && (nestedFc === expectedFc);

      // All 4 fields are strictly mandatory and must match
      const isFullIdentityMatch = isRefMatched && isAmountMatched && isEcnMatched && isFcMatched;
      console.log(`[${new Date().toISOString()}] [FC56_IDENTITY_COMPARISON] [${flowName}] ECN(expected='${originalEcn}', actual='${nestedEcn}', match=${isEcnMatched}) | FC(expected='${expectedFc}', actual='${nestedFc}', match=${isFcMatched}) | Ref(expected='${refNumTrim}', actual='${inqRef}', match=${isRefMatched}) | Amt(expected='${expectedAmount12}', actual='${actualAmount12}', match=${isAmountMatched}) | RC=${rc}, HC=${inquiry.parsed?.hostResponseCode || 'N/A'}, isApproved=${Boolean(inquiry.parsed?.isApproved)}, fullMatch=${isFullIdentityMatch}`);

      // SCENARIO A: Conclusive Approval Match (Every identity field strictly verified)
      if (inquiry.success && isFullIdentityMatch && inquiry.parsed.isApproved) {
        if (onProgress) {
          onProgress({
            status: 'recovering',
            message: 'Reconciling Payment...',
          });
        }
        console.log(`[NetsService] [POS-013] [${flowName}] Transaction conclusively matched & recovered via FC 56! All 4 required identity fields strictly matched (ECN=${nestedEcn}, Ref=${inqRef}, Amt=${inqAmountStr}, FC=${nestedFc}). Approved.`);
        // If an unresolved record existed for this transaction, clean only this matching record
        const unresList = this.loadUnresolvedTransactions();
        const unresIdx = unresList.findIndex(t => t.ecn === originalEcn || t.originalEcn === originalEcn);
        if (unresIdx >= 0) {
          unresList.splice(unresIdx, 1);
          this.saveUnresolvedTransactions(unresList);
        }

        const recoveredResult = {
          ecn: originalEcn,
          recoveryEcn: inquiry.ecn,
          recoveryAttempts: recoveryAudit.recoveryAttempts,
          isApproved: true,
          recovered: true,
          paymentType: flowName,
          txnType,
          functionCode: txnType === 'I0' ? 'I0' : '30',
          approvalReason: `Approved (Conclusively matched & recovered via FC 56 for ${flowName})`,
          responseCode: inquiry.responseCode,
          hostResponseCode: inquiry.parsed.hostResponseCode,
          responseDescription: `Approved (Recovered via FC 56 Inquiry for ${flowName})`,
          approvalCode: inquiry.approvalCode,
          stan: inquiry.fields['65'] || inquiry.fields['30'] || '',
          rrn: inquiry.fields['D3'] || '',
          merchantId: inquiry.fields['D1'] || '',
          terminalId: inquiry.fields['16'] || '',
          cardLabel: inquiry.fields['L7'] || inquiry.fields['D8'] || inquiry.fields['D7'] || '',
          cardIssuer: inquiry.fields['D7'] || '',
          cardScheme: inquiry.fields['D8'] || '',
          acquirer: inquiry.fields['9H'] || inquiry.fields['9G'] || '',
          maskedPan: inquiry.fields['30'] || '',
          receiptData: inquiry.fields['RP'] || '',
          date: inquiry.fields['03'] || '',
          time: inquiry.fields['04'] || '',
          amount: amount,
          ecrRef: refNum,
          fields: inquiry.fields,
          rawHex: inquiry.rawHex,
        };
        this.lastTransaction = recoveredResult;
        this.recordAuditHistory({
          ...recoveredResult,
          status: 'RECOVERED_APPROVED',
        });
        return recoveredResult;
      }

      // GUARD: If FC56 response fields are empty, missing, all zeros, or unparseable,
      // NEVER classify as confirmed decline or clear unresolved records.
      // A zero reference ('0000000000000') or zero amount ('000000000000') indicates no approved transaction on terminal or unpopulated buffer,
      // which is inconclusive for determining the status of an in-flight transaction.
      // Retain UNRESOLVED and require manual reconciliation.
      const isRefZeroOrEmpty = !inqRef || /^0+$/.test(inqRef);
      const isAmtZeroOrEmpty = !inqAmountStr || /^0+$/.test(inqAmountStr);
      if (isRefZeroOrEmpty || isAmtZeroOrEmpty) {
        console.error(`[NetsService] [POS-014] [${flowName}] FC 56 returned incomplete, zero, or unparseable reference or amount (inqRef='${inqRef}', inqAmt='${inqAmountStr}'). Cannot establish transaction identity. Retaining UNRESOLVED state.`);

        recoveryAudit.status = 'UNRESOLVED';
        recoveryAudit.unresolvedReason = `FC 56 returned incomplete, zero, or unparseable fields (inqRef='${inqRef}', inqAmt='${inqAmountStr}'). Terminal status remains UNKNOWN. Retaining UNRESOLVED state.`;
        recoveryAudit.lastTransportError = {
          code: 'EUNPARSEABLE_FC56',
          message: 'FC 56 response missing or zero reference/amount',
        };

        this.saveUnresolvedTransaction(recoveryAudit);

        const ambigErr = new Error(`Transaction outcome unknown for ${flowName} (ECN=${originalEcn}). FC 56 inquiry returned inconclusive zero or unparseable fields. Transaction preserved for reconciliation. Do NOT recharge customer.`);
        ambigErr.code = 'ERECONCILIATIONREQUIRED';
        ambigErr.originalEcn = originalEcn;
        ambigErr.recoveryAttempts = recoveryAudit.recoveryAttempts;
        ambigErr.unresolved = recoveryAudit;
        throw ambigErr;
      }

      // SCENARIO B: Inquiry succeeded with valid terminal fields but returned a NON-MATCHING transaction
      // SAFE RECONCILIATION & DUPLICATE DEDUCTION PREVENTION (NETS Section 3.1.2 & 3.1.3):
      // A non-matching last-approved transaction does NOT conclusively prove the original transaction was not approved;
      // it only proves that the last approved transaction on the terminal was a different transaction.
      // Therefore, the unresolved transaction MUST PRESERVE its UNRESOLVED state.
      // A fresh FC30 purchase MUST NEVER be permitted while the original transaction remains uncertain.
      console.warn(`[NetsService] [POS-013] [${flowName}] FC 56 returned non-matching transaction (inqRef='${inqRef}', expected='${refNum}', inqAmt='${inqAmountStr}', expected='${amountStr}'). Transaction outcome remains UNRESOLVED to prevent duplicate customer charge.`);

      recoveryAudit.status = 'UNRESOLVED';
      recoveryAudit.unresolvedReason = `FC 56 returned non-matching last approved transaction (inqRef='${inqRef}', inqAmt='${inqAmountStr}'). Status of original ECN=${originalEcn} remains UNRESOLVED. Retaining UNRESOLVED state.`;
      recoveryAudit.lastTransportError = {
        code: 'ENONMATCHING_FC56',
        message: `FC 56 returned non-matching transaction (ref=${inqRef}, amt=${inqAmountStr})`,
      };

      this.saveUnresolvedTransaction(recoveryAudit);

      const nonMatchErr = new Error(`Transaction outcome uncertain for ${flowName} (ECN=${originalEcn}). Last approved transaction on terminal (Ref=${inqRef}, Amt=${inqAmountStr}) does not match this transaction (Ref=${refNum}, Amt=${amountStr}). Preserved as UNRESOLVED. Do NOT recharge customer.`);
      nonMatchErr.code = 'ERECONCILIATIONREQUIRED';
      nonMatchErr.originalEcn = originalEcn;
      nonMatchErr.recoveryAttempts = recoveryAudit.recoveryAttempts;
      nonMatchErr.unresolved = recoveryAudit;
      throw nonMatchErr;
    }

    // SCENARIO C: All FC 56 transport attempts exhausted or failed
    // Requirement 10: Mark outcome as UNKNOWN / REQUIRES RECONCILIATION rather than confirmed declined or cancelled.
    console.error(`[NetsService] [POS-013] [${flowName}] All FC 56 recovery attempts exhausted. Final transport error: ${lastInqErr?.message}`);

    recoveryAudit.status = 'UNRESOLVED';
    recoveryAudit.unresolvedReason = `All FC 56 recovery attempts failed (${lastInqErr?.message}). Terminal status could not be verified. Outcome is UNKNOWN.`;
    recoveryAudit.lastTransportError = {
      code: lastInqErr?.code || 'ETIMEDOUT',
      message: lastInqErr?.message || 'Terminal communication timed out',
    };

    this.saveUnresolvedTransaction(recoveryAudit);

    const recoveryExhaustedErr = new Error(`Transaction outcome unknown for ${flowName}. Network recovery attempts to terminal exhausted. Manual reconciliation required. Do NOT recharge customer.`);
    recoveryExhaustedErr.code = 'ERECONCILIATIONREQUIRED';
    recoveryExhaustedErr.originalEcn = originalEcn;
    recoveryExhaustedErr.recoveryAttempts = recoveryAudit.recoveryAttempts;
    recoveryExhaustedErr.lastError = lastInqErr;
    recoveryExhaustedErr.unresolved = recoveryAudit;
    throw recoveryExhaustedErr;
  }

  /**
   * FC 80: NETS Logon
   */
  async logon() {
    const ecn = await this.getNextEcnAsync();
    const frame = buildNetsFrame({
      ecn,
      functionCode: '80',
      versionCode: '01',
      fields: [],
    });

    console.log(`[NetsService] Sending FC 80 (Logon) ECN=${ecn}`);
    const res = await this.sendPacket(frame, this.config.adminTimeoutMs);
    return {
      ecn,
      success: res.parsed.responseCode === '00',
      responseCode: res.parsed.responseCode,
      description: res.parsed.responseDescription,
      fields: res.parsed.fields,
      rawHex: res.rawHex,
      parsed: res.parsed,
    };
  }

  /**
   * Set callback for TMS state change broadcasts (e.g. Socket.IO)
   */
  setTmsStateListener(listener) {
    this.onTmsStateChange = listener;
  }

  getCommState() {
    return this.commState;
  }

  getUiStatus() {
    const unresList = this.loadUnresolvedTransactions();
    const hasUnresolved = Boolean(unresList && unresList.length > 0);
    if (
      this.isCommRecoveryInProgress ||
      this.isRecoveryInProgress ||
      this.commState === COMM_STATES.RECONCILING ||
      this.commState === COMM_STATES.RECONNECTING
    ) {
      return 'RECONCILING';
    }
    if (this.commState === COMM_STATES.TCP_REACHABLE) {
      return 'TCP_REACHABLE';
    }
    if (this.commState === COMM_STATES.ECR_NOT_READY || this.commState === COMM_STATES.VERIFYING_ECR) {
      return 'ECR_NOT_READY';
    }
    if (this.commState === COMM_STATES.DISCONNECTED || this.commState === COMM_STATES.FAILED) {
      return 'DISCONNECTED';
    }
    if (hasUnresolved) {
      return 'UNRESOLVED_TRANSACTION';
    }
    return 'READY';
  }

  setCommState(newState, reason = null) {
    if (!COMM_STATES[newState]) {
      console.warn(`[NetsService] [COMM_STATE] Invalid state: ${newState}`);
      return;
    }
    const oldState = this.commState;
    this.commState = newState;
    this.commDetails.state = newState;
    this.commDetails.updatedAt = new Date().toISOString();

    if (newState === COMM_STATES.DISCONNECTED) {
      this.commDetails.lastDisconnectedAt = new Date().toISOString();
      this.commDetails.disconnectReason = reason;
      console.error(`[${new Date().toISOString()}] [LAN_DISCONNECTED] Terminal communication DISCONNECTED (Reason: ${reason || 'UNKNOWN'})`);
    } else if (newState === COMM_STATES.TCP_REACHABLE) {
      console.log(`[${new Date().toISOString()}] [TCP_REACHABLE] Terminal TCP port ${this.config.terminalIp}:${this.config.terminalPort} accepted connection.`);
    } else if (newState === COMM_STATES.RECONCILING || newState === COMM_STATES.RECONNECTING) {
      console.log(`[${new Date().toISOString()}] [COMM_RECONCILING] State=${newState} (Reason: ${reason || 'NONE'})`);
    } else if (newState === COMM_STATES.ECR_NOT_READY) {
      console.warn(`[${new Date().toISOString()}] [ECR_NOT_READY] TCP reachable but terminal ECR not ready yet (Reason: ${reason || 'UNKNOWN'})`);
    } else if (newState === COMM_STATES.VERIFYING_ECR) {
      console.log(`[${new Date().toISOString()}] [ECR_VERIFY_STARTED] Dispatching FC55 to verify ECR application readiness.`);
    } else if (newState === COMM_STATES.READY) {
      this.commDetails.lastConnectedAt = new Date().toISOString();
      this.commDetails.fc55ValidatedAt = new Date().toISOString();
      console.log(`[${new Date().toISOString()}] [ECR_READY] NETS ECR application verified ready via FC55 RC=00.`);
    } else if (newState === COMM_STATES.FAILED) {
      console.error(`[${new Date().toISOString()}] [ECR_VERIFY_FAILED] NETS ECR verification failed: ${reason || 'UNKNOWN'}`);
    }

    if (this.onCommStateChange) {
      try {
        this.onCommStateChange({ oldState, newState, details: this.commDetails });
      } catch (_) { }
    }
  }

  setReconState(newState, meta = {}) {
    if (!RECON_STATES[newState]) {
      console.warn(`[NetsService] [RECON_STATE] Invalid state: ${newState}`);
      return;
    }
    this.reconState = newState;
    this.reconDetails = {
      state: newState,
      ecn: meta.ecn || this.reconDetails.ecn,
      ecrRef: meta.ecrRef || this.reconDetails.ecrRef,
      amount: meta.amount || this.reconDetails.amount,
      updatedAt: new Date().toISOString(),
    };
    console.log(`[${new Date().toISOString()}] [RECON_STATE_${newState}] ECN=${this.reconDetails.ecn || 'N/A'}, Ref=${this.reconDetails.ecrRef || 'N/A'}`);
  }

  /**
   * Safely clean up any stale or orphaned active socket without breaking in-flight serialized mutex operations.
   */
  cleanupActiveSocket(reason = 'MANUAL_CLEANUP') {
    if (this.activeSocket) {
      console.log(`[${new Date().toISOString()}] [NETS Socket Cleanup] Cleaning up active socket (${reason})`);
      try {
        this.activeSocket.removeAllListeners();
        this.activeSocket.destroy();
      } catch (e) {
        console.warn(`[NetsService] Error destroying socket: ${e.message}`);
      }
      this.activeSocket = null;
    }
  }

  /**
   * Internal helper to update and broadcast TMS state
   */
  _updateTmsStatus(updates = {}) {
    this.tmsStatus = {
      ...this.tmsStatus,
      ...updates,
      timestamp: new Date().toISOString(),
    };
    console.log(`[NetsService] [POS-001] TMS Status -> ${this.tmsStatus.status} (${this.tmsStatus.statusText})`);
    if (typeof this.onTmsStateChange === 'function') {
      try {
        this.onTmsStateChange({ ...this.tmsStatus });
      } catch (err) {
        console.error('[NetsService] Error notifying onTmsStateChange:', err.message);
      }
    }
  }

  /**
   * Returns current TMS / reboot status
   */
  getTmsStatus() {
    return { ...this.tmsStatus };
  }

  /**
   * FC 81: NETS Settlement
   * Automatically triggers FC 84 (TMS / CTS Update) upon successful settlement per POS-001.
   */
  async settlement() {
    // POS-013: Terminal Concurrency & Pre-settlement Availability Check
    await this.checkTerminalAvailabilityBeforePurchase('NETS Settlement');

    const ecn = await this.getNextEcnAsync();
    const frame = buildNetsFrame({
      ecn,
      functionCode: '81',
      versionCode: '01',
      fields: [],
    });

    console.log(`[NetsService] Sending FC 81 (NETS Settlement) ECN=${ecn}`);
    const res = await this.sendPacket(frame, this.config.adminTimeoutMs);
    const isSuccess = res.parsed.responseCode === '00';

    const settlementResult = {
      ecn,
      success: isSuccess,
      responseCode: res.parsed.responseCode,
      description: res.parsed.responseDescription,
      fields: res.parsed.fields,
      rawHex: res.rawHex,
      parsed: res.parsed,
    };

    // POS-001: Automatic TMS Trigger After Successful Settlement
    if (isSuccess) {
      console.log(`[NetsService] [POS-001] Settlement FC81 succeeded (ECN=${ecn}). Automatically triggering TMS (FC84)...`);
      // Trigger asynchronously so settlement response returns immediately to cashier,
      // while TMS update & terminal reboot monitoring proceed in background.
      this.triggerTmsAfterSettlement(ecn).catch((tmsErr) => {
        console.error(`[NetsService] [POS-001] Error during automated TMS trigger:`, tmsErr.message);
      });
    } else {
      console.warn(`[NetsService] [POS-001] Settlement FC81 did not succeed (RC=${res.parsed.responseCode}). FC84 will NOT be triggered.`);
    }

    return settlementResult;
  }

  /**
   * POS-001: Automated TMS Workflow Runner
   * 1. Validate against duplicate trigger for same settlement ECN.
   * 2. Wait 2 seconds before dispatching FC84.
   * 3. Send FC84 with unique 12-digit ECN.
   * 4. Receive and validate acknowledgement.
   * 5. Monitor terminal reboot via periodic FC55 status polling until terminal is ready.
   * 6. Block any payment / settlement commands during reboot window.
   */
  async triggerTmsAfterSettlement(settlementEcn) {
    // 1. Prevent duplicate execution for the same successful settlement
    if (this.tmsStatus.lastSettlementEcn === settlementEcn && (this.tmsStatus.status === 'triggered' || this.tmsStatus.status === 'terminal_rebooting')) {
      console.warn(`[NetsService] [POS-001] Duplicate FC84 trigger ignored for Settlement ECN=${settlementEcn}`);
      return;
    }

    this.isTmsUpdating = true;
    this._updateTmsStatus({
      status: 'pending',
      statusText: 'Settlement Succeeded. Preparing TMS Update...',
      lastSettlementEcn: settlementEcn,
      lastSettlementTime: new Date().toISOString(),
      pollCount: 0,
      error: null,
    });

    // Short buffer (2 seconds) after FC81 before sending FC84
    await new Promise((r) => setTimeout(r, 2000));

    try {
      this._updateTmsStatus({
        status: 'triggered',
        statusText: 'Triggering TMS Update (FC 84)...',
        tmsTriggerTime: new Date().toISOString(),
      });

      const tmsRes = await this.tmsUpdate();
      console.log(`[NetsService] [POS-001] FC84 Response received:`, tmsRes);

      if (tmsRes.success) {
        // Acknowledgement received (RC=00)
        this._updateTmsStatus({
          status: 'terminal_rebooting',
          statusText: 'TMS Triggered. Terminal Rebooting...',
          tmsEcn: tmsRes.ecn,
          terminalRebootStartTime: new Date().toISOString(),
        });

        // Begin polling FC55 to detect when terminal finishes reboot and returns to ready state
        this.pollTerminalReadyAfterTms();
      } else {
        this.isTmsUpdating = false;
        this._updateTmsStatus({
          status: 'failed',
          statusText: `TMS Trigger Rejected by Terminal (${tmsRes.responseCode}: ${tmsRes.description})`,
          error: tmsRes.description,
        });
      }
    } catch (err) {
      this.isTmsUpdating = false;
      this._updateTmsStatus({
        status: 'failed',
        statusText: `TMS Communication Error: ${err.message}`,
        error: err.message,
      });
      console.error(`[NetsService] [POS-001] Failed to send FC84:`, err.message);
    }
  }

  /**
   * POS-001: Poll terminal status (FC 55) after TMS trigger until terminal is ready.
   * Per NETS specification, after receiving FC84 acknowledgement, the terminal reboots.
   * During reboot, TCP connections may drop or refuse until terminal OS finishes booting.
   * Once the terminal accepts FC55 and responds with RC='00', the terminal is confirmed Ready.
   */
  async pollTerminalReadyAfterTms() {
    if (this.tmsPollTimeoutTimer) {
      clearTimeout(this.tmsPollTimeoutTimer);
      this.tmsPollTimeoutTimer = null;
    }

    const startTime = Date.now();
    const maxPollDurationMs = 120000; // 2 minutes maximum reboot window
    const pollIntervalMs = 5000;      // Poll every 5 seconds
    // Initial delay before first poll: allow terminal time to close connection and begin rebooting
    const initialRebootDelayMs = 8000;

    await new Promise((r) => setTimeout(r, initialRebootDelayMs));

    let pollCount = 0;

    const executePoll = async () => {
      pollCount++;
      const elapsed = Date.now() - startTime;

      if (elapsed > maxPollDurationMs) {
        console.error(`[NetsService] [POS-001] Terminal reboot poll timed out after ${Math.round(elapsed / 1000)}s.`);
        this.isTmsUpdating = false;
        this._updateTmsStatus({
          status: 'timed_out',
          statusText: 'Terminal Reboot Timed Out. Please verify terminal display.',
          pollCount,
          error: 'Max reboot timeout exceeded',
        });
        return;
      }

      console.log(`[NetsService] [POS-001] Polling Terminal Status (FC 55) [Attempt ${pollCount}, ${Math.round(elapsed / 1000)}s elapsed]...`);
      this._updateTmsStatus({
        pollCount,
        statusText: `Terminal Rebooting... Checking status (${Math.round(elapsed / 1000)}s)`,
      });

      try {
        const statusRes = await this.requestTerminalStatus();
        console.log(`[NetsService] [POS-001] FC 55 poll response: RC=${statusRes.responseCode}, Success=${statusRes.success}`);

        if (statusRes.success && statusRes.responseCode === '00') {
          console.log(`[NetsService] [POS-001] Terminal is CONFIRMED READY after TMS/Reboot!`);
          this.isTmsUpdating = false;
          this._updateTmsStatus({
            status: 'ready',
            statusText: 'TMS Complete. Terminal Ready.',
            terminalReadyTime: new Date().toISOString(),
            terminalInfo: statusRes.fields,
          });
          return;
        } else {
          // Terminal responded but returned non-00 status; wait for next cycle
          this.tmsPollTimeoutTimer = setTimeout(executePoll, pollIntervalMs);
        }
      } catch (pollErr) {
        // Expected during physical reboot: ECONNREFUSED, ETIMEDOUT, socket reset
        console.log(`[NetsService] [POS-001] Terminal still rebooting / unreachable (${pollErr.message}). Retrying in ${pollIntervalMs / 1000}s...`);
        this.tmsPollTimeoutTimer = setTimeout(executePoll, pollIntervalMs);
      }
    };

    executePoll();
  }

  /**
   * FC I5: Credit Card Settlement
   * Official Specification & Sample Command:
   * 02002930303030303030303537373349353031301C394700064442532020201C036C
   * Field Code is '9G' (Card Acquirer), Length 6, Value 'DBS   '
   *
   * @param {string} [acquirer="DBS"]
   */
  async creditSettlement(acquirer = 'DBS') {
    // POS-013: Terminal Concurrency & Pre-settlement Availability Check
    await this.checkTerminalAvailabilityBeforePurchase('Credit Card Settlement');
    const ecn = await this.getNextEcnAsync();
    // 6-character padded acquirer code as specified
    const acquirerPadded = acquirer.padEnd(6, ' ').slice(0, 6);

    const frame = buildNetsFrame({
      ecn,
      functionCode: 'I5',
      versionCode: '01',
      fields: [
        { code: '9G', value: acquirerPadded },
      ],
    });

    console.log(`[NetsService] Sending FC I5 (Credit Settlement) ECN=${ecn} Acquirer=${acquirerPadded}`);
    const res = await this.sendPacket(frame, this.config.adminTimeoutMs);
    return {
      ecn,
      success: res.parsed.responseCode === '00',
      responseCode: res.parsed.responseCode,
      description: res.parsed.responseDescription,
      fields: res.parsed.fields,
      rawHex: res.rawHex,
      parsed: res.parsed,
    };
  }

  /**
   * FC 84: TMS / CTS Update
   */
  async tmsUpdate() {
    const ecn = await this.getNextEcnAsync();
    const frame = buildNetsFrame({
      ecn,
      functionCode: '84',
      versionCode: '01',
      fields: [],
    });

    console.log(`[NetsService] Sending FC 84 (TMS Update) ECN=${ecn}`);
    const res = await this.sendPacket(frame, this.config.adminTimeoutMs);
    return {
      ecn,
      success: res.parsed.responseCode === '00',
      responseCode: res.parsed.responseCode,
      description: res.parsed.responseDescription,
      fields: res.parsed.fields,
      rawHex: res.rawHex,
      parsed: res.parsed,
    };
  }

  /**
   * FC 30: All NETS Purchase (T2="01" for NETS Payment, T2="04" for Terminal QR)
   * Mandatory fields:
   * - T2: Transaction Type ("01" or "04")
   * - 40: Amount in cents, 12 digits zero padded
   * - 42: Cashback amount, 12 digits zero padded
   * - HD / HS: Enhanced ECR Reference Number (configurable, default 'HD')
   */
  async purchase({ amount, ecrRef, isQr = false, retrySameEcn = null, onProgress = null }) {
    if (isQr) {
      return this.purchaseQr({ amount, ecrRef, retrySameEcn, onProgress });
    } else {
      return this.purchaseCard({ amount, ecrRef, retrySameEcn, onProgress });
    }
  }

  /**
   * Dedicated NETS Card Purchase Flow (FC 30 with T2="01")
   * Supports: NETS Chip, Tap, Magnetic Stripe (L7 must be NETS / NETS DEBIT / NETS EFTPOS, NOT FLASHPAY).
   */
  async purchaseCard({ amount, ecrRef, tableId = null, orderId = null, retrySameEcn = null, onProgress = null, isCashierInitiated = false, cashierActionToken = null, requestId = null, triggerSource = 'UNKNOWN' }) {
    const context = { requestId: requestId || 'REQ_' + Date.now(), triggerSource, cashierActionToken, isCashierInitiated, expectedFlow: 'NETS Card', amount, ecrRef, tableId, orderId };
    console.log(`[${new Date().toISOString()}] [PURCHASE_CARD_ENTER] RequestID=${context.requestId}, Source=${triggerSource}, CashierAction=${Boolean(isCashierInitiated)}, Token=${cashierActionToken || 'NONE'}, Amount=${amount}, ECRRef=${ecrRef}, TableID=${tableId || 'NONE'}, OrderID=${orderId || 'NONE'}`);

    // If an unresolved transaction exists, reconcile it only if it belongs to the same order/context
    if (!retrySameEcn) {
      const priorReconciliation = await this.reconcileUnresolvedBeforeNextPurchase(onProgress, context);
      if (priorReconciliation) {
        // POS-013 / POS-014 Critical Requirement:
        // The second cashier click must ONLY reconcile the original unresolved transaction.
        // It must NOT automatically continue with a new FC30 purchase with a new ECN/ref/amount,
        // even if the original transaction was cancelled or declined.
        console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] Reconciliation completed (Approved=${priorReconciliation.isApproved}). Returning reconciliation result without dispatching new purchase.`);
        return priorReconciliation.result;
      }
    }

    return this._executePurchaseTransaction({
      amount,
      ecrRef,
      txnType: '01',
      flowName: 'NETS Card',
      retrySameEcn,
      onProgress,
      context,
    });
  }

  /**
   * Dedicated NETS FlashPay Purchase Flow (FC 30 with T2="01")
   * Supports: Contactless NETS FlashPay cards (L7 must contain FLASHPAY).
   */
  async purchaseFlashPay({ amount, ecrRef, tableId = null, orderId = null, retrySameEcn = null, onProgress = null, isCashierInitiated = false, cashierActionToken = null, requestId = null, triggerSource = 'UNKNOWN' }) {
    const context = { requestId: requestId || 'REQ_' + Date.now(), triggerSource, cashierActionToken, isCashierInitiated, expectedFlow: 'NETS FlashPay', amount, ecrRef, tableId, orderId };
    console.log(`[${new Date().toISOString()}] [PURCHASE_FLASHPAY_ENTER] RequestID=${context.requestId}, Source=${triggerSource}, CashierAction=${Boolean(isCashierInitiated)}, Token=${cashierActionToken || 'NONE'}, Amount=${amount}, ECRRef=${ecrRef}, TableID=${tableId || 'NONE'}, OrderID=${orderId || 'NONE'}`);

    // If an unresolved transaction exists, reconcile it only if it belongs to the same order/context
    if (!retrySameEcn) {
      const priorReconciliation = await this.reconcileUnresolvedBeforeNextPurchase(onProgress, context);
      if (priorReconciliation) {
        // POS-013 / POS-014 Critical Requirement:
        // The second cashier click must ONLY reconcile the original unresolved transaction.
        // It must NOT automatically continue with a new FC30 purchase with a new ECN/ref/amount,
        // even if the original transaction was cancelled or declined.
        console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] Reconciliation completed (Approved=${priorReconciliation.isApproved}). Returning reconciliation result without dispatching new purchase.`);
        return priorReconciliation.result;
      }
    }

    return this._executePurchaseTransaction({
      amount,
      ecrRef,
      txnType: '01',
      flowName: 'NETS FlashPay',
      retrySameEcn,
      onProgress,
      context,
    });
  }

  /**
   * Dedicated NETS QR Purchase Flow (FC 30 with T2="04")
   * Displays NETS Scan to Pay dynamic QR code on the Ingenico terminal display.
   */
  async purchaseQr({ amount, ecrRef, tableId = null, orderId = null, retrySameEcn = null, onProgress = null, isCashierInitiated = false, cashierActionToken = null, requestId = null, triggerSource = 'UNKNOWN' }) {
    const context = { requestId: requestId || 'REQ_' + Date.now(), triggerSource, cashierActionToken, isCashierInitiated, amount, ecrRef, tableId, orderId };
    console.log(`[${new Date().toISOString()}] [PURCHASE_QR_ENTER] RequestID=${context.requestId}, Source=${triggerSource}, CashierAction=${Boolean(isCashierInitiated)}, Token=${cashierActionToken || 'NONE'}, Amount=${amount}, ECRRef=${ecrRef}, TableID=${tableId || 'NONE'}, OrderID=${orderId || 'NONE'}`);

    // If an unresolved transaction exists, reconcile it only if it belongs to the same order/context
    if (!retrySameEcn) {
      const priorReconciliation = await this.reconcileUnresolvedBeforeNextPurchase(onProgress, context);
      if (priorReconciliation) {
        // POS-013 / POS-014 Critical Requirement:
        // The second cashier click must ONLY reconcile the original unresolved transaction.
        // It must NOT automatically continue with a new FC30 purchase with a new ECN/ref/amount,
        // even if the original transaction was cancelled or declined.
        console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] Reconciliation completed (Approved=${priorReconciliation.isApproved}). Returning reconciliation result without dispatching new purchase.`);
        return priorReconciliation.result;
      }
    }

    return this._executePurchaseTransaction({
      amount,
      ecrRef,
      txnType: '04',
      flowName: 'NETS QR',
      retrySameEcn,
      onProgress,
      context,
    });
  }

  /**
   * Dedicated NETS Credit Card Purchase Flow (FC I0)
   * Official Specification: Section 4.8.1 - Credit Card Sale (Function Code I0), pages 82-84.
   * Supports Visa, Mastercard, AMEX with automatic BIN processing (Field 9G omitted).
   */
  async purchaseCreditCard({ amount, ecrRef, tableId = null, orderId = null, retrySameEcn = null, onProgress = null, isCashierInitiated = false, cashierActionToken = null, requestId = null, triggerSource = 'UNKNOWN' }) {
    const context = { requestId: requestId || 'REQ_' + Date.now(), triggerSource, cashierActionToken, isCashierInitiated, amount, ecrRef, tableId, orderId };
    console.log(`[${new Date().toISOString()}] [PURCHASE_CREDIT_ENTER] RequestID=${context.requestId}, Source=${triggerSource}, CashierAction=${Boolean(isCashierInitiated)}, Token=${cashierActionToken || 'NONE'}, Amount=${amount}, ECRRef=${ecrRef}, TableID=${tableId || 'NONE'}, OrderID=${orderId || 'NONE'}`);

    // If an unresolved transaction exists, reconcile it only if it belongs to the same order/context
    if (!retrySameEcn) {
      const priorReconciliation = await this.reconcileUnresolvedBeforeNextPurchase(onProgress, context);
      if (priorReconciliation) {
        // POS-013 / POS-014 Critical Requirement:
        // The second cashier click must ONLY reconcile the original unresolved transaction.
        // It must NOT automatically continue with a new FC30 purchase with a new ECN/ref/amount,
        // even if the original transaction was cancelled or declined.
        console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] Reconciliation completed (Approved=${priorReconciliation.isApproved}). Returning reconciliation result without dispatching new purchase.`);
        return priorReconciliation.result;
      }
    }

    return this._executeCreditCardTransaction({
      amount,
      ecrRef,
      retrySameEcn,
      onProgress,
      context,
    });
  }

  /**
   * Internal dedicated runner for Credit Card Sale (FC I0) with strict isolation and validation
   * @private
   */
  async _executeCreditCardTransaction({ amount, ecrRef, retrySameEcn = null, onProgress = null, context = {} }) {
    const flowName = 'NETS Credit Card';
    const txnType = 'I0';

    // POS-013: Terminal Concurrency & Pre-purchase Availability Check
    await this.checkTerminalAvailabilityBeforePurchase(flowName);

    this.isProcessing = true;
    let ecn = null;
    let amountStr = '';
    let refNum = '';
    const startTime = Date.now();
    const requestId = context.requestId || 'REQ_' + Date.now();
    let linkMonitor = null;

    try {
      ecn = retrySameEcn || await this.getNextEcnAsync();
      amountStr = formatAmount(amount);

      // Section 4.8.1: Field HD (Enhanced ECR Reference) is 13 ASCII characters
      const rawRef = (ecrRef || `P${Date.now()}`).toString().trim().replace(/[^a-zA-Z0-9]/g, '');
      refNum = rawRef.length >= 13 ? rawRef.slice(-13) : rawRef.padStart(13, '0');

      const fields = [
        { code: '40', value: amountStr },
        { code: 'HD', value: refNum },
      ];

      const frame = buildNetsFrame({
        ecn,
        functionCode: 'I0',
        versionCode: '01',
        fields,
      });

      console.log(`[${new Date().toISOString()}] [NetsService] [${flowName}] TX Frame Dispatched: ECN=${ecn}, Amount=${amount} (${amountStr}), Function=I0, Field HD=${refNum}`);
      console.log(`[${new Date().toISOString()}] [NetsService] [${flowName}] TX Raw Hex (${frame.length} bytes): ${frame.toString('hex').toUpperCase()}`);

      // Start physical link monitor for the duration of this credit payment
      const terminalAdapter = this.getTerminalNetworkInterface();
      linkMonitor = this.startPaymentLinkMonitor({
        ecn,
        ecrRef: refNum,
        requestId,
        adapterName: terminalAdapter.name,
      });

      const res = await this.sendPacket(frame, this.config.financialTimeoutMs, onProgress, {
        isQr: false,
        txnType: 'I0',
        flowName,
        ecn,
        ecrRef: refNum,
        amount,
        amountStr,
        requestId,
        linkMonitor,
      });
      this.isProcessing = false;

      const isApproved = res.parsed.isApproved;
      const result = {
        ecn,
        isApproved,
        paymentType: flowName,
        txnType: 'I0',
        functionCode: 'I0',
        approvalReason: res.parsed.approvalReason,
        responseCode: res.parsed.responseCode,
        hostResponseCode: res.parsed.hostResponseCode,
        responseDescription: res.parsed.responseDescription,
        // Credit card response fields per Spec Section 4.8.1
        approvalCode: res.parsed.approvalCode || res.parsed.fields['01'] || '',
        stan: res.parsed.fields['65'] || res.parsed.fields['30'] || '',
        rrn: res.parsed.fields['D3'] || '',
        merchantId: res.parsed.fields['D1'] || '',
        terminalId: res.parsed.fields['16'] || '',
        cardLabel: res.parsed.fields['L7'] || res.parsed.fields['D8'] || res.parsed.fields['D7'] || '',
        cardIssuer: res.parsed.fields['D7'] || '',
        cardScheme: res.parsed.fields['D8'] || '',
        acquirer: res.parsed.fields['9H'] || res.parsed.fields['9G'] || '',
        cardExpiry: res.parsed.fields['02'] || '',
        maskedPan: res.parsed.fields['30'] || '',
        batchNo: res.parsed.fields['50'] || '',
        invoiceNo: res.parsed.fields['31'] || '',
        entryMode: res.parsed.fields['9M'] || '',
        receiptData: res.parsed.fields['RP'] || '',
        date: res.parsed.fields['03'] || '',
        time: res.parsed.fields['04'] || '',
        amount: amount,
        ecrRef: refNum,
        fields: res.parsed.fields,
        rawHex: res.rawHex,
      };

      // CRITICAL REQUIREMENT: Automatic Reconciliation of late approval or in-flight disconnect
      const disconnectObserved = Boolean(linkMonitor && linkMonitor.isDisconnectObserved);
      if (disconnectObserved) {
        console.warn(`[${new Date().toISOString()}] [LATE_APPROVAL_AFTER_DISCONNECT] RequestID=${requestId}, ECN=${ecn}, Ref=${refNum}, Adapter=${terminalAdapter.name}: Physical link disconnect was observed during in-flight credit payment, but terminal returned response (RC=${result.responseCode}, ApprovalCode=${result.approvalCode}).`);

        // Wait out the remainder of the original financial timeout to enforce deadline
        const elapsedSinceStart = Date.now() - startTime;
        const totalTimeoutTarget = this.config.financialTimeoutMs || 90000;
        if (elapsedSinceStart < totalTimeoutTarget) {
          const remainingWaitMs = totalTimeoutTarget - elapsedSinceStart;
          console.log(`[${new Date().toISOString()}] [ORIGINAL_DEADLINE_WAITING] RequestID=${requestId}, ECN=${ecn}, Ref=${refNum}: Waiting ${remainingWaitMs}ms to enforce complete ${totalTimeoutTarget}ms financial deadline...`);
          if (onProgress) {
            onProgress({
              status: 'waiting_timeout',
              message: `Network link changed during payment. Awaiting financial deadline (${Math.round(remainingWaitMs / 1000)}s)...`,
            });
          }
          await this._delay(remainingWaitMs);
        }

        const totalElapsed = Date.now() - startTime;
        console.warn(`[${new Date().toISOString()}] [ORIGINAL_DEADLINE_REACHED] RequestID=${requestId}, ECN=${ecn}, Ref=${refNum}: Configured financial deadline reached after ${totalElapsed}ms.`);

        const unresRecord = {
          ecn,
          originalEcn: ecn,
          ecrRef: refNum,
          amount,
          amountStr,
          flowName,
          txnType: 'I0',
          functionCode: 'I0',
          status: 'UNRESOLVED',
          disconnectObserved: true,
          disconnectDetails: linkMonitor.getDisconnectDetails(),
          unresolvedReason: `Physical network disconnect was detected during credit payment. Terminal responded with ${result.approvalCode ? 'Approval (' + result.approvalCode + ')' : 'RC=' + result.responseCode}. Automatic reconciliation required.`,
          lateResponse: {
            ecn: (res.parsed.ecn || '').trim(),
            functionCode: (res.parsed.functionCode || '').trim(),
            ecrRef: (res.parsed.fields['HD'] || res.parsed.fields['HS'] || '').trim(),
            amountStr: (res.parsed.fields['40'] || '').trim(),
            isApproved: result.isApproved,
            responseCode: result.responseCode,
            approvalCode: result.approvalCode,
            stan: result.stan,
            rrn: result.rrn,
            rawHex: result.rawHex,
            fields: result.fields,
            receivedAt: new Date().toISOString(),
          },
          startedAt: new Date(startTime).toISOString(),
        };

        this.saveUnresolvedTransaction(unresRecord);
        if (linkMonitor) linkMonitor.stop();

        // Perform transparent automatic reconciliation
        console.log(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_INVOKED] [${flowName}] ECN=${ecn}, Ref=${refNum}: Initiating automatic reconciliation for late response...`);
        try {
          const autoRec = await this.reconcileTransactionAutomatically({
            unresolvedRecord: unresRecord,
            onProgress,
            context: { ...context, requestId, triggerSource: 'AUTO_RECONCILIATION' },
          });

          if (autoRec && autoRec.result) {
            this.lastTransaction = autoRec.result;
            return autoRec.result;
          }
        } catch (autoErr) {
          console.warn(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_FAILED] [${flowName}] ECN=${ecn}: ${autoErr.message}. Preserving UNRESOLVED.`);
          throw autoErr;
        }

        const unresErr = new Error(`Physical network disconnect occurred during payment for ${flowName} (ECN=${ecn}). Transaction preserved for reconciliation.`);
        unresErr.code = 'ERECONCILIATIONREQUIRED';
        unresErr.originalEcn = ecn;
        unresErr.unresolved = unresRecord;
        unresErr.lateResponse = result;
        throw unresErr;
      }

      if (linkMonitor) linkMonitor.stop();
      this.lastTransaction = result;

      // POS-014: If transaction was approved, ensure any matching unresolved entry is cleared
      if (isApproved) {
        console.log(`[${new Date().toISOString()}] [ORIGINAL_APPROVED] [${flowName}] ECN=${ecn}, Ref=${refNum}, ApprovalCode=${result.approvalCode}`);
        const unresList = this.loadUnresolvedTransactions();
        const unresIdx = unresList.findIndex(t => t.ecn === ecn || t.originalEcn === ecn || t.ecrRef === refNum);
        if (unresIdx >= 0) {
          console.log(`[NetsService] [${flowName}] Approved transaction cleared matching unresolved entry ECN=${unresList[unresIdx].ecn} (Ref=${refNum}).`);
          unresList.splice(unresIdx, 1);
          this.saveUnresolvedTransactions(unresList);
        }
      }

      // Handle Authoritative Terminal Cancellation (Response Code XX)
      const resEcn = (res.parsed.ecn || '').trim();
      const isCancellation = res.parsed.responseCode === 'XX' && resEcn === ecn;
      if (isCancellation) {
        console.warn(`[NetsService] [${flowName}] Authoritative terminal cancellation confirmed (RC=XX, ECN=${ecn}, Ref=${refNum}). Marking CANCELLED.`);
        const unresList = this.loadUnresolvedTransactions();
        const unresIdx = unresList.findIndex(t => t.ecn === ecn || t.originalEcn === ecn);
        if (unresIdx >= 0) {
          console.warn(`[NetsService] [${flowName}] Matching unresolved transaction lock ECN=${unresList[unresIdx].ecn} safely cleared.`);
          unresList.splice(unresIdx, 1);
          this.saveUnresolvedTransactions(unresList);
        }
        this.recordAuditHistory({
          ecn,
          ecrRef: refNum,
          amount,
          amountStr,
          flowName,
          txnType: 'I0',
          functionCode: 'I0',
          status: 'CANCELLED',
          responseCode: 'XX',
          responseDescription: res.parsed.responseDescription || 'Transaction Cancelled by User / Terminal',
          cancelledAt: new Date().toISOString(),
          rawHex: res.rawHex,
          details: result,
        });
      }

      return result;
    } catch (err) {
      this.isProcessing = false;
      console.error(`[${new Date().toISOString()}] [NetsService] [${flowName}] Purchase error ECN=${ecn}: ${err.message}`);

      if (err.isNak) {
        throw new Error('Terminal is currently busy. Please wait and try again.');
      }

      // Check whether outcome is genuinely uncertain
      const isUncertainOutcome = Boolean(
        err.isTimeout ||
        err.isUncertain ||
        err.isPrematureClose ||
        (err.requestDispatched && (err.code === 'ECONNRESET' || err.code === 'EUNCERTAIN_SOCKET_CLOSED' || err.code === 'ESOCKET' || err.code === 'EPIPE'))
      );

      if (isUncertainOutcome && ecn) {
        const elapsedSinceStart = Date.now() - startTime;
        const totalTimeoutTarget = this.config.financialTimeoutMs || 90000;
        if (elapsedSinceStart < totalTimeoutTarget) {
          const remainingWaitMs = totalTimeoutTarget - elapsedSinceStart;
          console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] [${flowName}] Request was in-flight on terminal. Socket closed/erred (${err.message}). Waiting out remaining financial timeout (${remainingWaitMs}ms of ${totalTimeoutTarget}ms)...`);
          if (onProgress) {
            onProgress({
              status: 'waiting_timeout',
              message: `Waiting for terminal transaction window (${Math.round(remainingWaitMs / 1000)}s remaining)...`,
            });
          }
          await this._delay(remainingWaitMs);
        }

        const totalElapsed = Date.now() - startTime;
        console.warn(`[${new Date().toISOString()}] [ORIGINAL_TIMEOUT] ECN=${ecn}, Ref=${refNum}: Configured timeout reached (real elapsed: ${totalElapsed}ms, target: ${totalTimeoutTarget}ms)`);
        console.warn(`[${new Date().toISOString()}] [AUTO_RECOVERY_BLOCKED] ECN=${ecn}, Ref=${refNum}, RequestID=${context.requestId || 'N/A'}, Source=${context.triggerSource || 'N/A'}: Automatic recovery after timeout is DISABLED. No automatic FC30/FCI0 or FC56 dispatched. Preserving UNRESOLVED state.`);

        if (linkMonitor) {
          linkMonitor.stop();
        }

        const unresRecord = {
          ecn,
          originalEcn: ecn,
          ecrRef: refNum,
          amount,
          amountStr,
          flowName,
          txnType: 'I0',
          status: 'UNRESOLVED',
          unresolvedReason: `Transaction timed out or connection dropped (${err.message}). Preserved for automatic reconciliation.`,
          disconnectObserved: Boolean(linkMonitor && linkMonitor.isDisconnectObserved),
          disconnectDetails: linkMonitor ? linkMonitor.getDisconnectDetails() : null,
          lastTransportError: {
            code: err.code || (err.isTimeout ? 'ETIMEDOUT' : 'UNKNOWN'),
            message: err.message,
            isTimeout: Boolean(err.isTimeout),
            isPrematureClose: Boolean(err.isPrematureClose),
            requestDispatched: Boolean(err.requestDispatched),
          },
          startedAt: new Date().toISOString(),
        };

        console.warn(`[${new Date().toISOString()}] [TRANSACTION_MARKED_UNRESOLVED] [${flowName}] ECN=${ecn}, Ref=${refNum}, RequestID=${context.requestId || 'N/A'}, Source=${context.triggerSource || 'N/A'}: Persisting UNRESOLVED state.`);
        this.saveUnresolvedTransaction(unresRecord);

        // POS-014: Trigger automatic reconciliation immediately without cashier prompt
        console.log(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_INVOKED] [${flowName}] ECN=${ecn}, Ref=${refNum}: Initiating automatic background reconciliation after timeout...`);
        try {
          const autoRec = await this.reconcileTransactionAutomatically({
            unresolvedRecord: unresRecord,
            onProgress,
            context: { ...context, requestId, triggerSource: 'AUTO_RECONCILIATION' },
          });

          if (autoRec && autoRec.result) {
            this.lastTransaction = autoRec.result;
            return autoRec.result;
          }
        } catch (autoErr) {
          console.warn(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_FAILED] [${flowName}] ECN=${ecn}: ${autoErr.message}. Preserving UNRESOLVED.`);
          throw autoErr;
        }

        const unresErr = new Error(`Transaction outcome unknown for ${flowName} (ECN=${ecn}). Request timed out after ${totalElapsed}ms. Transaction preserved for reconciliation. Do NOT recharge customer.`);
        unresErr.code = 'ERECONCILIATIONREQUIRED';
        unresErr.originalEcn = ecn;
        unresErr.lastError = err;
        unresErr.unresolved = unresRecord;
        throw unresErr;
      }

      throw err;
    }
  }

  /**
   * Internal common runner for FC 30 with strict flow isolation and validation
   * @private
   */
  async _executePurchaseTransaction({ amount, ecrRef, txnType = '01', flowName = 'NETS Card', retrySameEcn = null, onProgress = null, context = {} }) {
    // POS-013: Terminal Concurrency & Pre-purchase Availability Check
    await this.checkTerminalAvailabilityBeforePurchase(flowName);

    this.isProcessing = true;
    let ecn = null;
    let amountStr = '';
    let refNum = '';
    const startTime = Date.now();
    const requestId = context.requestId || 'REQ_' + Date.now();
    let linkMonitor = null;

    try {
      ecn = retrySameEcn || await this.getNextEcnAsync();
      amountStr = formatAmount(amount);
      const rawRef = (ecrRef || `P${Date.now()}`).toString().trim().replace(/[^a-zA-Z0-9]/g, '');
      refNum = rawRef.length >= 13 ? rawRef.slice(-13) : rawRef.padStart(13, '0');
      const refCode = (this.config.ecrRefFieldCode || 'HD').toUpperCase().slice(0, 2);

      const fields = [
        { code: 'T2', value: txnType },
        { code: '40', value: amountStr },
        { code: refCode, value: refNum },
      ];

      const frame = buildNetsFrame({
        ecn,
        functionCode: '30',
        versionCode: '01',
        fields,
      });

      console.log(`[${new Date().toISOString()}] [ORIGINAL_FC30_TX] [${flowName}] ECN=${ecn}, Amount=${amount} (${amountStr}), Type=${txnType}, RefField=${refCode}, Ref=${refNum}`);
      console.log(`[${new Date().toISOString()}] [NetsService] [${flowName}] TX Raw Hex (${frame.length} bytes): ${frame.toString('hex').toUpperCase()}`);

      // Start physical link monitor for the duration of this payment
      const terminalAdapter = this.getTerminalNetworkInterface();
      linkMonitor = this.startPaymentLinkMonitor({
        ecn,
        ecrRef: refNum,
        requestId,
        adapterName: terminalAdapter.name,
      });

      // Pass linkMonitor into sendPacket context
      const sendContext = {
        isFinancial: true,
        isQr: txnType === '04',
        txnType,
        flowName,
        ecn,
        ecrRef: refNum,
        amount,
        amountStr,
        requestId,
        linkMonitor,
      };

      const res = await this.sendPacket(frame, this.config.financialTimeoutMs, onProgress, sendContext);
      this.isProcessing = false;

      const isApproved = res.parsed.isApproved;
      const result = {
        ecn,
        isApproved,
        paymentType: flowName, // 'NETS Card' or 'NETS QR'
        txnType,
        approvalReason: res.parsed.approvalReason,
        responseCode: res.parsed.responseCode,
        hostResponseCode: res.parsed.hostResponseCode,
        responseDescription: res.parsed.responseDescription,
        approvalCode: res.parsed.approvalCode || res.parsed.fields['01'] || '',
        stan: res.parsed.fields['65'] || '',
        rrn: res.parsed.fields['D3'] || '',
        merchantId: res.parsed.fields['D1'] || '',
        terminalId: res.parsed.fields['16'] || '',
        cardLabel: res.parsed.fields['L7'] || '',
        receiptData: res.parsed.fields['RP'] || '',
        date: res.parsed.fields['03'] || '',
        time: res.parsed.fields['04'] || '',
        amount: amount,
        ecrRef: refNum,
        fields: res.parsed.fields,
        rawHex: res.rawHex,
      };

      // Validate Card Type (Field L7 / D8) against selected Payment Flow
      const rawCardLabel = (res.parsed.fields['L7'] || res.parsed.fields['D8'] || res.parsed.fields['D7'] || '').trim().toUpperCase();
      if (isApproved && (flowName === 'NETS Card' || flowName === 'NETS FlashPay')) {
        const isFlashPayCard = rawCardLabel.includes('FLASHPAY');
        if (flowName === 'NETS FlashPay' && !isFlashPayCard) {
          console.error(`[${new Date().toISOString()}] [CARD_TYPE_MISMATCH] Flow=${flowName}, CardLabel='${rawCardLabel}', ECN=${ecn}, Ref=${refNum}. Customer presented non-FlashPay card for NETS FlashPay.`);
          if (linkMonitor) linkMonitor.stop();
          const mismatchErr = new Error(`Card presented (${rawCardLabel || 'NETS Card'}) is not a NETS FlashPay card. Please select NETS Card or have customer tap a FlashPay card.`);
          mismatchErr.code = 'ECARDTYPEMISMATCH';
          mismatchErr.cardLabel = rawCardLabel;
          mismatchErr.expectedFlow = flowName;
          mismatchErr.terminalResult = result;
          this.recordAuditHistory({
            ...result,
            status: 'CARD_TYPE_MISMATCH',
            cardLabel: rawCardLabel,
            mismatchReason: mismatchErr.message,
          });
          throw mismatchErr;
        } else if (flowName === 'NETS Card' && isFlashPayCard) {
          console.error(`[${new Date().toISOString()}] [CARD_TYPE_MISMATCH] Flow=${flowName}, CardLabel='${rawCardLabel}', ECN=${ecn}, Ref=${refNum}. Customer presented FlashPay card for NETS Card.`);
          if (linkMonitor) linkMonitor.stop();
          const mismatchErr = new Error(`Customer presented a NETS FlashPay card for NETS Card payment. Please select NETS FlashPay payment mode.`);
          mismatchErr.code = 'ECARDTYPEMISMATCH';
          mismatchErr.cardLabel = rawCardLabel;
          mismatchErr.expectedFlow = flowName;
          mismatchErr.terminalResult = result;
          this.recordAuditHistory({
            ...result,
            status: 'CARD_TYPE_MISMATCH',
            cardLabel: rawCardLabel,
            mismatchReason: mismatchErr.message,
          });
          throw mismatchErr;
        }
      }

      // CRITICAL REQUIREMENT 3: Automatic Reconciliation of late approval or in-flight disconnect
      const disconnectObserved = Boolean(linkMonitor && linkMonitor.isDisconnectObserved);
      if (disconnectObserved) {
        console.warn(`[${new Date().toISOString()}] [LATE_APPROVAL_AFTER_DISCONNECT] RequestID=${requestId}, ECN=${ecn}, Ref=${refNum}, Adapter=${terminalAdapter.name}: Physical link disconnect was observed during in-flight payment, but terminal returned response (RC=${result.responseCode}, ApprovalCode=${result.approvalCode}).`);

        // Wait out the remainder of the original financial timeout to enforce deadline
        const elapsedSinceStart = Date.now() - startTime;
        const totalTimeoutTarget = this.config.financialTimeoutMs || 90000;
        if (elapsedSinceStart < totalTimeoutTarget) {
          const remainingWaitMs = totalTimeoutTarget - elapsedSinceStart;
          console.log(`[${new Date().toISOString()}] [ORIGINAL_DEADLINE_WAITING] RequestID=${requestId}, ECN=${ecn}, Ref=${refNum}: Waiting ${remainingWaitMs}ms to enforce complete ${totalTimeoutTarget}ms financial deadline...`);
          if (onProgress) {
            onProgress({
              status: 'waiting_timeout',
              message: `Network link changed during payment. Awaiting financial deadline (${Math.round(remainingWaitMs / 1000)}s)...`,
            });
          }
          await this._delay(remainingWaitMs);
        }

        const totalElapsed = Date.now() - startTime;
        console.warn(`[${new Date().toISOString()}] [ORIGINAL_DEADLINE_REACHED] RequestID=${requestId}, ECN=${ecn}, Ref=${refNum}: Configured financial deadline reached after ${totalElapsed}ms.`);

        // Persist UNRESOLVED transaction preserving the late approval response
        const unresRecord = {
          ecn,
          originalEcn: ecn,
          ecrRef: refNum,
          amount,
          amountStr,
          flowName,
          txnType: txnType || '01',
          functionCode: txnType === 'I0' ? 'I0' : '30',
          status: 'UNRESOLVED',
          disconnectObserved: true,
          disconnectDetails: linkMonitor.getDisconnectDetails(),
          unresolvedReason: `Physical network disconnect was detected during payment. Terminal responded with ${result.approvalCode ? 'Approval (' + result.approvalCode + ')' : 'RC=' + result.responseCode}. Automatic reconciliation required.`,
          lateResponse: {
            ecn: (res.parsed.ecn || '').trim(),
            functionCode: (res.parsed.functionCode || '').trim(),
            ecrRef: (res.parsed.fields['HD'] || res.parsed.fields['HS'] || '').trim(),
            amountStr: (res.parsed.fields['40'] || '').trim(),
            isApproved: result.isApproved,
            responseCode: result.responseCode,
            approvalCode: result.approvalCode,
            stan: result.stan,
            rrn: result.rrn,
            rawHex: result.rawHex,
            fields: result.fields,
            receivedAt: new Date().toISOString(),
          },
          startedAt: new Date(startTime).toISOString(),
        };

        this.saveUnresolvedTransaction(unresRecord);
        if (linkMonitor) linkMonitor.stop();

        // Perform transparent automatic reconciliation
        console.log(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_INVOKED] [${flowName}] ECN=${ecn}, Ref=${refNum}: Initiating automatic reconciliation for late response...`);
        try {
          const autoRec = await this.reconcileTransactionAutomatically({
            unresolvedRecord: unresRecord,
            onProgress,
            context: { ...context, requestId, triggerSource: 'AUTO_RECONCILIATION' },
          });

          if (autoRec && autoRec.result) {
            this.lastTransaction = autoRec.result;
            return autoRec.result;
          }
        } catch (autoErr) {
          console.warn(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_FAILED] [${flowName}] ECN=${ecn}: ${autoErr.message}. Preserving UNRESOLVED.`);
          throw autoErr;
        }

        const unresErr = new Error(`Physical network disconnect occurred during payment for ${flowName} (ECN=${ecn}). Transaction requires cashier reconciliation before completing order.`);
        unresErr.code = 'ERECONCILIATIONREQUIRED';
        unresErr.originalEcn = ecn;
        unresErr.unresolved = unresRecord;
        unresErr.lateResponse = result;
        throw unresErr;
      }

      if (linkMonitor) linkMonitor.stop();
      this.lastTransaction = result;

      // SCENARIO A: Normal Approval without physical link disconnect
      if (isApproved) {
        console.log(`[${new Date().toISOString()}] [ORIGINAL_APPROVED] [${flowName}] ECN=${ecn}, Ref=${refNum}, ApprovalCode=${result.approvalCode}`);
        const unresList = this.loadUnresolvedTransactions();
        const unresIdx = unresList.findIndex(t => t.ecn === ecn || t.originalEcn === ecn || t.ecrRef === refNum);
        if (unresIdx >= 0) {
          console.log(`[NetsService] [${flowName}] Approved transaction cleared matching unresolved entry ECN=${unresList[unresIdx].ecn} (Ref=${refNum}).`);
          unresList.splice(unresIdx, 1);
          this.saveUnresolvedTransactions(unresList);
        }
      }

      // Handle Authoritative Terminal Cancellation (Response Code XX)
      const resEcn = (res.parsed.ecn || '').trim();
      const isCancellation = res.parsed.responseCode === 'XX' && resEcn === ecn;
      if (isCancellation) {
        console.warn(`[NetsService] [${flowName}] Authoritative terminal cancellation confirmed (RC=XX, ECN=${ecn}, Ref=${refNum}). Marking CANCELLED.`);
        const unresList = this.loadUnresolvedTransactions();
        const unresIdx = unresList.findIndex(t => t.ecn === ecn || t.originalEcn === ecn);
        if (unresIdx >= 0) {
          console.warn(`[NetsService] [${flowName}] Matching unresolved transaction lock ECN=${unresList[unresIdx].ecn} safely cleared.`);
          unresList.splice(unresIdx, 1);
          this.saveUnresolvedTransactions(unresList);
        }
        this.recordAuditHistory({
          ecn,
          ecrRef: refNum,
          amount,
          amountStr,
          flowName,
          txnType: txnType || '01',
          functionCode: '30',
          status: 'CANCELLED',
          responseCode: 'XX',
          responseDescription: res.parsed.responseDescription || 'Transaction Cancelled by User / Terminal',
          cancelledAt: new Date().toISOString(),
          rawHex: res.rawHex,
          details: result,
        });
      }

      return result;
    } catch (err) {
      this.isProcessing = false;
      console.error(`[${new Date().toISOString()}] [NetsService] [${flowName}] Purchase error ECN=${ecn}: ${err.message}`);

      // Handle NAK (Terminal Busy)
      // Section 2.2.2.2: Do NOT retry financial payments blindly! Terminal is busy with another customer.
      if (err.isNak) {
        throw new Error('Terminal is currently busy. Please wait and try again.');
      }

      // Check whether outcome is genuinely uncertain
      // (e.g. response timeout, socket error/reset after request was dispatched, premature close, or frame parse error).
      // If the request was never written to the socket (!err.requestDispatched), no recovery is needed (terminal never saw it).
      const isUncertainOutcome = Boolean(
        err.isTimeout ||
        err.isUncertain ||
        err.isPrematureClose ||
        (err.requestDispatched && (err.code === 'ECONNRESET' || err.code === 'EUNCERTAIN_SOCKET_CLOSED' || err.code === 'ESOCKET' || err.code === 'EPIPE'))
      );

      if (isUncertainOutcome && ecn) {
        // POS-014 Specification:
        // When request was dispatched and socket times out or drops (e.g. LAN pulled),
        // the transaction is still actively in-flight on the Ingenico terminal.
        // POS MUST wait until the configured financialTimeoutMs genuinely elapses!
        const elapsedSinceStart = Date.now() - startTime;
        const totalTimeoutTarget = this.config.financialTimeoutMs || 90000;
        if (elapsedSinceStart < totalTimeoutTarget) {
          const remainingWaitMs = totalTimeoutTarget - elapsedSinceStart;
          console.log(`[${new Date().toISOString()}] [NetsService] [POS-014] [${flowName}] Request was in-flight on terminal. Socket closed/erred (${err.message}). Waiting out remaining financial timeout (${remainingWaitMs}ms of ${totalTimeoutTarget}ms)...`);
          if (onProgress) {
            onProgress({
              status: 'waiting_timeout',
              message: `Waiting for terminal transaction window (${Math.round(remainingWaitMs / 1000)}s remaining)...`,
            });
          }
          await this._delay(remainingWaitMs);
        }

        const totalElapsed = Date.now() - startTime;
        console.warn(`[${new Date().toISOString()}] [ORIGINAL_TIMEOUT] ECN=${ecn}, Ref=${refNum}: Configured timeout reached (real elapsed: ${totalElapsed}ms, target: ${totalTimeoutTarget}ms)`);
        console.warn(`[${new Date().toISOString()}] [AUTO_RECOVERY_BLOCKED] ECN=${ecn}, Ref=${refNum}, RequestID=${context.requestId || 'N/A'}, Source=${context.triggerSource || 'N/A'}: Automatic recovery after timeout is DISABLED. No automatic FC30 or FC56 dispatched. Preserving UNRESOLVED state.`);

        if (linkMonitor) {
          linkMonitor.stop();
        }

        // Record unresolved transaction state immediately
        // Persist the original ECN, amount, transaction type, and ECR reference.
        const unresRecord = {
          ecn,
          originalEcn: ecn,
          ecrRef: refNum,
          amount,
          amountStr,
          flowName,
          txnType: txnType || '01',
          functionCode: txnType === 'I0' ? 'I0' : '30',
          status: 'UNRESOLVED',
          unresolvedReason: `Transaction timed out or connection dropped (${err.message}). Preserved for automatic reconciliation.`,
          disconnectObserved: Boolean(linkMonitor && linkMonitor.isDisconnectObserved),
          disconnectDetails: linkMonitor ? linkMonitor.getDisconnectDetails() : null,
          lastTransportError: {
            code: err.code || (err.isTimeout ? 'ETIMEDOUT' : 'UNKNOWN'),
            message: err.message,
            isTimeout: Boolean(err.isTimeout),
            isPrematureClose: Boolean(err.isPrematureClose),
            requestDispatched: Boolean(err.requestDispatched),
          },
          startedAt: new Date().toISOString(),
        };

        console.warn(`[${new Date().toISOString()}] [TRANSACTION_MARKED_UNRESOLVED] [${flowName}] ECN=${ecn}, Ref=${refNum}, RequestID=${context.requestId || 'N/A'}, Source=${context.triggerSource || 'N/A'}: Persisting UNRESOLVED state.`);
        this.saveUnresolvedTransaction(unresRecord);

        // POS-014: Trigger automatic reconciliation immediately without cashier prompt
        console.log(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_INVOKED] [${flowName}] ECN=${ecn}, Ref=${refNum}: Initiating automatic background reconciliation after timeout...`);
        try {
          const autoRec = await this.reconcileTransactionAutomatically({
            unresolvedRecord: unresRecord,
            onProgress,
            context: { ...context, requestId, triggerSource: 'AUTO_RECONCILIATION' },
          });

          if (autoRec && autoRec.result) {
            this.lastTransaction = autoRec.result;
            return autoRec.result;
          }
        } catch (autoErr) {
          console.warn(`[${new Date().toISOString()}] [AUTO_RECONCILIATION_FAILED] [${flowName}] ECN=${ecn}: ${autoErr.message}. Preserving UNRESOLVED.`);
          throw autoErr;
        }

        const unresErr = new Error(`Transaction outcome unknown for ${flowName} (ECN=${ecn}). Request timed out after ${totalElapsed}ms. Transaction preserved for reconciliation. Do NOT recharge customer.`);
        unresErr.code = 'ERECONCILIATIONREQUIRED';
        unresErr.originalEcn = ecn;
        unresErr.lastError = err;
        unresErr.unresolved = unresRecord;
        throw unresErr;
      }

      throw err;
    }
  }

  /**
   * FC Q1: Request QR Payload for POS Display
   */
  async requestQrPayload({ amount, ecrRef }) {
    const ecn = await this.getNextEcnAsync();
    const amountStr = formatAmount(amount);
    const refNum = (ecrRef || `ECR${Date.now()}`).toString().slice(0, 20);
    const refCode = (this.config.ecrRefFieldCode || 'HD').toUpperCase().slice(0, 2);

    const fields = [
      { code: '40', value: amountStr },
      { code: refCode, value: refNum },
    ];

    const frame = buildNetsFrame({
      ecn,
      functionCode: 'Q1',
      versionCode: '01',
      fields,
    });

    console.log(`[NetsService] Sending FC Q1 (QR Payload) ECN=${ecn} Amount=${amount}`);
    const res = await this.sendPacket(frame, this.config.adminTimeoutMs);
    return {
      ecn,
      success: res.parsed.responseCode === '00',
      responseCode: res.parsed.responseCode,
      description: res.parsed.responseDescription,
      qrPayload: res.parsed.fields['Q1'] || res.parsed.fields['Q0'] || '',
      fields: res.parsed.fields,
      rawHex: res.rawHex,
      parsed: res.parsed,
    };
  }

  /**
   * FC Q2: Complete QR Payment after display
   */
  async qrPayment({ amount, qrPayload, ecrRef }) {
    const ecn = await this.getNextEcnAsync();
    const amountStr = formatAmount(amount);
    const refNum = (ecrRef || `ECR${Date.now()}`).toString().slice(0, 20);
    const refCode = (this.config.ecrRefFieldCode || 'HD').toUpperCase().slice(0, 2);

    const fields = [
      { code: '40', value: amountStr },
      { code: refCode, value: refNum },
      { code: 'Q1', value: qrPayload || '' },
    ];

    const frame = buildNetsFrame({
      ecn,
      functionCode: 'Q2',
      versionCode: '01',
      fields,
    });

    console.log(`[NetsService] Sending FC Q2 (QR Payment) ECN=${ecn}`);
    const res = await this.sendPacket(frame, this.config.financialTimeoutMs);
    return {
      ecn,
      isApproved: res.parsed.isApproved,
      approvalReason: res.parsed.approvalReason,
      responseCode: res.parsed.responseCode,
      hostResponseCode: res.parsed.hostResponseCode,
      description: res.parsed.responseDescription,
      approvalCode: res.parsed.approvalCode,
      fields: res.parsed.fields,
      rawHex: res.rawHex,
      parsed: res.parsed,
    };
  }

  /**
   * Automated End-of-Day Settlement Sequence as required by NETS UAT certification:
   * 1. Credit Card Settlement (FC I5, Acquirer DBS)
   * 2. Wait 20 seconds
   * 3. NETS Settlement (FC 81)
   * 4. Wait 20 seconds
   * 5. NETS Logon (FC 80)
   * 6. Wait 20 seconds
   * 7. TMS / CTS Update (FC 84)
   *
   * @param {Function} onStepProgress - Callback(stepIndex, stepName, status, message)
   */
  async runEndOfDaySequence(onStepProgress = () => { }) {
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const results = [];

    // Step 1: Credit Card Settlement (I5 with DBS acquirer)
    onStepProgress(1, 'Credit Card Settlement', 'running', 'Sending FC I5 (Credit Settlement DBS)...');
    try {
      const res1 = await this.creditSettlement('DBS');
      results.push({ step: 'Credit Card Settlement', code: 'I5', result: res1 });
      onStepProgress(1, 'Credit Card Settlement', res1.success ? 'completed' : 'failed', res1.description);
    } catch (err) {
      results.push({ step: 'Credit Card Settlement', code: 'I5', error: err.message });
      onStepProgress(1, 'Credit Card Settlement', 'error', err.message);
    }

    // Delay 20 seconds
    onStepProgress(1.5, 'Settlement Delay', 'waiting', 'Waiting 20 seconds before NETS settlement...');
    await delay(20000);

    // Step 2: NETS Settlement (81)
    onStepProgress(2, 'NETS Settlement', 'running', 'Sending FC 81 (NETS Settlement)...');
    try {
      const res2 = await this.settlement();
      results.push({ step: 'NETS Settlement', code: '81', result: res2 });
      onStepProgress(2, 'NETS Settlement', res2.success ? 'completed' : 'failed', res2.description);
    } catch (err) {
      results.push({ step: 'NETS Settlement', code: '81', error: err.message });
      onStepProgress(2, 'NETS Settlement', 'error', err.message);
    }

    // Delay 20 seconds
    onStepProgress(2.5, 'Logon Delay', 'waiting', 'Waiting 20 seconds before NETS logon...');
    await delay(20000);

    // Step 3: NETS Logon (80)
    onStepProgress(3, 'NETS Logon', 'running', 'Sending FC 80 (NETS Logon)...');
    try {
      const res3 = await this.logon();
      results.push({ step: 'NETS Logon', code: '80', result: res3 });
      onStepProgress(3, 'NETS Logon', res3.success ? 'completed' : 'failed', res3.description);
    } catch (err) {
      results.push({ step: 'NETS Logon', code: '80', error: err.message });
      onStepProgress(3, 'NETS Logon', 'error', err.message);
    }

    // Delay 20 seconds
    onStepProgress(3.5, 'TMS Delay', 'waiting', 'Waiting 20 seconds before TMS update...');
    await delay(20000);

    // Step 4: TMS Update (84)
    onStepProgress(4, 'TMS Update', 'running', 'Sending FC 84 (TMS / CTS Update)...');
    try {
      const res4 = await this.tmsUpdate();
      results.push({ step: 'TMS Update', code: '84', result: res4 });
      onStepProgress(4, 'TMS Update', res4.success ? 'completed' : 'failed', res4.description);
    } catch (err) {
      results.push({ step: 'TMS Update', code: '84', error: err.message });
      onStepProgress(4, 'TMS Update', 'error', err.message);
    }

    return results;
  }
}

// Export singleton instance and class definition for testing
const netsServiceInstance = new NetsService();
netsServiceInstance.NetsService = NetsService;
netsServiceInstance.COMM_STATES = COMM_STATES;
module.exports = netsServiceInstance;
