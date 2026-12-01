const express = require("express");
const router = express.Router();
const { verifyToken } = require("../middleware/authMiddleware");
const {
  getPhuLuc1BRecords,
  saveOrSubmitPhuLuc1B,
  approvePhuLuc1B,
  undoApprovePhuLuc1B,
} = require("../controller/phuLuc1B.controller");

router.get("/", verifyToken, getPhuLuc1BRecords);
router.post("/submit", verifyToken, saveOrSubmitPhuLuc1B);
router.post("/approve", verifyToken, approvePhuLuc1B);
router.post("/undo-approve", verifyToken, undoApprovePhuLuc1B);

module.exports = router;
