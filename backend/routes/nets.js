const express = require('express');
const router = express.Router();
const netsService = require('../services/nets.service');
const netsPaymentRouter = require('../services/netsPaymentRouter.service');
const { sanitizeFieldsForLogging, sanitizeRawHex } = require('../utils/netsProtocol');

// Module-level in-memory log buffer for NETS terminal debugging & admin monitoring
const COMM_LOGS = [];
const MAX_LOGS = 100;

// POS-014 Concurrency Guard: Track active in-flight payment request tokens / table IDs
const ACTIVE_PAYMENT_MUTEX = new Set();

function logComm(direction, title, data) {
  // Sanitize data to prevent leaking PAN, CAN, Track, or cardholder credentials
  let safeData = data;
  if (data && typeof data === 'object') {
    safeData = { ...data };
    if (safeData.fields) {
      safeData.fields = sanitizeFieldsForLogging(safeData.fields);
    }
    if (safeData.rawHex) {
      safeData.rawHex = sanitizeRawHex(safeData.rawHex);
    }
    if (safeData.receiptData) {
      // Receipt data may contain masked or unmasked PAN
      safeData.receiptData = safeData.receiptData.replace(/\b(\d{6})\d{4,9}(\d{4})\b/g, '$1******$2');
    }
  }

  const entry = {
    id: Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    timestamp: new Date().toISOString(),
    direction, // 'TX' (sent) | 'RX' (received) | 'ERR' (error) | 'INFO'
    title,
    data: safeData,
  };
  COMM_LOGS.unshift(entry);
  if (COMM_LOGS.length > MAX_LOGS) COMM_LOGS.pop();
  return entry;
}

// Wire up POS-001 TMS state change listener to broadcast over Socket.IO and logComm
netsService.setTmsStateListener((tmsState) => {
  logComm('INFO', `POS-001 TMS State: ${tmsState.status}`, tmsState);
  // Broadcast globally to all connected POS frontends
  if (typeof global !== 'undefined' && global.io) {
    global.io.emit('nets_tms_status', tmsState);
  }
});

/**
 * GET /api/nets/config
 * Get current NETS terminal LAN configuration and runtime diagnostics
 */
router.get('/config', (req, res) => {
  res.json({
    success: true,
    config: netsService.config,
    currentEcn: netsService.getCurrentEcn(),
    runtime: {
      backendDir: __dirname,
      financialTimeoutMs: netsService.config.financialTimeoutMs,
      adminTimeoutMs: netsService.config.adminTimeoutMs,
      autoRetryWithSameEcn: Boolean(netsService.config.autoRetryWithSameEcn),
      lastApprovedQueryOnTimeout: Boolean(netsService.config.lastApprovedQueryOnTimeout),
      unresolvedCount: netsService.unresolvedTransactions.length,
      isUatOverride: Boolean(process.env.NETS_UAT_FINANCIAL_TIMEOUT_MS),
    },
  });
});

/**
 * GET /api/nets/tms-status
 * POS-001: Get current TMS / terminal reboot status
 */
router.get('/tms-status', (req, res) => {
  res.json({
    success: true,
    tmsStatus: netsService.getTmsStatus(),
  });
});

/**
 * POST /api/nets/config
 * Update NETS terminal LAN configuration (IP, Port, Timeouts, RefFieldCode)
 */
router.post('/config', (req, res) => {
  try {
    const { terminalIp, terminalPort, financialTimeoutMs, adminTimeoutMs, ecrRefFieldCode } = req.body;
    const updated = netsService.saveConfig({
      terminalIp: terminalIp || netsService.config.terminalIp,
      terminalPort: terminalPort ? parseInt(terminalPort, 10) : netsService.config.terminalPort,
      financialTimeoutMs: financialTimeoutMs ? Math.max(90000, parseInt(financialTimeoutMs, 10)) : (netsService.config.financialTimeoutMs || 90000),
      adminTimeoutMs: adminTimeoutMs ? parseInt(adminTimeoutMs, 10) : netsService.config.adminTimeoutMs,
      ecrRefFieldCode: ecrRefFieldCode ? ecrRefFieldCode.toUpperCase().slice(0, 2) : netsService.config.ecrRefFieldCode,
    });
    logComm('INFO', 'Config Updated', updated);
    res.json({ success: true, config: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/nets/logs
 * Retrieve recent communication logs (sanitized)
 */
router.get('/logs', (req, res) => {
  res.json({ success: true, logs: COMM_LOGS });
});

/**
 * GET /api/nets/readiness
 * Non-blocking pre-flight terminal readiness & safety barrier check for cashier UI.
 * Never dispatches terminal commands or interferes with active recovery.
 */
router.get('/readiness', async (req, res) => {
  if (netsPaymentRouter.getTerminalType() === 'ECR3') {
    const ecr3Readiness = await netsPaymentRouter.getReadiness();
    return res.json(ecr3Readiness);
  }
  const commState = netsService.getCommState ? netsService.getCommState() : netsService.commState;
  const uiStatus = netsService.getUiStatus ? netsService.getUiStatus() : (commState === 'READY' ? 'READY' : 'DISCONNECTED');
  const isRecoveryActive = Boolean(netsService.isCommRecoveryInProgress || netsService.isRecoveryInProgress);
  const activeUnresolved = netsService.loadUnresolvedTransactions();
  const hasUnresolved = Boolean(activeUnresolved && activeUnresolved.length > 0);

  let blockedReason = null;
  if (isRecoveryActive || uiStatus === 'RECONCILING') {
    blockedReason = 'Terminal recovery or transaction reconciliation is active. Please wait...';
  } else if (hasUnresolved || uiStatus === 'UNRESOLVED_TRANSACTION') {
    blockedReason = 'Previous NETS transaction requires reconciliation. New payment is temporarily blocked.';
  } else if (uiStatus === 'DISCONNECTED' || uiStatus === 'TCP_REACHABLE' || uiStatus === 'ECR_NOT_READY') {
    blockedReason = `Terminal communication is ${uiStatus} (${commState}). Readiness verification required before payment.`;
  }

  return res.json({
    success: uiStatus === 'READY' && !hasUnresolved && !isRecoveryActive,
    commState,
    uiStatus,
    isRecoveryActive,
    hasUnresolved,
    unresolvedCount: activeUnresolved.length,
    currentUnresolved: hasUnresolved ? activeUnresolved[0] : null,
    blockedReason,
  });
});

/**
 * POST /api/nets/recover
 * Triggers independent communication recovery (TCP probe + FC55 RC=00) on the running backend's NetsService instance.
 */
router.post('/recover', async (req, res) => {
  try {
    const maxWaitMs = Number(req.body?.maxWaitMs) || 60000;
    const recovered = await netsService.restoreTerminalCommunication(maxWaitMs);
    const commState = netsService.getCommState ? netsService.getCommState() : netsService.commState;
    const uiStatus = netsService.getUiStatus ? netsService.getUiStatus() : commState;
    return res.status(recovered && commState === 'READY' ? 200 : 503).json({
      success: Boolean(recovered && commState === 'READY'),
      recovered: Boolean(recovered),
      commState,
      uiStatus,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      recovered: false,
      commState: netsService.commState,
      error: err.message,
    });
  }
});

/**
 * POST /api/nets/status
 * FC 55: Request Terminal Status
 * Returns distinct structured states:
 * - DISCONNECTED
 * - TCP_REACHABLE
 * - RECONCILING
 * - ECR_NOT_READY
 * - READY
 * - UNRESOLVED_TRANSACTION
 * Never disrupts or interrupts active communication recovery.
 */
router.post('/status', async (req, res) => {
  const commState = netsService.getCommState ? netsService.getCommState() : netsService.commState;
  const isRecoveryActive = Boolean(netsService.isCommRecoveryInProgress || netsService.isRecoveryInProgress);
  const activeUnresolved = netsService.loadUnresolvedTransactions();
  const hasUnresolved = Boolean(activeUnresolved && activeUnresolved.length > 0);
  const currentUiStatus = netsService.getUiStatus ? netsService.getUiStatus() : commState;

  // If recovery is currently running, immediately return structured recovery-in-progress response
  if (isRecoveryActive) {
    return res.status(200).json({
      success: false,
      isRecoveryActive: true,
      commState: commState || 'RECONCILING',
      uiStatus: 'RECONCILING',
      message: 'Terminal communication recovery is currently active. Please wait...',
      hasUnresolved,
      unresolvedCount: activeUnresolved.length,
      currentUnresolved: hasUnresolved ? activeUnresolved[0] : null,
    });
  }

  // If terminal communication state is not READY, return structured state without sending new FC55
  const rawPaymentMode = req.body?.paymentMode || (isCreditCard ? 'NETS CREDIT CARD' : isQr ? 'NETS QR' : isFlashPay ? 'NETS FLASHPAY' : 'NETS CARD');
  const isEcr3Request = netsPaymentRouter.isEcr3Mode(rawPaymentMode);

  if (!isEcr3Request && commState !== 'READY') {
    return res.status(200).json({
      success: false,
      isRecoveryActive: false,
      commState,
      uiStatus: currentUiStatus,
      message: `Terminal communication is ${currentUiStatus} (${commState}). Verification with FC55 RC=00 required.`,
      hasUnresolved,
      unresolvedCount: activeUnresolved.length,
      currentUnresolved: hasUnresolved ? activeUnresolved[0] : null,
    });
  }

  try {
    logComm('TX', 'FC 55 - Terminal Status Request', { ecn: netsService.getCurrentEcn() });
    const result = await netsService.requestTerminalStatus({
      source: 'API_STATUS_ROUTE',
      requestId: req.headers['x-request-id'] || 'REQ_STATUS_' + Date.now(),
    });
    logComm('RX', 'FC 55 - Terminal Status Response', result);

    const uiStatus = hasUnresolved ? 'UNRESOLVED_TRANSACTION' : (result.success ? 'READY' : 'ECR_NOT_READY');

    res.json({
      success: result.success,
      isRecoveryActive: false,
      commState: netsService.getCommState ? netsService.getCommState() : 'READY',
      uiStatus,
      responseCode: result.responseCode,
      description: result.description,
      fields: result.fields,
      rawHex: sanitizeRawHex(result.rawHex),
      hasUnresolved,
      unresolvedCount: activeUnresolved.length,
      currentUnresolved: hasUnresolved ? activeUnresolved[0] : null,
    });
  } catch (err) {
    logComm('ERR', 'FC 55 - Error', { error: err.message, code: err.code });
    const isDeferred = err.code === 'ECOMMRECOVERYACTIVE';
    const uiStatus = isDeferred ? 'RECONCILING' : (netsService.getUiStatus ? netsService.getUiStatus() : 'ECR_NOT_READY');
    res.status(200).json({
      success: false,
      isRecoveryActive: isDeferred,
      commState: netsService.commState || 'FAILED',
      uiStatus,
      error: err.message,
      code: err.code,
      hasUnresolved,
      unresolvedCount: activeUnresolved.length,
      currentUnresolved: hasUnresolved ? activeUnresolved[0] : null,
    });
  }
});

router.post('/reset', async (req, res) => {
  try {
    const result = await netsPaymentRouter.resetSequence();
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nets/last-approved
 * FC 56: Get Last Approved Transaction
 */
router.post('/last-approved', async (req, res) => {
  try {
    logComm('TX', 'FC 56 - Last Approved Query', { ecn: netsService.getCurrentEcn() });
    const result = await netsService.getLastApprovedTransaction();
    logComm('RX', 'FC 56 - Last Approved Response', result);

    res.json({
      success: result.success,
      responseCode: result.responseCode,
      description: result.description,
      approvalCode: result.approvalCode,
      fields: result.fields,
      rawHex: sanitizeRawHex(result.rawHex),
    });
  } catch (err) {
    logComm('ERR', 'FC 56 - Error', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nets/logon
 * FC 80: NETS Logon
 */
router.post('/logon', async (req, res) => {
  try {
    logComm('TX', 'FC 80 - NETS Logon Request', { ecn: netsService.getCurrentEcn() });
    const result = await netsService.logon();
    logComm('RX', 'FC 80 - NETS Logon Response', result);

    res.json({
      success: result.success,
      responseCode: result.responseCode,
      description: result.description,
      fields: result.fields,
      rawHex: sanitizeRawHex(result.rawHex),
    });
  } catch (err) {
    logComm('ERR', 'FC 80 - Error', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nets/settlement
 * FC 81: NETS Settlement
 */
router.post('/settlement', async (req, res) => {
  try {
    logComm('TX', 'FC 81 - NETS Settlement Request', { ecn: netsService.getCurrentEcn() });
    const result = await netsService.settlement();
    logComm('RX', 'FC 81 - NETS Settlement Response', result);

    res.json({
      success: result.success,
      responseCode: result.responseCode,
      description: result.description,
      fields: result.fields,
      rawHex: sanitizeRawHex(result.rawHex),
    });
  } catch (err) {
    logComm('ERR', 'FC 81 - Error', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nets/credit-settlement
 * FC I5: Credit Card Settlement (Field 9G = DBS)
 */
router.post('/credit-settlement', async (req, res) => {
  try {
    const { acquirer = 'DBS' } = req.body;
    logComm('TX', `FC I5 - Credit Card Settlement Request (${acquirer})`, { ecn: netsService.getCurrentEcn(), acquirer });
    const result = await netsService.creditSettlement(acquirer);
    logComm('RX', 'FC I5 - Credit Card Settlement Response', result);

    res.json({
      success: result.success,
      responseCode: result.responseCode,
      description: result.description,
      fields: result.fields,
      rawHex: sanitizeRawHex(result.rawHex),
    });
  } catch (err) {
    logComm('ERR', 'FC I5 - Error', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nets/tms-update
 * FC 84: TMS / CTS Update
 */
router.post('/tms-update', async (req, res) => {
  try {
    logComm('TX', 'FC 84 - TMS / CTS Update Request', { ecn: netsService.getCurrentEcn() });
    const result = await netsService.tmsUpdate();
    logComm('RX', 'FC 84 - TMS / CTS Update Response', result);

    res.json({
      success: result.success,
      responseCode: result.responseCode,
      description: result.description,
      fields: result.fields,
      rawHex: sanitizeRawHex(result.rawHex),
    });
  } catch (err) {
    logComm('ERR', 'FC 84 - Error', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nets/end-of-day
 * Automated End-of-Day Settlement Sequence with 20s delays:
 * I5 -> 20s -> 81 -> 20s -> 80 -> 20s -> 84
 */
router.post('/end-of-day', async (req, res) => {
  try {
    const io = req.app.get('socketio');
    logComm('INFO', 'End of Day Sequence Started', {});

    const onProgress = (step, stepName, status, message) => {
      if (io) {
        io.emit('nets_eod_progress', { step, stepName, status, message, timestamp: new Date().toISOString() });
      }
    };

    const results = await netsService.runEndOfDaySequence(onProgress);
    logComm('INFO', 'End of Day Sequence Completed', results);

    res.json({ success: true, results });
  } catch (err) {
    logComm('ERR', 'End of Day Sequence Error', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Helper to process and broadcast payment transactions cleanly
 */
async function handlePaymentExecution(req, res, { isQr, isFlashPay = false, isCreditCard = false, title, paymentMethodName }) {
  const { amount, ecrRef, tableId = null, retrySameEcn = null, isCashierInitiated = false, cashierActionToken = null } = req.body;
  const requestId = req.headers['x-request-id'] || req.headers['x-client-request-id'] || 'REQ_' + Date.now();
  const triggerSource = req.headers['x-trigger-source'] || (isCashierInitiated ? 'CASHIER_CLICK' : 'UNKNOWN_CLIENT');
  const io = req.app.get('socketio');

  console.log(`[${new Date().toISOString()}] [BACKEND_PAYMENT_ROUTE_ENTER] Route=${req.originalUrl}, RequestID=${requestId}, Source=${triggerSource}, CashierInitiated=${Boolean(isCashierInitiated)}, Token=${cashierActionToken || 'NONE'}, Amount=${amount}, ECRRef=${ecrRef}`);

  if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
    return res.status(400).json({ success: false, error: 'Valid amount is required.' });
  }

  // Prevent double-click race conditions and duplicate dispatches
  const mutexKey = cashierActionToken || (tableId ? `TBL_${tableId}` : `AMT_${amount}_${ecrRef || 'NOREF'}`);
  if (ACTIVE_PAYMENT_MUTEX.has(mutexKey)) {
    console.warn(`[${new Date().toISOString()}] [PAYMENT_MUTEX_BLOCKED] Duplicate request detected for ${mutexKey}. Rejecting concurrent execution.`);
    return res.status(429).json({
      success: false,
      isBusy: true,
      error: 'Payment request already in progress. Please wait for the current action to complete.',
      errorCode: 'ETERMINALBUSY',
    });
  }
  ACTIVE_PAYMENT_MUTEX.add(mutexKey);

  logComm('TX', title, { amount, ecrRef, isQr, isFlashPay, isCreditCard, tableId, retrySameEcn, requestId, triggerSource });

  // POS-013 / POS-014 Pre-Dispatch Safety Gates:
  // 1. Check communication recovery / active reconciliation state
  // 2. Check unresolved transaction state
  // 3. Check terminal communication state
  // NEVER emit WAITING_CARD ("Please tap/insert card...") before FC30 is actually dispatched!
  const commState = netsService.getCommState ? netsService.getCommState() : netsService.commState;
  const isRecoveryActive = Boolean(netsService.isCommRecoveryInProgress || netsService.isRecoveryInProgress);
  const activeUnresolvedList = netsService.loadUnresolvedTransactions();
  const hasUnresolved = Boolean(activeUnresolvedList && activeUnresolvedList.length > 0);
  const pendingUnres = hasUnresolved ? activeUnresolvedList[0] : null;
  const pendingEcn = pendingUnres ? (pendingUnres.originalEcn || pendingUnres.ecn) : null;

  console.log(`[${new Date().toISOString()}] [PAYMENT_DISPATCH_CHECK] TableID=${tableId || 'NONE'}, ECRRef=${ecrRef}, Amount=${amount}, RetrySameECN=${retrySameEcn || 'NONE'}, CommState=${commState}, RecoveryActive=${isRecoveryActive}, HasUnresolved=${hasUnresolved}, PendingECN=${pendingEcn || 'NONE'}`);

  if (isRecoveryActive) {
    ACTIVE_PAYMENT_MUTEX.delete(mutexKey);
    const recMsg = 'Terminal communication recovery or reconciliation is in progress. Please wait...';
    if (io) {
      io.emit('terminal_payment_sync', {
        tableId,
        status: 'RECONCILING',
        message: recMsg,
        paymentMethod: paymentMethodName,
        amount: parseFloat(amount),
        ecrRef,
        pendingUnresolvedEcn: pendingEcn,
      });
    }
    return res.status(409).json({
      success: false,
      approved: false,
      status: 'reconciling',
      uiStatus: 'RECONCILING',
      error: recMsg,
      errorCode: 'ECOMMRECOVERYACTIVE',
      unresolved: pendingUnres,
    });
  }

  if (hasUnresolved && !retrySameEcn) {
    const incomingRef = ecrRef ? String(ecrRef).trim() : '';
    const pendingRef = pendingUnres.ecrRef ? String(pendingUnres.ecrRef).trim() : '';
    const isSameRef = Boolean(incomingRef) && Boolean(pendingRef) && (
      incomingRef === pendingRef || incomingRef.endsWith(pendingRef) || pendingRef.endsWith(incomingRef)
    );
    const incomingTable = tableId ? String(tableId).trim() : '';
    const pendingTable = pendingUnres.tableId ? String(pendingUnres.tableId).trim() : '';
    const isSameTable = Boolean(incomingTable) && Boolean(pendingTable) && (incomingTable === pendingTable);

    if (!isSameRef && !isSameTable) {
      ACTIVE_PAYMENT_MUTEX.delete(mutexKey);
      const blockMsg = 'Previous NETS transaction requires reconciliation. New payment is temporarily blocked.';
      console.warn(`[${new Date().toISOString()}] [PAYMENT_BLOCKED_UNRESOLVED] TableID=${tableId || 'NONE'}, ECRRef=${ecrRef} blocked by PendingECN=${pendingEcn}.`);
      if (io) {
        io.emit('terminal_payment_sync', {
          tableId,
          status: 'UNRESOLVED_TRANSACTION',
          message: blockMsg,
          paymentMethod: paymentMethodName,
          amount: parseFloat(amount),
          ecrRef,
          pendingUnresolvedEcn: pendingEcn,
          unresolved: pendingUnres,
        });
      }
      return res.status(409).json({
        success: false,
        approved: false,
        status: 'conflict',
        isConflict: true,
        uiStatus: 'UNRESOLVED_TRANSACTION',
        error: blockMsg,
        errorCode: 'EUNRESOLVED_TRANSACTION',
        originalEcn: pendingEcn,
        unresolved: pendingUnres,
      });
    }
  }

  const rawPaymentMode = req.body?.paymentMode || (isCreditCard ? 'NETS CREDIT CARD' : isQr ? 'NETS QR' : isFlashPay ? 'NETS FLASHPAY' : 'NETS CARD');
  const isEcr3Request = netsPaymentRouter.isEcr3Mode(rawPaymentMode);

  if (!isEcr3Request && commState !== 'READY') {
    ACTIVE_PAYMENT_MUTEX.delete(mutexKey);
    const uiStatus = netsService.getUiStatus ? netsService.getUiStatus() : 'DISCONNECTED';
    const commMsg = `Terminal communication is ${uiStatus} (${commState}). Verification with FC55 RC=00 required before payment.`;
    if (io) {
      io.emit('terminal_payment_sync', {
        tableId,
        status: uiStatus,
        message: commMsg,
        paymentMethod: paymentMethodName,
        amount: parseFloat(amount),
        ecrRef,
      });
    }
    return res.status(503).json({
      success: false,
      approved: false,
      status: 'failed',
      uiStatus,
      commState,
      error: commMsg,
      errorCode: 'ECOMMUNICATIONNOTREADY',
    });
  }

  // Broadcast initial non-card-prompt status; WAITING_CARD is emitted ONLY once FC30/I0 is actually dispatched
  const initialMessage = retrySameEcn
    ? `Recovering transaction (ECN=${retrySameEcn}) from NETS terminal...`
    : hasUnresolved
      ? `Previous NETS transaction (ECN=${pendingEcn}) requires reconciliation. Verifying terminal status...`
      : 'Verifying NETS terminal readiness before payment...';

  const initialStatus = (retrySameEcn || hasUnresolved) ? 'RECONCILING' : 'PROCESSING';

  if (io) {
    io.emit('terminal_payment_sync', {
      tableId,
      status: initialStatus,
      message: initialMessage,
      paymentMethod: paymentMethodName,
      amount: parseFloat(amount),
      ecrRef,
      retrySameEcn,
      pendingUnresolvedEcn: pendingEcn,
    });
  }

  try {
    const onProgress = (prog) => {
      if (io) {
        const isReconciling = prog.status === 'recovery_wait' || prog.status === 'recovering' || prog.status === 'auto_reconciling' || prog.status === 'tcp_reachable';
        const isWaitingCard = prog.status === 'waiting_card';
        io.emit('terminal_payment_sync', {
          tableId,
          status: isReconciling ? 'RECONCILING' : isWaitingCard ? 'WAITING_CARD' : 'PROCESSING',
          message: prog.message,
          paymentMethod: paymentMethodName,
          amount: parseFloat(amount),
          ecrRef,
          retrySameEcn,
        });
      }
    };

    const purchaseOpts = {
      amount: parseFloat(amount),
      ecrRef,
      tableId,
      retrySameEcn,
      onProgress,
      isCashierInitiated: Boolean(isCashierInitiated),
      cashierActionToken,
      requestId,
      triggerSource,
    };

    const result = await netsPaymentRouter.executePayment({ mode: rawPaymentMode, purchaseOpts });

    logComm('RX', `${title} Result`, result);

    if (result.isApproved) {
      if (io) {
        io.emit('terminal_payment_sync', {
          tableId,
          status: 'APPROVED',
          message: `${paymentMethodName} Payment Approved by NETS!`,
          paymentMethod: paymentMethodName,
          amount: parseFloat(amount),
          approvalCode: result.approvalCode,
          stan: result.stan,
          rrn: result.rrn,
          ecrRef: result.ecrRef,
          receiptData: result.receiptData,
        });
      }
      return res.json({
        success: true,
        approved: true,
        status: 'approved',
        paymentMethod: paymentMethodName,
        ...result,
        rawHex: sanitizeRawHex(result.rawHex),
      });
    } else {
      const isCancelled = result.responseCode === 'XX';
      const isTimeout = result.responseCode === 'TO';
      const syncStatus = isCancelled ? 'CANCELLED' : isTimeout ? 'TIMEOUT' : 'FAILED';
      const statusType = isCancelled ? 'cancelled' : isTimeout ? 'timeout' : 'declined';
      const userMessage = isCancelled
        ? 'Transaction Cancelled'
        : isTimeout
          ? 'Transaction Timed Out'
          : (result.approvalReason || result.responseDescription || `${paymentMethodName} declined by terminal.`);

      if (io) {
        io.emit('terminal_payment_sync', {
          tableId,
          status: syncStatus,
          message: userMessage,
          paymentMethod: paymentMethodName,
          amount: parseFloat(amount),
          responseCode: result.responseCode,
          hostResponseCode: result.hostResponseCode,
        });
      }
      return res.status(400).json({
        success: false,
        approved: false,
        status: statusType,
        isCancelled,
        isTimeout,
        paymentMethod: paymentMethodName,
        error: userMessage,
        ...result,
        rawHex: sanitizeRawHex(result.rawHex),
      });
    }
  } catch (err) {
    logComm('ERR', `${title} Failure`, { error: err.message, code: err.code });
    const isConflict = Boolean(err.code === 'EUNRESOLVED_TRANSACTION');
    const isRecoveryActiveErr = Boolean(err.code === 'ECOMMRECOVERYACTIVE');
    const isNotReadyErr = Boolean(err.code === 'ECOMMUNICATIONNOTREADY');
    const isBusy = Boolean(err.code === 'ETERMINALBUSY' || err.isNak);
    const isTimeout = Boolean(err.isTimeout || err.code === 'ETIMEDOUT');
    const isUnknownStatus = Boolean(err.code === 'ERECONCILIATIONREQUIRED' || err.isUncertain);
    const uiStatus = isConflict
      ? 'UNRESOLVED_TRANSACTION'
      : isRecoveryActiveErr
        ? 'RECONCILING'
        : isNotReadyErr
          ? (netsService.getUiStatus ? netsService.getUiStatus() : 'ECR_NOT_READY')
          : isUnknownStatus
            ? 'UNRESOLVED_TRANSACTION'
            : 'FAILED';
    const syncStatus = isBusy
      ? 'TERMINAL_BUSY'
      : isConflict
        ? 'UNRESOLVED_TRANSACTION'
        : isRecoveryActiveErr
          ? 'RECONCILING'
          : isNotReadyErr
            ? uiStatus
            : isUnknownStatus
              ? 'UNKNOWN'
              : isTimeout
                ? 'TIMEOUT'
                : 'FAILED';
    const statusType = isBusy ? 'busy' : isConflict ? 'conflict' : isRecoveryActiveErr ? 'reconciling' : isUnknownStatus ? 'unknown' : isTimeout ? 'timeout' : 'failed';
    const userMessage = isBusy
      ? err.message || 'Terminal is currently busy. Please wait a moment and try again.'
      : isConflict
        ? 'Previous NETS transaction requires reconciliation. New payment is temporarily blocked.'
        : isRecoveryActiveErr
          ? 'Terminal communication recovery is currently active. Please wait...'
          : isNotReadyErr
            ? (err.message || 'Terminal communication is not ready.')
            : isUnknownStatus
              ? 'Transaction Status Unknown - Requires Reconciliation'
              : isTimeout
                ? 'Transaction Timed Out'
                : err.message;

    if (io) {
      io.emit('terminal_payment_sync', {
        tableId,
        status: syncStatus,
        uiStatus,
        message: userMessage,
        paymentMethod: paymentMethodName,
        amount: parseFloat(amount),
        unresolved: err.unresolved || null,
        recoveryAttempts: err.recoveryAttempts || null,
      });
    }

    const httpStatus = isBusy ? 429 : (isConflict || isUnknownStatus || isRecoveryActiveErr) ? 409 : isNotReadyErr ? 503 : 500;
    return res.status(httpStatus).json({
      success: false,
      approved: false,
      status: statusType,
      uiStatus,
      isBusy,
      isConflict,
      isTimeout,
      isUnknownStatus,
      paymentMethod: paymentMethodName,
      error: userMessage,
      errorCode: err.code || 'EUNKNOWN',
      originalEcn: err.originalEcn || null,
      recoveryAttempts: err.recoveryAttempts || null,
      unresolved: err.unresolved || null,
    });
  } finally {
    ACTIVE_PAYMENT_MUTEX.delete(mutexKey);
  }
}

/**
 * POST /api/nets/card-payment
 * Dedicated endpoint for NETS Card Payment (FC 30 T2=01)
 * Supports NETS Debit, Contactless NETS, and chip/pin (excluding FlashPay).
 */
router.post('/card-payment', async (req, res) => {
  return handlePaymentExecution(req, res, {
    isQr: false,
    isFlashPay: false,
    title: 'NETS Card Purchase (FC 30 T2=01)',
    paymentMethodName: 'NETS CARD'
  });
});

/**
 * POST /api/nets/flashpay-payment
 * Dedicated endpoint for NETS FlashPay Payment (FC 30 T2=01)
 * Dedicated flow for contactless NETS FlashPay / CEPAS cards.
 */
router.post('/flashpay-payment', async (req, res) => {
  return handlePaymentExecution(req, res, {
    isQr: false,
    isFlashPay: true,
    title: 'NETS FlashPay Purchase (FC 30 T2=01)',
    paymentMethodName: 'NETS FLASHPAY'
  });
});

/**
 * POST /api/nets/qr-payment
 * Dedicated endpoint for NETS Terminal QR Payment (FC 30 T2=04)
 * Displays dynamic NETS QR code on the terminal screen.
 */
router.post('/qr-payment', async (req, res) => {
  return handlePaymentExecution(req, res, {
    isQr: true,
    title: 'NETS QR Purchase (FC 30 T2=04)',
    paymentMethodName: 'NETS QR'
  });
});

/**
 * POST /api/nets/credit-card-payment
 * Dedicated endpoint for NETS Credit Card Sale (Function Code I0)
 * Section 4.8.1 - Supports Visa, Mastercard, AMEX with automatic BIN processing.
 */
router.post('/credit-card-payment', async (req, res) => {
  return handlePaymentExecution(req, res, {
    isQr: false,
    isCreditCard: true,
    title: 'NETS Credit Card Sale (FC I0)',
    paymentMethodName: 'NETS CREDIT CARD'
  });
});

/**
 * POST /api/nets/payment
 * Compatibility router: Dispatches cleanly based on `isQr` flag
 */
router.post('/payment', async (req, res) => {
  const isQr = Boolean(req.body && req.body.isQr);
  return handlePaymentExecution(req, res, {
    isQr,
    title: isQr ? 'NETS QR Purchase (FC 30 T2=04)' : 'NETS Card Purchase (FC 30 T2=01)',
    paymentMethodName: isQr ? 'NETS QR' : 'NETS'
  });
});

/**
 * POST /api/nets/qr-request
 * FC Q1: Request QR Payload for POS Display
 */
router.post('/qr-request', async (req, res) => {
  const { amount, ecrRef } = req.body;

  try {
    logComm('TX', 'FC Q1 - QR Payload Request', { amount, ecrRef });
    const result = await netsService.requestQrPayload({ amount: parseFloat(amount), ecrRef });
    logComm('RX', 'FC Q1 - QR Payload Response', result);

    res.json({
      success: result.success,
      qrPayload: result.qrPayload,
      description: result.description,
      rawHex: sanitizeRawHex(result.rawHex),
    });
  } catch (err) {
    logComm('ERR', 'FC Q1 - Error', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nets/pos-qr-payment
 * FC Q2: Complete Dynamic QR Payment displayed on POS screen
 */
router.post('/pos-qr-payment', async (req, res) => {
  const { amount, qrPayload, ecrRef } = req.body;
  try {
    logComm('TX', 'FC Q2 - QR Payment Confirmation', { amount, ecrRef });
    const result = await netsService.qrPayment({ amount: parseFloat(amount), qrPayload, ecrRef });
    logComm('RX', 'FC Q2 - QR Payment Response', result);

    res.json({
      success: result.isApproved,
      ...result,
      rawHex: sanitizeRawHex(result.rawHex),
    });
  } catch (err) {
    logComm('ERR', 'FC Q2 - Error', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nets/reconcile-approved-transaction
 * Safe Reconciliation for Approved Transactions that got stuck in processing/failed state.
 * Validates against terminal via FC 56 without recharging the card or re-issuing FC 30.
 * Body: { ecrRef, amount, orderId, tableId, approvalCode }
 */
router.post('/reconcile-approved-transaction', async (req, res) => {
  const { ecrRef, amount, orderId, tableId, approvalCode: clientApprovalCode } = req.body;
  const io = req.app.get('socketio');

  if (!ecrRef || !amount) {
    return res.status(400).json({ success: false, error: 'ecrRef and amount are required for reconciliation.' });
  }

  const amountNum = parseFloat(amount);
  const amountStr = String(Math.round(amountNum * 100)).padStart(12, '0');

  try {
    logComm('TX', 'Reconciliation Query (FC 56)', { ecrRef, amount, orderId, tableId });
    const inquiry = await netsService.getLastApprovedTransaction();
    logComm('RX', 'Reconciliation Response (FC 56)', inquiry);

    const inqRef = (inquiry.fields['HS'] || inquiry.fields['HD'] || '').trim();
    const expectedRef = ecrRef.trim();
    const inqAmt = (inquiry.fields['40'] || '').trim();
    const inqApproval = (inquiry.approvalCode || inquiry.fields['01'] || '').trim();

    const isRefMatched = inqRef === expectedRef;
    const isAmtMatched = inqAmt === amountStr;
    const isApprovalMatched = !clientApprovalCode || (inqApproval === clientApprovalCode.trim());

    if (inquiry.success && isRefMatched && isAmtMatched && inquiry.parsed.isApproved && isApprovalMatched) {
      const reconciledResult = {
        success: true,
        reconciled: true,
        approved: true,
        isApproved: true,
        ecrRef: expectedRef,
        amount: amountNum,
        approvalCode: inqApproval,
        stan: inquiry.fields['65'] || '',
        rrn: inquiry.fields['D3'] || '',
        merchantId: inquiry.fields['D1'] || '',
        terminalId: inquiry.fields['16'] || '',
        cardLabel: inquiry.fields['L7'] || '',
        receiptData: inquiry.fields['RP'] || '',
        date: inquiry.fields['03'] || '',
        time: inquiry.fields['04'] || '',
        fields: inquiry.fields,
        rawHex: sanitizeRawHex(inquiry.rawHex),
      };

      if (io) {
        io.emit('terminal_payment_sync', {
          tableId,
          orderId,
          status: 'APPROVED',
          message: 'Payment Reconciled and Approved by NETS!',
          paymentMethod: 'NETS',
          amount: amountNum,
          approvalCode: reconciledResult.approvalCode,
          stan: reconciledResult.stan,
          rrn: reconciledResult.rrn,
          ecrRef: reconciledResult.ecrRef,
          receiptData: reconciledResult.receiptData,
        });
      }

      // If there was an unresolved lock for this transaction, clear only this matching record
      const unresList = netsService.loadUnresolvedTransactions();
      const unresIdx = unresList.findIndex(t => t.ecrRef === expectedRef || t.amountStr === amountStr);
      if (unresIdx >= 0) {
        unresList.splice(unresIdx, 1);
        netsService.saveUnresolvedTransactions(unresList);
      } else {
        netsService.saveUnresolvedTransaction(null);
      }

      return res.json(reconciledResult);
    } else {
      const reason = !inquiry.success
        ? `FC 56 terminal inquiry failed: ${inquiry.description}`
        : !isRefMatched
          ? `ECR reference mismatch (Terminal: '${inqRef}', POS: '${expectedRef}')`
          : !isAmtMatched
            ? `Amount mismatch (Terminal: '${inqAmt}', POS: '${amountStr}')`
            : 'Terminal last transaction was not approved';

      logComm('ERR', 'Reconciliation Mismatch', { reason, inqRef, expectedRef, inqAmt, amountStr });
      return res.status(409).json({
        success: false,
        reconciled: false,
        error: `Reconciliation failed: ${reason}. Please inspect terminal receipt. Do NOT recharge customer.`,
        inquirySummary: {
          terminalRef: inqRef,
          terminalAmount: inqAmt,
          terminalApproval: inqApproval,
          terminalStatus: inquiry.description
        }
      });
    }
  } catch (err) {
    logComm('ERR', 'Reconciliation Exception', { error: err.message });
    return res.status(500).json({
      success: false,
      reconciled: false,
      error: `Reconciliation exception: ${err.message}`
    });
  }
});

/**
 * GET /api/nets/unresolved-transaction
 * Returns currently active unresolved transaction requiring reconciliation
 */
router.get('/unresolved-transaction', (req, res) => {
  const unresolved = netsService.getUnresolvedTransaction();
  const allUnresolved = netsService.loadUnresolvedTransactions();
  res.json({
    hasUnresolved: Boolean(unresolved),
    unresolved,
    allUnresolved,
  });
});

/**
 * POST /api/nets/reconcile-unresolved
 * Explicit Dedicated Supervisor Workflow for Reconciling Unresolved Transactions
 * Allows a supervisor to explicitly trigger FC 56 terminal inquiry for a specific pending transaction,
 * without having a cashier click Pay on a new table/order!
 */
router.post('/reconcile-unresolved', async (req, res) => {
  const { targetEcn, supervisorId = 'SUPERVISOR' } = req.body || {};
  const io = req.app.get('socketio');
  const unresList = netsService.loadUnresolvedTransactions();

  if (!unresList || unresList.length === 0) {
    return res.status(200).json({
      success: true,
      hasUnresolved: false,
      message: 'No pending unresolved transactions found.',
    });
  }

  const target = targetEcn
    ? unresList.find(t => t.ecn === targetEcn || t.originalEcn === targetEcn)
    : unresList[0];

  if (!target) {
    return res.status(404).json({
      success: false,
      error: `Unresolved transaction with ECN ${targetEcn} not found.`,
    });
  }

  const ecn = target.originalEcn || target.ecn;
  const refNum = target.ecrRef;
  const amount = target.amount;
  console.log(`[${new Date().toISOString()}] [SUPERVISOR_RECONCILE_DISPATCH] Supervisor=${supervisorId}, TargetECN=${ecn}, Ref=${refNum}, Amount=${amount}`);

  if (io) {
    io.emit('terminal_payment_sync', {
      status: 'RECONCILING',
      message: `Supervisor reconciliation in progress for transaction ECN ${ecn}...`,
      pendingUnresolvedEcn: ecn,
    });
  }

  try {
    const recResult = await netsService.reconcileTransactionAutomatically({
      unresolvedRecord: target,
      context: {
        triggerSource: 'SUPERVISOR_MANUAL_RECONCILE',
        supervisorId,
        requestId: 'SUP_' + Date.now(),
      },
    });

    if (recResult && recResult.isApproved) {
      if (io) {
        io.emit('terminal_payment_sync', {
          status: 'APPROVED',
          message: `Transaction ECN ${ecn} successfully reconciled as APPROVED!`,
          approvalCode: recResult.result?.approvalCode,
          ecrRef: refNum,
        });
      }
      return res.json({
        success: true,
        reconciled: true,
        isApproved: true,
        message: `Transaction ECN ${ecn} successfully reconciled and APPROVED.`,
        result: recResult.result,
      });
    } else {
      return res.json({
        success: true,
        reconciled: true,
        isApproved: false,
        message: `Transaction ECN ${ecn} reconciled as DECLINED / CANCELLED. Unresolved lock cleared.`,
        result: recResult?.result,
      });
    }
  } catch (err) {
    console.error(`[${new Date().toISOString()}] [SUPERVISOR_RECONCILE_ERROR] ECN=${ecn}: ${err.message}`);
    return res.status(409).json({
      success: false,
      reconciled: false,
      error: err.message,
      errorCode: err.code || 'ERECONCILIATIONREQUIRED',
      unresolved: target,
    });
  }
});

/**
 * GET /api/nets/audit-history
 * Returns permanent audit history of NETS transactions (including cancelled and reconciled)
 */
router.get('/audit-history', (req, res) => {
  const history = netsService.getAuditHistory();
  res.json({
    success: true,
    history,
  });
});

/**
 * POST /api/nets/clear-unresolved-transaction
 * Verified administrative clearing requiring supervisor evidence
 */
router.post('/clear-unresolved-transaction', (req, res) => {
  const { approvalCode, reconciliationReason, supervisorApproval, targetEcn } = req.body || {};
  try {
    const result = netsService.clearUnresolvedTransactionWithEvidence({
      approvalCode,
      reconciliationReason,
      supervisorApproval,
      targetEcn,
    });
    logComm('ADMIN', 'Clear Unresolved Transaction With Evidence', result);
    res.json(result);
  } catch (err) {
    logComm('ERR', 'Failed Clear Unresolved Transaction', { error: err.message });
    res.status(400).json({
      success: false,
      error: err.message,
    });
  }
});

module.exports = router;
