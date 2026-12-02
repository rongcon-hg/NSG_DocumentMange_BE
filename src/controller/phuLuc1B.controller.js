const PhuLuc1B = require("../models/phuLuc1B.model");
const User = require("../models/user.model");
const Position = require("../models/position.model");
const Notification = require("../models/notification.model");
const { sendPhuLuc1BNotificationEmail } = require("../service/NodeMailer.service/email");
const zaloOAService = require("../services/zaloOA.service");
const { sendPushToUsers } = require("../service/webPush.service");

const RANK_LABELS = {
  "": "Chưa xác định",
  XS: "Hoàn thành xuất sắc nhiệm vụ",
  T: "Hoàn thành tốt nhiệm vụ",
  HTNV: "Hoàn thành nhiệm vụ",
  KHT: "Không hoàn thành nhiệm vụ",
};

const STATUS_LABELS = {
  DRAFT: "Bản nháp / Chưa gửi duyệt",
  SUBMITTED: "Chờ duyệt",
  APPROVED: "Đã duyệt",
};

const SCORE_LABELS = {
  PASS: "Đảm bảo",
  FAIL: "Không đảm bảo",
  "": "Chưa chọn",
};

const resolveActorPermissions = async (reqUser) => {
  const role = reqUser?.role || "";
  if (["admin", "manager"].includes(role)) {
    return { isAdminOrManager: true, isBGH: true, isCapTruong: false, canApprove: true };
  }

  let isBGH = role === "bgh";
  if (!isBGH && reqUser?.position) {
    const pos = await Position.findById(reqUser.position)
      .select("positionName abbreviation code")
      .lean();
    if (pos) {
      const pName = (pos.positionName || "").toLowerCase();
      const pCode = (pos.abbreviation || pos.code || "").toUpperCase();
      const isFormer =
        pName.includes("nguyên") ||
        pName.includes("cựu") ||
        ["NHT", "NPHT"].includes(pCode);
      if (
        !isFormer &&
        (["HT", "QHT", "PHT"].includes(pCode) ||
          pName.includes("quyền hiệu trưởng") ||
          pName.includes("phó hiệu trưởng") ||
          (pName.includes("hiệu trưởng") &&
            !pName.includes("trợ lý") &&
            !pName.includes("thư ký")))
      ) {
        isBGH = true;
      }
    }
  }

  const isCapTruong = !isBGH && (role === "staff" || role === "captruong");
  return {
    isAdminOrManager: false,
    isBGH,
    isCapTruong,
    canApprove: isBGH || isCapTruong,
  };
};

/**
 * Lấy danh sách Cấp trưởng của một đơn vị (loại trừ BGH & Manager)
 */
const findUnitCapTruongUsers = async (deptId) => {
  if (!deptId) return [];
  const candidates = await User.find({
    department: deptId,
    role: { $in: ["staff", "captruong"] },
  })
    .select("_id name email mobile zaloId emailNotifications zaloNotifications role position")
    .lean();

  const unitHeads = [];
  for (const u of candidates) {
    const uPerms = await resolveActorPermissions(u);
    if (!uPerms.isBGH && !uPerms.isAdminOrManager) {
      unitHeads.push(u);
    }
  }
  return unitHeads;
};

const normalizePeriodParams = ({ periodType, year, quarter, month }) => {
  const validPeriod = ["QUARTER", "MONTH", "YEAR"].includes(periodType)
    ? periodType
    : "QUARTER";
  const parsedYear = Number(year) || new Date().getFullYear();
  const parsedQuarter =
    validPeriod === "QUARTER" ? Number(quarter) || 1 : null;
  const parsedMonth =
    validPeriod === "MONTH" ? Number(month) || 1 : null;

  return {
    periodType: validPeriod,
    year: parsedYear,
    quarter: parsedQuarter,
    month: parsedMonth,
  };
};

const formatRankValue = (val) => RANK_LABELS[val || ""] || val || "";
const formatStatusValue = (val) => STATUS_LABELS[val || ""] || val || "";

const getRankByScore = (score) => {
  const num = Number(score) || 0;
  if (num >= 90) return "XS";
  if (num >= 70) return "T";
  if (num >= 50) return "HTNV";
  return "KHT";
};

const computeChanges = (prevDoc, nextData) => {
  const changes = [];
  const pushDiff = (field, label, oldVal, newVal) => {
    const o = oldVal === undefined || oldVal === null ? "" : String(oldVal);
    const n = newVal === undefined || newVal === null ? "" : String(newVal);
    if (o !== n) {
      changes.push({ field, label, oldValue: o, newValue: n });
    }
  };

  if (!prevDoc) {
    pushDiff("status", "Trạng thái hồ sơ", "", formatStatusValue(nextData.status));
    pushDiff("selfRank", "Mức độ tự đề xuất xếp loại", "", formatRankValue(nextData.selfRank));
    if (nextData.approvedRank) {
      pushDiff("approvedRank", "Mức độ xếp loại được duyệt", "", formatRankValue(nextData.approvedRank));
    }
    pushDiff("finalTotalScore", "Tổng điểm tự đánh giá", "", nextData.finalTotalScore);
    if (nextData.approvedScore !== null && nextData.approvedScore !== undefined) {
      pushDiff("approvedScore", "Điểm được duyệt", "", nextData.approvedScore);
    }
    if (nextData.dob) pushDiff("dob", "Ngày sinh", "", nextData.dob);
    if (nextData.partyRole) pushDiff("partyRole", "Chức vụ Đảng", "", nextData.partyRole);
    if (nextData.unionRole) pushDiff("unionRole", "Chức vụ đoàn thể", "", nextData.unionRole);
    if (nextData.authorityComment) {
      pushDiff("authorityComment", "Nhận xét cấp có thẩm quyền", "", nextData.authorityComment);
    }
    return changes;
  }

  pushDiff("status", "Trạng thái hồ sơ", formatStatusValue(prevDoc.status), formatStatusValue(nextData.status));
  pushDiff("selfRank", "Mức độ tự đề xuất xếp loại", formatRankValue(prevDoc.selfRank), formatRankValue(nextData.selfRank));
  pushDiff("approvedRank", "Mức độ xếp loại được duyệt", formatRankValue(prevDoc.approvedRank), formatRankValue(nextData.approvedRank));
  pushDiff("totalScoreA", "Điểm nhóm tiêu chí chung (A)", prevDoc.totalScoreA, nextData.totalScoreA);
  pushDiff("kpiScore70", "Điểm KPI (B - 70đ)", prevDoc.kpiScore70, nextData.kpiScore70);
  pushDiff("bonusScore", "Điểm thưởng (C)", prevDoc.bonusScore, nextData.bonusScore);
  pushDiff("finalTotalScore", "Tổng điểm tự đánh giá", prevDoc.finalTotalScore, nextData.finalTotalScore);
  pushDiff(
    "approvedScore",
    "Điểm đánh giá được duyệt",
    prevDoc.approvedScore ?? "",
    nextData.approvedScore ?? ""
  );
  pushDiff("dob", "Ngày sinh", prevDoc.dob || "", nextData.dob || "");
  pushDiff("partyRole", "Chức vụ Đảng", prevDoc.partyRole || "", nextData.partyRole || "");
  pushDiff("unionRole", "Chức vụ đoàn thể", prevDoc.unionRole || "", nextData.unionRole || "");
  pushDiff("authorityComment", "Nhận xét cấp có thẩm quyền", prevDoc.authorityComment || "", nextData.authorityComment || "");

  // Diff điểm từng tiêu chí nhóm A
  const prevScores = prevDoc.scores || {};
  const nextScores = nextData.scores || {};
  const scoreKeys = Array.from(new Set([...Object.keys(prevScores), ...Object.keys(nextScores)])).sort();
  for (const key of scoreKeys) {
    const oldRaw = prevScores[key];
    const newRaw = nextScores[key];
    const oldStr = oldRaw === undefined || oldRaw === null ? "" : String(oldRaw);
    const newStr = newRaw === undefined || newRaw === null ? "" : String(newRaw);
    if (oldStr !== newStr) {
      const fmtScore = (val, raw) => {
        if (val === "") return "(Mặc định)";
        if (SCORE_LABELS[val]) return SCORE_LABELS[val];
        return typeof raw === "number" || !isNaN(Number(val)) ? `${val} điểm` : val;
      };
      changes.push({
        field: `scores.${key}`,
        label: `Tiêu chí ${key}`,
        oldValue: fmtScore(oldStr, oldRaw),
        newValue: fmtScore(newStr, newRaw),
      });
    }
  }

  // Diff ghi chú từng tiêu chí nhóm A
  const prevNotes = prevDoc.notes || {};
  const nextNotes = nextData.notes || {};
  const noteKeys = Array.from(new Set([...Object.keys(prevNotes), ...Object.keys(nextNotes)])).sort();
  for (const key of noteKeys) {
    const oldN = String(prevNotes[key] || "").trim();
    const newN = String(nextNotes[key] || "").trim();
    if (oldN !== newN) {
      changes.push({
        field: `notes.${key}`,
        label: `Ghi chú tiêu chí ${key}`,
        oldValue: oldN || "(Trống)",
        newValue: newN || "(Trống)",
      });
    }
  }

  return changes;
};

/**
 * Tự động bổ sung Ngày sinh, Chức vụ Đảng, Chức vụ đoàn thể vào hồ sơ User
 * nếu trong DB của thành viên đó hiện đang trống.
 */
const syncMissingUserProfileFields = async (targetUser, { dob, partyRole, unionRole }) => {
  if (!targetUser) return { updated: false, syncedFields: [] };
  const syncedFields = [];

  const cleanDob = typeof dob === "string" ? dob.trim() : "";
  const cleanParty = typeof partyRole === "string" ? partyRole.trim() : "";
  const cleanUnion = typeof unionRole === "string" ? unionRole.trim() : "";

  if (cleanDob && !String(targetUser.birthDate || "").trim()) {
    targetUser.birthDate = cleanDob;
    syncedFields.push("birthDate");
  }
  if (cleanParty && !String(targetUser.partyPosition || "").trim()) {
    targetUser.partyPosition = cleanParty;
    syncedFields.push("partyPosition");
  }
  if (cleanUnion && !String(targetUser.unionPosition || "").trim()) {
    targetUser.unionPosition = cleanUnion;
    syncedFields.push("unionPosition");
  }

  if (syncedFields.length > 0) {
    await targetUser.save();
  }

  return {
    updated: syncedFields.length > 0,
    syncedFields,
    userProfile: {
      _id: targetUser._id,
      birthDate: targetUser.birthDate || "",
      partyPosition: targetUser.partyPosition || "",
      unionPosition: targetUser.unionPosition || "",
    },
  };
};

const populateRecord = (query) =>
  query
    .populate("user", "name email birthDate partyPosition unionPosition department position role")
    .populate("submittedBy", "name email role")
    .populate("approvedBy", "name email role")
    .populate({
      path: "reviewer",
      select: "name email role position department",
      populate: { path: "position", select: "positionName" },
    })
    .populate("history.actor", "name email role");

const formatPeriodText = (period) =>
  period.periodType === "QUARTER"
    ? `Quý ${period.quarter}/${period.year}`
    : period.periodType === "MONTH"
    ? `Tháng ${period.month}/${period.year}`
    : `Năm ${period.year}`;

/**
 * Helper: Gửi đồng thời Thông báo trên App (Notification + WebPush), Email và Bot Zalo
 * tới tất cả người dùng có liên quan trong luồng Phụ lục 1B.
 */
const dispatchPhuLuc1BNotifications = async ({
  recipientUsers = [],
  bellRecipientIds = [],
  senderUser = null,
  targetUser = {},
  action = "SUBMIT",
  title = "",
  message = "",
  periodText = "",
  score = 0,
  rankText = "",
  reviewerUser = null,
  comment = "",
  pl1bId = null,
}) => {
  const dedupedUsersMap = new Map();
  for (const u of recipientUsers) {
    if (u && u._id) {
      dedupedUsersMap.set(String(u._id), u);
    }
  }
  const uniqueUsers = Array.from(dedupedUsersMap.values());
  const finalBellIds = Array.from(
    new Set(
      (bellRecipientIds.length > 0 ? bellRecipientIds : uniqueUsers.map((u) => u._id))
        .filter((id) => id && (!senderUser?._id || String(id) !== String(senderUser._id)))
        .map((id) => String(id))
    )
  );

  // 1. Lưu thông báo trong app (Notification bell + Popup) & Web Push
  if (finalBellIds.length > 0) {
    try {
      await Notification.insertMany(
        finalBellIds.map((recId) => ({
          recipient: recId,
          sender: senderUser?._id,
          type: "GENERAL",
          title,
          message,
          link: "/schedule/report?type=PL1B",
          isRead: false,
          isPopupShown: false,
          metadata: { pl1bId, targetUserId: targetUser?._id },
        }))
      );
      sendPushToUsers(finalBellIds, {
        title,
        body: message,
        url: "/schedule/report?type=PL1B",
      }).catch((err) => console.warn("Lỗi WebPush PL1B:", err?.message));
    } catch (notiErr) {
      console.warn("Không thể tạo thông báo trong app PL1B:", notiErr.message);
    }
  }

  // 2. Gửi Email & Bot Zalo cho tất cả người dùng có liên quan
  if (uniqueUsers.length > 0) {
    const actorName = senderUser?.name || "Hệ thống";
    sendPhuLuc1BNotificationEmail({
      recipientUsers: uniqueUsers,
      action,
      targetUser,
      actorName,
      reviewerUser,
      periodText,
      score,
      rankText,
      comment,
    }).catch((err) => console.warn("Lỗi gửi Email PL1B:", err?.message));

    zaloOAService
      .notifyPhuLuc1B({
        recipientUsers: uniqueUsers,
        action,
        targetUser,
        actorName,
        reviewerUser,
        periodText,
        score,
        rankText,
        comment,
      })
      .catch((err) => console.warn("Lỗi gửi Bot Zalo PL1B:", err?.message));
  }
};

/**
 * GET /api/pl1b/pending-count
 * Đếm số lượng hồ sơ Phụ lục 1B đang chờ duyệt theo phân quyền người dùng đăng nhập
 */
const getPendingPhuLuc1BCount = async (req, res) => {
  try {
    const perms = await resolveActorPermissions(req.user);
    let pendingQuery = null;

    if (perms.isAdminOrManager) {
      pendingQuery = { status: "SUBMITTED" };
    } else if (perms.isBGH) {
      pendingQuery = {
        status: "SUBMITTED",
        reviewer: req.user._id,
      };
    } else if (perms.isCapTruong) {
      const deptUsers = await User.find({
        department: req.user.department,
        _id: { $ne: req.user._id },
      })
        .select("_id")
        .lean();
      const deptUserIds = deptUsers.map((u) => u._id);
      if (deptUserIds.length > 0) {
        pendingQuery = {
          status: "SUBMITTED",
          user: { $in: deptUserIds },
          $or: [{ reviewer: null }, { reviewer: req.user._id }],
        };
      }
    }

    let pendingList = [];
    if (pendingQuery) {
      pendingList = await PhuLuc1B.find(pendingQuery)
        .populate({
          path: "user",
          select: "name email department position role",
          populate: [
            { path: "department", select: "departmentName departmentCode" },
            { path: "position", select: "positionName" },
          ],
        })
        .populate("reviewer", "name")
        .select("user periodType year quarter month finalTotalScore selfRank submittedAt reviewer")
        .sort({ submittedAt: -1, updatedAt: -1 })
        .limit(50)
        .lean();
    }

    const pendingReviewCount = pendingList.length;

    const unreadNotifCount = await Notification.countDocuments({
      recipient: req.user._id,
      isRead: false,
      link: { $regex: /pl1b/i },
    });

    const count = perms.canApprove ? pendingReviewCount : unreadNotifCount;

    return res.status(200).json({
      success: true,
      count,
      pendingReviewCount,
      unreadNotifCount,
      canApprove: perms.canApprove,
      pendingList,
    });
  } catch (error) {
    console.error("Lỗi getPendingPhuLuc1BCount:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi khi lấy số lượng Phụ lục 1B chờ duyệt",
      count: 0,
    });
  }
};

/**
 * GET /api/pl1b
 * Lấy danh sách bản tự đánh giá Phụ lục 1B theo kỳ (year, periodType, quarter/month)
 */
const getPhuLuc1BRecords = async (req, res) => {
  try {
    const perms = await resolveActorPermissions(req.user);
    const { periodType, year, quarter, month } = normalizePeriodParams(req.query);
    const { userId, departmentId } = req.query;

    const filter = { periodType, year, quarter, month };

    if (!perms.canApprove) {
      // Cấp phó / Chuyên viên chỉ xem được hồ sơ của chính mình
      filter.user = req.user._id;
    } else if (perms.isCapTruong && !perms.isBGH && !perms.isAdminOrManager) {
      // Cấp trưởng chỉ xem được nhân sự trong đơn vị mình
      const deptUsers = await User.find({ department: req.user.department })
        .select("_id")
        .lean();
      const deptUserIds = deptUsers.map((u) => u._id);
      if (userId && userId !== "ALL") {
        const isInDept = deptUserIds.some((id) => String(id) === String(userId));
        if (!isInDept) {
          return res.status(200).json({ success: true, data: [] });
        }
        filter.user = userId;
      } else {
        filter.user = { $in: deptUserIds };
      }
    } else {
      // BGH / Admin / Manager
      if (userId && userId !== "ALL") {
        filter.user = userId;
      } else if (departmentId) {
        const deptUsers = await User.find({ department: departmentId })
          .select("_id")
          .lean();
        filter.user = { $in: deptUsers.map((u) => u._id) };
      }
    }

    const records = await populateRecord(PhuLuc1B.find(filter)).lean();
    return res.status(200).json({ success: true, data: records });
  } catch (error) {
    console.error("Lỗi getPhuLuc1BRecords:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi máy chủ khi tải dữ liệu Phụ lục 1B",
      error: error.message,
    });
  }
};

/**
 * POST /api/pl1b/submit
 * Lưu nháp (action='SAVE_DRAFT') hoặc Gửi duyệt (action='SUBMIT') Phụ lục 1B
 */
const saveOrSubmitPhuLuc1B = async (req, res) => {
  try {
    const perms = await resolveActorPermissions(req.user);
    const {
      targetUserId,
      periodType: rawPeriodType,
      year: rawYear,
      quarter: rawQuarter,
      month: rawMonth,
      scores = {},
      notes = {},
      selfRank = "XS",
      dob = "",
      partyRole = "",
      unionRole = "",
      totalScoreA = 0,
      kpiScore70 = 0,
      bonusScore = 0,
      finalTotalScore = 0,
      reviewerId = null,
      action = "SUBMIT",
    } = req.body;

    const effectiveUserId = targetUserId || req.user._id;
    const targetUser = await User.findById(effectiveUserId).populate("department", "departmentName departmentCode");
    if (!targetUser) {
      return res.status(404).json({ success: false, message: "Không tìm thấy cán bộ/nhân viên" });
    }

    const isSelf = String(targetUser._id) === String(req.user._id);
    if (!isSelf && !perms.canApprove) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền cập nhật Phụ lục 1B cho người khác.",
      });
    }
    if (
      !isSelf &&
      perms.isCapTruong &&
      !perms.isBGH &&
      !perms.isAdminOrManager &&
      String(targetUser.department?._id || targetUser.department) !== String(req.user.department)
    ) {
      return res.status(403).json({
        success: false,
        message: "Cấp trưởng chỉ được thao tác đối với nhân sự thuộc đơn vị của mình.",
      });
    }

    const validAction = action === "SAVE_DRAFT" ? "SAVE_DRAFT" : "SUBMIT";
    const actorRoleStr = req.user?.role || "";
    const requiresBghReviewer =
      validAction === "SUBMIT" &&
      !perms.isBGH &&
      !perms.isAdminOrManager &&
      ["staff", "captruong", "cappho"].includes(actorRoleStr);

    if (requiresBghReviewer && !reviewerId) {
      return res.status(400).json({
        success: false,
        message: "Tài khoản Cấp trưởng / Cấp phó vui lòng chọn Lãnh đạo Ban Giám hiệu phù hợp để Gửi duyệt.",
      });
    }

    let reviewerUser = null;
    if (reviewerId) {
      reviewerUser = await User.findById(reviewerId).select(
        "_id name email mobile zaloId emailNotifications zaloNotifications role department position"
      );
      if (!reviewerUser) {
        return res.status(404).json({
          success: false,
          message: "Không tìm thấy Lãnh đạo Ban Giám hiệu được chọn.",
        });
      }
    }

    const period = normalizePeriodParams({
      periodType: rawPeriodType,
      year: rawYear,
      quarter: rawQuarter,
      month: rawMonth,
    });

    const existingDoc = await PhuLuc1B.findOne({
      user: targetUser._id,
      ...period,
    });

    if (existingDoc && existingDoc.status === "APPROVED" && !perms.isAdminOrManager) {
      return res.status(400).json({
        success: false,
        message:
          "Hồ sơ Phụ lục 1B đã được duyệt. Vui lòng liên hệ Manager để Hoàn tác duyệt trước khi chỉnh sửa.",
      });
    }

    const nextStatus =
      validAction === "SUBMIT"
        ? "SUBMITTED"
        : existingDoc?.status === "APPROVED"
        ? "APPROVED"
        : "DRAFT";

    const numericFinalScore = Number(finalTotalScore) || 0;
    const autoRank = getRankByScore(numericFinalScore);
    const nextPayload = {
      scores: scores && typeof scores === "object" ? scores : {},
      notes: notes && typeof notes === "object" ? notes : {},
      selfRank: ["XS", "T", "HTNV", "KHT"].includes(selfRank) ? selfRank : autoRank,
      approvedRank: existingDoc?.approvedRank || "",
      dob: typeof dob === "string" ? dob.trim() : "",
      partyRole: typeof partyRole === "string" ? partyRole.trim() : "",
      unionRole: typeof unionRole === "string" ? unionRole.trim() : "",
      totalScoreA: Number(totalScoreA) || 0,
      kpiScore70: Number(kpiScore70) || 0,
      bonusScore: Number(bonusScore) || 0,
      finalTotalScore: numericFinalScore,
      approvedScore: existingDoc?.approvedScore ?? null,
      authorityComment: existingDoc?.authorityComment || "",
      reviewer: reviewerUser
        ? reviewerUser._id
        : validAction === "SUBMIT"
        ? null
        : (existingDoc?.reviewer || null),
      status: nextStatus,
    };

    const changes = computeChanges(existingDoc ? existingDoc.toObject() : null, nextPayload);
    if (reviewerUser && String(existingDoc?.reviewer || "") !== String(reviewerUser._id)) {
      changes.push({
        field: "reviewer",
        label: "Lãnh đạo BGH nhận duyệt",
        oldValue: existingDoc?.reviewer ? String(existingDoc.reviewer) : "",
        newValue: reviewerUser.name || "",
      });
    }
    const historyEntry = {
      action: validAction,
      actor: req.user._id,
      actorName: req.user.name || "",
      actorRole: req.user.role || "",
      summary:
        validAction === "SUBMIT"
          ? reviewerUser
            ? `${req.user.name || "Người dùng"} đã lưu và gửi duyệt Phụ lục 1B lên ${reviewerUser.name}`
            : `${req.user.name || "Người dùng"} đã lưu và gửi duyệt Phụ lục 1B`
          : `${req.user.name || "Người dùng"} đã lưu nháp Phụ lục 1B`,
      changes,
      snapshot: {
        status: nextPayload.status,
        selfRank: nextPayload.selfRank,
        approvedRank: nextPayload.approvedRank,
        totalScoreA: nextPayload.totalScoreA,
        kpiScore70: nextPayload.kpiScore70,
        bonusScore: nextPayload.bonusScore,
        finalTotalScore: nextPayload.finalTotalScore,
        approvedScore: nextPayload.approvedScore,
        dob: nextPayload.dob,
        partyRole: nextPayload.partyRole,
        unionRole: nextPayload.unionRole,
        authorityComment: nextPayload.authorityComment,
      },
      createdAt: new Date(),
    };

    let doc = existingDoc;
    if (!doc) {
      doc = new PhuLuc1B({
        user: targetUser._id,
        ...period,
        ...nextPayload,
        submittedBy: validAction === "SUBMIT" ? req.user._id : null,
        submittedAt: validAction === "SUBMIT" ? new Date() : null,
        history: [historyEntry],
      });
    } else {
      Object.assign(doc, nextPayload);
      doc.markModified("scores");
      doc.markModified("notes");
      if (validAction === "SUBMIT") {
        doc.submittedBy = req.user._id;
        doc.submittedAt = new Date();
      }
      doc.history.push(historyEntry);
    }

    await doc.save();

    // Tự động lưu Ngày sinh, Chức vụ Đảng, Chức vụ đoàn thể vào hồ sơ User nếu DB chưa có
    const profileSync = await syncMissingUserProfileFields(targetUser, {
      dob: nextPayload.dob,
      partyRole: nextPayload.partyRole,
      unionRole: nextPayload.unionRole,
    });

    // Gửi thông báo App, Email & Bot Zalo cho những người dùng có liên quan khi Gửi duyệt (không gửi cho Manager nếu không được chọn là người nhận)
    if (validAction === "SUBMIT") {
      try {
        const deptId = targetUser.department?._id || targetUser.department;
        const targetPerms = await resolveActorPermissions(targetUser);
        let otherRelatedUsers = [];
        // Chỉ thông báo cho Cấp trưởng đơn vị nếu nhân sự không phải BGH/Manager và (chưa chọn BGH nhận duyệt hoặc là Cấp phó gửi lên BGH)
        if (deptId && !targetPerms.isBGH && !targetPerms.isAdminOrManager && (!reviewerUser || targetUser.role === "cappho")) {
          otherRelatedUsers = await findUnitCapTruongUsers(deptId);
        }

        const relatedUsers = [...otherRelatedUsers];
        if (reviewerUser) relatedUsers.push(reviewerUser);
        relatedUsers.push(targetUser);
        if (req.user && !["manager", "admin"].includes(req.user.role || "")) {
          relatedUsers.push(req.user);
        }

        const periodText = formatPeriodText(period);
        const rankText = formatRankValue(nextPayload.selfRank);
        const reviewerText = reviewerUser ? ` (Gửi lên: ${reviewerUser.name})` : "";

        await dispatchPhuLuc1BNotifications({
          recipientUsers: relatedUsers,
          bellRecipientIds: [
            ...otherRelatedUsers.map((u) => u._id),
            ...(reviewerUser ? [reviewerUser._id] : []),
            ...(String(targetUser._id) !== String(req.user._id) ? [targetUser._id] : []),
          ],
          senderUser: req.user,
          targetUser,
          action: "SUBMIT",
          title: "Hồ sơ Phụ lục 1B mới gửi duyệt",
          message: `${targetUser.name} đã gửi duyệt Bản tự đánh giá (Phụ lục 1B) kỳ ${periodText} (${nextPayload.finalTotalScore}đ - ${rankText})${reviewerText}.`,
          periodText,
          score: nextPayload.finalTotalScore,
          rankText,
          reviewerUser,
          pl1bId: doc._id,
        });
      } catch (notiErr) {
        console.warn("Không thể gửi thông báo gửi duyệt PL1B:", notiErr.message);
      }
    }

    const populated = await populateRecord(PhuLuc1B.findById(doc._id)).lean();
    return res.status(200).json({
      success: true,
      message:
        validAction === "SUBMIT"
          ? "Đã lưu toàn bộ thông tin và gửi duyệt Phụ lục 1B thành công!"
          : "Đã lưu bản nháp Phụ lục 1B thành công!",
      data: populated,
      profileSync,
    });
  } catch (error) {
    console.error("Lỗi saveOrSubmitPhuLuc1B:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi máy chủ khi lưu / gửi duyệt Phụ lục 1B",
      error: error.message,
    });
  }
};

/**
 * POST /api/pl1b/approve
 * Manager / Admin / Cấp trưởng / BGH chỉnh sửa thông tin Phụ lục 1B và bấm Duyệt
 */
const approvePhuLuc1B = async (req, res) => {
  try {
    const perms = await resolveActorPermissions(req.user);
    if (!perms.canApprove) {
      return res.status(403).json({
        success: false,
        message: "Chỉ Manager, Admin, Ban Giám hiệu hoặc Cấp trưởng mới có quyền duyệt Phụ lục 1B.",
      });
    }

    const {
      targetUserId,
      periodType: rawPeriodType,
      year: rawYear,
      quarter: rawQuarter,
      month: rawMonth,
      scores = {},
      notes = {},
      selfRank = "XS",
      approvedRank,
      dob = "",
      partyRole = "",
      unionRole = "",
      totalScoreA = 0,
      kpiScore70 = 0,
      bonusScore = 0,
      finalTotalScore = 0,
      approvedScore,
      authorityComment = "",
    } = req.body;

    if (!targetUserId) {
      return res.status(400).json({
        success: false,
        message: "Thiếu thông tin cán bộ/nhân viên cần duyệt.",
      });
    }

    const targetUser = await User.findById(targetUserId).populate("department", "departmentName departmentCode");
    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy cán bộ/nhân viên.",
      });
    }

    if (
      perms.isCapTruong &&
      !perms.isBGH &&
      !perms.isAdminOrManager &&
      String(targetUser.department?._id || targetUser.department) !== String(req.user.department)
    ) {
      return res.status(403).json({
        success: false,
        message: "Cấp trưởng chỉ được duyệt Phụ lục 1B cho nhân sự thuộc đơn vị mình.",
      });
    }

    const period = normalizePeriodParams({
      periodType: rawPeriodType,
      year: rawYear,
      quarter: rawQuarter,
      month: rawMonth,
    });

    const existingDoc = await PhuLuc1B.findOne({
      user: targetUser._id,
      ...period,
    });

    if (existingDoc && existingDoc.status === "APPROVED" && !perms.isAdminOrManager) {
      return res.status(403).json({
        success: false,
        message:
          "Hồ sơ Phụ lục 1B này đã được duyệt xong. Chỉ tài khoản Manager mới có quyền Hoàn tác duyệt để Cấp trưởng đánh giá và duyệt lại.",
      });
    }

    if (
      existingDoc?.reviewer &&
      !perms.isBGH &&
      !perms.isAdminOrManager &&
      String(existingDoc.reviewer) !== String(req.user._id)
    ) {
      return res.status(403).json({
        success: false,
        message: "Hồ sơ này đã được gửi lên Lãnh đạo Ban Giám hiệu xét duyệt.",
      });
    }

    const numericFinalScore = Number(finalTotalScore) || 0;
    const autoRank = getRankByScore(numericFinalScore);
    const normalizedSelfRank = ["XS", "T", "HTNV", "KHT"].includes(selfRank)
      ? selfRank
      : existingDoc?.selfRank || autoRank;
    const normalizedApprovedRank = ["XS", "T", "HTNV", "KHT"].includes(approvedRank)
      ? approvedRank
      : normalizedSelfRank;
    const numericApprovedScore =
      approvedScore !== undefined && approvedScore !== null && approvedScore !== ""
        ? Number(approvedScore)
        : numericFinalScore;

    const nextPayload = {
      scores: scores && typeof scores === "object" ? scores : {},
      notes: notes && typeof notes === "object" ? notes : {},
      selfRank: normalizedSelfRank,
      approvedRank: normalizedApprovedRank,
      dob: typeof dob === "string" ? dob.trim() : "",
      partyRole: typeof partyRole === "string" ? partyRole.trim() : "",
      unionRole: typeof unionRole === "string" ? unionRole.trim() : "",
      totalScoreA: Number(totalScoreA) || 0,
      kpiScore70: Number(kpiScore70) || 0,
      bonusScore: Number(bonusScore) || 0,
      finalTotalScore: numericFinalScore,
      approvedScore: Number.isFinite(numericApprovedScore)
        ? numericApprovedScore
        : numericFinalScore,
      authorityComment:
        typeof authorityComment === "string" ? authorityComment.trim() : "",
      status: "APPROVED",
    };

    const changes = computeChanges(existingDoc ? existingDoc.toObject() : null, nextPayload);
    const historyEntry = {
      action: "UPDATE_AND_APPROVE",
      actor: req.user._id,
      actorName: req.user.name || "",
      actorRole: req.user.role || "",
      summary: `${req.user.name || "Cấp quản lý"} đã cập nhật và duyệt Phụ lục 1B (${nextPayload.approvedScore}đ - ${formatRankValue(nextPayload.approvedRank)})`,
      changes,
      snapshot: {
        status: nextPayload.status,
        selfRank: nextPayload.selfRank,
        approvedRank: nextPayload.approvedRank,
        totalScoreA: nextPayload.totalScoreA,
        kpiScore70: nextPayload.kpiScore70,
        bonusScore: nextPayload.bonusScore,
        finalTotalScore: nextPayload.finalTotalScore,
        approvedScore: nextPayload.approvedScore,
        dob: nextPayload.dob,
        partyRole: nextPayload.partyRole,
        unionRole: nextPayload.unionRole,
        authorityComment: nextPayload.authorityComment,
      },
      createdAt: new Date(),
    };

    let doc = existingDoc;
    const now = new Date();
    if (!doc) {
      doc = new PhuLuc1B({
        user: targetUser._id,
        ...period,
        ...nextPayload,
        submittedBy: req.user._id,
        submittedAt: now,
        approvedBy: req.user._id,
        approvedAt: now,
        history: [historyEntry],
      });
    } else {
      Object.assign(doc, nextPayload);
      doc.markModified("scores");
      doc.markModified("notes");
      if (!doc.submittedBy) {
        doc.submittedBy = targetUser._id;
        doc.submittedAt = now;
      }
      doc.approvedBy = req.user._id;
      doc.approvedAt = now;
      doc.history.push(historyEntry);
    }

    await doc.save();

    const profileSync = await syncMissingUserProfileFields(targetUser, {
      dob: nextPayload.dob,
      partyRole: nextPayload.partyRole,
      unionRole: nextPayload.unionRole,
    });

    // Gửi thông báo App, Email & Bot Zalo cho tất cả người dùng có liên quan khi Duyệt
    try {
      const periodText = formatPeriodText(period);
      const rankText = formatRankValue(nextPayload.approvedRank);
      const relatedLookupIds = [
        ...(doc.reviewer ? [doc.reviewer] : []),
        ...(doc.submittedBy ? [doc.submittedBy] : []),
      ];
      const managersAndReviewer = relatedLookupIds.length > 0
        ? await User.find({
            _id: { $in: relatedLookupIds },
            role: { $nin: [null, ""] },
          })
            .select("_id name email mobile zaloId emailNotifications zaloNotifications role")
            .lean()
        : [];

      const relatedUsers = [...managersAndReviewer, targetUser];
      if (req.user && !["manager", "admin"].includes(req.user.role || "")) {
        relatedUsers.push(req.user);
      }

      await dispatchPhuLuc1BNotifications({
        recipientUsers: relatedUsers,
        bellRecipientIds: [
          targetUser._id,
          ...(doc.submittedBy ? [doc.submittedBy] : []),
          ...(doc.reviewer ? [doc.reviewer] : []),
        ],
        senderUser: req.user,
        targetUser,
        action: "UPDATE_AND_APPROVE",
        title: "Phụ lục 1B đã được duyệt",
        message: `${req.user.name} đã duyệt Bản tự đánh giá (Phụ lục 1B) của ${targetUser.name} kỳ ${periodText}: ${nextPayload.approvedScore} điểm - Xếp loại: ${rankText}.`,
        periodText,
        score: nextPayload.approvedScore,
        rankText,
        comment: nextPayload.authorityComment,
        pl1bId: doc._id,
      });
    } catch (notiErr) {
      console.warn("Không thể gửi thông báo duyệt PL1B:", notiErr.message);
    }

    const populated = await populateRecord(PhuLuc1B.findById(doc._id)).lean();
    return res.status(200).json({
      success: true,
      message: "Đã cập nhật thông tin và duyệt Phụ lục 1B thành công!",
      data: populated,
      profileSync,
    });
  } catch (error) {
    console.error("Lỗi approvePhuLuc1B:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi máy chủ khi duyệt Phụ lục 1B",
      error: error.message,
    });
  }
};

/**
 * POST /api/pl1b/undo-approve
 * Chỉ tài khoản Manager / Admin mới có quyền hoàn tác duyệt để Cấp trưởng có thể đánh giá và duyệt lại
 */
const undoApprovePhuLuc1B = async (req, res) => {
  try {
    const perms = await resolveActorPermissions(req.user);
    if (!perms.isAdminOrManager) {
      return res.status(403).json({
        success: false,
        message: "Chỉ tài khoản Manager hoặc Admin mới có quyền hoàn tác duyệt Phụ lục 1B.",
      });
    }

    const {
      targetUserId,
      periodType: rawPeriodType,
      year: rawYear,
      quarter: rawQuarter,
      month: rawMonth,
      reason = "",
    } = req.body;

    if (!targetUserId) {
      return res.status(400).json({
        success: false,
        message: "Thiếu thông tin cán bộ/nhân viên.",
      });
    }

    const targetUser = await User.findById(targetUserId);
    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy cán bộ/nhân viên.",
      });
    }

    const period = normalizePeriodParams({
      periodType: rawPeriodType,
      year: rawYear,
      quarter: rawQuarter,
      month: rawMonth,
    });

    const doc = await PhuLuc1B.findOne({
      user: targetUser._id,
      ...period,
    });

    if (!doc) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy hồ sơ Phụ lục 1B của kỳ này.",
      });
    }

    if (doc.status !== "APPROVED") {
      return res.status(400).json({
        success: false,
        message: "Hồ sơ Phụ lục 1B hiện không ở trạng thái Đã duyệt.",
      });
    }

    const prevObj = doc.toObject();
    const nextPayload = {
      scores: doc.scores || {},
      notes: doc.notes || {},
      selfRank: doc.selfRank || "XS",
      approvedRank: "",
      dob: doc.dob || "",
      partyRole: doc.partyRole || "",
      unionRole: doc.unionRole || "",
      totalScoreA: doc.totalScoreA || 0,
      kpiScore70: doc.kpiScore70 || 0,
      bonusScore: doc.bonusScore || 0,
      finalTotalScore: doc.finalTotalScore || 0,
      approvedScore: null,
      authorityComment: doc.authorityComment || "",
      status: "SUBMITTED",
    };

    const changes = computeChanges(prevObj, nextPayload);
    const cleanReason = typeof reason === "string" ? reason.trim() : "";
    const historyEntry = {
      action: "UNDO_APPROVE",
      actor: req.user._id,
      actorName: req.user.name || "",
      actorRole: req.user.role || "",
      summary: cleanReason
        ? `${req.user.name || "Manager"} đã hoàn tác duyệt Phụ lục 1B (${cleanReason})`
        : `${req.user.name || "Manager"} đã hoàn tác duyệt Phụ lục 1B để Cấp trưởng có thể đánh giá và duyệt lại`,
      changes,
      snapshot: {
        status: nextPayload.status,
        selfRank: nextPayload.selfRank,
        approvedRank: nextPayload.approvedRank,
        totalScoreA: nextPayload.totalScoreA,
        kpiScore70: nextPayload.kpiScore70,
        bonusScore: nextPayload.bonusScore,
        finalTotalScore: nextPayload.finalTotalScore,
        approvedScore: nextPayload.approvedScore,
        dob: nextPayload.dob,
        partyRole: nextPayload.partyRole,
        unionRole: nextPayload.unionRole,
        authorityComment: nextPayload.authorityComment,
      },
      createdAt: new Date(),
    };

    doc.status = "SUBMITTED";
    doc.approvedRank = "";
    doc.approvedScore = null;
    doc.approvedBy = null;
    doc.approvedAt = null;
    if (!doc.submittedBy) {
      doc.submittedBy = targetUser._id;
      doc.submittedAt = new Date();
    }
    doc.history.push(historyEntry);
    await doc.save();

    // Gửi thông báo App, Email & Bot Zalo cho những người liên quan khi hoàn tác duyệt (không gửi Manager nếu không được chọn là người nhận)
    try {
      const deptId = targetUser.department?._id || targetUser.department;
      const targetPerms = await resolveActorPermissions(targetUser);
      const unitHeads =
        deptId && !targetPerms.isBGH && !targetPerms.isAdminOrManager
          ? await findUnitCapTruongUsers(deptId)
          : [];
      const directIds = [
        targetUser._id,
        ...(doc.reviewer ? [doc.reviewer] : []),
        ...(doc.submittedBy ? [doc.submittedBy] : []),
      ];
      const directUsers = await User.find({
        _id: { $in: directIds },
        role: { $nin: [null, ""] },
      })
        .select("_id name email mobile zaloId emailNotifications zaloNotifications role")
        .lean();

      const recipients = [...directUsers, ...unitHeads];
      const periodText = formatPeriodText(period);
      const rankText = formatRankValue(nextPayload.selfRank);
      const relatedUsers = [...recipients, targetUser];
      if (req.user && !["manager", "admin"].includes(req.user.role || "")) {
        relatedUsers.push(req.user);
      }

      await dispatchPhuLuc1BNotifications({
        recipientUsers: relatedUsers,
        bellRecipientIds: recipients.map((u) => u._id),
        senderUser: req.user,
        targetUser,
        action: "UNDO_APPROVE",
        title: "Phụ lục 1B đã được hoàn tác duyệt",
        message: `${req.user.name} đã hoàn tác duyệt Bản tự đánh giá (Phụ lục 1B) của ${targetUser.name} kỳ ${periodText} để đánh giá và duyệt lại.`,
        periodText,
        score: nextPayload.finalTotalScore,
        rankText,
        comment: cleanReason,
        pl1bId: doc._id,
      });
    } catch (notiErr) {
      console.warn("Không thể gửi thông báo hoàn tác duyệt PL1B:", notiErr.message);
    }

    const populated = await populateRecord(PhuLuc1B.findById(doc._id)).lean();
    return res.status(200).json({
      success: true,
      message: "Đã hoàn tác duyệt Phụ lục 1B! Cấp trưởng có thể đánh giá và duyệt lại.",
      data: populated,
    });
  } catch (error) {
    console.error("Lỗi undoApprovePhuLuc1B:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi máy chủ khi hoàn tác duyệt Phụ lục 1B",
      error: error.message,
    });
  }
};

/**
 * POST /api/pl1b/mark-read
 * Đánh dấu tất cả thông báo liên quan Phụ lục 1B của người dùng hiện tại là đã đọc
 */
const markPhuLuc1BNotificationsRead = async (req, res) => {
  try {
    const result = await Notification.updateMany(
      {
        recipient: req.user._id,
        isRead: false,
        $or: [
          { link: { $regex: /pl1b/i } },
          { "metadata.pl1bId": { $exists: true, $ne: null } },
        ],
      },
      {
        $set: {
          isRead: true,
          isPopupShown: true,
          readAt: new Date(),
        },
      }
    );

    return res.status(200).json({
      success: true,
      modifiedCount: result?.modifiedCount || 0,
    });
  } catch (error) {
    console.error("Lỗi markPhuLuc1BNotificationsRead:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi khi đánh dấu đã đọc thông báo Phụ lục 1B",
      error: error.message,
    });
  }
};

module.exports = {
  getPhuLuc1BRecords,
  getPendingPhuLuc1BCount,
  markPhuLuc1BNotificationsRead,
  saveOrSubmitPhuLuc1B,
  approvePhuLuc1B,
  undoApprovePhuLuc1B,
};
