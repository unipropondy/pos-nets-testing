const netsEcr2Prime = require('./nets.service');
const NetsEcr3BridgeService = require('./netsEcr3Bridge.service');

const ecr3Bridge = new NetsEcr3BridgeService(() => netsEcr2Prime.config);

const ECR3_CANONICAL_MODES = new Set(['NETS_CARDS', 'NETS_QR', 'NETS_FLASHPAY']);

function normalizePaymentMode(mode) {
  return String(mode || '').trim().toUpperCase();
}

function isEcr3Mode(mode) {
  return ECR3_CANONICAL_MODES.has(normalizePaymentMode(mode));
}

function getTerminalType() {
  const t = String(netsEcr2Prime.config?.terminalType || 'ECR2_PRIME').trim().toUpperCase();
  return t === 'ECR3' ? 'ECR3' : 'ECR2_PRIME';
}

async function getReadiness() {
  if (getTerminalType() === 'ECR3') {
    return await ecr3Bridge.getReadiness();
  }
  return null;
}

async function logon() {
  if (getTerminalType() === 'ECR3') {
    return await ecr3Bridge.logon();
  }
  return await netsEcr2Prime.logon();
}

async function resetSequence() {
  return await ecr3Bridge.resetSequence();
}

async function executePayment({ mode, purchaseOpts }) {
  const norm = normalizePaymentMode(mode);
  if (isEcr3Mode(norm)) {
    console.log(`[ECR3_ROUTE_SELECTED] Mode=${norm}, Amount=${purchaseOpts.amount}, ECRRef=${purchaseOpts.ecrRef}`);
    return await ecr3Bridge.executePayment({
      mode: norm,
      amount: purchaseOpts.amount,
      ecrRef: purchaseOpts.ecrRef,
    });
  }

  console.log(`[ECR2_PRIME_ROUTE_SELECTED] Mode=${norm || 'DEFAULT'}, Amount=${purchaseOpts.amount}, ECRRef=${purchaseOpts.ecrRef}`);
  if (norm === 'NETS CREDIT CARD' || norm === 'NETSCREDITCARD' || norm === 'NETSCREDIT') {
    return await netsEcr2Prime.purchaseCreditCard(purchaseOpts);
  }
  if (norm === 'NETS QR' || norm === 'NETSQR') {
    return await netsEcr2Prime.purchaseQr(purchaseOpts);
  }
  if (norm === 'NETS FLASHPAY' || norm === 'NETSFLASHPAY' || norm === 'FLASHPAY') {
    return await netsEcr2Prime.purchaseFlashPay(purchaseOpts);
  }
  return await netsEcr2Prime.purchaseCard(purchaseOpts);
}

module.exports = {
  ECR3_CANONICAL_MODES,
  normalizePaymentMode,
  isEcr3Mode,
  getTerminalType,
  getReadiness,
  logon,
  resetSequence,
  executePayment,
  ecr2Prime: netsEcr2Prime,
  ecr3Bridge,
};
