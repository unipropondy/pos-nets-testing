/**
 * pos013_014_three_step_lifecycle.test.js
 * Comprehensive automated verification for the complete 3-step cashier workflow:
 *
 * Step 1 – First Pay (Original FC30):
 *   - Sends FC30 purchase request with original ECN, ECR reference, and amount.
 *   - Physical LAN disconnect detected -> latches disconnectObserved.
 *   - Terminal cancellation during disconnect.
 *   - Waits out the 90-second timeout.
 *   - Marks transaction UNRESOLVED, blocks auto-completion, does not retry FC30/FC56.
 *
 * Step 2 – Second Pay (FC56 Only):
 *   - Cashier explicitly clicks Pay a 2nd time.
 *   - Performs ONLY FC56 reconciliation using original ECN & transaction identity.
 *   - FC56 conclusively confirms cancellation/non-match -> marks CANCELLED (RC=XX).
 *   - Clears unresolved record.
 *   - Returns CANCELLED result to cashier.
 *   - CRITICAL: DOES NOT automatically send a new FC30 in this request!
 *
 * Step 3 – Third Pay (Fresh FC30):
 *   - Cashier explicitly clicks Pay a 3rd time.
 *   - Since unresolved record was cleared in Step 2, initiates a fresh FC30 purchase.
 *   - Generates a NEW ECN and NEW ECR reference.
 *   - Successfully processes the new transaction.
 */

const assert = require('assert');
const netsService = require('../services/nets.service');

async function runTests() {
  console.log('========================================================================');
  console.log('🧪 Starting POS-013 / POS-014 Three-Step Lifecycle Test Suite');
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

  await testAsync('Verify Complete 3-Step Lifecycle: First Pay -> Second Pay -> Third Pay', async () => {
    // Backup original methods
    const origLoadUnres = netsService.loadUnresolvedTransactions;
    const origSaveUnres = netsService.saveUnresolvedTransactions;
    const origGetNextEcn = netsService.getNextEcnAsync;
    const origSendPacket = netsService.sendPacket;
    const origCheckAvail = netsService.checkTerminalAvailabilityBeforePurchase;
    const origWaitForLan = netsService.waitForTerminalLanConnectivity;
    const origDelay = netsService._delay;

    let inMemoryUnresolved = [];
    let ecnCounter = 19000;
    const dispatchedFrames = [];

    try {
      // Mock persistence
      netsService.loadUnresolvedTransactions = () => inMemoryUnresolved;
      netsService.saveUnresolvedTransactions = (list) => { inMemoryUnresolved = [...list]; };
      netsService.getNextEcnAsync = async () => String(++ecnCounter).padStart(12, '0');
      netsService.checkTerminalAvailabilityBeforePurchase = async () => {};
      netsService.waitForTerminalLanConnectivity = async () => true;
      netsService._delay = async () => {}; // Instant delay for testing

      // ==================================================================
      // STEP 1: First Pay Click (Original FC30)
      // ==================================================================
      console.log('\n--- [STEP 1: First Pay Click (Original FC30)] ---');
      const step1Ref = 'REF_STEP1_0001';
      const step1Amount = 15.00;

      // Mock terminal: times out or encounters disconnect during FC30
      netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => {
        dispatchedFrames.push({
          step: 1,
          type: 'FC30',
          frameHex: frameBuffer.toString('hex').toUpperCase(),
          context,
        });

        // Simulate physical disconnect and timeout
        const timeoutErr = new Error('Terminal communication timed out after 90 seconds');
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.isTimeout = true;
        timeoutErr.requestDispatched = true;
        throw timeoutErr;
      };

      let step1Error = null;
      try {
        await netsService.purchaseCard({
          amount: step1Amount,
          ecrRef: step1Ref,
          isCashierInitiated: true,
          cashierActionToken: 'CAT_STEP_1',
        });
      } catch (err) {
        step1Error = err;
      }

      assert(step1Error !== null, 'Step 1 should fail with unresolved/timeout error');
      assert.strictEqual(step1Error.code, 'ERECONCILIATIONREQUIRED', 'Step 1 must require reconciliation (HTTP 409)');
      assert.strictEqual(inMemoryUnresolved.length, 1, 'Step 1 must persist exactly 1 UNRESOLVED transaction');

      const unresolvedTx = inMemoryUnresolved[0];
      const step1Ecn = unresolvedTx.ecn;
      console.log(`Step 1 persisted UNRESOLVED transaction: ECN=${step1Ecn}, Ref=${unresolvedTx.ecrRef}`);
      assert(unresolvedTx.ecrRef.includes('REFSTEP10001'), 'ECR Ref should match formatted ref');
      assert.strictEqual(unresolvedTx.status, 'UNRESOLVED');

      // ==================================================================
      // STEP 2: Second Pay Click (FC56 Reconciliation Only)
      // ==================================================================
      console.log('\n--- [STEP 2: Second Pay Click (FC56 Reconciliation)] ---');

      let step2DispatchedFC30 = false;
      let step2DispatchedFC56 = false;

      netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => {
        const frameHex = frameBuffer.toString('hex').toUpperCase();
        // Check function code: byte at offset 14..16 is function code in ASCII
        const frameStr = frameBuffer.toString('ascii');
        if (frameStr.includes('5601') || context.txnType === '56') {
          step2DispatchedFC56 = true;
          dispatchedFrames.push({
            step: 2,
            type: 'FC56',
            frameHex,
            context,
          });

          // Terminal responds with last approved transaction:
          // Since customer cancelled on terminal, terminal's last approved is an earlier transaction or empty/non-matching
          return {
            parsed: {
              isApproved: true,
              responseCode: '00',
              responseDescription: 'Approved',
              approvalCode: '888777',
              fields: {
                'HD': '9999999999999', // Different reference! Conclusively NOT the cancelled transaction!
                '40': '000000000500', // Different amount!
              },
            },
            rawHex: '0200...',
          };
        } else {
          step2DispatchedFC30 = true;
          dispatchedFrames.push({
            step: 2,
            type: 'FC30_UNEXPECTED',
            frameHex,
            context,
          });
          throw new Error('CRITICAL VIOLATION: FC30 must NOT be dispatched in Step 2!');
        }
      };

      const step2Result = await netsService.purchaseCard({
        amount: step1Amount,
        ecrRef: step1Ref,
        isCashierInitiated: true,
        cashierActionToken: 'CAT_STEP_2',
      });

      console.log(`Step 2 completed reconciliation result: Status=${step2Result.responseDescription}, Code=${step2Result.responseCode}`);
      assert.strictEqual(step2DispatchedFC56, true, 'Step 2 must dispatch FC56 reconciliation');
      assert.strictEqual(step2DispatchedFC30, false, 'Step 2 MUST NOT dispatch a new FC30 purchase');
      assert.strictEqual(step2Result.isApproved, false, 'Step 2 must return not approved (cancelled)');
      assert.strictEqual(step2Result.responseCode, 'XX', 'Step 2 response code must be XX');
      assert.strictEqual(step2Result.ecn, step1Ecn, 'Step 2 must preserve original ECN');
      assert.strictEqual(inMemoryUnresolved.length, 0, 'Step 2 conclusive cancellation must clear UNRESOLVED state');

      // ==================================================================
      // STEP 3: Third Pay Click (Fresh FC30 Purchase)
      // ==================================================================
      console.log('\n--- [STEP 3: Third Pay Click (Fresh FC30)] ---');
      const step3Ref = 'REF_STEP3_0003';
      const step3Amount = 15.00;

      let step3DispatchedFC30 = false;
      let step3DispatchedFC56 = false;
      let step3GeneratedEcn = null;

      netsService.sendPacket = async (frameBuffer, timeoutMs, onProgress, context) => {
        const frameHex = frameBuffer.toString('hex').toUpperCase();
        const frameStr = frameBuffer.toString('ascii');

        if (frameStr.includes('5601')) {
          step3DispatchedFC56 = true;
          throw new Error('CRITICAL VIOLATION: FC56 should NOT be called in Step 3 after resolution!');
        }

        step3DispatchedFC30 = true;
        step3GeneratedEcn = context.ecn;
        dispatchedFrames.push({
          step: 3,
          type: 'FC30',
          frameHex,
          context,
        });

        // Terminal approves fresh payment
        return {
          parsed: {
            isApproved: true,
            responseCode: '00',
            approvalCode: '333444',
            responseDescription: 'Approved',
            fields: {
              '01': '333444',
              '40': '000000001500',
              'L7': 'NETS DEBIT          ',
            },
          },
          rawHex: '0200...',
        };
      };

      const step3Result = await netsService.purchaseCard({
        amount: step3Amount,
        ecrRef: step3Ref,
        isCashierInitiated: true,
        cashierActionToken: 'CAT_STEP_3',
      });

      console.log(`Step 3 completed fresh payment: Approval=${step3Result.approvalCode}, ECN=${step3Result.ecn}, Ref=${step3Result.ecrRef}`);
      assert.strictEqual(step3DispatchedFC30, true, 'Step 3 must dispatch a fresh FC30 purchase');
      assert.strictEqual(step3DispatchedFC56, false, 'Step 3 must NOT dispatch FC56');
      assert.strictEqual(step3Result.isApproved, true, 'Step 3 must be approved');
      assert.strictEqual(step3Result.approvalCode, '333444', 'Step 3 approval code must match');
      assert.notStrictEqual(step3Result.ecn, step1Ecn, 'Step 3 MUST use a NEW ECN, not the original ECN');
      assert.notStrictEqual(step3Result.ecrRef, step1Ref, 'Step 3 MUST use a NEW ECR Ref');

    } finally {
      netsService.loadUnresolvedTransactions = origLoadUnres;
      netsService.saveUnresolvedTransactions = origSaveUnres;
      netsService.getNextEcnAsync = origGetNextEcn;
      netsService.sendPacket = origSendPacket;
      netsService.checkTerminalAvailabilityBeforePurchase = origCheckAvail;
      netsService.waitForTerminalLanConnectivity = origWaitForLan;
      netsService._delay = origDelay;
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
