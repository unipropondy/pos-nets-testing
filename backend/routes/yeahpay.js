// DEMO_2026_PONDY/backend/routes/yeahpay.js

const express = require('express');
const router = express.Router();
const sql = require('mssql');
const { getPool } = require('../config/db');
const YeahPayService = require('../services/yeahpay.service');  // ✅ Class

const FIXED_APP_ID = process.env.APP_ID || 'bin38m42efz4ta6f';

// ✅ CREATE INSTANCE with config
const yeahpayService = new YeahPayService();

function broadcastTerminalStatus(io, tableId, amount, isCardOrMethod, result, isSplit, splitRowId) {
    if (!io) return;
    const targetTableId = tableId || "COUNTER";
    
    let status = "failed";
    let message = "";
    const responseCode = result.code;
    
    if (result.success) {
        status = "success";
        message = `✅ $${parseFloat(amount).toFixed(2)} paid successfully`;
    } else if (result.pending) {
        status = "pending";
        message = `⏳ Payment pending customer confirmation`;
    } else if (responseCode === -1027) {
        status = "cancelled";
        message = `❌ Transaction cancelled on terminal`;
    } else if (responseCode === -1028 || responseCode === -1008) {
        status = "failed";
        message = `⏰ Transaction timeout`;
    } else {
        status = "failed";
        message = `❌ ${result.msg || result.error || 'Payment declined'}`;
    }

    const method = typeof isCardOrMethod === 'string'
        ? isCardOrMethod
        : (isCardOrMethod ? 'YEAHPAY CARD' : 'YEAHPAY PAYNOW');

    console.log(`🔌 [Server] Broadcasting terminal sync for Table ${targetTableId} → Status: ${status}`);
    io.emit("terminal_payment_sync", {
        tableId: targetTableId,
        session: {
            tableId: targetTableId,
            status,
            message,
            method,
            total: parseFloat(amount) || 0,
            isSplit: !!isSplit,
            splitRowId
        }
    });
}

// YeahPay PayNow Payment
router.post('/paynow-payment', async (req, res) => {
    try {
        const { amount, deviceSn, salt, tableId, isSplit, splitRowId } = req.body;
        
        console.log('📱 YeahPay PayNow:', { amount, deviceSn, salt: salt ? 'Yes' : 'No', tableId });
        
        if (!deviceSn) {
            return res.status(400).json({ 
                success: false, 
                code: -1, 
                msg: 'DeviceSN is required' 
            });
        }
        
        // ✅ Call method on INSTANCE
        const result = await yeahpayService.processPayNowPayment({
            amount, 
            deviceSn, 
            salt, 
            appId: FIXED_APP_ID
        });
        
        console.log('📤 YeahPay Result:', result);
        
        // Broadcast the status via socket
        broadcastTerminalStatus(req.io, tableId, amount, false, result, isSplit, splitRowId);
        
        res.json(result);
        
    } catch (error) {
        console.error('❌ YeahPay Error:', error);
        
        const failResult = { success: false, code: -1, msg: error.message };
        broadcastTerminalStatus(req.io, req.body.tableId, req.body.amount, false, failResult, req.body.isSplit, req.body.splitRowId);
        
        res.status(500).json(failResult);
    }
});

// YeahPay Card Payment
router.post('/card-payment', async (req, res) => {
    try {
        const { amount, deviceSn, salt, tableId, isSplit, splitRowId } = req.body;
        
        console.log('💳 YeahPay Card:', { amount, deviceSn, tableId });
        
        if (!deviceSn) {
            return res.status(400).json({ 
                success: false, 
                code: -1, 
                msg: 'DeviceSN is required' 
            });
        }
        
        // ✅ Call method on INSTANCE
        const result = await yeahpayService.processCardPayment({
            amount, 
            deviceSn, 
            salt, 
            appId: FIXED_APP_ID
        });
        
        // Broadcast the status via socket
        broadcastTerminalStatus(req.io, tableId, amount, true, result, isSplit, splitRowId);
        
        res.json(result);
    } catch (error) {
        const failResult = { success: false, code: -1, msg: error.message };
        broadcastTerminalStatus(req.io, req.body.tableId, req.body.amount, true, failResult, req.body.isSplit, req.body.splitRowId);
        
        res.status(500).json(failResult);
    }
});

// YeahPay WeChat Pay (WXZF)
router.post('/wechat-payment', async (req, res) => {
    try {
        const { amount, deviceSn, salt, tableId, isSplit, splitRowId, bizOrderId, numberOfCopiesToPrint } = req.body;
        if (!deviceSn) {
            return res.status(400).json({ success: false, code: -1, msg: 'DeviceSN is required' });
        }
        const result = await yeahpayService.processWeChatPayment({
            amount,
            deviceSn,
            salt,
            appId: FIXED_APP_ID,
            bizOrderId,
            numberOfCopiesToPrint
        });
        broadcastTerminalStatus(req.io, tableId, amount, 'YEAHPAY WECHAT PAY', result, isSplit, splitRowId);
        res.json(result);
    } catch (error) {
        const failResult = { success: false, code: -1, msg: error.message };
        broadcastTerminalStatus(req.io, req.body.tableId, req.body.amount, 'YEAHPAY WECHAT PAY', failResult, req.body.isSplit, req.body.splitRowId);
        res.status(500).json(failResult);
    }
});

// YeahPay Alipay (ZFBZF)
router.post('/alipay-payment', async (req, res) => {
    try {
        const { amount, deviceSn, salt, tableId, isSplit, splitRowId, bizOrderId, numberOfCopiesToPrint } = req.body;
        if (!deviceSn) {
            return res.status(400).json({ success: false, code: -1, msg: 'DeviceSN is required' });
        }
        const result = await yeahpayService.processAlipayPayment({
            amount,
            deviceSn,
            salt,
            appId: FIXED_APP_ID,
            bizOrderId,
            numberOfCopiesToPrint
        });
        broadcastTerminalStatus(req.io, tableId, amount, 'YEAHPAY ALIPAY', result, isSplit, splitRowId);
        res.json(result);
    } catch (error) {
        const failResult = { success: false, code: -1, msg: error.message };
        broadcastTerminalStatus(req.io, req.body.tableId, req.body.amount, 'YEAHPAY ALIPAY', failResult, req.body.isSplit, req.body.splitRowId);
        res.status(500).json(failResult);
    }
});

// YeahPay Order Inquiry (TRADE.QUERY.ORDER)
router.post('/query', async (req, res) => {
    try {
        const { bizOrderId, bizRefundId, deviceSn, salt } = req.body;
        if (!deviceSn || !bizOrderId) {
            return res.status(400).json({ success: false, code: -1, msg: 'deviceSn and bizOrderId are required' });
        }
        const result = await yeahpayService.queryOrder({
            bizOrderId,
            bizRefundId,
            deviceSn,
            salt,
            appId: FIXED_APP_ID
        });
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, code: -1, msg: error.message });
    }
});

// YeahPay QR Refund (TRADE.SCAN.REFUND)
router.post('/refund', async (req, res) => {
    try {
        const { amount, bizOrderId, bizRefundId, deviceSn, salt } = req.body;
        if (!deviceSn || !bizOrderId || !amount) {
            return res.status(400).json({ success: false, code: -1, msg: 'deviceSn, bizOrderId, and amount are required' });
        }
        const result = await yeahpayService.refundQrOrder({
            amount,
            bizOrderId,
            bizRefundId,
            deviceSn,
            salt,
            appId: FIXED_APP_ID
        });
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, code: -1, msg: error.message });
    }
});

// Unified Kiosk YeahPay Dispatcher (PAYNOW, CARD, WXZF/WECHAT, ZFBZF/ALIPAY)
router.post('/pay', async (req, res) => {
    try {
        const { amount, bizOrderId, payWay, tableId, isSplit, splitRowId } = req.body || {};
        const parsedAmount = parseFloat(amount);
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
            return res.status(400).json({ success: false, code: -1, msg: 'Valid positive amount is required' });
        }

        const normWay = String(payWay || '').trim().toUpperCase();
        if (!normWay) {
            return res.status(400).json({ success: false, code: -1, msg: 'payWay is required' });
        }

        let targetPayModeNames = [];
        let methodLabel = 'YEAHPAY PAYNOW';
        if (normWay === 'PAYNOW') {
            targetPayModeNames = ['YEAHPAY PAYNOW'];
            methodLabel = 'YEAHPAY PAYNOW';
        } else if (normWay === 'CARD') {
            targetPayModeNames = ['YEAHPAY CARD'];
            methodLabel = 'YEAHPAY CARD';
        } else if (normWay === 'WXZF' || normWay === 'WECHAT' || normWay === 'WECHAT PAY') {
            targetPayModeNames = ['YEAHPAY WECHAT PAY', 'YEAHPAY WECHAT'];
            methodLabel = 'YEAHPAY WECHAT PAY';
        } else if (normWay === 'ZFBZF' || normWay === 'ALIPAY') {
            targetPayModeNames = ['YEAHPAY ALIPAY'];
            methodLabel = 'YEAHPAY ALIPAY';
        } else {
            return res.status(400).json({ success: false, code: -1, msg: `Unsupported payWay: ${payWay}` });
        }

        const pool = getPool();
        const pmRes = await pool.request()
            .input('pm1', sql.NVarChar(100), targetPayModeNames[0])
            .input('pm2', sql.NVarChar(100), targetPayModeNames[1] || targetPayModeNames[0])
            .query(`
                SELECT TOP 1 PayMode, DeviceSN, DeviceSalt
                FROM dbo.Paymode
                WHERE YeahPayEnabled = 1
                  AND ISNULL(Active, 1) = 1
                  AND UPPER(LTRIM(RTRIM(PayMode))) IN (@pm1, @pm2)
                  AND DeviceSN IS NOT NULL
            `);

        const pmRow = pmRes.recordset[0];
        if (!pmRow || !pmRow.DeviceSN || !pmRow.DeviceSalt) {
            return res.status(400).json({
                success: false,
                code: -1,
                msg: `Active YeahPay Paymode credentials not configured for ${methodLabel}`
            });
        }

        const { DeviceSN: deviceSn, DeviceSalt: salt } = pmRow;
        let result;
        if (normWay === 'PAYNOW') {
            result = await yeahpayService.processPayNowPayment({ amount: parsedAmount, deviceSn, salt, appId: FIXED_APP_ID });
        } else if (normWay === 'CARD') {
            result = await yeahpayService.processCardPayment({ amount: parsedAmount, deviceSn, salt, appId: FIXED_APP_ID });
        } else if (normWay === 'WXZF' || normWay === 'WECHAT' || normWay === 'WECHAT PAY') {
            result = await yeahpayService.processWeChatPayment({ amount: parsedAmount, deviceSn, salt, appId: FIXED_APP_ID, bizOrderId });
        } else {
            result = await yeahpayService.processAlipayPayment({ amount: parsedAmount, deviceSn, salt, appId: FIXED_APP_ID, bizOrderId });
        }

        broadcastTerminalStatus(req.io, tableId, parsedAmount, methodLabel, result, isSplit, splitRowId);
        return res.json(result);
    } catch (error) {
        const failResult = { success: false, code: -1, msg: error.message };
        broadcastTerminalStatus(req.io, req.body?.tableId, req.body?.amount, 'YEAHPAY', failResult, req.body?.isSplit, req.body?.splitRowId);
        return res.status(500).json(failResult);
    }
});

// Structured unsupported-operation response for frontend cancel calls
router.post('/cancel', (req, res) => {
    return res.status(200).json({
        success: false,
        unsupported: true,
        code: 'UNSUPPORTED_OPERATION',
        msg: 'YeahPay synchronous QR/terminal payments cannot be cancelled remotely via API.'
    });
});

module.exports = router;
