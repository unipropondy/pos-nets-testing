const assert = require('assert');
const express = require('express');
const http = require('http');
const { NetsService, COMM_STATES } = require('../services/nets.service');
const netsProtocol = require('../utils/netsProtocol');

async function runTests() {
  const netsService = new NetsService();

  // Save originals and current persisted unresolved list
  const origLoadUnres = netsService.loadUnresolvedTransactions.bind(netsService);
  const origSaveUnres = netsService.saveUnresolvedTransactions.bind(netsService);
  const origGetNextEcn = netsService.getNextEcnAsync.bind(netsService);
  const origSendPacket = netsService.sendPacket.bind(netsService);
  const origProbe = netsService.probeTerminalTcpConnection.bind(netsService);
  const origCheckAvail = netsService.checkTerminalAvailabilityBeforePurchase.bind(netsService);
  const origDelay = netsService._delay.bind(netsService);
  const origRecordAudit = netsService.recordAuditHistory.bind(netsService);

  let memUnres = [];
  let ecnSeq = 18500;

  function resetMocks() {
    memUnres = [];
    netsService.isProcessing = false;
    netsService.isRecoveryInProgress = false;
    netsService.isCommRecoveryInProgress = false;
    netsService._commRecoveryPromise = null;
    netsService.lastRecoveryTcpConfirmed = false;
    netsService.loadUnresolvedTransactions = () => [...memUnres];
    netsService.saveUnresolvedTransactions = (list) => { memUnres = [...list]; };
    netsService.getNextEcnAsync = async () => String(++ecnSeq).padStart(12, '0');
    netsService._delay = async () => {};
    netsService.recordAuditHistory = () => {};
    netsService.checkTerminalAvailabilityBeforePurchase = async () => {};
  }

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

  try {
    // -------------------------------------------------------------------------
    // Test 1: Official POS-013/014 Sequence — LAN drops during FC30 -> waits
    // financial timeout -> LAN reconnects (TCP up) while FC55 would time out ->
    // bypasses FC55 readiness gate cleanly -> dispatches FC56 -> strict match ->
    // auto-reconciles APPROVED with exact UI progress messages and zero tap/retry prompts.
    // -------------------------------------------------------------------------
    await test('1. FC30 ECONNRESET + LAN reconnect -> FC56 dispatches without FC55 readiness & reconciles APPROVED', async () => {
      resetMocks();
      netsService.config.financialTimeoutMs = 60;
      netsService.config.autoRetryWithSameEcn = false;
      netsService.config.lastApprovedQueryOnTimeout = true;
      netsService.config.recoveryInitialDelayMs = 10;
      netsService.config.recoveryLanMaxWaitMs = 5000;

      let probeCount = 0;
      netsService.probeTerminalTcpConnection = async () => {
        probeCount++;
        return true; // LAN reconnected over TCP port 3000
      };

      const dispatchedFcs = [];
      const progressEvents = [];
      let origEcnCaptured = null;
      const targetRef = '1796110000123';

      netsService.sendPacket = async (buf, timeoutMs, onProgress, context = {}) => {
        const parsed = netsProtocol.parseNetsFrame(buf);
        dispatchedFcs.push(parsed.functionCode);

        if (parsed.functionCode === '55') {
          throw new Error('BUG: FC55 must NOT block automatic FC56 reconciliation after TCP reconnect');
        }

        if (parsed.functionCode === '30') {
          origEcnCaptured = parsed.ecn;
          const sockErr = new Error('read ECONNRESET - LAN unplugged while awaiting card receipt');
          sockErr.code = 'ECONNRESET';
          sockErr.requestDispatched = true;
          throw sockErr;
        }

        if (parsed.functionCode === '56') {
          assert.strictEqual(parsed.ecn, origEcnCaptured, 'FC56 attempt 1 should reuse original ECN');
          if (onProgress) {
            onProgress({ status: 'recovering', message: 'Checking Previous Transaction...' });
          }
          return {
            parsed: {
              ecn: parsed.ecn,
              functionCode: '56',
              responseCode: '00',
              isApproved: true,
              approvalCode: '554088',
              fields: {
                '01': '554088',
                'HC': '00',
                'HD': targetRef,
                '40': '000000001000',
                '65': '000366',
                'D3': 'RRN000366',
              },
              nestedTransaction: {
                ecn: origEcnCaptured,
                functionCode: '30',
              },
            },
            rawHex: '0056',
          };
        }

        throw new Error(`Unexpected FC ${parsed.functionCode}`);
      };

      const result = await netsService.purchaseCard({
        amount: 10.0,
        ecrRef: targetRef,
        onProgress: (ev) => progressEvents.push(ev),
      });

      assert.strictEqual(result.isApproved, true);
      assert.strictEqual(result.recovered, true);
      assert.ok((result.approvalReason || '').includes('FC 56'), 'Must confirm recovery via FC 56');
      assert.strictEqual(result.approvalCode, '554088');
      assert.strictEqual(result.ecn, origEcnCaptured);
      assert.strictEqual(memUnres.length, 0, 'UNRESOLVED must be cleared after authoritative match');
      assert.ok(probeCount >= 1, 'TCP reachability must have been probed');
      assert.deepStrictEqual(dispatchedFcs, ['30', '56'], 'Only FC30 then FC56 should be dispatched; never FC55 blocking or second FC30');
      assert.notStrictEqual(netsService.commState, COMM_STATES.READY, 'commState must stay non-READY until FC55 verifies new-payment readiness');

      const messages = progressEvents.map(e => e.message);
      assert.ok(messages.includes('Reconnecting to NETS Terminal...'), 'Must emit Reconnecting to NETS Terminal...');
      assert.ok(messages.includes('Checking Previous Transaction...'), 'Must emit Checking Previous Transaction...');
      assert.ok(messages.includes('Reconciling Payment...'), 'Must emit Reconciling Payment...');
      const recStartIdx = messages.indexOf('Reconnecting to NETS Terminal...');
      const postRecMessages = messages.slice(recStartIdx);
      assert.ok(!postRecMessages.some(m => /tap.*card|Retry Payment/i.test(m)), 'Must NEVER show tap card or Retry Payment during reconciliation');
    });

    // -------------------------------------------------------------------------
    // Test 2: After FC56 reconciliation with commState non-READY, new payment
    // readiness gate MUST still require FC55 RC=00 before proceeding.
    // -------------------------------------------------------------------------
    await test('2. New payment after non-READY recovery still enforces FC55 readiness check', async () => {
      netsService.checkTerminalAvailabilityBeforePurchase = origCheckAvail;
      netsService.setCommState(COMM_STATES.TCP_REACHABLE);

      let fc55Checked = false;
      netsService.sendPacket = async (buf) => {
        const parsed = netsProtocol.parseNetsFrame(buf);
        if (parsed.functionCode === '55') {
          fc55Checked = true;
          const err = new Error('Terminal communication timed out after 5 seconds');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        throw new Error(`New purchase must not send FC ${parsed.functionCode} before FC55 RC=00`);
      };

      let caught = null;
      try {
        await netsService.checkTerminalAvailabilityBeforePurchase('NETS Card');
      } catch (err) {
        caught = err;
      }

      assert.ok(caught, 'Must block new purchase when commState is non-READY (TCP_REACHABLE)');
      assert.strictEqual(fc55Checked, false, 'Pre-flight state gate blocks payment cleanly until READY');
      assert.strictEqual(caught.code, 'ECOMMUNICATIONNOTREADY');
    });

    // -------------------------------------------------------------------------
    // Test 3: POS-014 Same-ECN strict identity verification rejects mismatched ECN/Ref/Amt/FC
    // -------------------------------------------------------------------------
    await test('3. POS-014 Same-ECN rejects mismatched Ref/ECN and preserves UNRESOLVED', async () => {
      resetMocks();
      netsService.probeTerminalTcpConnection = async () => true;
      netsService.config.recoveryInitialDelayMs = 10;
      netsService.config.recoveryMaxRetries = 0;

      const origEcn = '000000018555';
      const origRef = '1796110000999';
      memUnres = [{
        ecn: origEcn,
        originalEcn: origEcn,
        ecrRef: origRef,
        amount: 12.0,
        amountStr: '000000001200',
        flowName: 'NETS Card',
        txnType: '01',
        status: 'UNRESOLVED',
      }];

      netsService.sendPacket = async () => ({
        parsed: {
          ecn: origEcn,
          functionCode: '30',
          responseCode: '00',
          isApproved: true,
          approvalCode: 'WRONG1',
          fields: {
            '01': 'WRONG1',
            'HC': '00',
            'HD': 'DIFFERENT_REF',
            '40': '000000001200',
          },
        },
        rawHex: '0030',
      });

      let mismatchErr = null;
      try {
        await netsService._recoverWithSameEcn({
          originalEcn: origEcn,
          refNum: origRef,
          amount: 12.0,
          amountStr: '000000001200',
          flowName: 'NETS Card',
          txnType: '01',
          initialError: new Error('ECONNRESET'),
        });
      } catch (err) {
        mismatchErr = err;
      }

      assert.ok(mismatchErr, 'Mismatched Same-ECN response must throw');
      assert.strictEqual(mismatchErr.code, 'ERECONCILIATIONREQUIRED');
      assert.strictEqual(memUnres.length, 1, 'UNRESOLVED must be preserved on mismatch');
    });

    // -------------------------------------------------------------------------
    // Test 4: Express route returns exact UI text "Transaction Status Unknown - Requires Reconciliation"
    // -------------------------------------------------------------------------
    await test('4. Express NETS payment route returns exact "Transaction Status Unknown - Requires Reconciliation"', async () => {
      const singletonNets = require('../services/nets.service');
      const netsRouter = require('../routes/nets');
      const app = express();
      app.use(express.json());
      app.use('/api/nets', netsRouter);

      const origPurchaseCard = singletonNets.purchaseCard.bind(singletonNets);
      const origLoad = singletonNets.loadUnresolvedTransactions.bind(singletonNets);
      singletonNets.loadUnresolvedTransactions = () => [];
      singletonNets.purchaseCard = async () => {
        const err = new Error('Uncertain outcome');
        err.code = 'ERECONCILIATIONREQUIRED';
        err.isUncertain = true;
        err.originalEcn = '000000018599';
        throw err;
      };

      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/nets/card-payment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount: 5.0, ecrRef: '1796110000555', isCashierInitiated: true }),
        });
        const body = await res.json();
        assert.strictEqual(res.status, 409);
        assert.strictEqual(body.error, 'Transaction Status Unknown - Requires Reconciliation');
      } finally {
        singletonNets.purchaseCard = origPurchaseCard;
        singletonNets.loadUnresolvedTransactions = origLoad;
        await new Promise((resolve) => server.close(resolve));
      }
    });
  } finally {
    netsService.loadUnresolvedTransactions = origLoadUnres;
    netsService.saveUnresolvedTransactions = origSaveUnres;
    netsService.getNextEcnAsync = origGetNextEcn;
    netsService.sendPacket = origSendPacket;
    netsService.probeTerminalTcpConnection = origProbe;
    netsService.checkTerminalAvailabilityBeforePurchase = origCheckAvail;
    netsService._delay = origDelay;
    netsService.recordAuditHistory = origRecordAudit;
  }

  console.log(`\n🏁 Result: ${passed} Passed, ${failed} Failed out of ${passed + failed} Tests.`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
