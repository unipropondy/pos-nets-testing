const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const sharp = require("sharp");
const router = express.Router();
const { sql, poolPromise } = require("../config/db");
const { authenticateToken } = require("../middleware/auth");

const MIME_TO_SHARP_FORMAT = {
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
};
const ALLOWED_IMAGE_MIMES = new Set(Object.keys(MIME_TO_SHARP_FORMAT));
const promoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_MIMES.has(file.mimetype)) return cb(null, true);
    return cb(new Error("Invalid image type. Allowed: jpeg, jpg, png, webp"));
  },
});

// GET Active Promotions for Kiosk (entry_status = 'K')
router.get("/active", async (req, res) => {
  try {
    const entryStatus = String(
      req.query.entry_status ||
      req.query.entryStatus ||
      req.headers["x-entry-status"] ||
      ""
    ).trim().toUpperCase();

    if (entryStatus !== "K") {
      return res.json({ success: true, promotions: [] });
    }

    const pool = await poolPromise;
    const result = await pool.request().query(`
      SELECT
        PromotionId,
        PromotionName,
        Description,
        Description AS PromotionDescription,
        PromotionImageUrl,
        PromotionImageId,
        PromotionType,
        PromotionAmount,
        MinPurchaseAmount,
        DiscountValue,
        CONVERT(varchar(10), StartDate, 120) AS StartDateStr,
        CONVERT(varchar(10), EndDate, 120) AS EndDateStr,
        CONVERT(varchar(8), StartTime, 108) AS StartTimeStr,
        CONVERT(varchar(8), EndTime, 108) AS EndTimeStr,
        Status
      FROM dbo.PromotionMaster WITH (NOLOCK)
      WHERE Status = 1
    `);

    const rows = result.recordset || [];
    const sgNow = new Date(
      new Date().toLocaleString("en-US", { timeZone: "Asia/Singapore" })
    );
    const year = sgNow.getFullYear();
    const month = String(sgNow.getMonth() + 1).padStart(2, "0");
    const day = String(sgNow.getDate()).padStart(2, "0");
    const todayStr = `${year}-${month}-${day}`;
    const curMinutes = sgNow.getHours() * 60 + sgNow.getMinutes();

    const activePromotions = rows.filter((promo) => {
      if (promo.StartDateStr && todayStr < promo.StartDateStr) return false;
      if (promo.EndDateStr && todayStr > promo.EndDateStr) return false;

      if (promo.StartTimeStr && promo.EndTimeStr) {
        const partsS = promo.StartTimeStr.split(":").map(Number);
        const partsE = promo.EndTimeStr.split(":").map(Number);
        const startMin = partsS[0] * 60 + partsS[1];
        const endMin = partsE[0] * 60 + partsE[1];
        if (startMin <= endMin) {
          if (curMinutes < startMin || curMinutes > endMin) return false;
        } else {
          if (curMinutes < startMin && curMinutes > endMin) return false;
        }
      }
      return true;
    });

    return res.json({ success: true, promotions: activePromotions });
  } catch (err) {
    console.error("[Promotions API] /active ERROR:", err.message);
    return res.status(500).json({ success: false, error: err.message, promotions: [] });
  }
});

// POST /api/promotions/:promotionId/image - Upload/replace promotion image in ImageList
router.post("/:promotionId/image", authenticateToken, (req, res, next) => {
  promoUpload.single("image")(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
    return next();
  });
}, async (req, res) => {
  const promotionId = Number(req.params.promotionId);
  if (!Number.isInteger(promotionId) || promotionId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid promotionId" });
  }
  if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
    return res.status(400).json({ success: false, error: "Missing image file" });
  }

  // Validate actual image binary content & format agreement before any DB write
  try {
    const metadata = await sharp(req.file.buffer).metadata();
    const expectedFormat = MIME_TO_SHARP_FORMAT[req.file.mimetype];
    if (!metadata || !metadata.format || metadata.format !== expectedFormat) {
      return res.status(400).json({ success: false, error: "Image content does not match declared MIME type" });
    }
  } catch (_) {
    return res.status(400).json({ success: false, error: "Invalid or corrupted image content" });
  }

  let transaction;
  try {
    const pool = await poolPromise;
    transaction = new sql.Transaction(pool);
    await transaction.begin();

    const existsRes = await new sql.Request(transaction)
      .input("PromotionId", sql.Int, promotionId)
      .query("SELECT PromotionId FROM dbo.PromotionMaster WHERE PromotionId = @PromotionId");

    if (!existsRes.recordset || existsRes.recordset.length === 0) {
      await transaction.rollback();
      return res.status(404).json({ success: false, error: "Promotion not found" });
    }

    const imageId = crypto.randomUUID().toUpperCase();
    await new sql.Request(transaction)
      .input("Imageid", sql.UniqueIdentifier, imageId)
      .input("ImageData", sql.VarBinary(sql.MAX), req.file.buffer)
      .query("INSERT INTO dbo.ImageList (Imageid, ImageData) VALUES (@Imageid, @ImageData)");

    await new sql.Request(transaction)
      .input("PromotionId", sql.Int, promotionId)
      .input("PromotionImageId", sql.NVarChar(100), imageId)
      .query("UPDATE dbo.PromotionMaster SET PromotionImageId = @PromotionImageId WHERE PromotionId = @PromotionId");

    await transaction.commit();
    return res.json({ success: true, promotionId, imageId });
  } catch (err) {
    if (transaction) {
      try { await transaction.rollback(); } catch (_) { }
    }
    console.error("[Promotions API] /:promotionId/image ERROR:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
