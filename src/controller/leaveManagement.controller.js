const { GoogleGenerativeAI } = require("@google/generative-ai");
const { google } = require("googleapis");
const { Readable } = require("stream");
const fs = require("fs");
const path = require("path");
const ExcelJS = require("exceljs");
const mammoth = require("mammoth");
const LeaveQuota = require("../models/leaveQuota.model");
const LeaveRequest = require("../models/leaveRequest.model");
const User = require("../models/user.model");
const ChatbotConfig = require("../models/chatbotConfig.model");
const { authorize, getOrCreateMonthFolder, sanitizeFileName } = require("./uploadfile.Controller");
const { sendLeaveManagementNotificationEmail } = require("../service/NodeMailer.service/email");
const zaloOAService = require("../services/zaloOA.service");
const {
  GEMINI_REQUEST_OPTIONS,
  DEFAULT_GEMINI_MODELS,
  fetchAvailableGeminiModels,
  formatGeminiErrorMessage,
} = require("../utils/geminiHelper");

const LEAVE_TYPE_LABELS = {
  ANNUAL_LEAVE: "Nghỉ phép năm (Điều 113-114 BLLĐ)",
  PERSONAL_PAID: "Nghỉ việc riêng hưởng nguyên lương (Điều 115 BLLĐ)",
  UNPAID: "Nghỉ không hưởng lương",
  SICK_MATERNITY: "Nghỉ ốm đau / Thai sản (BHXH)",
  OTHER: "Nghỉ chế độ khác",
};

const STATUS_LABELS = {
  APPROVED: "Đã ghi nhận / Duyệt",
  PENDING: "Chờ xử lý",
  CANCELLED: "Đã hủy",
};

const ACTIVE_NON_ADMIN_ROLES = ["bgh", "staff", "manager", "cappho", "chuyenvien", "captruong"];

const normalizeViText = (str) =>
  String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .trim();

const isLeaveManagerOrAdmin = (user) => {
  const role = String(user?.role || "").toLowerCase();
  return role === "admin" || role === "manager";
};

const isBghOrManagerOrAdmin = (user) => {
  const role = String(user?.role || "").toLowerCase();
  return role === "admin" || role === "manager" || role === "bgh";
};

const isDeptLeader = (user) => {
  if (!user) return false;
  const role = String(user?.role || "").toLowerCase();
  if (["admin", "manager", "bgh", "chuyenvien"].includes(role)) return false;
  if (role === "captruong" || role === "cappho") return true;

  const posName = String(user?.position?.positionName || "").toLowerCase().trim();
  const posCode = String(
    user?.position?.abbreviation || user?.position?.code || user?.position?.positionCode || ""
  )
    .toUpperCase()
    .trim();

  if (!posName && !posCode) return false;
  if (posName.includes("nguyên") || posName.includes("cựu") || ["NHT", "NPHT"].includes(posCode)) {
    return false;
  }
  if (
    posName.includes("tổ trưởng") ||
    posName.includes("tổ phó") ||
    posName.includes("tổ chuyên môn") ||
    posName.includes("bộ môn") ||
    ["TTCM", "TPCM", "TTBM", "TPBM", "TCM", "BM", "GV", "CV", "NV"].includes(posCode) ||
    /^(giảng viên|chuyên viên|nhân viên|viên chức|kế toán|thủ quỹ|văn thư|thư ký|bảo vệ|tạp vụ)/i.test(posName)
  ) {
    return false;
  }
  if (posName.includes("hiệu trưởng")) return false;

  if (["TP", "TK", "GD", "BT", "TB", "PTP", "PTK", "PGD", "PBT", "PTB"].includes(posCode)) {
    return true;
  }
  return (
    posName.includes("trưởng phòng") ||
    posName.includes("trưởng khoa") ||
    posName.includes("trưởng ban") ||
    posName.includes("trưởng trung tâm") ||
    posName.includes("giám đốc") ||
    posName.includes("bí thư đoàn") ||
    posName.includes("phó bí thư")
  );
};

const resolveActorWithPosition = async (reqUser) => {
  if (!reqUser?._id) return reqUser;
  if (reqUser.position && typeof reqUser.position === "object" && reqUser.position.positionName !== undefined) {
    return reqUser;
  }
  const fresh = await User.findById(reqUser._id)
    .select("_id name role department position")
    .populate("position", "positionName positionCode abbreviation")
    .lean();
  return fresh || reqUser;
};

const getUserDeptId = (user) => String(user?.department?._id || user?.department || "");

const canManageUserLeaveRequest = (actor, targetDepartmentId, targetUserId) => {
  if (isLeaveManagerOrAdmin(actor)) return true;
  if (String(actor?._id || "") === String(targetUserId || "")) return true;
  if (isDeptLeader(actor)) {
    const actorDeptId = getUserDeptId(actor);
    return Boolean(actorDeptId && String(targetDepartmentId || "") === actorDeptId);
  }
  return false;
};

/**
 * Tính số ngày phép tăng thêm theo thâm niên (Điều 114 BLLĐ 2019: cứ đủ 5 năm +1 ngày)
 */
const calculateSeniorityBonusDays = (workStartDate, targetYear) => {
  if (!workStartDate) return 0;
  const start = new Date(workStartDate);
  if (Number.isNaN(start.getTime())) return 0;
  const refDate = new Date(Number(targetYear) || new Date().getFullYear(), 11, 31);
  let years = refDate.getFullYear() - start.getFullYear();
  const monthDiff = refDate.getMonth() - start.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && refDate.getDate() < start.getDate())) {
    years -= 1;
  }
  return years >= 5 ? Math.floor(years / 5) : 0;
};

/**
 * Tính quỹ phép năm và số ngày đã dùng / còn lại cho 1 nhân sự trong năm
 */
const computeUserLeaveBalance = async (userId, year) => {
  const targetYear = Number(year) || new Date().getFullYear();
  const [quota, approvedRequests] = await Promise.all([
    LeaveQuota.findOne({ user: userId, year: targetYear }).lean(),
    LeaveRequest.find({
      user: userId,
      year: targetYear,
      status: "APPROVED",
    })
      .select("leaveType leaveDays deductAnnualLeave")
      .lean(),
  ]);

  const baseDays = quota ? Number(quota.baseDays ?? 12) : 12;
  const seniorityDays = quota ? Number(quota.seniorityDays ?? 0) : 0;
  const carriedOverDays = quota ? Number(quota.carriedOverDays ?? 0) : 0;
  const adjustedDays = quota ? Number(quota.adjustedDays ?? 0) : 0;
  const totalEntitledDays = Math.max(0, baseDays + seniorityDays + carriedOverDays + adjustedDays);

  let usedAnnualDays = 0;
  let usedOtherDays = 0;

  approvedRequests.forEach((reqItem) => {
    const days = Number(reqItem.leaveDays) || 0;
    const shouldDeduct =
      reqItem.leaveType === "ANNUAL_LEAVE" && reqItem.deductAnnualLeave !== false;
    if (shouldDeduct) {
      usedAnnualDays += days;
    } else {
      usedOtherDays += days;
    }
  });

  const remainingDays = Number((totalEntitledDays - usedAnnualDays).toFixed(1));

  return {
    year: targetYear,
    workStartDate: quota?.workStartDate || null,
    baseDays,
    seniorityDays,
    carriedOverDays,
    adjustedDays,
    totalEntitledDays: Number(totalEntitledDays.toFixed(1)),
    usedAnnualDays: Number(usedAnnualDays.toFixed(1)),
    usedOtherDays: Number(usedOtherDays.toFixed(1)),
    remainingDays,
    note: quota?.note || "",
  };
};

/**
 * [GET] /api/leave-management/summary
 * Bảng tổng hợp quỹ phép năm của nhân sự theo Luật Lao động VN
 */
const getLeaveSummary = async (req, res) => {
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    const { department, search } = req.query;
    const actor = await resolveActorWithPosition(req.user);
    const canViewAll = isBghOrManagerOrAdmin(actor);
    const deptLeader = isDeptLeader(actor);
    const actorDeptId = getUserDeptId(actor);

    const userFilter = { role: { $in: ACTIVE_NON_ADMIN_ROLES } };
    if (canViewAll) {
      if (department) userFilter.department = department;
    } else if (deptLeader && actorDeptId) {
      userFilter.department = actorDeptId;
    } else {
      userFilter._id = req.user._id;
    }

    const users = await User.find(userFilter)
      .select("name email role department position")
      .populate("department", "departmentName departmentCode")
      .populate("position", "positionName positionCode")
      .sort({ name: 1 })
      .lean();

    const userIds = users.map((u) => u._id);

    const [quotas, usageAgg] = await Promise.all([
      LeaveQuota.find({ user: { $in: userIds }, year }).lean(),
      LeaveRequest.aggregate([
        {
          $match: {
            user: { $in: userIds },
            year,
            status: { $in: ["APPROVED", "PENDING"] },
          },
        },
        {
          $group: {
            _id: {
              user: "$user",
              status: "$status",
              isAnnualDeduct: {
                $and: [
                  { $eq: ["$leaveType", "ANNUAL_LEAVE"] },
                  { $ne: ["$deductAnnualLeave", false] },
                ],
              },
            },
            totalDays: { $sum: "$leaveDays" },
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const quotaMap = new Map(quotas.map((q) => [String(q.user), q]));
    const pendingMap = new Map();
    const usageMap = new Map();

    usageAgg.forEach((row) => {
      const uid = String(row._id.user);
      if (row._id.status === "PENDING") {
        pendingMap.set(uid, (pendingMap.get(uid) || 0) + (row.count || 0));
        return;
      }
      const cur = usageMap.get(uid) || { usedAnnualDays: 0, usedOtherDays: 0, requestCount: 0 };
      const days = Number(row.totalDays) || 0;
      if (row._id.isAnnualDeduct) {
        cur.usedAnnualDays += days;
      } else {
        cur.usedOtherDays += days;
      }
      cur.requestCount += row.count || 0;
      usageMap.set(uid, cur);
    });

    const term = normalizeViText(search);
    const summaryList = users
      .filter((u) => {
        if (!term) return true;
        const hay = normalizeViText(
          `${u.name || ""} ${u.email || ""} ${u.department?.departmentName || ""} ${u.position?.positionName || ""}`
        );
        return hay.includes(term);
      })
      .map((u) => {
        const uid = String(u._id);
        const q = quotaMap.get(uid);
        const usage = usageMap.get(uid) || { usedAnnualDays: 0, usedOtherDays: 0, requestCount: 0 };

        const baseDays = q ? Number(q.baseDays ?? 12) : 12;
        const seniorityDays = q ? Number(q.seniorityDays ?? 0) : 0;
        const carriedOverDays = q ? Number(q.carriedOverDays ?? 0) : 0;
        const adjustedDays = q ? Number(q.adjustedDays ?? 0) : 0;
        const totalEntitledDays = Math.max(0, baseDays + seniorityDays + carriedOverDays + adjustedDays);
        const remainingDays = Number((totalEntitledDays - usage.usedAnnualDays).toFixed(1));

        return {
          user: {
            _id: u._id,
            name: u.name,
            email: u.email,
            role: u.role,
            departmentName: u.department?.departmentName || "Chưa phân bổ",
            departmentId: u.department?._id || null,
            positionName: u.position?.positionName || (u.role === "admin" ? "Quản trị viên" : "Cán bộ"),
          },
          year,
          hasCustomQuota: Boolean(q),
          workStartDate: q?.workStartDate || null,
          baseDays,
          seniorityDays,
          carriedOverDays,
          adjustedDays,
          totalEntitledDays: Number(totalEntitledDays.toFixed(1)),
          usedAnnualDays: Number(usage.usedAnnualDays.toFixed(1)),
          usedOtherDays: Number(usage.usedOtherDays.toFixed(1)),
          remainingDays,
          approvedCount: usage.requestCount,
          pendingCount: pendingMap.get(uid) || 0,
          note: q?.note || "",
        };
      });

    return res.status(200).json({
      success: true,
      year,
      data: summaryList,
      canManage: isLeaveManagerOrAdmin(req.user),
      canManageQuotas: isLeaveManagerOrAdmin(req.user),
      canViewAll,
      isAdmin: String(req.user?.role || "").toLowerCase() === "admin",
      isDeptLeader: deptLeader,
      userDepartmentId: actorDeptId,
      currentUserId: String(req.user._id),
    });
  } catch (error) {
    console.error("Lỗi getLeaveSummary:", error);
    return res.status(500).json({ success: false, message: "Lỗi khi tải tổng hợp phép năm", error: error.message });
  }
};

/**
 * [PUT] /api/leave-management/quota/:userId
 * Manager cập nhật quỹ phép năm cho 1 nhân sự
 */
const upsertLeaveQuota = async (req, res) => {
  try {
    if (!isLeaveManagerOrAdmin(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Chỉ Manager hoặc Admin mới có quyền cập nhật quỹ phép năm.",
      });
    }

    const { userId } = req.params;
    const {
      year = new Date().getFullYear(),
      workStartDate,
      baseDays = 12,
      seniorityDays,
      autoCalculateSeniority = false,
      carriedOverDays = 0,
      adjustedDays = 0,
      note = "",
    } = req.body;

    const targetUser = await User.findById(userId).select("_id name");
    if (!targetUser) {
      return res.status(404).json({ success: false, message: "Không tìm thấy nhân sự." });
    }

    const targetYear = Number(year) || new Date().getFullYear();
    const parsedStartDate = workStartDate ? new Date(workStartDate) : null;
    const computedSeniority =
      autoCalculateSeniority && parsedStartDate
        ? calculateSeniorityBonusDays(parsedStartDate, targetYear)
        : Number(seniorityDays ?? 0);

    const quota = await LeaveQuota.findOneAndUpdate(
      { user: userId, year: targetYear },
      {
        $set: {
          workStartDate: parsedStartDate,
          baseDays: Math.max(0, Number(baseDays) || 0),
          seniorityDays: Math.max(0, Number(computedSeniority) || 0),
          carriedOverDays: Math.max(0, Number(carriedOverDays) || 0),
          adjustedDays: Number(adjustedDays) || 0,
          note: String(note || "").trim(),
          updatedBy: req.user._id,
        },
      },
      { upsert: true, new: true }
    );

    const balance = await computeUserLeaveBalance(userId, targetYear);

    return res.status(200).json({
      success: true,
      message: `Đã cập nhật quỹ phép năm ${targetYear} cho ${targetUser.name}.`,
      data: { quota, balance },
    });
  } catch (error) {
    console.error("Lỗi upsertLeaveQuota:", error);
    return res.status(500).json({ success: false, message: "Lỗi khi cập nhật quỹ phép năm", error: error.message });
  }
};

/**
 * [POST] /api/leave-management/quota/sync
 * Khởi tạo/tính lại phép thâm niên theo Luật Lao động 2019 cho toàn trường trong năm
 */
const syncQuotasByLaborLaw = async (req, res) => {
  try {
    if (!isLeaveManagerOrAdmin(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Chỉ Manager hoặc Admin mới có quyền đồng bộ quỹ phép toàn trường.",
      });
    }

    const targetYear = Number(req.body?.year) || new Date().getFullYear();
    const users = await User.find({ role: { $in: ACTIVE_NON_ADMIN_ROLES } }).select("_id name").lean();
    const existingQuotas = await LeaveQuota.find({ year: targetYear }).lean();
    const quotaMap = new Map(existingQuotas.map((q) => [String(q.user), q]));

    let createdCount = 0;
    let updatedSeniorityCount = 0;

    for (const u of users) {
      const existing = quotaMap.get(String(u._id));
      if (!existing) {
        await LeaveQuota.create({
          user: u._id,
          year: targetYear,
          baseDays: 12,
          seniorityDays: 0,
          carriedOverDays: 0,
          adjustedDays: 0,
          updatedBy: req.user._id,
        });
        createdCount += 1;
      } else if (existing.workStartDate) {
        const expectedSeniority = calculateSeniorityBonusDays(existing.workStartDate, targetYear);
        if (expectedSeniority !== existing.seniorityDays) {
          await LeaveQuota.updateOne(
            { _id: existing._id },
            { $set: { seniorityDays: expectedSeniority, updatedBy: req.user._id } }
          );
          updatedSeniorityCount += 1;
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: `Đã đồng bộ quỹ phép năm ${targetYear}: khởi tạo mới ${createdCount} hồ sơ, cập nhật thâm niên ${updatedSeniorityCount} hồ sơ.`,
    });
  } catch (error) {
    console.error("Lỗi syncQuotasByLaborLaw:", error);
    return res.status(500).json({ success: false, message: "Lỗi đồng bộ quỹ phép năm", error: error.message });
  }
};

/**
 * [GET] /api/leave-management/requests
 * Danh sách đơn nghỉ phép đã ghi nhận
 */
const getLeaveRequests = async (req, res) => {
  try {
    const { year, department, userId, leaveType, status, search } = req.query;
    const actor = await resolveActorWithPosition(req.user);
    const canViewAll = isBghOrManagerOrAdmin(actor);
    const deptLeader = isDeptLeader(actor);
    const actorDeptId = getUserDeptId(actor);

    const query = {};
    if (year) query.year = Number(year);
    if (canViewAll) {
      if (userId) query.user = userId;
      if (department) query.department = department;
    } else if (deptLeader && actorDeptId) {
      query.department = actorDeptId;
      if (userId) query.user = userId;
    } else {
      query.user = req.user._id;
    }
    if (leaveType) query.leaveType = leaveType;
    if (status) query.status = status;

    if (search && search.trim()) {
      const reg = new RegExp(search.trim(), "i");
      query.$or = [
        { userName: reg },
        { departmentName: reg },
        { reason: reg },
        { handoverNote: reg },
      ];
    }

    const requests = await LeaveRequest.find(query)
      .select("-history -attachment.localPath")
      .populate("user", "name email")
      .populate("department", "departmentName")
      .populate("createdBy", "name")
      .sort({ startDate: -1, createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      data: requests,
      total: requests.length,
      canManage: isLeaveManagerOrAdmin(req.user),
      isAdmin: String(req.user?.role || "").toLowerCase() === "admin",
      isDeptLeader: deptLeader,
      currentUserId: String(req.user._id),
    });
  } catch (error) {
    console.error("Lỗi getLeaveRequests:", error);
    return res.status(500).json({ success: false, message: "Lỗi tải danh sách đơn nghỉ phép", error: error.message });
  }
};

/**
 * [POST] /api/leave-management/parse-ai
 * Dùng Gemini AI đọc file đơn xin nghỉ phép (PDF, Ảnh chụp/Scan, Word .docx) và trích xuất thông tin tự động
 */
const parseLeaveFormWithAI = async (req, res) => {
  try {
    const file = req.file;
    if (!file || !file.buffer) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng chọn file đơn xin nghỉ phép (PDF, Ảnh JPG/PNG hoặc Word .docx).",
      });
    }

    const config = await ChatbotConfig.findOne().lean();
    const apiKey = (config?.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(400).json({
        success: false,
        message: "Hệ thống chưa cấu hình Google Gemini API Key. Vui lòng kiểm tra trong Cấu hình AI.",
      });
    }

    const mimeType = (file.mimetype || "").toLowerCase();
    const lowerName = (file.originalname || "").toLowerCase();
    const isPdf = mimeType === "application/pdf" || lowerName.endsWith(".pdf");
    const isImage = mimeType.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(lowerName);
    const isDocx =
      mimeType.includes("wordprocessingml") ||
      lowerName.endsWith(".docx");

    if (!isPdf && !isImage && !isDocx) {
      return res.status(400).json({
        success: false,
        message: "Định dạng file chưa được hỗ trợ phân tích AI. Vui lòng dùng PDF, Ảnh (PNG/JPG/WEBP) hoặc Word (.docx).",
      });
    }

    if (file.buffer.length > 15 * 1024 * 1024) {
      return res.status(400).json({
        success: false,
        message: "Dung lượng file vượt quá 15MB để gửi cho Gemini AI. Vui lòng nén nhỏ file.",
      });
    }

    let docxText = "";
    let mediaPart = null;

    if (isDocx) {
      const extracted = await mammoth.extractRawText({ buffer: file.buffer });
      docxText = (extracted?.value || "").trim();
      if (!docxText) {
        return res.status(400).json({
          success: false,
          message: "Không trích xuất được nội dung văn bản từ file Word này.",
        });
      }
    } else {
      mediaPart = {
        inlineData: {
          data: file.buffer.toString("base64"),
          mimeType: isPdf ? "application/pdf" : (mimeType || "image/jpeg"),
        },
      };
    }

    const prompt = `Bạn là trợ lý nhân sự chuyên nghiệp am hiểu Bộ luật Lao động Việt Nam 2019 (Điều 113, 114, 115).
Hãy đọc kỹ nội dung đơn xin nghỉ phép được cung cấp và trích xuất chính xác thông tin dưới dạng JSON thuần (KHÔNG bọc markdown \`\`\`json, KHÔNG giải thích thêm):

{
  "employeeName": "Họ và tên đầy đủ của người làm đơn xin nghỉ phép (hoặc rỗng nếu không thấy)",
  "departmentName": "Tên phòng/khoa/đơn vị công tác ghi trên đơn (hoặc rỗng)",
  "leaveType": "Chọn 1 trong 5 mã: ANNUAL_LEAVE | PERSONAL_PAID | UNPAID | SICK_MATERNITY | OTHER",
  "startDate": "YYYY-MM-DD (ngày bắt đầu nghỉ, nếu thiếu năm thì suy ra từ ngày ký đơn hoặc năm hiện tại ${new Date().getFullYear()})",
  "endDate": "YYYY-MM-DD (ngày kết thúc nghỉ; nếu chỉ nghỉ 1 ngày hoặc nửa ngày thì trùng startDate)",
  "leaveDays": 1,
  "reason": "Tóm tắt ngắn gọn lý do xin nghỉ phép",
  "handoverNote": "Thông tin người nhận bàn giao công việc trong thời gian nghỉ (nếu ghi trên đơn, không có thì rỗng)",
  "confidence": "HIGH | MEDIUM | LOW",
  "summary": "Tóm tắt 1-2 câu nội dung đơn nghỉ phép đã đọc được"
}

QUY TẮC PHÂN LOẠI & TÍNH SỐ NGÀY:
- ANNUAL_LEAVE: Nghỉ phép năm, nghỉ việc riêng trừ phép năm.
- PERSONAL_PAID: Nghỉ việc riêng hưởng nguyên lương theo Điều 115 BLLĐ 2019 (bản thân kết hôn 3 ngày; con đẻ/con nuôi kết hôn 1 ngày; tang chế cha mẹ hai bên, vợ/chồng, con 3 ngày).
- UNPAID: Xin nghỉ không hưởng lương.
- SICK_MATERNITY: Nghỉ ốm, nằm viện, thai sản, dưỡng sức.
- OTHER: Chế độ khác.
- leaveDays là số dương (hỗ trợ 0.5 nếu ghi nghỉ buổi sáng/chiều hoặc nửa ngày). Nếu đơn ghi rõ tổng số ngày xin nghỉ (ví dụ: "xin nghỉ 02 ngày từ ... đến ...") thì ưu tiên lấy đúng con số đó; nếu chỉ ghi từ ngày A đến ngày B thì tính số ngày nghỉ thực tế.
${docxText ? `\nNỘI DUNG ĐƠN XIN NGHỈ PHÉP:\n${docxText}` : ""}`;

    const genAI = new GoogleGenerativeAI(apiKey);
    const configuredModel = typeof config?.model === "string" ? config.model.trim() : "";
    let candidateModels = Array.from(
      new Set([configuredModel, ...DEFAULT_GEMINI_MODELS].filter((m) => typeof m === "string" && m.trim()))
    );

    let aiText = "";
    let usedModel = "";
    let lastErr = null;

    const runWithModels = async (list) => {
      for (const mName of list) {
        try {
          const model = genAI.getGenerativeModel({ model: mName }, GEMINI_REQUEST_OPTIONS);
          const parts = mediaPart ? [prompt, mediaPart] : [prompt];
          const result = await model.generateContent(parts);
          const text = result?.response?.text?.() || "";
          if (text.trim()) {
            aiText = text.trim();
            usedModel = mName;
            return true;
          }
        } catch (err) {
          lastErr = err;
          console.warn(`[Leave AI] Model ${mName} thất bại:`, err.message);
        }
      }
      return false;
    };

    let ok = await runWithModels(candidateModels);
    if (!ok) {
      const dynamic = await fetchAvailableGeminiModels(apiKey);
      const extra = dynamic.filter((m) => !candidateModels.includes(m));
      if (extra.length > 0) {
        ok = await runWithModels(extra);
      }
    }

    if (!ok || !aiText) {
      throw lastErr || new Error("Không thể phân tích đơn nghỉ phép bằng Gemini AI.");
    }

    // Trích JSON từ kết quả AI
    const jsonMatch = aiText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error("Gemini AI trả về dữ liệu không đúng định dạng JSON.");
    }
    const parsed = JSON.parse(jsonMatch[0]);

    // Tự động ghép nhân sự trong DB theo tên (trong phạm vi quyền của người dùng)
    let matchedUser = null;
    if (parsed.employeeName) {
      const targetNorm = normalizeViText(parsed.employeeName);
      const matchFilter = { role: { $in: ACTIVE_NON_ADMIN_ROLES } };
      const actor = await resolveActorWithPosition(req.user);
      if (!isLeaveManagerOrAdmin(actor)) {
        const actorDeptId = getUserDeptId(actor);
        if (isDeptLeader(actor) && actorDeptId) {
          matchFilter.department = actorDeptId;
        } else {
          matchFilter._id = actor._id;
        }
      }
      const allUsers = await User.find(matchFilter)
        .select("_id name email department position")
        .populate("department", "departmentName")
        .populate("position", "positionName")
        .lean();

      matchedUser =
        allUsers.find((u) => normalizeViText(u.name) === targetNorm) ||
        allUsers.find(
          (u) =>
            normalizeViText(u.name).includes(targetNorm) ||
            targetNorm.includes(normalizeViText(u.name))
        ) ||
        null;
    }

    const validTypes = ["ANNUAL_LEAVE", "PERSONAL_PAID", "UNPAID", "SICK_MATERNITY", "OTHER"];
    const leaveType = validTypes.includes(parsed.leaveType) ? parsed.leaveType : "ANNUAL_LEAVE";
    const leaveDays = Math.max(0.5, Number(parsed.leaveDays) || 1);

    return res.status(200).json({
      success: true,
      message: "Gemini AI đã phân tích xong thông tin đơn xin nghỉ phép.",
      data: {
        employeeName: parsed.employeeName || "",
        matchedUserId: matchedUser?._id || null,
        matchedUserName: matchedUser?.name || "",
        departmentName: matchedUser?.department?.departmentName || parsed.departmentName || "",
        leaveType,
        startDate: parsed.startDate || null,
        endDate: parsed.endDate || parsed.startDate || null,
        leaveDays,
        reason: parsed.reason || "",
        handoverNote: parsed.handoverNote || "",
        confidence: parsed.confidence || "MEDIUM",
        summary: parsed.summary || "",
        model: usedModel,
      },
    });
  } catch (error) {
    console.error("Lỗi parseLeaveFormWithAI:", error);
    return res.status(500).json({
      success: false,
      message: formatGeminiErrorMessage(error, "Lỗi phân tích đơn bằng Gemini AI"),
      error: error.message,
    });
  }
};

const notifyLeaveStakeholders = async ({
  action = "CREATED",
  leaveRequest = {},
  targetUser = null,
  actorUser = {},
  balance = null,
}) => {
  try {
    const managers = await User.find({ role: "manager" })
      .select("_id name email zaloId zaloNotifications emailNotifications")
      .lean();

    let resolvedTarget = targetUser;
    if (resolvedTarget && resolvedTarget._id && !resolvedTarget.zaloId && !resolvedTarget.email) {
      resolvedTarget = await User.findById(resolvedTarget._id)
        .select("_id name email department zaloId zaloNotifications emailNotifications")
        .populate("department", "departmentName")
        .lean();
    }

    const recipientMap = new Map();
    managers.forEach((m) => {
      if (m?._id) recipientMap.set(String(m._id), m);
    });
    if (resolvedTarget?._id) {
      recipientMap.set(String(resolvedTarget._id), resolvedTarget);
    }
    const recipients = Array.from(recipientMap.values());
    if (recipients.length === 0) return;

    sendLeaveManagementNotificationEmail({
      recipientUsers: recipients,
      action,
      leaveRequest,
      targetUser: resolvedTarget || {},
      actorUser,
      balance,
    }).catch((err) => console.warn("Lỗi gửi email thông báo nghỉ phép:", err?.message));

    zaloOAService
      .notifyLeaveManagement({
        recipientUsers: recipients,
        action,
        leaveRequest,
        targetUser: resolvedTarget || {},
        actorUser,
        balance,
      })
      .catch((err) => console.warn("Lỗi gửi Zalo thông báo nghỉ phép:", err?.message));
  } catch (err) {
    console.warn("Lỗi notifyLeaveStakeholders:", err?.message);
  }
};

/**
 * Helper upload file đơn xin nghỉ phép lên Google Drive (fallback lưu local nếu Drive lỗi)
 */
const uploadAttachmentToDrive = async (file, userName) => {
  if (!file || !file.buffer) return null;
  const safeName = sanitizeFileName(file.originalname || "don_nghi_phep");
  const uniqueName = `nghiphep_${sanitizeFileName(userName || "nsg")}_${Date.now()}_${safeName}`;

  try {
    const auth = await authorize();
    const drive = google.drive({ version: "v3", auth });
    const folderId = await getOrCreateMonthFolder(drive);

    const resUpload = await drive.files.create({
      requestBody: { name: uniqueName, parents: [folderId] },
      media: { mimeType: file.mimetype || "application/octet-stream", body: Readable.from(file.buffer) },
      fields: "id, name, mimeType, webViewLink",
      supportsAllDrives: true,
    });

    return {
      fileId: resUpload.data.id,
      fileName: file.originalname || resUpload.data.name,
      mimeType: resUpload.data.mimeType || file.mimetype || "",
      size: file.size || file.buffer.length || 0,
      fileUrl: resUpload.data.webViewLink || `https://drive.google.com/file/d/${resUpload.data.id}/view`,
      localPath: "",
    };
  } catch (driveErr) {
    console.warn("Google Drive upload fallback -> local:", driveErr.message);
    const dir = path.join(__dirname, "../../uploads/leave-forms");
    fs.mkdirSync(dir, { recursive: true });
    const localPath = path.join(dir, uniqueName);
    fs.writeFileSync(localPath, file.buffer);
    return {
      fileId: "",
      fileName: file.originalname || safeName,
      mimeType: file.mimetype || "application/octet-stream",
      size: file.size || file.buffer.length || 0,
      fileUrl: "",
      localPath,
    };
  }
};

/**
 * [POST] /api/leave-management/requests
 * Manager tạo/ghi nhận đơn xin nghỉ phép (có thể đính kèm file đơn) và tự động trừ quỹ phép năm
 */
const createLeaveRequest = async (req, res) => {
  try {
    const {
      userId: rawUserId,
      leaveType = "ANNUAL_LEAVE",
      startDate,
      endDate,
      leaveDays,
      deductAnnualLeave,
      reason = "",
      handoverNote = "",
      status = "APPROVED",
      aiUsed = false,
      aiConfidence = "",
      aiSummary = "",
      aiModel = "",
    } = req.body;

    const userId = rawUserId || req.user._id;

    if (!userId || !startDate || !endDate) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng chọn nhân sự và khoảng thời gian nghỉ phép.",
      });
    }

    const targetUser = await User.findById(userId)
      .populate("department", "departmentName")
      .populate("position", "positionName")
      .lean();

    if (!targetUser) {
      return res.status(404).json({ success: false, message: "Không tìm thấy nhân sự." });
    }

    const actor = await resolveActorWithPosition(req.user);
    if (!canManageUserLeaveRequest(actor, targetUser.department?._id, targetUser._id)) {
      return res.status(403).json({
        success: false,
        message: "Bạn chỉ có quyền cập nhật đơn nghỉ phép cho bản thân hoặc thành viên thuộc đơn vị mình (đối với Cấp trưởng/Cấp phó).",
      });
    }

    const parsedStart = new Date(startDate);
    const parsedEnd = new Date(endDate);
    if (Number.isNaN(parsedStart.getTime()) || Number.isNaN(parsedEnd.getTime())) {
      return res.status(400).json({ success: false, message: "Ngày bắt đầu hoặc kết thúc không hợp lệ." });
    }

    const daysNum = Number(leaveDays);
    if (!Number.isFinite(daysNum) || daysNum < 0.5) {
      return res.status(400).json({ success: false, message: "Số ngày nghỉ phép phải tối thiểu 0.5 ngày." });
    }

    const targetYear = parsedStart.getFullYear();
    const shouldDeduct =
      leaveType === "ANNUAL_LEAVE"
        ? deductAnnualLeave === undefined
          ? true
          : deductAnnualLeave === true || deductAnnualLeave === "true"
        : false;

    let attachmentData = { fileId: "", fileName: "", mimeType: "", size: 0, fileUrl: "", localPath: "" };
    if (req.file && req.file.buffer) {
      try {
        const uploaded = await uploadAttachmentToDrive(req.file, targetUser.name);
        if (uploaded) attachmentData = uploaded;
      } catch (driveErr) {
        console.warn("Lỗi upload file đơn nghỉ phép lên Drive:", driveErr.message);
      }
    }

    const newRequest = await LeaveRequest.create({
      user: targetUser._id,
      userName: targetUser.name,
      department: targetUser.department?._id || null,
      departmentName: targetUser.department?.departmentName || "",
      positionName: targetUser.position?.positionName || "",
      year: targetYear,
      leaveType,
      startDate: parsedStart,
      endDate: parsedEnd,
      leaveDays: daysNum,
      deductAnnualLeave: shouldDeduct,
      reason: String(reason || "").trim(),
      handoverNote: String(handoverNote || "").trim(),
      status: ["APPROVED", "PENDING", "CANCELLED"].includes(status) ? status : "APPROVED",
      attachment: attachmentData,
      aiExtracted: {
        used: aiUsed === true || aiUsed === "true",
        confidence: String(aiConfidence || ""),
        rawSummary: String(aiSummary || ""),
        model: String(aiModel || ""),
      },
      createdBy: req.user._id,
      updatedBy: req.user._id,
      history: [
        {
          action: "Ghi nhận đơn nghỉ phép",
          actor: req.user._id,
          actorName: req.user.name,
          details: `${req.user.name} đã ghi nhận ${daysNum} ngày (${LEAVE_TYPE_LABELS[leaveType] || leaveType})${
            aiUsed === true || aiUsed === "true" ? " [Trích xuất bằng Gemini AI]" : ""
          }.`,
        },
      ],
    });

    const balance = await computeUserLeaveBalance(targetUser._id, targetYear);

    const notifyAction = newRequest.status === "APPROVED" ? "APPROVED" : newRequest.status === "CANCELLED" ? "CANCELLED" : "CREATED";
    notifyLeaveStakeholders({
      action: notifyAction,
      leaveRequest: newRequest.toObject(),
      targetUser,
      actorUser: actor,
      balance,
    });

    return res.status(201).json({
      success: true,
      message: `Đã ghi nhận đơn nghỉ phép (${daysNum} ngày) cho ${targetUser.name}. Phép năm ${targetYear} còn lại: ${balance.remainingDays} ngày.`,
      data: {
        request: newRequest,
        balance,
      },
    });
  } catch (error) {
    console.error("Lỗi createLeaveRequest:", error);
    return res.status(500).json({ success: false, message: "Lỗi khi ghi nhận đơn nghỉ phép", error: error.message });
  }
};

/**
 * [PUT] /api/leave-management/requests/:id
 * Manager chỉnh sửa thông tin đơn nghỉ phép (tự động cập nhật lại phép còn lại)
 */
const updateLeaveRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const record = await LeaveRequest.findById(id);
    if (!record) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn nghỉ phép." });
    }

    const actor = await resolveActorWithPosition(req.user);
    if (!canManageUserLeaveRequest(actor, record.department, record.user)) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền chỉnh sửa đơn nghỉ phép này.",
      });
    }

    const {
      leaveType,
      startDate,
      endDate,
      leaveDays,
      deductAnnualLeave,
      reason,
      handoverNote,
      status,
    } = req.body;

    if (leaveType !== undefined) record.leaveType = leaveType;
    if (startDate !== undefined) {
      const d = new Date(startDate);
      if (!Number.isNaN(d.getTime())) {
        record.startDate = d;
        record.year = d.getFullYear();
      }
    }
    if (endDate !== undefined) {
      const d = new Date(endDate);
      if (!Number.isNaN(d.getTime())) record.endDate = d;
    }
    if (leaveDays !== undefined) {
      const daysNum = Number(leaveDays);
      if (!Number.isFinite(daysNum) || daysNum < 0.5) {
        return res.status(400).json({ success: false, message: "Số ngày nghỉ tối thiểu 0.5 ngày." });
      }
      record.leaveDays = daysNum;
    }

    record.deductAnnualLeave =
      record.leaveType === "ANNUAL_LEAVE"
        ? deductAnnualLeave !== undefined
          ? deductAnnualLeave === true || deductAnnualLeave === "true"
          : record.deductAnnualLeave !== false
        : false;

    if (reason !== undefined) record.reason = String(reason || "").trim();
    if (handoverNote !== undefined) record.handoverNote = String(handoverNote || "").trim();
    if (status !== undefined && ["APPROVED", "PENDING", "CANCELLED"].includes(status)) {
      record.status = status;
    }

    if (req.file && req.file.buffer) {
      try {
        const uploaded = await uploadAttachmentToDrive(req.file, record.userName);
        if (uploaded) record.attachment = uploaded;
      } catch (driveErr) {
        console.warn("Lỗi cập nhật file đơn nghỉ phép:", driveErr.message);
      }
    }

    record.updatedBy = req.user._id;
    record.history.push({
      action: "Cập nhật đơn nghỉ phép",
      actor: req.user._id,
      actorName: req.user.name,
      details: `${req.user.name} đã cập nhật: ${record.leaveDays} ngày (${LEAVE_TYPE_LABELS[record.leaveType] || record.leaveType}) - Trạng thái: ${STATUS_LABELS[record.status] || record.status}.`,
    });

    await record.save();
    const balance = await computeUserLeaveBalance(record.user, record.year);

    const targetUserDoc = await User.findById(record.user)
      .select("_id name email department zaloId zaloNotifications emailNotifications")
      .populate("department", "departmentName")
      .lean();
    const notifyAction = record.status === "APPROVED" ? "APPROVED" : record.status === "CANCELLED" ? "CANCELLED" : "UPDATED";
    notifyLeaveStakeholders({
      action: notifyAction,
      leaveRequest: record.toObject(),
      targetUser: targetUserDoc,
      actorUser: actor,
      balance,
    });

    return res.status(200).json({
      success: true,
      message: `Đã cập nhật đơn nghỉ phép. Phép năm ${record.year} còn lại: ${balance.remainingDays} ngày.`,
      data: { request: record, balance },
    });
  } catch (error) {
    console.error("Lỗi updateLeaveRequest:", error);
    return res.status(500).json({ success: false, message: "Lỗi khi cập nhật đơn nghỉ phép", error: error.message });
  }
};

/**
 * [DELETE] /api/leave-management/requests/:id
 * Manager/Admin xóa đơn nghỉ phép (tự động hoàn lại số ngày phép vào quỹ)
 */
const deleteLeaveRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await LeaveRequest.findById(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn nghỉ phép." });
    }

    const isAdminUser = String(req.user?.role || "").toLowerCase() === "admin";
    if (existing.status === "APPROVED" && !isAdminUser) {
      return res.status(403).json({
        success: false,
        message: "Đơn nghỉ phép đã ở trạng thái Đã duyệt không được phép xóa (chỉ tài khoản Admin mới có quyền xóa).",
      });
    }

    const actor = await resolveActorWithPosition(req.user);
    if (!canManageUserLeaveRequest(actor, existing.department, existing.user)) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền xóa đơn nghỉ phép này.",
      });
    }

    const record = await LeaveRequest.findByIdAndDelete(id);

    const balance = await computeUserLeaveBalance(record.user, record.year);
    return res.status(200).json({
      success: true,
      message: `Đã xóa đơn nghỉ phép của ${record.userName}. Phép năm ${record.year} còn lại: ${balance.remainingDays} ngày.`,
      data: { balance },
    });
  } catch (error) {
    console.error("Lỗi deleteLeaveRequest:", error);
    return res.status(500).json({ success: false, message: "Lỗi khi xóa đơn nghỉ phép", error: error.message });
  }
};

/**
 * [GET] /api/leave-management/export
 * Xuất Excel tổng hợp quỹ phép năm & danh sách đơn nghỉ phép
 */
const exportLeaveExcel = async (req, res) => {
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    const actor = await resolveActorWithPosition(req.user);
    const canViewAll = isBghOrManagerOrAdmin(actor);
    const deptLeader = isDeptLeader(actor);
    const actorDeptId = getUserDeptId(actor);

    const userFilter = { role: { $in: ACTIVE_NON_ADMIN_ROLES } };
    if (canViewAll) {
      if (req.query.department) userFilter.department = req.query.department;
    } else if (deptLeader && actorDeptId) {
      userFilter.department = actorDeptId;
    } else {
      userFilter._id = req.user._id;
    }

    const users = await User.find(userFilter)
      .select("name email role department position")
      .populate("department", "departmentName")
      .populate("position", "positionName")
      .sort({ name: 1 })
      .lean();

    const userIds = users.map((u) => u._id);
    const [quotas, allApprovedRequests, rawRequests] = await Promise.all([
      LeaveQuota.find({ user: { $in: userIds }, year }).lean(),
      LeaveRequest.find({ user: { $in: userIds }, year, status: "APPROVED" }).lean(),
      LeaveRequest.find({
        user: { $in: userIds },
        year,
        ...(req.query.leaveType ? { leaveType: req.query.leaveType } : {}),
        ...(req.query.status ? { status: req.query.status } : {}),
      })
        .sort({ startDate: -1 })
        .lean(),
    ]);

    const searchTerm = normalizeViText(req.query.search);
    const filteredUsers = (searchTerm
      ? users.filter((u) =>
          normalizeViText(
            `${u.name || ""} ${u.email || ""} ${u.department?.departmentName || ""} ${u.position?.positionName || ""}`
          ).includes(searchTerm)
        )
      : users
    ).sort((a, b) => {
      const da = a.department?.departmentName || "Chưa phân bổ";
      const db = b.department?.departmentName || "Chưa phân bổ";
      const cmp = da.localeCompare(db, "vi");
      return cmp !== 0 ? cmp : (a.name || "").localeCompare(b.name || "", "vi");
    });

    const filteredRequests = searchTerm
      ? rawRequests.filter((r) =>
          normalizeViText(
            `${r.userName || ""} ${r.departmentName || ""} ${r.reason || ""} ${r.handoverNote || ""}`
          ).includes(searchTerm)
        )
      : rawRequests;

    const quotaMap = new Map(quotas.map((q) => [String(q.user), q]));
    const usageMap = new Map();
    allApprovedRequests.forEach((r) => {
      const uid = String(r.user);
      const cur = usageMap.get(uid) || { annual: 0, other: 0 };
      if (r.leaveType === "ANNUAL_LEAVE" && r.deductAnnualLeave !== false) {
        cur.annual += Number(r.leaveDays) || 0;
      } else {
        cur.other += Number(r.leaveDays) || 0;
      }
      usageMap.set(uid, cur);
    });

    const workbook = new ExcelJS.Workbook();
    const wsSummary = workbook.addWorksheet(`Quy_Phep_${year}`);
    wsSummary.columns = [
      { header: "STT", key: "stt", width: 7 },
      { header: "Họ và tên", key: "name", width: 25 },
      { header: "Đơn vị", key: "dept", width: 28 },
      { header: "Chức danh", key: "pos", width: 20 },
      { header: "Phép cơ bản", key: "base", width: 14 },
      { header: "Thâm niên", key: "seniority", width: 13 },
      { header: "Năm trước chuyển", key: "carried", width: 18 },
      { header: "Điều chỉnh", key: "adj", width: 13 },
      { header: "Tổng được hưởng", key: "total", width: 17 },
      { header: "Đã nghỉ phép năm", key: "usedAnnual", width: 18 },
      { header: "Nghỉ chế độ khác", key: "usedOther", width: 18 },
      { header: "Phép năm còn lại", key: "remaining", width: 18 },
    ];

    wsSummary.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    wsSummary.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A8A" } };
    wsSummary.getRow(1).alignment = { horizontal: "center", vertical: "middle", wrapText: true };

    filteredUsers.forEach((u, idx) => {
      const q = quotaMap.get(String(u._id));
      const usage = usageMap.get(String(u._id)) || { annual: 0, other: 0 };
      const base = q ? Number(q.baseDays ?? 12) : 12;
      const seniority = q ? Number(q.seniorityDays ?? 0) : 0;
      const carried = q ? Number(q.carriedOverDays ?? 0) : 0;
      const adj = q ? Number(q.adjustedDays ?? 0) : 0;
      const total = Math.max(0, base + seniority + carried + adj);
      const remaining = Number((total - usage.annual).toFixed(1));

      wsSummary.addRow({
        stt: idx + 1,
        name: u.name,
        dept: u.department?.departmentName || "",
        pos: u.position?.positionName || "",
        base,
        seniority,
        carried,
        adj,
        total,
        usedAnnual: usage.annual,
        usedOther: usage.other,
        remaining,
      });
    });

    const wsRequests = workbook.addWorksheet(`Don_Nghi_Phep_${year}`);
    wsRequests.columns = [
      { header: "STT", key: "stt", width: 7 },
      { header: "Họ và tên", key: "name", width: 25 },
      { header: "Đơn vị", key: "dept", width: 26 },
      { header: "Loại nghỉ phép", key: "type", width: 32 },
      { header: "Từ ngày", key: "start", width: 14 },
      { header: "Đến ngày", key: "end", width: 14 },
      { header: "Số ngày", key: "days", width: 11 },
      { header: "Trừ phép năm", key: "deduct", width: 14 },
      { header: "Lý do", key: "reason", width: 32 },
      { header: "Trạng thái", key: "status", width: 18 },
    ];
    wsRequests.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    wsRequests.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F766E" } };
    wsRequests.getRow(1).alignment = { horizontal: "center", vertical: "middle", wrapText: true };

    const fmtDate = (d) => (d ? new Date(d).toLocaleDateString("vi-VN") : "");
    filteredRequests.forEach((r, idx) => {
      wsRequests.addRow({
        stt: idx + 1,
        name: r.userName,
        dept: r.departmentName || "",
        type: LEAVE_TYPE_LABELS[r.leaveType] || r.leaveType,
        start: fmtDate(r.startDate),
        end: fmtDate(r.endDate),
        days: r.leaveDays,
        deduct: r.deductAnnualLeave ? "Có" : "Không",
        reason: r.reason || "",
        status: STATUS_LABELS[r.status] || r.status,
      });
    });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=Quan_Ly_Nghi_Phep_${year}.xlsx`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error("Lỗi exportLeaveExcel:", error);
    return res.status(500).json({ success: false, message: "Lỗi xuất Excel nghỉ phép", error: error.message });
  }
};

/**
 * [GET] /api/leave-management/requests/:id/attachment
 * Xem hoặc tải xuống file đơn nghỉ phép đính kèm (hỗ trợ cả Google Drive & local fallback)
 */
const downloadLeaveAttachment = async (req, res) => {
  try {
    const { id } = req.params;
    const isDownload = req.query.download === "1" || req.query.download === "true";
    const record = await LeaveRequest.findById(id).lean();
    if (!record) {
      return res.status(404).json({ success: false, message: "Không tìm thấy đơn nghỉ phép." });
    }

    const actor = await resolveActorWithPosition(req.user);
    const canView =
      isBghOrManagerOrAdmin(actor) ||
      canManageUserLeaveRequest(actor, record.department, record.user);
    if (!canView) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền truy cập tệp này." });
    }

    const att = record.attachment || {};
    const fileName = att.fileName || "don_nghi_phep";
    const mimeType = att.mimeType || "application/octet-stream";
    const encodedName = encodeURIComponent(fileName);
    const disposition = isDownload ? "attachment" : "inline";

    if (att.localPath && fs.existsSync(att.localPath)) {
      res.setHeader("Content-Type", mimeType);
      res.setHeader("Content-Disposition", `${disposition}; filename*=UTF-8''${encodedName}`);
      return fs.createReadStream(att.localPath).pipe(res);
    }

    if (att.fileId) {
      const auth = await authorize();
      const drive = google.drive({ version: "v3", auth });
      const driveRes = await drive.files.get(
        { fileId: att.fileId, alt: "media", supportsAllDrives: true },
        { responseType: "stream" }
      );
      res.setHeader("Content-Type", mimeType);
      res.setHeader("Content-Disposition", `${disposition}; filename*=UTF-8''${encodedName}`);
      return driveRes.data.pipe(res);
    }

    return res.status(404).json({ success: false, message: "Đơn nghỉ phép này chưa có tệp đính kèm." });
  } catch (error) {
    console.error("Lỗi downloadLeaveAttachment:", error);
    return res.status(500).json({ success: false, message: "Không thể tải tệp đính kèm", error: error.message });
  }
};

module.exports = {
  getLeaveSummary,
  upsertLeaveQuota,
  syncQuotasByLaborLaw,
  getLeaveRequests,
  parseLeaveFormWithAI,
  createLeaveRequest,
  updateLeaveRequest,
  deleteLeaveRequest,
  downloadLeaveAttachment,
  exportLeaveExcel,
};
