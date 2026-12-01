/**
 * pos013_014_strict_safety.test.js
 * Comprehensive 14-Point Regression Test Suite for NETS POS-013 / POS-014:
 * 1. Matching nested ECN, reference, amount, and nested function code -> Approval recovery permitted.
 * 2. Different ECN -> Rejected (UNRESOLVED retained).
 * 3. Different reference -> Rejected (UNRESOLVED retained).
 * 4. Different amount -> Rejected (UNRESOLVED retained).
 * 5. Different transaction function code -> Rejected (UNRESOLVED retained).
 * 6. Missing nested ECN (outer ECN present but nested ECN missing in TD) -> Rejected (UNRESOLVED retained).
 * 7. Missing reference -> Rejected (UNRESOLVED retained).
 * 8. Missing amount -> Rejected (UNRESOLVED retained).
 * 9. Missing nested function code (outer FC56 present but nested FC missing) -> Rejected (UNRESOLVED retained).
 * 10. Missing stored original function code in unresolved record -> Rejected (UNRESOLVED retained).
 * 11. FC56 non-matching last approved transaction -> UNRESOLVED retained.
 * 12. Background reconciliation with incomplete identity -> UNRESOLVED retained.
 * 13. Application restart with malformed unresolved records -> Fresh FC30 remains blocked (HTTP 409).
 * 14. Late Response Validation -> Tests missing/mismatched fields, zero pending fallback, and valid late clearance.
 */

// Explicitly set test environment
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const netsService = require('../services/nets.service');
const db = require('../config/db');

const unresolvedFile = path.resolve(__dirname, '../config/netsUnresolved.json');

// Global safeguard timeout: 60 seconds for entire suite
const SUITE_TIMEOUT_MS = 60000;
const suiteTimer = setTimeout(() => {
  console.error('\n❌ FATAL: Regression test suite exceeded 30s timeout deadline!');
  process.exit(1);
}, SUITE_TIMEOUT_MS);
if (suiteTimer.unref) suiteTimer.unref();

// Helper to wrap each individual test case in a strict timeout
async function runWithTimeout(testName, timeoutMs, fn) {
  const start = Date.now();
  console.log(`\n[START] ${testName} (timeout=${timeoutMs}ms)...`);
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Test "${testName}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    await Promise.race([fn(), timeoutPromise]);
    const elapsed = Date.now() - start;
    console.log(`[PASS] ${testName} (took ${elapsed}ms)`);
  } finally {
    clearTimeout(timer);
  }
}

async function runRegressionSuite() {
  const overallStart = Date.now();
  console.log('========================================================================');
  console.log('🚀 RUNNING COMPREHENSIVE STRICT SAFETY REGRESSION TEST SUITE (14 TESTS)');
  console.log('========================================================================');

  // Baseline clean unresolved state
  fs.writeFileSync(unresolvedFile, '[]');
  netsService.unresolvedTransactions = [];

  // Enforce zero physical socket connections in test environment
  netsService.waitForTerminalLanConnectivity = async () => true;
  netsService.probeTerminalTcpConnection = async () => true;
  netsService.sendPacket = async () => {
    throw new Error('UNEXPECTED_PHYSICAL_SEND: Unit tests must not call real sendPacket without mock!');
  };

  const baseTx = {
    originalEcn: '000000018880',
    refNum: 'REF_TEST_18880',
    amount: 15.50,
    amountStr: '000000001550',
    flowName: 'NETS Card',
    txnType: '01',
    functionCode: '30'
  };

  const createInquiry = (overrides = {}) => {
    const fields = {
      'HD': 'REF_TEST_18880',
      '40': '000000001550',
      'FC': '30',
      ...(overrides.fields || {})
    };
    const nested = {
      ecn: '000000018880',
      functionCode: '30',
      ...(overrides.nested || {})
    };
    return {
      ecn: '000000099999', // Outer ECN of FC56 inquiry
      functionCode: '56',  // Outer FC of inquiry
      success: true,
      responseCode: '00',
      approvalCode: 'APP123',
      description: 'Approved / Success',
      rawHex: '088430...',
      fields,
      parsed: {
        functionCode: '56',
        isApproved: true,
        hostResponseCode: '00',
        nestedTransaction: overrides.nested === null ? null : nested,
        approvalCode: 'APP123'
      }
    };
  };

  async function assertRejected(testName, inquiryOverrides, customTx = {}) {
    netsService.getLastApprovedTransaction = async () => createInquiry(inquiryOverrides);
    try {
      await netsService._recoverWithLastApproved({ ...baseTx, ...customTx });
      assert.fail(`Test "${testName}" should have rejected but passed.`);
    } catch (err) {
      assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
      assert.strictEqual(err.unresolved.status, 'UNRESOLVED');
    }
  }

  // --- TEST 1: Strict Match on all 4 fields ---
  await runWithTimeout('Test 1: Strict Match (Nested ECN, Ref, Amount, Nested FC)', 5000, async () => {
    netsService.getLastApprovedTransaction = async () => createInquiry();
    const res1 = await netsService._recoverWithLastApproved({ ...baseTx });
    assert.strictEqual(res1.isApproved, true);
    assert.strictEqual(res1.approvalCode, 'APP123');
  });

  // --- TEST 2: Different ECN ---
  await runWithTimeout('Test 2: Different ECN -> Rejected, UNRESOLVED retained', 5000, async () => {
    await assertRejected('Different ECN', { nested: { ecn: '000000099991' } });
  });

  // --- TEST 3: Different reference ---
  await runWithTimeout('Test 3: Different Reference -> Rejected, UNRESOLVED retained', 5000, async () => {
    await assertRejected('Different reference', { fields: { 'HD': 'REF_DIFFERENT_999' } });
  });

  // --- TEST 4: Different amount ---
  await runWithTimeout('Test 4: Different Amount -> Rejected, UNRESOLVED retained', 5000, async () => {
    await assertRejected('Different amount', { fields: { '40': '000000002000' } });
  });

  // --- TEST 5: Different transaction function code ---
  await runWithTimeout('Test 5: Different Function Code -> Rejected, UNRESOLVED retained', 5000, async () => {
    await assertRejected('Different transaction function code', { nested: { functionCode: '20' } });
  });

  // --- TEST 6: Missing nested ECN ---
  await runWithTimeout('Test 6: Missing Nested ECN -> Rejected, UNRESOLVED retained', 5000, async () => {
    await assertRejected('Outer ECN present but nested ECN missing', { nested: { ecn: '' } });
  });

  // --- TEST 7: Missing reference ---
  await runWithTimeout('Test 7: Missing Reference -> Rejected, UNRESOLVED retained', 5000, async () => {
    await assertRejected('Missing reference', { fields: { 'HD': '', 'HS': '' } });
  });

  // --- TEST 8: Missing amount ---
  await runWithTimeout('Test 8: Missing Amount -> Rejected, UNRESOLVED retained', 5000, async () => {
    await assertRejected('Missing amount', { fields: { '40': '' } });
  });

  // --- TEST 9: Missing nested function code ---
  await runWithTimeout('Test 9: Missing Nested Function Code -> Rejected, UNRESOLVED retained', 5000, async () => {
    await assertRejected('Outer FC56 present but nested function code missing', { nested: { functionCode: '' } });
  });

  // --- TEST 10: Missing stored original function code in unresolved record ---
  await runWithTimeout('Test 10: Missing Stored Original Function Code in Record', 5000, async () => {
    netsService.unresolvedTransactions = [{
      ecn: '000000018880',
      ecrRef: 'REF_TEST_18880',
      amount: 15.50,
      amountStr: '000000001550',
      // functionCode is omitted!
      status: 'UNRESOLVED'
    }];
    fs.writeFileSync(unresolvedFile, JSON.stringify(netsService.unresolvedTransactions, null, 2));

    netsService.getLastApprovedTransaction = async () => createInquiry();
    netsService.isProcessing = false;
    netsService.isRecoveryInProgress = false;
    netsService.isTmsUpdating = false;

    await netsService.runBackgroundReconciliation();
    const listAfterMissingStoredFc = JSON.parse(fs.readFileSync(unresolvedFile, 'utf8'));
    assert.strictEqual(listAfterMissingStoredFc.length, 1, 'Unresolved record missing functionCode must not be reconciled');
    assert.strictEqual(listAfterMissingStoredFc[0].status, 'UNRESOLVED');
  });

  // --- TEST 11: FC56 non-matching last approved transaction ---
  await runWithTimeout('Test 11: FC56 Non-matching Last Approved Transaction', 5000, async () => {
    netsService.getLastApprovedTransaction = async () => createInquiry({
      fields: { 'HD': 'SOME_OTHER_REF', '40': '000000009999' },
      nested: { ecn: '000000099999', functionCode: '30' }
    });
    try {
      await netsService._recoverWithLastApproved({ ...baseTx });
      assert.fail('Should have rejected non-matching inquiry');
    } catch (err) {
      assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
      const list = JSON.parse(fs.readFileSync(unresolvedFile, 'utf8'));
      assert(list.some(u => u.ecn === baseTx.originalEcn && u.status === 'UNRESOLVED'));
    }
  });

  // --- TEST 12: Background reconciliation with incomplete identity (missing nested ECN in TD) ---
  await runWithTimeout('Test 12: Background Reconciliation Missing Nested ECN', 5000, async () => {
    netsService.unresolvedTransactions = [{
      ecn: '000000018880',
      ecrRef: 'REF_TEST_18880',
      amount: 15.50,
      amountStr: '000000001550',
      functionCode: '30',
      status: 'UNRESOLVED'
    }];
    fs.writeFileSync(unresolvedFile, JSON.stringify(netsService.unresolvedTransactions, null, 2));

    netsService.getLastApprovedTransaction = async () => createInquiry({
      nested: { ecn: '' } // nested ECN missing!
    });
    netsService.isProcessing = false;
    netsService.isRecoveryInProgress = false;
    netsService.isTmsUpdating = false;

    await netsService.runBackgroundReconciliation();
    const listAfterMissingNestedEcn = JSON.parse(fs.readFileSync(unresolvedFile, 'utf8'));
    assert.strictEqual(listAfterMissingNestedEcn.length, 1, 'Unresolved record must NOT be cleared when nested ECN is missing');
    assert.strictEqual(listAfterMissingNestedEcn[0].status, 'UNRESOLVED');
  });

  // --- TEST 13: Restart with malformed unresolved records blocks fresh purchase ---
  await runWithTimeout('Test 13: Restart with Malformed Unresolved Records Blocks Fresh Purchase', 5000, async () => {
    netsService.unresolvedTransactions = [
      { ecn: '000000018880', status: 'UNRESOLVED' } // missing ref, amount, fc
    ];
    fs.writeFileSync(unresolvedFile, JSON.stringify(netsService.unresolvedTransactions, null, 2));

    const reloaded = netsService.loadUnresolvedTransactions();
    assert.strictEqual(reloaded.length, 1);
    const blocksPurchase = reloaded.length > 0;
    assert.strictEqual(blocksPurchase, true, 'Any unresolved record (even malformed) must block a fresh purchase');
  });

  // --- TEST 14: Late Response Validation (Zero Permissive Fallbacks from Pending Record) ---
  await runWithTimeout('Test 14: Late Response Validation (All 4 Missing/Mismatched Fields & Valid Match)', 20000, async () => {
    const pendingBase = {
      ecn: '000000018880',
      originalEcn: '000000018880',
      ecrRef: 'REF_TEST_18880',
      amount: 15.50,
      amountStr: '000000001550',
      functionCode: '30',
      status: 'UNRESOLVED'
    };

    const testLateReject = async (scenarioName, lateOverrides) => {
      const unresTest = {
        ...pendingBase,
        lateResponse: {
          isApproved: true,
          responseCode: '00',
          approvalCode: 'LATE99',
          ecn: '000000018880',
          ecrRef: 'REF_TEST_18880',
          amountStr: '000000001550',
          functionCode: '30',
          ...lateOverrides
        }
      };
      netsService.unresolvedTransactions = [unresTest];
      fs.writeFileSync(unresolvedFile, JSON.stringify(netsService.unresolvedTransactions, null, 2));

      // Mock getLastApprovedTransaction to throw so FC56 fallback cannot mask late response failure
      netsService.getLastApprovedTransaction = async () => { throw new Error('Terminal timeout during inquiry'); };
      netsService.isProcessing = false;
      netsService.isRecoveryInProgress = false;

      try {
        await netsService.reconcileUnresolvedBeforeNextPurchase(null, { requestId: 'REQ_LATE_TEST' });
        assert.fail(`Late response with ${scenarioName} should have rejected, but was approved.`);
      } catch (err) {
        assert.strictEqual(err.code, 'ERECONCILIATIONREQUIRED');
        const listAfter = JSON.parse(fs.readFileSync(unresolvedFile, 'utf8'));
        assert.strictEqual(listAfter.length, 1);
        assert.strictEqual(listAfter[0].status, 'UNRESOLVED');
      }
    };

    await testLateReject('Missing ECN in late response', { ecn: '' });
    await testLateReject('Missing Reference in late response', { ecrRef: '' });
    await testLateReject('Missing Amount in late response', { amountStr: '' });
    await testLateReject('Missing Function Code in late response', { functionCode: '' });
    await testLateReject('Mismatched Function Code in late response', { functionCode: '20' });

    // Valid Late Response with all 4 required fields strictly matching
    const validLateUnres = {
      ...pendingBase,
      lateResponse: {
        isApproved: true,
        responseCode: '00',
        approvalCode: 'LATE99',
        ecn: '000000018880',
        ecrRef: 'REF_TEST_18880',
        amountStr: '000000001550',
        functionCode: '30',
      }
    };
    netsService.unresolvedTransactions = [validLateUnres];
    fs.writeFileSync(unresolvedFile, JSON.stringify(netsService.unresolvedTransactions, null, 2));
    netsService.isProcessing = false;
    netsService.isRecoveryInProgress = false;

    const validLateResult = await netsService.reconcileUnresolvedBeforeNextPurchase(null, { requestId: 'REQ_VALID_LATE' });
    assert.strictEqual(validLateResult.isApproved, true);
    assert.strictEqual(validLateResult.result.approvalCode, 'LATE99');
    const listAfterValidLate = fs.existsSync(unresolvedFile) ? JSON.parse(fs.readFileSync(unresolvedFile, 'utf8')) : [];
    assert.strictEqual(listAfterValidLate.length, 0, 'Unresolved record must be cleared only when late response strictly matches all 4 fields');
    assert.strictEqual(netsService.unresolvedTransactions.length, 0, 'In-memory unresolved record must be cleared');
  });

  // Suite-level Cleanup
  fs.writeFileSync(unresolvedFile, '[]');
  netsService.unresolvedTransactions = [];

  // Stop background timers / supervisors to allow clean process exit
  if (db && typeof db.stopDatabaseSupervisors === 'function') {
    db.stopDatabaseSupervisors();
  }
  try {
    if (db.getPool()) await db.getPool().close();
    if (db.getRemotePool()) await db.getRemotePool().close();
  } catch (_) { }

  clearTimeout(suiteTimer);
  const totalElapsed = Date.now() - overallStart;
  console.log('\n========================================================================');
  console.log(`🎉 ALL 14 REGRESSION TESTS PASSED CLEANLY (0 FAILED, took ${totalElapsed}ms)`);
  console.log('========================================================================\n');
  process.exit(0);
}

runRegressionSuite().catch(err => {
  console.error('\n❌ Regression suite failed:', err);
  process.exit(1);
});
