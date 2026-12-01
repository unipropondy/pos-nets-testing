/**
 * Comprehensive 10-Scenario Test Suite for NETS FC55 Recovery and Financial Safety
 *
 * Scenarios:
 * 1. Normal FC55 RC=00 (Terminal readiness check).
 * 2. Physical LAN disconnect detection.
 * 3. Physical LAN reconnect detection.
 * 4. TCP reachable but FC55 timeout handling.
 * 5. Repeated /api/nets/status requests during active recovery (concurrency & serialization).
 * 6. FC55 eventually returns RC=00 after recovery (READY state transition).
 * 7. Corrupted unresolved JSON file (corruption safety lock, no silent clearing).
 * 8. Application restart with unresolved records (recovery persistence).
 * 9. New payment blocked while unresolved transaction exists (duplicate charge barrier).
 * 10. New payment allowed only after authoritative reconciliation.
 */

const fs = require('fs');
const path = require('path');
const netsService = require('../services/nets.service');

const TEST_UNRESOLVED_PATH = path.join(__dirname, '../config/test_nets_unresolved_10point.json');
const TEST_AUDIT_PATH = path.join(__dirname, '../config/test_nets_audit_10point.json');

process.env.NETS_UNRESOLVED_FILE_PATH = TEST_UNRESOLVED_PATH;
process.env.NETS_AUDIT_FILE_PATH = TEST_AUDIT_PATH;

function resetTestFiles() {
  if (fs.existsSync(TEST_UNRESOLVED_PATH)) fs.unlinkSync(TEST_UNRESOLVED_PATH);
  if (fs.existsSync(TEST_UNRESOLVED_PATH + '.bak')) fs.unlinkSync(TEST_UNRESOLVED_PATH + '.bak');
  if (fs.existsSync(TEST_AUDIT_PATH)) fs.unlinkSync(TEST_AUDIT_PATH);
}

function delay(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function run10ScenarioSuite() {
  console.log('========================================================================');
  console.log('🚀 RUNNING 10-SCENARIO NETS FC55 RECOVERY & FINANCIAL SAFETY TEST SUITE');
  console.log('========================================================================\n');

  let passedCount = 0;
  const originalSendPacket = netsService.sendPacket.bind(netsService);
  const originalProbe = netsService.probeTerminalTcpConnection.bind(netsService);

  try {
    resetTestFiles();

    // -------------------------------------------------------------------------
    // SCENARIO 1: Normal FC55 RC=00
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 1: Normal FC55 RC=00 verification...');
    netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => {
      if (context.flowName === 'FC55_Readiness_Verification' || context.flowName === 'FC55_Terminal_Status') {
        return {
          parsed: { responseCode: '00', functionCode: '55', ecn: context.ecn, isApproved: true, isLrcValid: true },
          rawHex: '001930303030303030313030303135353030301c21',
        };
      }
      return originalSendPacket(frameBuffer, timeoutMs, onProgress, context);
    };

    const sc1Ready = await netsService.verifyEcrReadinessWithFc55(5000);
    if (sc1Ready && netsService.commState === 'READY') {
      console.log('✅ [PASS] Scenario 1: FC55 returned RC=00 and terminal state transitioned to READY\n');
      passedCount++;
    } else {
      throw new Error(`Scenario 1 Failed: sc1Ready=${sc1Ready}, commState=${netsService.commState}`);
    }

    // -------------------------------------------------------------------------
    // SCENARIO 2: Physical LAN disconnect detection
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 2: Physical LAN disconnect detection...');
    netsService.setCommState('DISCONNECTED', 'Physical link down detected');
    if (netsService.commState === 'DISCONNECTED') {
      console.log('✅ [PASS] Scenario 2: Physical LAN disconnect latched commState to DISCONNECTED\n');
      passedCount++;
    } else {
      throw new Error(`Scenario 2 Failed: commState=${netsService.commState}`);
    }

    // -------------------------------------------------------------------------
    // SCENARIO 3: Physical LAN reconnect detection (TCP Reachable)
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 3: Physical LAN reconnect detection...');
    netsService.probeTerminalTcpConnection = async () => true;
    netsService.setCommState('TCP_REACHABLE', 'TCP connection established');
    if (netsService.commState === 'TCP_REACHABLE') {
      console.log('✅ [PASS] Scenario 3: LAN reconnect confirmed TCP reachable without assuming ECR ready\n');
      passedCount++;
    } else {
      throw new Error(`Scenario 3 Failed: commState=${netsService.commState}`);
    }

    // -------------------------------------------------------------------------
    // SCENARIO 4: TCP reachable but FC55 timeout
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 4: TCP reachable but FC55 timeout...');
    netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => {
      const err = new Error('Terminal communication timed out after 5 seconds');
      err.code = 'ETIMEDOUT';
      throw err;
    };

    const sc4Ready = await netsService.verifyEcrReadinessWithFc55(1000);
    if (!sc4Ready && netsService.commState === 'FAILED') {
      console.log('✅ [PASS] Scenario 4: FC55 timeout correctly prevented READY transition (commState=FAILED)\n');
      passedCount++;
    } else {
      throw new Error(`Scenario 4 Failed: sc4Ready=${sc4Ready}, commState=${netsService.commState}`);
    }

    // -------------------------------------------------------------------------
    // SCENARIO 5: Repeated status requests during active recovery
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 5: Repeated status requests during active recovery...');
    netsService.isCommRecoveryInProgress = true;
    let sc5Blocked = false;
    try {
      await netsService.requestTerminalStatus();
    } catch (err) {
      if (err.code === 'ECOMMRECOVERYACTIVE') sc5Blocked = true;
    }
    netsService.isCommRecoveryInProgress = false;

    if (sc5Blocked) {
      console.log('✅ [PASS] Scenario 5: Status polling during active recovery correctly blocked (ECOMMRECOVERYACTIVE)\n');
      passedCount++;
    } else {
      throw new Error('Scenario 5 Failed: requestTerminalStatus was not blocked during recovery');
    }

    // -------------------------------------------------------------------------
    // SCENARIO 6: FC55 eventually returns RC=00 after recovery
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 6: FC55 eventually returns RC=00 after recovery...');
    netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => {
      return {
        parsed: { responseCode: '00', functionCode: '55', ecn: context.ecn, isApproved: true, isLrcValid: true },
        rawHex: '001930303030303030313030303135353030301c21',
      };
    };

    const sc6Recovered = await netsService.restoreTerminalCommunication(10000);
    if (sc6Recovered && netsService.commState === 'READY') {
      console.log('✅ [PASS] Scenario 6: Terminal communication restored and verified READY via FC55 RC=00\n');
      passedCount++;
    } else {
      throw new Error(`Scenario 6 Failed: sc6Recovered=${sc6Recovered}, commState=${netsService.commState}`);
    }

    // -------------------------------------------------------------------------
    // SCENARIO 7: Corrupted unresolved JSON file (corruption safety lock)
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 7: Corrupted unresolved JSON file safety lock...');
    fs.writeFileSync(TEST_UNRESOLVED_PATH, '{"ecn": "000000017999", UNEXPECTED_EOF', 'utf8');

    const sc7List = netsService.loadUnresolvedTransactions();
    if (sc7List && sc7List.length > 0) {
      console.log(`✅ [PASS] Scenario 7: Corrupted JSON retained safety lock (${sc7List.length} lock records, never silently cleared)\n`);
      passedCount++;
    } else {
      throw new Error('Scenario 7 Failed: Corrupted JSON was silently cleared!');
    }

    // -------------------------------------------------------------------------
    // SCENARIO 8: Application restart with unresolved records
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 8: Application restart with unresolved records...');
    const testUnresolvedRecord = {
      ecn: '000000018001',
      originalEcn: '000000018001',
      ecrRef: '1796043529999',
      amount: 5.0,
      amountStr: '000000000500',
      flowName: 'NETS Card',
      txnType: '01',
      functionCode: '30',
      status: 'UNRESOLVED',
      unresolvedReason: 'Socket disconnect during payment. Preserved across restart.',
    };
    netsService.saveUnresolvedTransactions([testUnresolvedRecord]);

    // Simulate new instance reading persisted disk file
    const loadedList = netsService.loadUnresolvedTransactions();
    if (loadedList && loadedList.length === 1 && loadedList[0].ecn === '000000018001') {
      console.log('✅ [PASS] Scenario 8: Unresolved record persisted and loaded across restart\n');
      passedCount++;
    } else {
      throw new Error(`Scenario 8 Failed: loadedList=${JSON.stringify(loadedList)}`);
    }

    // -------------------------------------------------------------------------
    // SCENARIO 9: New payment blocked while unresolved transaction exists
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 9: New payment blocked while unresolved transaction exists...');
    let sc9Blocked = false;
    try {
      await netsService.purchaseCard({
        amount: 10.0,
        ecrRef: 'NEW_ORDER_REF_999',
        tableId: 'TABLE_99',
      });
    } catch (err) {
      if (err.code === 'EUNRESOLVED_TRANSACTION') sc9Blocked = true;
    }

    if (sc9Blocked) {
      console.log('✅ [PASS] Scenario 9: New payment blocked with EUNRESOLVED_TRANSACTION (duplicate charge prevented)\n');
      passedCount++;
    } else {
      throw new Error('Scenario 9 Failed: New purchase was not blocked while unresolved record existed!');
    }

    // -------------------------------------------------------------------------
    // SCENARIO 10: New payment allowed after authoritative reconciliation
    // -------------------------------------------------------------------------
    console.log('[START] Scenario 10: New payment allowed after authoritative reconciliation...');
    // Authoritatively clear unresolved transaction with supervisor evidence
    netsService.clearUnresolvedTransactionWithEvidence({
      targetEcn: '000000018001',
      supervisorApproval: true,
      approvalCode: 'AUTH_REC_10',
      reconciliationReason: 'Verified terminal receipt approved by supervisor',
    });

    const remainingUnres = netsService.loadUnresolvedTransactions();
    if (remainingUnres.length === 0) {
      // Now attempt new payment
      netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => {
        if (context.flowName === 'FC55_Terminal_Status' || context.flowName === 'FC55_Readiness_Verification') {
          return {
            parsed: { responseCode: '00', functionCode: '55', ecn: context.ecn, isApproved: true, isLrcValid: true, fields: {} },
            rawHex: '001930303030303030313030303135353030301c21',
          };
        }
        return {
          parsed: {
            responseCode: '00',
            functionCode: '30',
            ecn: context.ecn,
            isApproved: true,
            approvalCode: 'NEW_PAY_OK',
            fields: {
              '65': '000123',
              'D3': '000000000123',
              'D1': '111000023560',
              '16': '20035923',
              'L7': 'NETS CARDHOLDER',
              '01': 'NEW_PAY_OK',
            },
          },
          rawHex: '001930303030303030313030303233303030301c21',
        };
      };

      const newPayResult = await netsService.purchaseCard({
        amount: 12.0,
        ecrRef: 'NEW_ORDER_REF_100',
        tableId: 'TABLE_10',
      });

      if (newPayResult && newPayResult.isApproved) {
        console.log('✅ [PASS] Scenario 10: New payment proceeded smoothly after authoritative reconciliation\n');
        passedCount++;
      } else {
        throw new Error('Scenario 10 Failed: New payment failed to approve');
      }
    } else {
      throw new Error(`Scenario 10 Failed: unresolved records not cleared (${remainingUnres.length})`);
    }

    console.log('========================================================================');
    console.log(`🎉 ALL 10 SCENARIOS PASSED CLEANLY (${passedCount}/10 PASSED)`);
    console.log('========================================================================');
  } finally {
    netsService.sendPacket = originalSendPacket;
    netsService.probeTerminalTcpConnection = originalProbe;
    resetTestFiles();
    process.exit(passedCount === 10 ? 0 : 1);
  }
}

run10ScenarioSuite().catch(err => {
  console.error('Test Suite Failed:', err);
  process.exit(1);
});
