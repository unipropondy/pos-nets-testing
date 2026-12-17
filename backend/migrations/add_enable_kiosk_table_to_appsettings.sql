-- Migration: Add Enablekiosktable column to dbo.AppSettings
-- Run manually against the target SQL Server database before enabling Kiosk Table/Tent Number prompt.
IF NOT EXISTS (
  SELECT 1
  FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'dbo'
    AND TABLE_NAME = 'AppSettings'
    AND COLUMN_NAME = 'Enablekiosktable'
)
BEGIN
  ALTER TABLE [dbo].[AppSettings]
    ADD [Enablekiosktable] BIT NOT NULL
    CONSTRAINT [DF_AppSettings_Enablekiosktable] DEFAULT (0) WITH VALUES;
END
GO
