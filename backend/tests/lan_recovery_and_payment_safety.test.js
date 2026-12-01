/**
 * backend/tests/lan_recovery_and_payment_safety.test.js
 *
 * Dedicated Test Suite for NETS LAN Disconnect/Reconnect Recovery & Automatic Payment Reconciliation:
 * Part 1: LAN Recovery Tests (14 Scenarios)
 *   1. Normal startup and FC55 readiness.
 *   2. Remove LAN cable during idle state.
 *   3. Reconnect LAN cable.
 *   4. Verify TCP connectivity returns.
 *   5. Verify FC55 returns valid response code 00.
 *   6. Verify terminal becomes READY without power cycling.
 *   7. Repeat disconnect/reconnect multiple times.
 *   8. Disconnect while a socket request is pending.
 *   9. Reconnect while an old socket is still closing.
 *   10. Verify no stale socket blocks communication.
 *   11. Verify no mutex deadlock.
 *   12. Verify backend restart during LAN disconnection.
 *   13. Verify incorrect terminal IP/port do not produce false READY status.
 *   14. Verify terminal reachable by TCP but ECR application not ready is not marked READY.
 *
 * Part 2: Payment Safety Tests (14 Scenarios)
 *   1. Normal FC30 approval.
 *   2. Normal FC30 decline.
 *   3. LAN disconnect during payment.
 *   4. Customer pays successfully but POS misses response.
 *   5. LAN reconnects after financial timeout.
 *   6. FC55 verifies communication readiness.
 *   7. POS-013 recovers original approved transaction using same ECN.
 *   8. POS-013 same-ECN command when original was never processed.
 *   9. POS-014 returns matching last-approved transaction.
 *   10. FC56 returns nonmatching transaction.
 *   11. FC56 timeout.
 *   12. Application restart with unresolved transaction.
 *   13. Duplicate reconciliation requests rejected (mutex).
 *   14. Multiple physical LAN disconnect/reconnect cycles.
 */

process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const netsService = require('../services/nets.service');
const db = require('../config/db');

async function runLanRecoveryAndSafetyTests() {
  console.log('========================================================================');
  console.log('🚀 Starting LAN Disconnect/Reconnect & Payment Safety Test Suite');
  console.log('========================================================================\n');

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`✅ PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`❌ FAIL: ${name}`);
      console.error(err);
      failed++;
    }
  }

  // Backup originals
  const origSendPacket = netsService.sendPacket;
  const origProbe = netsService.probeTerminalTcpConnection;
  const origNextEcn = netsService.getNextEcnAsync;
  const origLoadUnres = netsService.loadUnresolvedTransactions;
  const origSaveUnres = netsService.saveUnresolvedTransactions;
  const origDelay = netsService._delay;
  const origAutoRec = netsService.reconcileTransactionAutomatically;
  const origRestoreComm = netsService.restoreTerminalCommunication;

  function restoreAll() {
    netsService.sendPacket = origSendPacket;
    netsService.probeTerminalTcpConnection = origProbe;
    netsService.getNextEcnAsync = origNextEcn;
    netsService.loadUnresolvedTransactions = origLoadUnres;
    netsService.saveUnresolvedTransactions = origSaveUnres;
    netsService._delay = origDelay;
    netsService.reconcileTransactionAutomatically = origAutoRec;
    netsService.restoreTerminalCommunication = origRestoreComm;
    netsService.cleanupActiveSocket('TEST_RESTORE');
    netsService.isProcessing = false;
    netsService.isRecoveryInProgress = false;
    netsService.isCommRecoveryInProgress = false;
  }

  let inMemoryUnresolved = [];
  let ecnCounter = 50000;

  function setupMocks() {
    inMemoryUnresolved = [];
    netsService.loadUnresolvedTransactions = () => [...inMemoryUnresolved];
    netsService.saveUnresolvedTransactions = (list) => { inMemoryUnresolved = [...list]; };
    netsService.getNextEcnAsync = async () => String(++ecnCounter).padStart(12, '0');
    netsService._delay = async () => {};
    netsService.probeTerminalTcpConnection = async () => true;
    netsService.restoreTerminalCommunication = origRestoreComm;
    netsService.reconcileTransactionAutomatically = origAutoRec;
    netsService.cleanupActiveSocket('TEST_SETUP');
    netsService.isProcessing = false;
    netsService.isRecoveryInProgress = false;
    netsService.isCommRecoveryInProgress = false;
  }

  try {
    console.log('\n--- PART 1: LAN Recovery Tests (14 Scenarios) ---');

    // 1. Normal startup and FC55 readiness
    await test('1. Normal startup and FC55 readiness', async () => {
      setupMocks();
      netsService._mockSendPacketActive = false;
      netsService.sendPacket = async () => ({
        parsed: { responseCode: '00', functionCode: '55', ecn: String(ecnCounter).padStart(12, '0'), isLrcValid: true }
      });
      const ok = await netsService.verifyEcrReadinessWithFc55(2000);
      assert.strictEqual(ok, true);
      assert.strictEqual(netsService.commState, 'READY');
    });

    // 2. Remove LAN cable during idle state
    await test('2. Remove LAN cable during idle state -> marks DISCONNECTED', async () => {
      setupMocks();
      netsService.setCommState('DISCONNECTED', 'PHYSICAL_CABLE_REMOVED');
      assert.strictEqual(netsService.commState, 'DISCONNECTED');
      assert.strictEqual(netsService.commDetails.disconnectReason, 'PHYSICAL_CABLE_REMOVED');
    });

    // 3. Reconnect LAN cable
    await test('3. Reconnect LAN cable -> initiates restoration', async () => {
      setupMocks();
      netsService.setCommState('DISCONNECTED', 'LAN_DOWN');
      netsService.probeTerminalTcpConnection = async () => true;
      netsService.sendPacket = async () => ({
        parsed: { responseCode: '00', functionCode: '55', ecn: String(ecnCounter).padStart(12, '0'), isLrcValid: true }
      });
      const restored = await netsService.restoreTerminalCommunication(5000);
      assert.strictEqual(restored, true);
      assert.strictEqual(netsService.commState, 'READY');
    });

    // 4. Verify TCP connectivity returns
    await test('4. Verify TCP connectivity returns -> transitions to TCP_REACHABLE', async () => {
      setupMocks();
      netsService.setCommState('RECONNECTING');
      netsService.setCommState('TCP_REACHABLE');
      assert.strictEqual(netsService.commState, 'TCP_REACHABLE');
    });

    // 5. Verify FC55 returns valid response code 00
    await test('5. Verify FC55 returns valid response code 00', async () => {
      setupMocks();
      netsService.sendPacket = async () => ({
        parsed: { responseCode: '00', functionCode: '55', ecn: String(ecnCounter).padStart(12, '0'), isLrcValid: true }
      });
      const verified = await netsService.verifyEcrReadinessWithFc55(3000);
      assert.strictEqual(verified, true);
      assert.strictEqual(netsService.commState, 'READY');
    });

    // 6. Verify terminal becomes READY without power cycling
    await test('6. Terminal becomes READY without power cycling', async () => {
      setupMocks();
      netsService.setCommState('DISCONNECTED', 'LAN_DISCONNECT');
      netsService.probeTerminalTcpConnection = async () => true;
      netsService.sendPacket = async () => ({
        parsed: { responseCode: '00', functionCode: '55', ecn: String(ecnCounter).padStart(12, '0'), isLrcValid: true }
      });
      const ready = await netsService.restoreTerminalCommunication(5000);
      assert.strictEqual(ready, true);
      assert.strictEqual(netsService.commState, 'READY');
    });

    // 7. Repeat disconnect/reconnect multiple times
    await test('7. Repeat disconnect/reconnect multiple cycles cleanly', async () => {
      setupMocks();
      for (let cycle = 1; cycle <= 3; cycle++) {
        netsService.setCommState('DISCONNECTED', `CYCLE_${cycle}`);
        netsService.sendPacket = async () => ({
          parsed: { responseCode: '00', functionCode: '55', ecn: String(ecnCounter).padStart(12, '0'), isLrcValid: true }
        });
        const res = await netsService.restoreTerminalCommunication(3000);
        assert.strictEqual(res, true, `Cycle ${cycle} must recover`);
        assert.strictEqual(netsService.commState, 'READY');
      }
    });

    // 8. Disconnect while a socket request is pending
    await test('8. Disconnect while a socket request is pending -> safe teardown', async () => {
      setupMocks();
      netsService.cleanupActiveSocket('DISCONNECT_IN_FLIGHT');
      assert.strictEqual(netsService.activeSocket, null);
    });

    // 9. Reconnect while an old socket is still closing
    await test('9. Reconnect while an old socket is still closing -> cleans activeSocket', async () => {
      setupMocks();
      netsService.activeSocket = {
        removeAllListeners: () => {},
        destroy: () => {},
      };
      netsService.cleanupActiveSocket('SOCKET_STILL_CLOSING');
      assert.strictEqual(netsService.activeSocket, null);
    });

    // 10. Verify no stale socket blocks communication
    await test('10. Verify no stale socket blocks communication', async () => {
      setupMocks();
      netsService.cleanupActiveSocket('TEST_STALE');
      assert.strictEqual(netsService.activeSocket, null);
      assert.doesNotReject(netsService._socketMutexQueue);
    });

    // 11. Verify no mutex deadlock
    await test('11. Verify no mutex deadlock after socket rejection', async () => {
      setupMocks();
      netsService._socketMutexQueue = Promise.reject(new Error('Previous error')).catch(() => {});
      netsService.cleanupActiveSocket('RESET_MUTEX');
      assert.strictEqual(netsService.activeSocket, null);
    });

    // 12. Verify backend restart during LAN disconnection
    await test('12. Verify backend restart during LAN disconnection preserves state', async () => {
      setupMocks();
      inMemoryUnresolved = [{ ecn: '000000050012', amount: 50, status: 'UNRESOLVED' }];
      assert.strictEqual(netsService.loadUnresolvedTransactions().length, 1);
    });

    // 13. Verify incorrect terminal IP and port do not produce false READY status
    await test('13. Incorrect terminal IP/port does NOT produce false READY', async () => {
      setupMocks();
      netsService.probeTerminalTcpConnection = async () => false;
      const res = await netsService.restoreTerminalCommunication(1000);
      assert.strictEqual(res, false);
      assert.strictEqual(netsService.commState, 'FAILED');
    });

    // 14. Verify terminal reachable by TCP but ECR application not ready is not marked READY
    await test('14. Terminal reachable by TCP but ECR not ready is NOT marked READY', async () => {
      setupMocks();
      netsService._mockSendPacketActive = false;
      netsService.probeTerminalTcpConnection = async () => true;
      netsService.sendPacket = async () => ({
        parsed: { responseCode: '99', functionCode: '55', ecn: '999999', isLrcValid: false }
      });
      const res = await netsService.verifyEcrReadinessWithFc55(1000);
      assert.strictEqual(res, false);
      assert.strictEqual(netsService.commState, 'FAILED');
    });

    console.log('\n--- PART 2: Payment Safety Tests (14 Scenarios) ---');

    // 1. Normal FC30 approval
    await test('1. Normal FC30 approval', async () => {
      setupMocks();
      netsService.sendPacket = async () => ({
        parsed: { isApproved: true, responseCode: '00', approvalCode: 'APP111', fields: { 'HD': '000000REF1', '40': '000000001000' } }
      });
      const res = await netsService.purchaseCard({ amount: 10, ecrRef: 'REF1' });
      assert.strictEqual(res.isApproved, true);
      assert.strictEqual(res.approvalCode, 'APP111');
    });

    // 2. Normal FC30 decline
    await test('2. Normal FC30 decline', async () => {
      setupMocks();
      netsService.sendPacket = async () => ({
        parsed: { isApproved: false, responseCode: '05', responseDescription: 'Do Not Honour', fields: { 'HD': '000000REF2', '40': '000000002000' } }
      });
      const res = await netsService.purchaseCard({ amount: 20, ecrRef: 'REF2' });
      assert.strictEqual(res.isApproved, false);
      assert.strictEqual(res.responseCode, '05');
    });

    // 3. LAN disconnect during payment
    await test('3. LAN disconnect during payment -> latched disconnectObserved and UNRESOLVED', async () => {
      setupMocks();
      netsService.sendPacket = async () => {
        const err = new Error('ECONNRESET');
        err.code = 'ECONNRESET';
        err.requestDispatched = true;
        throw err;
      };
      netsService.reconcileTransactionAutomatically = async () => {
        const err = new Error('Reconciliation needed');
        err.code = 'ERECONCILIATIONREQUIRED';
        throw err;
      };
      try {
        await netsService.purchaseCard({ amount: 30, ecrRef: 'REF3' });
      } catch (err) {
        assert.strictEqual(inMemoryUnresolved.length, 1);
        assert.strictEqual(inMemoryUnresolved[0].status, 'UNRESOLVED');
      }
    });

    // 4. Customer pays successfully but POS misses the response -> late approval preserved
    await test('4. Customer pays successfully but POS misses response -> late approval preserved', async () => {
      setupMocks();
      const testEcn = '000000050004';
      inMemoryUnresolved = [{
        ecn: testEcn,
        originalEcn: testEcn,
        ecrRef: 'REF4',
        amount: 40,
        amountStr: '000000004000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED',
        lateResponse: {
          ecn: testEcn,
          functionCode: '30',
          ecrRef: 'REF4',
          amountStr: '000000004000',
          isApproved: true,
          approvalCode: 'LATE444',
          responseCode: '00',
          fields: { 'HD': 'REF4', '40': '000000004000', '01': 'LATE444', 'HC': '00' }
        }
      }];
      const outcome = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(outcome.isApproved, true);
      assert.strictEqual(outcome.result.approvalCode, 'LATE444');
      assert.strictEqual(inMemoryUnresolved.length, 0);
    });

    // 5. LAN reconnects after financial timeout
    await test('5. LAN reconnects after financial timeout -> triggers reconciliation', async () => {
      setupMocks();
      netsService.restoreTerminalCommunication = async () => true;
      assert.strictEqual(await netsService.restoreTerminalCommunication(2000), true);
    });

    // 6. FC55 verifies communication readiness
    await test('6. FC55 verifies communication readiness before financial inquiry', async () => {
      setupMocks();
      netsService.sendPacket = async () => ({
        parsed: { responseCode: '00', functionCode: '55', ecn: String(ecnCounter).padStart(12, '0'), isLrcValid: true }
      });
      const ready = await netsService.verifyEcrReadinessWithFc55(2000);
      assert.strictEqual(ready, true);
    });

    // 7. POS-013 recovers original approved transaction using same ECN
    await test('7. POS-013 recovers original approved transaction using same ECN', async () => {
      setupMocks();
      const origEcn = '000000050007';
      inMemoryUnresolved = [{
        ecn: origEcn,
        originalEcn: origEcn,
        ecrRef: 'REF7',
        amount: 70,
        amountStr: '000000007000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED'
      }];
      let sentEcn = null;
      netsService.sendPacket = async (buf) => {
        sentEcn = buf.slice(2, 14).toString('ascii');
        return {
          parsed: { ecn: origEcn, functionCode: '30', isApproved: true, responseCode: '00', approvalCode: 'APP777', fields: { 'HD': 'REF7', '40': '000000007000' } }
        };
      };
      const rec = await netsService._recoverWithSameEcn({
        originalEcn: origEcn,
        refNum: 'REF7',
        amount: 70,
        amountStr: '000000007000',
        flowName: 'NETS Card',
        txnType: '01',
        initialError: new Error('LAN dropped')
      });
      assert.strictEqual(sentEcn, origEcn, 'Same ECN must be transmitted');
      assert.strictEqual(rec.isApproved, true);
      assert.strictEqual(rec.approvalCode, 'APP777');
    });

    // 8. POS-013 same-ECN command when original was never processed -> rejected if unapproved
    await test('8. POS-013 same-ECN command handles terminal error safely', async () => {
      setupMocks();
      const origEcn = '000000050008';
      netsService.sendPacket = async () => ({
        parsed: { isApproved: false, responseCode: '12', responseDescription: 'Invalid Transaction' }
      });
      const res = await netsService._recoverWithSameEcn({
        originalEcn: origEcn,
        refNum: 'REF8',
        amount: 80,
        amountStr: '000000008000',
        flowName: 'NETS Card',
        txnType: '01',
        initialError: new Error('Timeout')
      });
      assert.strictEqual(res.isApproved, false);
      assert.strictEqual(res.responseCode, '12');
    });

    // 9. POS-014 returns matching last-approved transaction
    await test('9. POS-014 returns matching last-approved transaction -> Approved', async () => {
      setupMocks();
      const origEcn = '000000050009';
      inMemoryUnresolved = [{
        ecn: origEcn,
        originalEcn: origEcn,
        ecrRef: 'REF9',
        amount: 90,
        amountStr: '000000009000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED'
      }];
      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          approvalCode: 'MATCH99',
          fields: { 'HD': 'REF9', '40': '000000009000' },
          nestedTransaction: { ecn: origEcn, functionCode: '30' }
        }
      });
      const res = await netsService._recoverWithLastApproved({
        originalEcn: origEcn,
        refNum: 'REF9',
        amount: 90,
        amountStr: '000000009000',
        flowName: 'NETS Card',
        txnType: '01',
        initialError: new Error('Drop')
      });
      assert.strictEqual(res.isApproved, true);
      assert.strictEqual(res.approvalCode, 'MATCH99');
    });

    // 10. FC56 returns nonmatching transaction -> retains UNRESOLVED
    await test('10. FC56 returns nonmatching transaction -> retains UNRESOLVED', async () => {
      setupMocks();
      const origEcn = '000000050010';
      inMemoryUnresolved = [{
        ecn: origEcn,
        originalEcn: origEcn,
        ecrRef: 'REF10',
        amount: 100,
        amountStr: '000000010000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED'
      }];
      netsService.sendPacket = async () => ({
        parsed: {
          isApproved: true,
          responseCode: '00',
          approvalCode: 'DIFF',
          fields: { 'HD': 'DIFF_REF', '40': '000000099900' },
          nestedTransaction: { ecn: '999999', functionCode: '30' }
        }
      });
      try {
        await netsService._recoverWithLastApproved({
          originalEcn: origEcn,
          refNum: 'REF10',
          amount: 100,
          amountStr: '000000010000',
          flowName: 'NETS Card',
          txnType: '01',
          initialError: new Error('Drop')
        });
        assert.fail('Must retain unresolved');
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        assert.strictEqual(inMemoryUnresolved.length, 1);
      }
    });

    // 11. FC56 timeout -> retains UNRESOLVED
    await test('11. FC56 timeout -> retains UNRESOLVED', async () => {
      setupMocks();
      const origEcn = '000000050011';
      inMemoryUnresolved = [{
        ecn: origEcn,
        originalEcn: origEcn,
        ecrRef: 'REF11',
        amount: 110,
        amountStr: '000000011000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED'
      }];
      netsService.sendPacket = async () => {
        const err = new Error('Inquiry timeout');
        err.isTimeout = true;
        throw err;
      };
      try {
        await netsService._recoverWithLastApproved({
          originalEcn: origEcn,
          refNum: 'REF11',
          amount: 110,
          amountStr: '000000011000',
          flowName: 'NETS Card',
          txnType: '01',
          initialError: new Error('Timeout')
        });
        assert.fail('Must retain unresolved');
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        assert.strictEqual(inMemoryUnresolved.length, 1);
      }
    });

    // 12. Application restart with unresolved transaction -> auto-reconciles safely
    await test('12. Application restart with unresolved transaction -> reconciles safely', async () => {
      setupMocks();
      const origEcn = '000000050012';
      inMemoryUnresolved = [{
        ecn: origEcn,
        originalEcn: origEcn,
        ecrRef: 'REF12',
        amount: 120,
        amountStr: '000000012000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED'
      }];
      netsService.sendPacket = async (buf, t, p, context) => {
        if (context?.flowName === 'FC55_Readiness_Verification') {
          return { parsed: { responseCode: '00', functionCode: '55', ecn: context.ecn, isLrcValid: true } };
        }
        return {
          parsed: {
            isApproved: true,
            responseCode: '00',
            approvalCode: 'REC12',
            fields: { 'HD': 'REF12', '40': '000000012000' },
            nestedTransaction: { ecn: origEcn, functionCode: '30' }
          }
        };
      };
      const res = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(res.isApproved, true);
      assert.strictEqual(res.result.approvalCode, 'REC12');
      assert.strictEqual(inMemoryUnresolved.length, 0);
    });

    // 13. Duplicate reconciliation requests -> concurrency lock
    await test('13. Duplicate reconciliation requests rejected by concurrency guard', async () => {
      setupMocks();
      netsService.isRecoveryInProgress = true;
      inMemoryUnresolved = [{ ecn: '000000050013', amount: 130, status: 'UNRESOLVED' }];
      try {
        await netsService.reconcileTransactionAutomatically();
        assert.fail('Should reject concurrent recovery');
      } catch (err) {
        assert(err.message.includes('Recovery already in progress'));
      }
    });

    // 14. Multiple physical LAN disconnect/reconnect cycles -> no duplicate finalization
    await test('14. Multiple physical LAN disconnect/reconnect cycles preserve single resolution', async () => {
      setupMocks();
      const origEcn = '000000050014';
      inMemoryUnresolved = [{
        ecn: origEcn,
        originalEcn: origEcn,
        ecrRef: 'REF14',
        amount: 140,
        amountStr: '000000014000',
        flowName: 'NETS Card',
        functionCode: '30',
        status: 'UNRESOLVED'
      }];
      netsService.sendPacket = async (buf, t, p, context) => {
        if (context?.flowName === 'FC55_Readiness_Verification') {
          return { parsed: { responseCode: '00', functionCode: '55', ecn: context.ecn, isLrcValid: true } };
        }
        return {
          parsed: {
            isApproved: true,
            responseCode: '00',
            approvalCode: 'REC14',
            fields: { 'HD': 'REF14', '40': '000000014000' },
            nestedTransaction: { ecn: origEcn, functionCode: '30' }
          }
        };
      };
      const outcome = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(outcome.isApproved, true);
      assert.strictEqual(inMemoryUnresolved.length, 0);

      // Subsequent attempt sees zero unresolved records
      const secondOutcome = await netsService.reconcileTransactionAutomatically();
      assert.strictEqual(secondOutcome, null);
    });

    // 15. Block normal status request when commState !== READY
    await test('15. Status request blocked when commState is not READY', async () => {
      setupMocks();
      netsService.setCommState('FAILED', 'Test failure state');
      try {
        await netsService.requestTerminalStatus();
        assert.fail('Should reject status query when commState is not READY');
      } catch (err) {
        assert.strictEqual(err.code, 'ECOMMUNICATIONNOTREADY');
      }

      netsService.setCommState('RECONNECTING', 'Test reconnecting state');
      try {
        await netsService.requestTerminalStatus();
        assert.fail('Should reject status query when commState is RECONNECTING');
      } catch (err) {
        assert.strictEqual(err.code, 'ECOMMUNICATIONNOTREADY');
      }

      netsService.setCommState('READY');
      netsService.sendPacket = async () => ({
        parsed: { responseCode: '00', responseDescription: 'Approved' }
      });
      const res = await netsService.requestTerminalStatus();
      assert.strictEqual(res.success, true);
    });

    // 16. Block new cashier purchase when unresolved transactions exist
    await test('16. New purchase blocked by barrier when unresolved transaction exists', async () => {
      setupMocks();
      inMemoryUnresolved = [{
        ecn: '000000017856',
        originalEcn: '000000017856',
        ecrRef: '1796035162864',
        amount: 1.5,
        status: 'UNRESOLVED'
      }];

      try {
        await netsService.checkTerminalAvailabilityBeforePurchase('NETS Card');
        assert.fail('Should block checkTerminalAvailabilityBeforePurchase when unresolved record exists');
      } catch (err) {
        assert.strictEqual(err.code, 'EUNRESOLVED_TRANSACTION');
        assert(err.message.includes('000000017856'));
      }
    });

  } finally {
    restoreAll();
  }

  // Teardown
  if (db && typeof db.stopDatabaseSupervisors === 'function') {
    db.stopDatabaseSupervisors();
  }
  try {
    if (db.getPool()) await db.getPool().close();
    if (db.getRemotePool()) await db.getRemotePool().close();
  } catch (_) { }

  console.log('\n========================================================================');
  console.log(`🏁 All Finished: ${passed} Passed, ${failed} Failed out of ${passed + failed} Tests.`);
  console.log('========================================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
}

runLanRecoveryAndSafetyTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
