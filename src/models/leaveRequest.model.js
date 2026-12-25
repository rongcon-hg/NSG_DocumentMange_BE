const mongoose = require("mongoose");

const leaveHistorySchema = new mongoose.Schema(
  {
    action: { type: String, required: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    actorName: { type: String, default: "" },
    details: { type: String, default: "" },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: true }
);

const leaveRequestSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    userName: {
      type: String,
      required: true,
      trim: true,
    },
    department: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Department",
      default: null,
      index: true,
    },
    departmentName: {
      type: String,
      default: "",
      trim: true,
    },
    positionName: {
      type: String,
      default: "",
      trim: true,
    },
    year: {
      type: Number,
      required: true,
      index: true,
    },
    // Loại nghỉ phép theo Bộ luật Lao động Việt Nam 2019:
    // - ANNUAL_LEAVE: Nghỉ phép năm (Điều 113, 114 - TRỪ vào quỹ phép năm)
    // - PERSONAL_PAID: Nghỉ việc riêng hưởng nguyên lương (Điều 115: kết hôn 3 ngày, con kết hôn 1 ngày, tang chế 3 ngày - KHÔNG trừ phép năm)
    // - UNPAID: Nghỉ không hưởng lương (KHÔNG trừ phép năm)
    // - SICK_MATERNITY: Nghỉ ốm đau / thai sản hưởng chế độ BHXH (KHÔNG trừ phép năm)
    // - OTHER: Nghỉ chế độ khác (KHÔNG trừ phép năm)
    leaveType: {
      type: String,
      enum: ["ANNUAL_LEAVE", "PERSONAL_PAID", "UNPAID", "SICK_MATERNITY", "OTHER"],
      default: "ANNUAL_LEAVE",
      index: true,
    },
    startDate: {
      type: Date,
      required: true,
    },
    endDate: {
      type: Date,
      required: true,
    },
    leaveDays: {
      type: Number,
      required: true,
      min: 0.5,
    },
    // Có trừ vào quỹ phép năm hay không (mặc định true với ANNUAL_LEAVE, false với các chế độ khác)
    deductAnnualLeave: {
      type: Boolean,
      default: true,
    },
    reason: {
      type: String,
      default: "",
      trim: true,
    },
    handoverNote: {
      type: String,
      default: "",
      trim: true,
    },
    status: {
      type: String,
      enum: ["APPROVED", "PENDING", "CANCELLED"],
      default: "APPROVED",
      index: true,
    },
    attachment: {
      fileId: { type: String, default: "" },
      fileName: { type: String, default: "" },
      mimeType: { type: String, default: "" },
      size: { type: Number, default: 0 },
      fileUrl: { type: String, default: "" },
      localPath: { type: String, default: "" },
    },
    aiExtracted: {
      used: { type: Boolean, default: false },
      confidence: { type: String, default: "" },
      rawSummary: { type: String, default: "" },
      model: { type: String, default: "" },
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    history: [leaveHistorySchema],
  },
  { timestamps: true }
);

leaveRequestSchema.index({ year: 1, status: 1, leaveType: 1, startDate: -1 });
leaveRequestSchema.index({ year: 1, startDate: -1, createdAt: -1 });
leaveRequestSchema.index({ year: 1, department: 1, startDate: -1, createdAt: -1 });
leaveRequestSchema.index({ user: 1, year: 1, status: 1, startDate: -1 });

module.exports = mongoose.model("LeaveRequest", leaveRequestSchema);
