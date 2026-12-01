const net = require('net');
const fs = require('fs');
const path = require('path');

// Disable background auto-recovery timers during dedicated physical acceptance testing
process.env.NODE_ENV = 'physical_test';

const { NetsService } = require('../services/nets.service');

const OUTPUT_FILE = path.join(__dirname, 'physical_acceptance_results.json');

async function testTcp(ip, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let resolved = false;
    const finish = (ok) => {
      if (resolved) return;
      resolved = true;
      s.removeAllListeners();
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs);
    s.on('timeout', () => finish(false));
    s.on('error', () => finish(false));
    s.connect(port, ip, () => finish(true));
  });
}

function delay(ms) {
  return new Promise(res => setTimeout(res, ms));
}

async function runCycle(cycleNumber) {
  console.log(`\n============================================================`);
  console.log(`[CYCLE ${cycleNumber}] PHYSICAL ACCEPTANCE TEST`);
  console.log(`============================================================`);

  const nets = new NetsService();
  const terminalIp = nets.config.terminalIp || '192.168.0.170';
  const terminalPort = nets.config.terminalPort || 3000;

  // 1. Initial State: verify terminal is connected before asking to disconnect
  const isInitiallyUp = await testTcp(terminalIp, terminalPort, 2000);
  if (!isInitiallyUp) {
    console.error(`[CYCLE ${cycleNumber}] Pre-check: Terminal is NOT currently reachable! Please ensure LAN is connected first.`);
    return { cycle: cycleNumber, status: 'FAILED_PRECHECK', error: 'Terminal was not connected before test start' };
  }
  console.log(`[CYCLE ${cycleNumber}] Pre-check OK: Terminal ${terminalIp}:${terminalPort} is reachable.`);

  // 2. Instruct user to physically disconnect the cable
  console.log(`\n>>> ACTION REQUIRED: PLEASE UNPLUG / DISCONNECT THE TERMINAL LAN CABLE NOW <<<`);
  console.log(`Waiting up to 180 seconds for physical link drop to be detected...`);

  let disconnectDetectedAt = null;
  const maxWaitDisconnectSec = 180;
  const dcStart = Date.now();

  while (Date.now() - dcStart < maxWaitDisconnectSec * 1000) {
    const isUp = await testTcp(terminalIp, terminalPort, 1000);
    if (!isUp) {
      disconnectDetectedAt = new Date().toISOString();
      console.log(`\n[CYCLE ${cycleNumber}] [DISCONNECT_DETECTED] Cable disconnect confirmed at ${disconnectDetectedAt}!`);
      break;
    }
    process.stdout.write('.');
    await delay(1000);
  }

  if (!disconnectDetectedAt) {
    console.error(`\n[CYCLE ${cycleNumber}] Timed out waiting for cable disconnect!`);
    return { cycle: cycleNumber, status: 'FAILED_DISCONNECT_TIMEOUT' };
  }

  // 3. Keep cable disconnected for at least 3 seconds
  console.log(`[CYCLE ${cycleNumber}] Disconnected state active.`);

  // 4. Instruct user to reconnect the cable
  console.log(`\n>>> ACTION REQUIRED: PLEASE RECONNECT THE LAN CABLE NOW <<<`);
  console.log(`(Do NOT restart or power-cycle the terminal!)\nWaiting up to 180 seconds for link reconnection...`);

  let reconnectDetectedAt = null;
  const maxWaitReconnectSec = 180;
  const rcStart = Date.now();

  while (Date.now() - rcStart < maxWaitReconnectSec * 1000) {
    const isUp = await testTcp(terminalIp, terminalPort, 1000);
    if (isUp) {
      reconnectDetectedAt = new Date().toISOString();
      console.log(`\n[CYCLE ${cycleNumber}] [RECONNECT_DETECTED] TCP Link restored at ${reconnectDetectedAt}!`);
      break;
    }
    process.stdout.write('.');
    await delay(1000);
  }

  if (!reconnectDetectedAt) {
    console.error(`\n[CYCLE ${cycleNumber}] Timed out waiting for cable reconnection!`);
    return { cycle: cycleNumber, status: 'FAILED_RECONNECT_TIMEOUT' };
  }

  // Allow physical Ethernet PHY & terminal ECR daemon to settle after cable insertion
  console.log(`[CYCLE ${cycleNumber}] Ethernet link established. Waiting 2000ms for terminal ECR daemon readiness...`);
  await delay(2000);

  // 5. Trigger the automatic restoration engine (60s budget for terminal ECR daemon recovery)
  console.log(`\n[CYCLE ${cycleNumber}] Starting restoreTerminalCommunication(60000)...`);
  const recoveryStart = Date.now();
  const recovered = await nets.restoreTerminalCommunication(60000, (p) => {
    console.log(`[CYCLE ${cycleNumber}] Progress: ${p.status} - ${p.message}`);
  });

  const recoveryDuration = Date.now() - recoveryStart;
  console.log(`[CYCLE ${cycleNumber}] Recovery finished in ${recoveryDuration}ms: Result = ${recovered}`);

  // 6. Post-recovery verification: Only run operational FC55 if recovery succeeded and commState is READY
  let postTestRes = { ecn: null, responseCode: null, success: false, rawHex: null, skipped: true, reason: 'Recovery did not reach READY' };
  if (recovered && nets.commState === 'READY') {
    console.log(`[CYCLE ${cycleNumber}] Verifying immediate POS-to-terminal operational command...`);
    try {
      const statusRes = await nets.requestTerminalStatus({
        source: 'ACCEPTANCE_POST_TEST_POLL',
        requestId: `REQ_CYCLE_${cycleNumber}_${Date.now()}`
      });
      postTestRes = {
        ecn: statusRes.ecn,
        responseCode: statusRes.responseCode,
        success: statusRes.success,
        rawHex: statusRes.rawHex,
        skipped: false,
      };
      console.log(`[CYCLE ${cycleNumber}] Operational FC55 Test: RC=${statusRes.responseCode}, Desc='${statusRes.description}', ECN=${statusRes.ecn}`);
    } catch (statusErr) {
      postTestRes = { ecn: null, responseCode: null, success: false, rawHex: null, skipped: false, error: statusErr.message, code: statusErr.code };
      console.error(`[CYCLE ${cycleNumber}] Operational FC55 Test failed: ${statusErr.message} (${statusErr.code || 'UNKNOWN'})`);
    }
  } else {
    console.warn(`[CYCLE ${cycleNumber}] Skipping operational FC55 test because commState=${nets.commState} (recovered=${recovered}).`);
  }

  // 7. Capture unresolved transaction & readiness diagnostics
  const unresList = nets.loadUnresolvedTransactions();
  const auditHistory = nets.getAuditHistory ? nets.getAuditHistory() : [];
  console.log(`[CYCLE ${cycleNumber}] Readiness Diagnostics: commState=${nets.commState}, unresolvedCount=${unresList.length}`);

  const cycleSuccess = Boolean(recovered && postTestRes.success && postTestRes.responseCode === '00');

  const resultRecord = {
    cycle: cycleNumber,
    disconnectDetectedAt,
    reconnectDetectedAt,
    recoveryDurationMs: recoveryDuration,
    recovered,
    commState: nets.commState,
    postTest: postTestRes,
    unresolvedCount: unresList.length,
    unresolvedTransactions: unresList.map(t => ({
      ecn: t.originalEcn || t.ecn,
      ecrRef: t.ecrRef,
      amount: t.amount,
      status: t.status,
      requestDispatched: Boolean(t.requestDispatched),
    })),
    recentAuditCount: auditHistory.length,
    status: cycleSuccess ? 'PASSED' : 'FAILED',
    timestamp: new Date().toISOString(),
  };

  return resultRecord;
}

// Single cycle execution interface
const targetCycle = parseInt(process.argv[2] || '1', 10);
runCycle(targetCycle).then((res) => {
  console.log(`\nCycle ${targetCycle} Output:`, JSON.stringify(res, null, 2));
  let allResults = [];
  try {
    if (fs.existsSync(OUTPUT_FILE)) {
      allResults = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8'));
      if (!Array.isArray(allResults)) allResults = [];
    }
  } catch (_) { allResults = []; }

  allResults = allResults.filter(r => r.cycle !== targetCycle);
  allResults.push(res);
  allResults.sort((a, b) => a.cycle - b.cycle);
  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(allResults, null, 2), 'utf8');

  process.exit(res.status === 'PASSED' ? 0 : 1);
}).catch(err => {
  console.error('Fatal execution error:', err);
  process.exit(1);
});
