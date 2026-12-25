const express = require("express");
const router = express.Router();
const controller = require("../controller/leaveManagement.controller");
const upload = require("../middleware/multer");
const { verifyToken } = require("../middleware/authMiddleware");

router.get("/summary", verifyToken, controller.getLeaveSummary);
router.put("/quota/:userId", verifyToken, controller.upsertLeaveQuota);
router.post("/quota/sync", verifyToken, controller.syncQuotasByLaborLaw);

router.get("/requests", verifyToken, controller.getLeaveRequests);
router.get("/requests/:id/attachment", verifyToken, controller.downloadLeaveAttachment);
router.post("/parse-ai", verifyToken, upload.single("file"), controller.parseLeaveFormWithAI);
router.post("/requests", verifyToken, upload.single("file"), controller.createLeaveRequest);
router.put("/requests/:id", verifyToken, upload.single("file"), controller.updateLeaveRequest);
router.delete("/requests/:id", verifyToken, controller.deleteLeaveRequest);

router.get("/export", verifyToken, controller.exportLeaveExcel);

module.exports = router;
