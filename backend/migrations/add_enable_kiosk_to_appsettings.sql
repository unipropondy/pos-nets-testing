-- Migration: Add EnableKiosk column to dbo.AppSettings
-- Run manually against the target SQL Server database before enabling Kiosk Mode.
IF NOT EXISTS (
  SELECT 1
  FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'dbo'
    AND TABLE_NAME = 'AppSettings'
    AND COLUMN_NAME = 'EnableKiosk'
)
BEGIN
  ALTER TABLE [dbo].[AppSettings]
    ADD [EnableKiosk] BIT NOT NULL CONSTRAINT [DF_AppSettings_EnableKiosk] DEFAULT (0) WITH VALUES;
END
GO
