const express = require("express");
const router = express.Router();
const { verifyToken } = require("../middleware/authMiddleware");
const {
  getPhuLuc1BRecords,
  getPendingPhuLuc1BCount,
  markPhuLuc1BNotificationsRead,
  saveOrSubmitPhuLuc1B,
  approvePhuLuc1B,
  undoApprovePhuLuc1B,
} = require("../controller/phuLuc1B.controller");

router.get("/", verifyToken, getPhuLuc1BRecords);
router.get("/pending-count", verifyToken, getPendingPhuLuc1BCount);
router.post("/mark-read", verifyToken, markPhuLuc1BNotificationsRead);
router.post("/submit", verifyToken, saveOrSubmitPhuLuc1B);
router.post("/approve", verifyToken, approvePhuLuc1B);
router.post("/undo-approve", verifyToken, undoApprovePhuLuc1B);

module.exports = router;
