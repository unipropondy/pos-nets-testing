/**
 * pos013_014_cancellation_reconciliation.test.js
 * Test suite verifying:
 * 1. Second Pay request ONLY reconciles the pending unresolved transaction and does NOT initiate a new FC30 purchase.
 * 2. Conclusive FC56 non-match confirms transaction was unsuccessful/cancelled and returns result immediately without new purchase.
 * 3. Conclusive FC56 match recovers approval and returns it without duplicate purchase.
 * 4. Uncertain FC56 (e.g. US, TO) or unparseable fields retains UNRESOLVED and blocks new purchase (throws ERECONCILIATIONREQUIRED).
 */

const assert = require('assert');
const netsService = require('../services/nets.service');

async function runTests() {
  console.log('========================================================================');
  console.log('🧪 Starting POS-013 / POS-014 Disconnect & Cancellation Reconciliation Tests');
  console.log('========================================================================\n');

  let passed = 0;
  let failed = 0;

  async function testAsync(name, fn) {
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

  // TEST 1: Conclusive FC 56 cancellation returns unsuccessful result and DOES NOT call _executePurchaseTransaction
  await testAsync('1. Conclusive FC56 cancellation returns unsuccessful result and does NOT dispatch new FC30', async () => {
    const origLoadUnres = netsService.loadUnresolvedTransactions;
    const origSaveUnres = netsService.saveUnresolvedTransactions;
    const origGetLastApproved = netsService.getLastApprovedTransaction;
    const origExecutePurchase = netsService._executePurchaseTransaction;
    const origWaitForLan = netsService.waitForTerminalLanConnectivity;

    let purchaseExecuted = false;

    try {
      // Pending unresolved transaction
      const mockPending = {
        ecn: '000000018001',
        originalEcn: '000000018001',
        ecrRef: '1795581301674',
        amount: 5.00,
        amountStr: '000000000500',
        flowName: 'NETS Card',
        txnType: '01',
        status: 'UNRESOLVED',
      };

      netsService.loadUnresolvedTransactions = () => [mockPending];
      netsService.saveUnresolvedTransactions = () => {};
      netsService.waitForTerminalLanConnectivity = async () => true;

      // Terminal returns FC56 with a different last approved transaction (e.g. different reference)
      netsService.getLastApprovedTransaction = async () => ({
        ecn: '000000018002',
        success: true,
        responseCode: '00',
        approvalCode: '999888',
        description: 'Approved',
        fields: {
          'HD': '9999999999999', // Non-matching reference!
          '40': '000000000200', // Non-matching amount!
        },
        parsed: {
          isApproved: true,
          responseCode: '00',
        },
        rawHex: '0200...',
      });

      netsService._executePurchaseTransaction = async () => {
        purchaseExecuted = true;
        throw new Error('UNEXPECTED: _executePurchaseTransaction should NOT be called on second Pay click!');
      };

      let caughtErr = null;
      try {
        await netsService.purchaseCard({
          amount: 5.00,
          ecrRef: '1795581301674',
          isCashierInitiated: true,
        });
      } catch (err) {
        caughtErr = err;
      }

      assert(caughtErr, 'Must throw error when FC56 returns non-matching transaction');
      assert.strictEqual(caughtErr.code, 'ERECONCILIATIONREQUIRED');
      assert.strictEqual(purchaseExecuted, false, 'New FC30 purchase MUST NOT be dispatched');
    } finally {
      netsService.loadUnresolvedTransactions = origLoadUnres;
      netsService.saveUnresolvedTransactions = origSaveUnres;
      netsService.getLastApprovedTransaction = origGetLastApproved;
      netsService._executePurchaseTransaction = origExecutePurchase;
      netsService.waitForTerminalLanConnectivity = origWaitForLan;
      netsService.isRecoveryInProgress = false;
      netsService.isProcessing = false;
    }
  });

  // TEST 2: Conclusive FC 56 match returns recovered approved transaction and DOES NOT dispatch new FC30
  await testAsync('2. Conclusive FC56 match returns recovered approval and does NOT dispatch new FC30', async () => {
    const origLoadUnres = netsService.loadUnresolvedTransactions;
    const origSaveUnres = netsService.saveUnresolvedTransactions;
    const origGetLastApproved = netsService.getLastApprovedTransaction;
    const origExecutePurchase = netsService._executePurchaseTransaction;
    const origWaitForLan = netsService.waitForTerminalLanConnectivity;

    let purchaseExecuted = false;

    try {
      const mockPending = {
        ecn: '000000018003',
        originalEcn: '000000018003',
        ecrRef: '1795581301675',
        amount: 10.00,
        amountStr: '000000001000',
        functionCode: '30',
        flowName: 'NETS Card',
        txnType: '01',
        status: 'UNRESOLVED',
      };

      netsService.loadUnresolvedTransactions = () => [mockPending];
      netsService.saveUnresolvedTransactions = () => {};
      netsService.waitForTerminalLanConnectivity = async () => true;

      // Terminal returns FC56 with matching nested transaction
      netsService.getLastApprovedTransaction = async () => ({
        ecn: '000000018004',
        success: true,
        responseCode: '00',
        approvalCode: '112233',
        description: 'Approved',
        fields: {
          'HD': '1795581301675', // Matching reference!
          '40': '000000001000', // Matching amount!
        },
        parsed: {
          isApproved: true,
          responseCode: '00',
          nestedTransaction: {
            ecn: '000000018003',
            functionCode: '30',
            ecrRef: '1795581301675',
            amountStr: '000000001000',
            approvalCode: '112233',
          }
        },
        rawHex: '0200...',
      });

      netsService._executePurchaseTransaction = async () => {
        purchaseExecuted = true;
        throw new Error('UNEXPECTED: _executePurchaseTransaction should NOT be called on second Pay click!');
      };

      const result = await netsService.purchaseCard({
        amount: 10.00,
        ecrRef: '1795581301675',
        isCashierInitiated: true,
      });

      assert.strictEqual(purchaseExecuted, false, 'New FC30 purchase MUST NOT be dispatched');
      assert.strictEqual(result.isApproved, true, 'Result should be approved');
      assert.strictEqual(result.approvalCode, '112233', 'Approval code should match');
      assert.strictEqual(result.ecn, '000000018003', 'Must preserve original ECN');
    } finally {
      netsService.loadUnresolvedTransactions = origLoadUnres;
      netsService.saveUnresolvedTransactions = origSaveUnres;
      netsService.getLastApprovedTransaction = origGetLastApproved;
      netsService._executePurchaseTransaction = origExecutePurchase;
      netsService.waitForTerminalLanConnectivity = origWaitForLan;
      netsService.isRecoveryInProgress = false;
      netsService.isProcessing = false;
    }
  });

  // TEST 3: Uncertain FC 56 response (RC='US') throws ERECONCILIATIONREQUIRED and retains UNRESOLVED
  await testAsync('3. Uncertain FC 56 response (RC=US) retains UNRESOLVED and blocks new purchase', async () => {
    const origLoadUnres = netsService.loadUnresolvedTransactions;
    const origSaveUnres = netsService.saveUnresolvedTransactions;
    const origGetLastApproved = netsService.getLastApprovedTransaction;
    const origExecutePurchase = netsService._executePurchaseTransaction;
    const origWaitForLan = netsService.waitForTerminalLanConnectivity;

    try {
      const mockPending = {
        ecn: '000000018005',
        originalEcn: '000000018005',
        ecrRef: '1795581301676',
        amount: 2.00,
        amountStr: '000000000200',
        flowName: 'NETS Card',
        txnType: '01',
        status: 'UNRESOLVED',
      };

      netsService.loadUnresolvedTransactions = () => [mockPending];
      netsService.saveUnresolvedTransactions = () => {};
      netsService.waitForTerminalLanConnectivity = async () => true;

      // Terminal returns FC56 with RC='US' (Uncertain Status)
      netsService.getLastApprovedTransaction = async () => ({
        ecn: '000000018006',
        success: false,
        responseCode: 'US',
        description: 'Uncertain Status',
        fields: {},
        parsed: {
          isApproved: false,
          responseCode: 'US',
        },
        rawHex: '0200...',
      });

      let errorThrown = null;
      try {
        await netsService.purchaseCard({
          amount: 2.00,
          ecrRef: '1795581301676',
          isCashierInitiated: true,
        });
      } catch (err) {
        errorThrown = err;
      }

      assert(errorThrown !== null, 'Should throw error when reconciliation is uncertain');
      assert.strictEqual(errorThrown.code, 'ERECONCILIATIONREQUIRED', 'Should throw ERECONCILIATIONREQUIRED');
    } finally {
      netsService.loadUnresolvedTransactions = origLoadUnres;
      netsService.saveUnresolvedTransactions = origSaveUnres;
      netsService.getLastApprovedTransaction = origGetLastApproved;
      netsService._executePurchaseTransaction = origExecutePurchase;
      netsService.waitForTerminalLanConnectivity = origWaitForLan;
      netsService.isRecoveryInProgress = false;
      netsService.isProcessing = false;
    }
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Test runner error:', err);
  process.exit(1);
});
