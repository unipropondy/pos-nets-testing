-- Migration: Create dbo.PromotionMaster table for Kiosk Special Offers
-- Derived from Online POS backend/config/init.js and backend/routes/promotions.js
-- Run manually against the target SQL Server database.
IF NOT EXISTS (
  SELECT 1
  FROM sys.objects
  WHERE object_id = OBJECT_ID(N'[dbo].[PromotionMaster]')
    AND type IN (N'U')
)
BEGIN
  CREATE TABLE [dbo].[PromotionMaster] (
    [PromotionId] INT IDENTITY(1,1) PRIMARY KEY,
    [PromotionName] NVARCHAR(255) NULL,
    [Description] NVARCHAR(MAX) NULL,
    [PromotionImageUrl] NVARCHAR(MAX) NULL,
    [PromotionType] NVARCHAR(100) NULL,
    [PromotionAmount] DECIMAL(18,2) NULL,
    [MinPurchaseAmount] DECIMAL(18,2) NULL,
    [DiscountValue] DECIMAL(18,2) NULL,
    [StartDate] DATETIME NULL,
    [EndDate] DATETIME NULL,
    [StartTime] NVARCHAR(50) NULL,
    [EndTime] NVARCHAR(50) NULL,
    [Status] INT NOT NULL CONSTRAINT [DF_PromotionMaster_Status] DEFAULT (1),
    [CreatedOn] DATETIME NOT NULL CONSTRAINT [DF_PromotionMaster_CreatedOn] DEFAULT (GETDATE())
  );
END
GO
