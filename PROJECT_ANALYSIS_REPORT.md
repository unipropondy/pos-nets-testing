# Hybrid POS (`POS-v-2.0`) — Comprehensive Technical Project Analysis Report

**Generated:** 2026-12-15  
**Workspace:** `C:\Users\admin\Pictures\POS-v-2.0`  
**Database:** Microsoft SQL Server (`DESKTOP-610H7BH\UPS`, `UCSPONDY_HYBRID`; isolated test DB `UCSPONDY_HYBRID_KIOSK_TEST` also present)

---

## 1. Project Overview
- **Project Name & Purpose:** Hybrid POS (`POS-v-2.0` / UniPro SmartPOS), a full-stack restaurant/F&B Point-of-Sale, Self-Ordering Kiosk, Kitchen Display System (KDS), Customer Display, and Back-Office Reporting platform.
- **Problem It Solves:** Combines local-first offline-resilient POS operations (local MSSQL + local Print Bridge) with cloud synchronization, QR table ordering, Kiosk self-ordering, and integrated payment terminals (NETS ECR3 & YeahPay).
- **Target Users:** Cashiers, waiters/servers, kitchen staff (KDS / Kitchen Status), restaurant managers/admins, and self-service Kiosk/QR customers.
- **Main Objectives & Expected Final Product:** A unified multi-terminal POS supporting Dine-In, Takeaway, Quick Serve, Kiosk, and QR ordering with real-time Socket.IO synchronization, automated KOT/receipt printing, loyalty/promotions, and accurate day-end settlement & sales reporting.

---

## 2. Technology Stack
- **Frontend:** React Native / Expo (`expo-router`), TypeScript, Zustand (`frontend/stores/`), Socket.IO client, React Native Web (`localhost:8081`).
- **Backend:** Node.js + Express (`backend/server.js`), Socket.IO, `mssql` (TEDIOUS/ODBC), `axios`, `node:crypto`.
- **Database:** Microsoft SQL Server (`UCSPONDY_HYBRID` local + remote sync architecture).
- **Payment Integrations:**
  - **YeahPay:** PayNow, Card, WeChat Pay, Alipay (`backend/routes/yeahpay.js`, `backend/services/yeahpay.service.js`).
  - **NETS:** ECR3 / Terminal (`backend/routes/nets.js`, `backend/services/nets.service.js`, `backend/services/netsEcr3Bridge.service.js`, `backend/services/netsPaymentRouter.service.js`).
- **Desktop / Printing / Packaging:** Electron (`electron/`), Print Bridge (`print-bridge/`), Windows VBScript/Batch launchers (`UniPro-POS.bat`, `UniPro-POS.vbs`, `UniPro-CustomerDisplay.vbs`), `eas.json`, `installer-build/`, `SmartPOS-v3.0.0.apk`.
- **AI Service:** `ai-service/` + `frontend/app/ai-chat.tsx`.

---

## 3. Project Architecture
### Folder Structure
- `backend/`: Express API server (`server.js`), `config/`, `routes/` (27 route modules), `services/` (11 services), `utils/`.
- `frontend/`: Expo Router app (`app/`, `app/(tabs)/`), `components/`, `stores/` (16 Zustand stores), `src/Kiosk/` (self-ordering Kiosk module).
- `print-bridge/`: Local receipt/KOT print bridge service.
- `electron/`: Desktop wrapper.
- `packages/`: Shared workspace packages (e.g. `@unipro/customer-display`).
- `scripts/`, `builds/`, `installer-build/`, `installer-output/`: Build & deployment tooling.

### Data Flow & Communication
- **REST API:** Frontend (`localhost:8081`) communicates with Express (`localhost:3000`) over `/api/*`.
- **Real-Time Sync:** Socket.IO broadcasts `table_status_updated`, `table_config_updated`, `terminal_payment_sync`, and KDS/Kitchen Status updates across connected POS, Kiosk, KDS, and Customer Display clients.
- **Database:** `backend/config/db.js` manages `poolPromise` / `getPool()` against `UCSPONDY_HYBRID` with `syncService.js` and `salesPushService.js` handling remote synchronization.

---

## 4. Features and Functionalities
### Implemented Features
- **Authentication & RBAC:** `POST /api/auth/login` (`backend/routes/auth.js`), `frontend/app/login.tsx`, `frontend/stores/authStore.ts` (including Kiosk role redirect to `/kiosk`).
- **POS Ordering & Table Management:** `frontend/app/(tabs)/category.tsx`, `table-selection.tsx`, `locked-tables.tsx`, `table-master.tsx`, `quick-serve.tsx`, `heldOrders.tsx`.
- **Kiosk Self-Ordering:** `frontend/app/kiosk.tsx`, `frontend/src/Kiosk/app/OrderingScreen.tsx` (Dine-In & Takeaway, Cash & YeahPay).
- **Cashier Settlement:** `frontend/app/payment.tsx` & `quick-serve.tsx` → `POST /api/sales/save` (`backend/routes/sales.js`) writing `SettlementHeader`, `SettlementItemDetail`, `RestaurantInvoice`, and `PaymentTransactionDetails`.
- **Online Payment Completion:** `POST /api/orders/complete-online-payment` (`backend/routes/orders.js`) writing `SettlementHeader`, `RestaurantInvoice`, `SettlementItemDetail`, `PaymentTransactionDetails` (via `processSplitPayments`), and updating `TableMaster` & `RestaurantOrderCur`.
- **KDS & Kitchen Status:** `frontend/app/(tabs)/kds.tsx` (`SENT` → `READY`) and `frontend/app/kitchen-status.tsx` (`SERVED` → `StatusCode = 4`, auto-clearing `TableMaster` for paid QR `'Q'` and verified YeahPay Kiosk `'K'` orders).
- **Sales Reporting & Day End:** `frontend/app/sales-report.tsx`, `day-end.tsx`, `cash-drawer-report.tsx`, `backend/routes/sales.js`, `settlement.js`.
- **Loyalty, Members, Promotions, Attendance:** `loyalty.js`, `members.js`, `promotions.js`, `attendance.js`.

---

## 5. Current Development Progress
- **Recently Completed (Verified):**
  - Kiosk login & direct `/kiosk` routing (`login.tsx`).
  - Sales Report Kiosk date-filter fallback (`backend/routes/sales.js`) and Kiosk Orders Count metric card alignment (`frontend/app/sales-report.tsx`).
  - `POST /api/sales/save` `entry_status` preservation (`backend/routes/sales.js`).
  - `GET /api/sales/detail/:id/payments` `OUTER APPLY` fix for duplicate `Paymode.Position` rows (`backend/routes/sales.js`).
  - `POST /api/orders/complete-online-payment` full `SettlementHeader`, `RestaurantInvoice`, and `SettlementItemDetail` population (`backend/routes/orders.js`).
  - YeahPay response signature normalization + `queryOrder` reconciliation (`backend/services/yeahpay.service.js`) and `POST /api/yeahpay/cancel` structured unsupported-operation response (`backend/routes/yeahpay.js`).
  - `GET /api/tables/all` `isYeahPayPaid` flag distinguishing YeahPay-paid tables (`PAID`) from Cash (`DINING`/`Occupied`) across `/table-selection`, `/category`, and `/locked-tables`.
  - Safe `TableId`-scoped resolution in `POST /api/orders/update-item-status` (`backend/routes/orders.js`) and `syncToProfessionalTables` ambiguity guard.
  - Verified live in browser (`localhost:8081`): `PAID` vs `DINING` display, `PAID` table click-blocking, and `/kitchen-status` `SERVED` → automatic `TableMaster` release for `20261211-0002` (Table 13).
- **Estimated Completion:** ~85–90% for core POS/Kiosk/KDS/Reporting; remaining work is focused on E2E regression testing and production hardening.

---

## 6. Database and API Analysis
### Key Tables (`UCSPONDY_HYBRID`)
- `TableMaster`: `TableId` (PK, `uniqueidentifier`), `TableNumber`, `DiningSection`, `Status` (`0`=Available, `1`=Dining/Occupied, `2`=Checkout, `3`=Hold, `4`=Overtime, `5`=Reserved), `PAYMENT_STATUS`, `CurrentOrderId`, `entry_status` (`'K'`=Kiosk, `'q'`=QR), `TotalAmount`, `StartTime`.
- `RestaurantOrderCur` / `RestaurantOrderDetailCur`: `OrderId`, `OrderNumber`, `Tableno`, `StatusCode` (`1`=NEW, `2`=SENT, `3`=READY, `4`=SERVED, `5`=HOLD, `0`=VOIDED), `isOrderClosed`, `entry_status`.
- `SettlementHeader` / `SettlementItemDetail` / `RestaurantInvoice`: Linked by `SettlementID` (`RestaurantBillId`) and `BillNo` (`OrderNumber`).
- `PaymentTransactionDetails` & `Paymode`: `ReferenceId = SettlementID`, `ReferenceType = 'BILL'`, `PayModeId = Paymode.Position`, `Amount`, `IsYeahPay`.

### Key API Endpoints
- `POST /api/auth/login`, `GET /api/tables/all`, `GET /api/tables/locked`
- `POST /api/sales/save`, `GET /api/sales/all`, `GET /api/sales/detail/:id`, `GET /api/sales/detail/:id/payments`
- `POST /api/orders/complete-online-payment`, `POST /api/orders/update-item-status`, `GET /api/orders/status/:orderNo`, `GET /api/orders/order-details/:orderNo`
- `POST /api/yeahpay/pay`, `POST /api/yeahpay/query`, `POST /api/yeahpay/cancel`

---

## 7. UI/UX Analysis
- **Screens:** 38+ Expo Router screens under `frontend/app/` covering POS, Table Selection, KDS, Kitchen Status, Sales Report, Settings, Loyalty, and Kiosk.
- **Consistency:** Table status badges (`PAID`, `DINING`, `AVAILABLE`, `CHECKOUT`, `HOLD`, `RESERVED`, `OVERTIME`) are now aligned across `/table-selection`, `/category`, and `/locked-tables`.
- **Usability:** React Native Web `generic` wrappers occasionally require direct press/click handling in automated browser tests; `Menu` panel in `(tabs)/category.tsx` already places `Kiosk` between `Table QR Codes` and `Customer Display`.

---

## 8. Code Quality and Technical Issues
- **Historical DB Data:** `UCSPONDY_HYBRID` contains legacy duplicate `SettlementID`s, orphaned `SettlementItemDetail`s, and duplicate `Paymode.Position` rows (mitigated at query time via `OUTER APPLY` / `TOP 1`).
- **Large Monolithic Files:** `backend/routes/orders.js` (~4,950 lines), `backend/routes/sales.js` (~4,520 lines), `frontend/app/(tabs)/category.tsx` (~7,225 lines), and `frontend/app/sales-report.tsx` (~7,242 lines) carry high maintenance complexity.
- **Missing Route:** `POST /api/printers/print-kiosk-receipt` was observed returning 404 in logs (`backend/routes/printers.js` does not exist).

---

## 9. Testing and Deployment
- **Syntax Checks:** `node --check` passes on `backend/routes/orders.js`, `backend/routes/sales.js`, `backend/routes/tables.js`, `backend/routes/yeahpay.js`, and `backend/services/yeahpay.service.js`.
- **Runtime / Browser:** Verified `PAID` vs `DINING` display, `PAID` click-blocking, and `/kitchen-status` `SERVED` → `AVAILABLE` table release on `localhost:8081` + `localhost:3000`.
- **Untested / Pending:** Multi-item partial serve E2E, live YeahPay Card/WeChat/Alipay E2E, `POST /api/printers/print-kiosk-receipt`, and `UCSPONDY_HYBRID_KIOSK_TEST` isolated suite.

---

## 10. Future Development Roadmap
1. Run full E2E regression on `UCSPONDY_HYBRID_KIOSK_TEST` (multi-item partial serve, Kiosk Cash, QR `'Q'`, YeahPay Card/WeChat/Alipay).
2. Resolve `POST /api/printers/print-kiosk-receipt` 404 (wire to `printQueueWorker.js` / `printJobs.js` if Kiosk receipt printing is required).
3. Backfill or clean up any incomplete pre-Phase-6 `SettlementHeader` rows if needed for historical reporting.
4. Gradually modularize `orders.js`, `sales.js`, `category.tsx`, and `sales-report.tsx`.

---

## 11. Developer Activity Analysis
Recent Git commits (`c63b91e The Yeahpay Added`, `2c33a03 The Ecr3 is completed`, `6b57bbf The Ecr3 is complete`, etc.) and recent session work show active focus on stabilizing **YeahPay Kiosk payments**, **NETS ECR3**, **Kiosk Sales Report attribution**, and **Section-safe TableMaster / KDS Serve lifecycle** without regressing the existing **Cash** workflow.

---

## 12. ChatGPT Context Handover
You are assisting with **Hybrid POS (`C:\Users\admin\Pictures\POS-v-2.0`)**, an Expo React Native + Node.js/Express + MSSQL (`UCSPONDY_HYBRID`) restaurant POS, Kiosk, KDS, and Sales Report system.
- **Golden Rule:** Never regress the working **Kiosk Cash** flow (`DINING` / `Occupied` until cashier settlement) or **QR (`entry_status = 'Q'`)** flow.
- **Key Architecture:** Cashier settlement uses `POST /api/sales/save`; Kiosk online payment uses `POST /api/orders/complete-online-payment`; KDS marks items `READY` (`StatusCode = 3`) on `/kds` and `SERVED` (`StatusCode = 4`) on `/kitchen-status` via `POST /api/orders/update-item-status`.
- **Table Status:** `GET /api/tables/all` computes `isYeahPayPaid` from `SettlementHeader` + `PaymentTransactionDetails` + `Paymode` so only verified YeahPay-paid tables display `PAID` and auto-release on full KDS Serve.
