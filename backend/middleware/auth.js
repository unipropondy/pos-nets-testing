const jwt = require("jsonwebtoken");
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error("FATAL: JWT_SECRET environment variable is not set!");
}

const verifyJwtToken = (token) => {
  const decoded = jwt.verify(token, JWT_SECRET);
  return {
    ...decoded,
    id: decoded.userId || decoded.id,
    username: decoded.userName || decoded.username || "Admin",
    userName: decoded.userName || decoded.username || "Admin",
  };
};

const authenticateToken = (req, res, next) => {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({ error: "Access token is required" });
  }

  try {
    req.user = verifyJwtToken(token);
    next();
  } catch (err) {
    return res.status(403).json({ error: "Invalid or expired token" });
  }
};

module.exports = { authenticateToken, verifyJwtToken };
