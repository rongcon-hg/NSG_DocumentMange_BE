const mongoose = require("mongoose");

const leaveQuotaSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    year: {
      type: Number,
      required: true,
      index: true,
    },
    // Ngày bắt đầu làm việc để tự động tính thâm niên theo Điều 114 BLLĐ 2019 (mỗi 5 năm +1 ngày)
    workStartDate: {
      type: Date,
      default: null,
    },
    // Số ngày phép năm cơ bản theo Điều 113 BLLĐ 2019 (12 ngày chuẩn; 14 hoặc 16 ngày nếu nặng nhọc/đặc biệt)
    baseDays: {
      type: Number,
      default: 12,
      min: 0,
    },
    // Số ngày phép tăng thêm theo thâm niên (1 ngày cho mỗi đủ 5 năm làm việc)
    seniorityDays: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Số ngày phép năm trước chuyển sang (nếu đơn vị có thỏa thuận)
    carriedOverDays: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Điều chỉnh cộng/trừ thêm của Manager
    adjustedDays: {
      type: Number,
      default: 0,
    },
    note: {
      type: String,
      default: "",
      trim: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

leaveQuotaSchema.index({ user: 1, year: 1 }, { unique: true });
leaveQuotaSchema.index({ year: 1, user: 1 });

module.exports = mongoose.model("LeaveQuota", leaveQuotaSchema);
