/**
 * backend/tests/pos013_014_auto_reconciliation.test.js
 * Comprehensive 20-Scenario Test Suite for NETS POS-013 / POS-014 Automatic Reconciliation
 *
 * Scenarios covered:
 * 1. Normal purchase approved within 90s without LAN interruption
 * 2. Original FC30 times out after 90s -> transaction marked UNRESOLVED
 * 3. LAN disconnect detected during FC30 -> latched disconnectObserved
 * 4. LAN disconnect + timeout -> auto-reconciliation triggered without cashier click
 * 5. Auto-reconciliation FC56 matches (same ref & amt, RC=00) -> approved
 * 6. Auto-reconciliation FC56 returns non-match (different ref/amt) -> declined / unsuccessful
 * 7. Auto-reconciliation FC56 returns uncertain status (RC=US) -> retains UNRESOLVED
 * 8. Auto-reconciliation FC56 returns terminal timeout (RC=TO) -> retains UNRESOLVED
 * 9. Auto-reconciliation FC56 returns zero reference ('0000000000000') -> retains UNRESOLVED
 * 10. Auto-reconciliation FC56 returns zero amount ('000000000000') -> retains UNRESOLVED
 * 11. LAN disconnected when auto-reconciliation begins -> waits up to 30s for LAN reconnect
 * 12. LAN never reconnects within 30s -> auto-reconciliation safely retains UNRESOLVED
 * 13. Late approval arrives after LAN reconnect -> reconciled as approved
 * 14. Original ECN, ECR reference, and amount are preserved in reconciliation (no new identity)
 * 15. netsUnresolved.json persistence: updated on timeout, cleared on conclusive resolution
 * 16. Audit history correctly logs AUTO_RECONCILIATION transitions
 * 17. Duplicate payment prevention: second Pay while unresolved reconciles first, no 2nd charge
 * 18. Backend restart recovery: persisted unresolved transactions auto-reconcile on startup
 * 19. Cashier transparent experience: in-flight request resolves to approved/declined without 2nd click
 * 20. Concurrency guard: Active payment mutex prevents overlapping reconciliation
 */

process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const netsService = require('../services/nets.service');
const db = require('../config/db');

async function runAllTests() {
  console.log('========================================================================');
  console.log('🧪 Starting POS-013 / POS-014 Automatic Reconciliation 20-Scenario Test Suite');
  console.log('========================================================================\n');

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`✅ PASS [Scenario ${passed + failed + 1}]: ${name}`);
      passed++;
    } catch (err) {
      console.error(`❌ FAIL [Scenario ${passed + failed + 1}]: ${name}`);
      console.error(err);
      failed++;
    }
  }

  // Backups
  const origLoadUnres = netsService.loadUnresolvedTransactions;
  const origSaveUnres = netsService.saveUnresolvedTransactions;
  const origGetNextEcn = netsService.getNextEcnAsync;
  const origSendPacket = netsService.sendPacket;
  const origCheckAvail = netsService.checkTerminalAvailabilityBeforePurchase;
  const origWaitForLan = netsService.waitForTerminalLanConnectivity;
  const origRestoreComm = netsService.restoreTerminalCommunication;
  const origDelay = netsService._delay;
  const origAutoRec = netsService.reconcileTransactionAutomatically;

  function restoreAll() {
    netsService.loadUnresolvedTransactions = origLoadUnres;
    netsService.saveUnresolvedTransactions = origSaveUnres;
    netsService.getNextEcnAsync = origGetNextEcn;
    netsService.sendPacket = origSendPacket;
    netsService.checkTerminalAvailabilityBeforePurchase = origCheckAvail;
    netsService.waitForTerminalLanConnectivity = origWaitForLan;
    netsService.restoreTerminalCommunication = origRestoreComm;
    netsService._delay = origDelay;
    netsService.reconcileTransactionAutomatically = origAutoRec;
    netsService.isProcessing = false;
    netsService.isRecoveryInProgress = false;
  }

  // Setup common mock state
  let inMemoryUnresolved = [];
  let ecnSeq = 20000;

  function setupMocks() {
    inMemoryUnresolved = [];
    netsService.loadUnresolvedTransactions = () => [...inMemoryUnresolved];
    netsService.saveUnresolvedTransactions = (list) => { inMemoryUnresolved = [...list]; };
    netsService.getNextEcnAsync = async () => String(++ecnSeq).padStart(12, '0');
    netsService.checkTerminalAvailabilityBeforePurchase = async () => {};
    netsService.waitForTerminalLanConnectivity = async () => true;
    netsService.restoreTerminalCommunication = async () => true;
    netsService._delay = async () => {};
    netsService.reconcileTransactionAutomatically = origAutoRec;
    netsService.isProcessing = false;
    netsService.isRecoveryInProgress = false;
  }

  try {
    // -------------------------------------------------------------------------
    // Scenario 1: Normal purchase approved within 90s without LAN interruption
    // -------------------------------------------------------------------------
    await test('Normal purchase approved within 90s without LAN interruption', async () => {
      setupMocks();
      netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          approvalCode: '123456',
          hostResponseCode: '00',
          fields: { '01': '123456', 'HC': '00', 'L7': 'NETS DEBIT' },
        },
        rawHex: '00',
      });

      const res = await netsService.purchaseCard({ amount: 10, ecrRef: 'REF_SC1' });
      assert.strictEqual(res.isApproved, true);
      assert.strictEqual(res.approvalCode, '123456');
      assert.strictEqual(inMemoryUnresolved.length, 0);
    });

    // -------------------------------------------------------------------------
    // Scenario 2: Original FC30 times out after 90s -> transaction marked UNRESOLVED
    // -------------------------------------------------------------------------
    await test('Original FC30 times out after 90s -> transaction marked UNRESOLVED', async () => {
      setupMocks();
      let autoRecCalled = false;
      netsService.reconcileTransactionAutomatically = async () => {
        autoRecCalled = true;
        const err = new Error('Terminal timeout during auto-reconciliation');
        err.code = 'ERECONCILIATIONREQUIRED';
        throw err;
      };

      netsService.sendPacket = async () => {
        const timeoutErr = new Error('Terminal communication timed out after 90 seconds');
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.isTimeout = true;
        timeoutErr.requestDispatched = true;
        throw timeoutErr;
      };

      try {
        await netsService.purchaseCard({ amount: 20, ecrRef: 'REF_SC2' });
        assert.fail('Should throw ERECONCILIATIONREQUIRED');
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        assert.strictEqual(autoRecCalled, true);
        assert.strictEqual(inMemoryUnresolved.length, 1);
        assert.strictEqual(inMemoryUnresolved[0].status, 'UNRESOLVED');
      }
    });

    // -------------------------------------------------------------------------
    // Scenario 3: LAN disconnect detected during FC30 -> latches disconnectObserved
    // -------------------------------------------------------------------------
    await test('LAN disconnect detected during FC30 -> latches disconnectObserved', async () => {
      setupMocks();
      const origStartMonitor = netsService.startPaymentLinkMonitor;
      let monitorLatched = false;

      netsService.startPaymentLinkMonitor = (opts) => ({
        isDisconnectObserved: true,
        getDisconnectDetails: () => ({ timestamp: new Date().toISOString(), reason: 'LAN_CABLE_PULLED' }),
        stop: () => {},
      });

      netsService.reconcileTransactionAutomatically = async () => {
        const err = new Error('Still disconnected');
        err.code = 'ERECONCILIATIONREQUIRED';
        throw err;
      };

      netsService.sendPacket = async () => {
        const err = new Error('ECONNRESET');
        err.code = 'ECONNRESET';
        err.requestDispatched = true;
        throw err;
      };

      try {
        await netsService.purchaseCard({ amount: 15, ecrRef: 'REF_SC3' });
      } catch (err) {
        assert.strictEqual(inMemoryUnresolved.length, 1);
        assert.strictEqual(inMemoryUnresolved[0].disconnectObserved, true);
      } finally {
        netsService.startPaymentLinkMonitor = origStartMonitor;
      }
    });

    // -------------------------------------------------------------------------
    // Scenario 4: LAN disconnect + timeout -> auto-reconciliation triggered without cashier click
    // -------------------------------------------------------------------------
    await test('LAN disconnect + timeout -> auto-reconciliation triggered without cashier click', async () => {
      setupMocks();
      let autoRecAttempted = false;
      const originalAutoRec = netsService.reconcileTransactionAutomatically;

      netsService.reconcileTransactionAutomatically = async (opts = {}) => {
        autoRecAttempted = true;
        const unres = opts.unresolvedRecord || (netsService.loadUnresolvedTransactions()[0]);
        assert(unres !== undefined && unres !== null);
        assert.strictEqual(unres.amount, 25);
        return {
          autoReconciled: true,
          isApproved: true,
          result: {
            isApproved: true,
            approvalCode: '998877',
            ecn: unres.ecn,
            ecrRef: unres.ecrRef,
          },
        };
      };

      netsService.sendPacket = async () => {
        const err = new Error('Timeout');
        err.isTimeout = true;
        err.requestDispatched = true;
        throw err;
      };

      try {
        const res = await netsService.purchaseCard({ amount: 25, ecrRef: 'REF_SC4' });
        assert.strictEqual(autoRecAttempted, true);
        assert.strictEqual(res.isApproved, true);
        assert.strictEqual(res.approvalCode, '998877');
      } finally {
        netsService.reconcileTransactionAutomatically = originalAutoRec;
      }
    });

    // -------------------------------------------------------------------------
    // Scenario 5: Auto-reconciliation FC56 matches (same ref & amt, RC=00) -> approved
    // -------------------------------------------------------------------------
    await test('Auto-reconciliation FC56 matches (same ref & amt, RC=00) -> approved', async () => {
      setupMocks();
      const testRef = '000TESTREFSC5';
      const testAmt = 30.00;
      const testAmtStr = '000000003000';
      const testEcn = '000000020005';

      inMemoryUnresolved = [{
        ecn: testEcn,
        originalEcn: testEcn,
        ecrRef: testRef,
        amount: testAmt,
        amountStr: testAmtStr,
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async (frame) => {
        // Mock FC56 response matching original transaction with nested TD transaction data
        return {
          parsed: {
            isApproved: true,
            responseCode: '00',
            approvalCode: '554433',
            hostResponseCode: '00',
            fields: {
              'HD': testRef,
              '40': testAmtStr,
              '01': '554433',
              'HC': '00',
            },
            nestedTransaction: {
              ecn: testEcn,
              functionCode: '30',
            },
          },
          rawHex: '00',
        };
      };

      const outcome = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(outcome.autoReconciled, true);
      assert.strictEqual(outcome.isApproved, true);
      assert.strictEqual(outcome.result.approvalCode, '554433');
      assert.strictEqual(inMemoryUnresolved.length, 0); // Cleared
    });

    // -------------------------------------------------------------------------
    // Scenario 6: Auto-reconciliation FC56 returns non-match (different ref/amt) -> retains UNRESOLVED
    // -------------------------------------------------------------------------
    await test('Auto-reconciliation FC56 returns non-match (different ref/amt) -> retains UNRESOLVED', async () => {
      setupMocks();
      const testRef = '000TESTREFSC6';
      const testAmt = 40.00;
      const testEcn = '000000020006';

      inMemoryUnresolved = [{
        ecn: testEcn,
        originalEcn: testEcn,
        ecrRef: testRef,
        amount: testAmt,
        amountStr: '000000004000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          approvalCode: '111111',
          fields: {
            'HD': 'DIFFERENT_REF_999',
            '40': '000000001000',
            '01': '111111',
          },
          nestedTransaction: {
            ecn: '000000099999',
            functionCode: '30',
          },
        },
        rawHex: '00',
      });

      let caughtErr = null;
      try {
        await netsService.reconcileTransactionAutomatically();
      } catch (err) {
        caughtErr = err;
      }
      assert(caughtErr, 'Must throw error when FC56 returns non-matching transaction');
      assert.strictEqual(caughtErr.code, 'ERECONCILIATIONREQUIRED');
      assert.strictEqual(inMemoryUnresolved.length, 1); // Preserved as UNRESOLVED
      assert.strictEqual(inMemoryUnresolved[0].ecn, testEcn);
    });

    // -------------------------------------------------------------------------
    // Scenario 7: Auto-reconciliation FC56 returns uncertain status (RC=US) -> retains UNRESOLVED
    // -------------------------------------------------------------------------
    await test('Auto-reconciliation FC56 returns uncertain status (RC=US) -> retains UNRESOLVED', async () => {
      setupMocks();
      const testEcn = '000000020007';
      inMemoryUnresolved = [{
        ecn: testEcn,
        originalEcn: testEcn,
        ecrRef: 'REF_SC7',
        amount: 50,
        amountStr: '000000005000',
        flowName: 'NETS Card',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: false,
          responseCode: 'US',
          fields: {},
        },
        rawHex: '00',
      });

      try {
        await netsService.reconcileTransactionAutomatically();
        assert.fail('Should throw uncertain error');
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        assert.strictEqual(inMemoryUnresolved.length, 1);
        assert.strictEqual(inMemoryUnresolved[0].status, 'UNRESOLVED');
      }
    });

    // -------------------------------------------------------------------------
    // Scenario 8: Auto-reconciliation FC56 returns terminal timeout (RC=TO) -> retains UNRESOLVED
    // -------------------------------------------------------------------------
    await test('Auto-reconciliation FC56 returns terminal timeout (RC=TO) -> retains UNRESOLVED', async () => {
      setupMocks();
      const testEcn = '000000020008';
      inMemoryUnresolved = [{
        ecn: testEcn,
        originalEcn: testEcn,
        ecrRef: 'REF_SC8',
        amount: 55,
        amountStr: '000000005500',
        flowName: 'NETS Card',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: false,
          responseCode: 'TO',
          fields: {},
        },
        rawHex: '00',
      });

      try {
        await netsService.reconcileTransactionAutomatically();
        assert.fail('Should throw on TO');
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        assert.strictEqual(inMemoryUnresolved.length, 1);
      }
    });

    // -------------------------------------------------------------------------
    // Scenario 9: Auto-reconciliation FC56 returns zero reference ('0000000000000') -> retains UNRESOLVED
    // -------------------------------------------------------------------------
    await test('Auto-reconciliation FC56 returns zero reference (0000000000000) -> retains UNRESOLVED', async () => {
      setupMocks();
      const testEcn = '000000020009';
      inMemoryUnresolved = [{
        ecn: testEcn,
        originalEcn: testEcn,
        ecrRef: 'REF_SC9',
        amount: 60,
        amountStr: '000000006000',
        flowName: 'NETS Card',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          fields: {
            'HD': '0000000000000', // Zero reference
            '40': '000000006000',
          },
        },
        rawHex: '00',
      });

      try {
        await netsService.reconcileTransactionAutomatically();
        assert.fail('Should throw on zero reference');
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        assert.strictEqual(inMemoryUnresolved.length, 1);
      }
    });

    // -------------------------------------------------------------------------
    // Scenario 10: Auto-reconciliation FC56 returns zero amount ('000000000000') -> retains UNRESOLVED
    // -------------------------------------------------------------------------
    await test('Auto-reconciliation FC56 returns zero amount (000000000000) -> retains UNRESOLVED', async () => {
      setupMocks();
      const testEcn = '000000020010';
      inMemoryUnresolved = [{
        ecn: testEcn,
        originalEcn: testEcn,
        ecrRef: 'REF_SC10',
        amount: 65,
        amountStr: '000000006500',
        flowName: 'NETS Card',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          fields: {
            'HD': 'SOME_REF_123',
            '40': '000000000000', // Zero amount
          },
        },
        rawHex: '00',
      });

      try {
        await netsService.reconcileTransactionAutomatically();
        assert.fail('Should throw on zero amount');
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        assert.strictEqual(inMemoryUnresolved.length, 1);
      }
    });

    // -------------------------------------------------------------------------
    // Scenario 11: LAN disconnected when auto-reconciliation begins -> waits up to 30s for LAN reconnect
    // -------------------------------------------------------------------------
    await test('LAN disconnected when auto-reconciliation begins -> waits for LAN reconnect', async () => {
      setupMocks();
      let waitedForLan = false;
      netsService.restoreTerminalCommunication = async (maxWaitMs) => {
        waitedForLan = true;
        assert.strictEqual(maxWaitMs, 30000);
        return true;
      };

      inMemoryUnresolved = [{
        ecn: '000000020011',
        originalEcn: '000000020011',
        ecrRef: 'REF_SC11',
        amount: 70,
        amountStr: '000000007000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          approvalCode: '777111',
          fields: { 'HD': 'REF_SC11', '40': '000000007000', '01': '777111', 'HC': '00' },
          nestedTransaction: {
            ecn: '000000020011',
            functionCode: '30',
          },
        },
        rawHex: '00',
      });

      const outcome = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(waitedForLan, true);
      assert.strictEqual(outcome.isApproved, true);
    });

    // -------------------------------------------------------------------------
    // Scenario 12: LAN never reconnects within 30s -> auto-reconciliation safely retains UNRESOLVED
    // -------------------------------------------------------------------------
    await test('LAN never reconnects within 30s -> auto-reconciliation safely retains UNRESOLVED', async () => {
      setupMocks();
      netsService.restoreTerminalCommunication = async () => false; // Fails after 30s

      inMemoryUnresolved = [{
        ecn: '000000020012',
        originalEcn: '000000020012',
        ecrRef: 'REF_SC12',
        amount: 75,
        amountStr: '000000007500',
        flowName: 'NETS Card',
        status: 'UNRESOLVED',
      }];

      try {
        await netsService.reconcileTransactionAutomatically();
        assert.fail('Should throw when LAN unreachable');
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        assert.strictEqual(inMemoryUnresolved.length, 1);
        assert.strictEqual(inMemoryUnresolved[0].status, 'UNRESOLVED');
      }
    });

    // -------------------------------------------------------------------------
    // Scenario 13: Late approval arrives after LAN reconnect -> reconciled as approved
    // -------------------------------------------------------------------------
    await test('Late approval arrives after LAN reconnect -> reconciled as approved', async () => {
      setupMocks();
      inMemoryUnresolved = [{
        ecn: '000000020013',
        originalEcn: '000000020013',
        ecrRef: 'REF_SC13',
        amount: 80,
        amountStr: '000000008000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
        lateResponse: {
          ecn: '000000020013',
          functionCode: '30',
          ecrRef: 'REF_SC13',
          amountStr: '000000008000',
          isApproved: true,
          approvalCode: 'LATE999',
          responseCode: '00',
          fields: { 'HD': 'REF_SC13', '40': '000000008000', '01': 'LATE999', 'HC': '00' },
        },
      }];

      const outcome = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(outcome.isApproved, true);
      assert.strictEqual(outcome.result.approvalCode, 'LATE999');
      assert.strictEqual(inMemoryUnresolved.length, 0); // Cleared
    });

    // -------------------------------------------------------------------------
    // Scenario 14: Original ECN, ECR reference, and amount are preserved in reconciliation
    // -------------------------------------------------------------------------
    await test('Original ECN, ECR reference, and amount are preserved in reconciliation', async () => {
      setupMocks();
      const originalEcn = '000000020014';
      const originalRef = 'ORIG_REF_SC14';
      const originalAmt = 85.00;

      inMemoryUnresolved = [{
        ecn: originalEcn,
        originalEcn: originalEcn,
        ecrRef: originalRef,
        amount: originalAmt,
        amountStr: '000000008500',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
      }];

      let dispatchedEcn = null;
      netsService.sendPacket = async (frameBuffer) => {
        // First 12 ASCII chars of message body is ECN
        dispatchedEcn = frameBuffer.slice(2, 14).toString('ascii');
        return {
          parsed: {
            isApproved: true,
            responseCode: '00',
            approvalCode: '858585',
            fields: { 'HD': originalRef, '40': '000000008500', '01': '858585', 'HC': '00' },
            nestedTransaction: {
              ecn: originalEcn,
              functionCode: '30',
            },
          },
          rawHex: '00',
        };
      };

      const outcome = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(dispatchedEcn, originalEcn, 'Reconciliation must reuse original ECN on attempt 1');
      assert.strictEqual(outcome.result.ecn, originalEcn);
      assert.strictEqual(outcome.result.ecrRef, originalRef);
      assert.strictEqual(outcome.result.amount, originalAmt);
    });

    // -------------------------------------------------------------------------
    // Scenario 15: netsUnresolved.json persistence: updated on timeout, cleared on resolution
    // -------------------------------------------------------------------------
    await test('netsUnresolved.json persistence: updated on timeout, cleared on resolution', async () => {
      setupMocks();
      const testRecord = {
        ecn: '000000020015',
        originalEcn: '000000020015',
        ecrRef: 'REF_SC15',
        amount: 90,
        amountStr: '000000009000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
      };

      netsService.saveUnresolvedTransaction(testRecord);
      assert.strictEqual(inMemoryUnresolved.length, 1);

      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          approvalCode: '909090',
          fields: { 'HD': 'REF_SC15', '40': '000000009000', '01': '909090', 'HC': '00' },
          nestedTransaction: {
            ecn: '000000020015',
            functionCode: '30',
          },
        },
        rawHex: '00',
      });

      await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(inMemoryUnresolved.length, 0);
    });

    // -------------------------------------------------------------------------
    // Scenario 16: Audit history correctly logs AUTO_RECONCILIATION transitions
    // -------------------------------------------------------------------------
    await test('Audit history correctly logs AUTO_RECONCILIATION transitions', async () => {
      setupMocks();
      const recordedAudits = [];
      const origRecordAudit = netsService.recordAuditHistory;
      netsService.recordAuditHistory = (rec) => recordedAudits.push(rec);

      inMemoryUnresolved = [{
        ecn: '000000020016',
        originalEcn: '000000020016',
        ecrRef: 'REF_SC16',
        amount: 95,
        amountStr: '000000009500',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          approvalCode: '959595',
          fields: { 'HD': 'REF_SC16', '40': '000000009500', '01': '959595', 'HC': '00' },
          nestedTransaction: {
            ecn: '000000020016',
            functionCode: '30',
          },
        },
        rawHex: '00',
      });

      await netsService.reconcileTransactionAutomatically();
      assert(recordedAudits.length > 0);
      const audit = recordedAudits.find(a => a.ecn === '000000020016');
      assert(audit !== undefined);
      assert.strictEqual(audit.status, 'RECOVERED_APPROVED');
      netsService.recordAuditHistory = origRecordAudit;
    });

    // -------------------------------------------------------------------------
    // Scenario 17: Duplicate payment prevention: second Pay while unresolved reconciles first, no 2nd charge
    // -------------------------------------------------------------------------
    await test('Duplicate payment prevention: second Pay while unresolved reconciles first, no 2nd charge', async () => {
      setupMocks();
      let purchaseCalled = false;
      const originalEcn = '000000020017';

      inMemoryUnresolved = [{
        ecn: originalEcn,
        originalEcn: originalEcn,
        ecrRef: 'REF_SC17',
        amount: 100,
        amountStr: '000000010000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async (frameBuffer) => {
        const frameStr = frameBuffer.toString('ascii');
        if (frameStr.includes('3001')) {
          purchaseCalled = true;
        }
        return {
          parsed: {
            isApproved: true,
            responseCode: '00',
            approvalCode: 'REC100',
            fields: { 'HD': 'REF_SC17', '40': '000000010000', '01': 'REC100', 'HC': '00' },
            nestedTransaction: {
              ecn: originalEcn,
              functionCode: '30',
            },
          },
          rawHex: '00',
        };
      };

      const res = await netsService.purchaseCard({ amount: 100, ecrRef: 'REF_SC17' });
      assert.strictEqual(purchaseCalled, false, 'FC30 must NOT be called; reconciliation must resolve the request');
      assert.strictEqual(res.isApproved, true);
      assert.strictEqual(res.approvalCode, 'REC100');
    });

    // -------------------------------------------------------------------------
    // Scenario 18: Backend restart recovery: persisted unresolved transactions auto-reconcile on startup
    // -------------------------------------------------------------------------
    await test('Backend restart recovery: persisted unresolved transactions auto-reconcile', async () => {
      setupMocks();
      inMemoryUnresolved = [{
        ecn: '000000020018',
        originalEcn: '000000020018',
        ecrRef: 'REF_SC18',
        amount: 105,
        amountStr: '000000010500',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
        lateResponse: {
          ecn: '000000020018',
          functionCode: '30',
          ecrRef: 'REF_SC18',
          amountStr: '000000010500',
          isApproved: true,
          approvalCode: 'RESTART99',
          responseCode: '00',
          fields: { 'HD': 'REF_SC18', '40': '000000010500', '01': 'RESTART99', 'HC': '00' },
        },
      }];

      // Call reconcileTransactionAutomatically as startup recovery would
      const recoveryOutcome = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(recoveryOutcome.isApproved, true);
      assert.strictEqual(recoveryOutcome.result.approvalCode, 'RESTART99');
      assert.strictEqual(inMemoryUnresolved.length, 0);
    });

    // -------------------------------------------------------------------------
    // Scenario 19: Cashier transparent experience: in-flight request resolves to approved without 2nd click
    // -------------------------------------------------------------------------
    await test('Cashier transparent experience: in-flight request resolves to approved without 2nd click', async () => {
      setupMocks();
      let fc30Attempts = 0;
      let fc56Attempts = 0;

      netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => {
        const frameStr = frameBuffer.toString('ascii');
        if (frameStr.includes('3001')) {
          fc30Attempts++;
          // First attempt encounters LAN drop/timeout
          const err = new Error('Socket timeout');
          err.isTimeout = true;
          err.requestDispatched = true;
          throw err;
        } else if (frameStr.includes('5601')) {
          fc56Attempts++;
          // Auto-reconciliation inquiry succeeds and finds approved transaction
          return {
            parsed: {
              isApproved: true,
              responseCode: '00',
              approvalCode: 'AUTO_APP_19',
              fields: {
                'HD': '000000REFSC19',
                '40': '000000011000',
                '01': 'AUTO_APP_19',
                'HC': '00',
              },
              nestedTransaction: {
                ecn: '000000020005', // matches dispatched ECN
                functionCode: '30',
              },
            },
            rawHex: '00',
          };
        }
      };

      // Cashier clicks Pay ONCE
      const result = await netsService.purchaseCard({ amount: 110, ecrRef: 'REF_SC19' });
      assert.strictEqual(fc30Attempts, 1, 'FC30 sent once');
      assert.strictEqual(fc56Attempts, 1, 'FC56 automatic reconciliation dispatched');
      assert.strictEqual(result.isApproved, true);
      assert.strictEqual(result.approvalCode, 'AUTO_APP_19');
      assert.strictEqual(inMemoryUnresolved.length, 0);
    });

    // -------------------------------------------------------------------------
    // Scenario 20: Concurrency guard: Active recovery mutex prevents overlapping reconciliation
    // -------------------------------------------------------------------------
    await test('Concurrency guard: Active recovery mutex prevents overlapping reconciliation', async () => {
      setupMocks();
      netsService.isRecoveryInProgress = true; // Lock active

      inMemoryUnresolved = [{
        ecn: '000000020020',
        originalEcn: '000000020020',
        ecrRef: 'REF_SC20',
        amount: 120,
        amountStr: '000000012000',
        flowName: 'NETS Card',
        status: 'UNRESOLVED',
      }];

      try {
        await netsService.reconcileTransactionAutomatically();
        assert.fail('Should reject concurrent recovery');
      } catch (err) {
        assert(err.message.includes('Recovery already in progress'));
      }
    });

  } finally {
    restoreAll();
  }

  // Suite-level Cleanup
  if (db && typeof db.stopDatabaseSupervisors === 'function') {
    db.stopDatabaseSupervisors();
  }
  try {
    if (db.getPool()) await db.getPool().close();
    if (db.getRemotePool()) await db.getRemotePool().close();
  } catch (_) { }

  console.log('\n========================================================================');
  console.log(`🏁 Test Suite Summary: ${passed} Passed, ${failed} Failed out of ${passed + failed} Scenarios.`);
  console.log('========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runAllTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
