-- Migration: Create dbo.kioskCustomer table for Kiosk customer/vehicle lookup
-- Derived from Online POS backend/routes/orders.js (/kiosk/customer/:carNumber, /kiosk/customers, /kiosk/customer/save)
-- Run manually against the target SQL Server database before enabling Kiosk customer/vehicle endpoints.
IF NOT EXISTS (
  SELECT 1
  FROM sys.objects
  WHERE object_id = OBJECT_ID(N'[dbo].[kioskCustomer]')
    AND type IN (N'U')
)
BEGIN
  CREATE TABLE [dbo].[kioskCustomer] (
    [CustomerVehicleId] UNIQUEIDENTIFIER NOT NULL CONSTRAINT [PK_kioskCustomer] PRIMARY KEY,
    [CustomerName] NVARCHAR(255) NOT NULL,
    [CarNumber] NVARCHAR(50) NOT NULL,
    [MobileNumber] NVARCHAR(50) NULL,
    [VehicleType] NVARCHAR(50) NULL,
    [DefaultDishId] UNIQUEIDENTIFIER NULL,
    [IsActive] BIT NOT NULL CONSTRAINT [DF_kioskCustomer_IsActive] DEFAULT (1),
    [CreatedOn] DATETIME NOT NULL CONSTRAINT [DF_kioskCustomer_CreatedOn] DEFAULT (GETDATE()),
    [UpdatedOn] DATETIME NULL
  );
END
GO

IF OBJECT_ID(N'[dbo].[kioskCustomer]', N'U') IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM sys.indexes
    WHERE object_id = OBJECT_ID(N'[dbo].[kioskCustomer]')
      AND name = N'IX_kioskCustomer_CarNumber'
  )
BEGIN
  CREATE INDEX [IX_kioskCustomer_CarNumber] ON [dbo].[kioskCustomer] ([CarNumber]);
END
GO
