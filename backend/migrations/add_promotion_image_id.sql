-- Idempotent migration: Add PromotionImageId to dbo.PromotionMaster
-- Links PromotionMaster to dbo.ImageList.Imageid while preserving PromotionImageUrl.

IF EXISTS (SELECT 1 FROM sys.tables WHERE name = 'PromotionMaster' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM sys.columns
        WHERE object_id = OBJECT_ID('dbo.PromotionMaster')
          AND name = 'PromotionImageId'
    )
    BEGIN
        ALTER TABLE [dbo].[PromotionMaster]
        ADD [PromotionImageId] NVARCHAR(100) NULL;
    END
END
GO
