-- Migration: Add KioskFavouriteTitle column to dbo.AppSettings
-- Run manually against the target SQL Server database before saving custom Kiosk Favourites header names.
IF NOT EXISTS (
  SELECT 1
  FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = 'dbo'
    AND TABLE_NAME = 'AppSettings'
    AND COLUMN_NAME = 'KioskFavouriteTitle'
)
BEGIN
  ALTER TABLE [dbo].[AppSettings]
    ADD [KioskFavouriteTitle] NVARCHAR(100) NULL
    CONSTRAINT [DF_AppSettings_KioskFavouriteTitle] DEFAULT ('Favourite') WITH VALUES;
END
GO
