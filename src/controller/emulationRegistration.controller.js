const { google } = require("googleapis");
const { Readable } = require("stream");
const EmulationRegistration = require("../models/emulationRegistration.model");
const EmulationTitle = require("../models/emulationTitle.model");
const EmulationDocumentType = require("../models/emulationDocumentType.model");
const User = require("../models/user.model");
const Department = require("../models/department.model");
const Position = require("../models/position.model");
const DriveConfig = require("../models/driveConfig.model");
const {
  sendEmulationRegistrationEmail,
  sendEmulationStatusEmail,
} = require("../service/NodeMailer.service/email");
const zaloOAService = require("../services/zaloOA.service");
const { formatFileName } = require("../utils/formatFileName");

// Helper: Kiểm tra User có phải BGH hay không
const isUserBGH = (user) => {
  if (!user) return false;
  if (user.role === "admin") return true;

  const posName = (user.position?.positionName || "").toLowerCase();
  const posCode = (user.position?.positionCode || user.position?.code || user.position?.abbreviation || "").toUpperCase();

  if (posName.includes("nguyên") || posName.includes("cựu") || ["NHT", "NPHT"].includes(posCode)) {
    return false;
  }

  if (user.role === "bgh") return true;

  const deptCode = (user.department?.departmentCode || "").toUpperCase();
  const deptName = (user.department?.departmentName || "").toLowerCase();

  return (
    deptCode === "BGH" ||
    deptName.includes("ban giám hiệu") ||
    ["HT", "QHT", "PHT"].includes(posCode) ||
    posName.includes("quyền hiệu trưởng") ||
    posName.includes("phó hiệu trưởng") ||
    (posName.includes("hiệu trưởng") && !posName.includes("trợ lý") && !posName.includes("thư ký"))
  );
};

// Helper: Kiểm tra User có phải Hiệu trưởng hay không (hoặc Quản trị viên Admin, hoặc Quyền Hiệu trưởng)
const isUserHieuTruong = (user) => {
  if (!user) return false;
  if (user.role === "admin") return true;

  const posCode = (user.position?.positionCode || user.position?.code || user.position?.abbreviation || "").toUpperCase();
  const posName = (user.position?.positionName || "").toLowerCase();

  return (
    ["HT", "QHT"].includes(posCode) ||
    posName.includes("quyền hiệu trưởng") ||
    (posName.includes("hiệu trưởng") && !posName.includes("phó") && !posName.includes("nguyên"))
  );
};

// Helper: Authorize Google Drive
async function authorizeDrive() {
  const config = await DriveConfig.findOne();
  if (!config || !config.clientEmail || !config.privateKey) {
    throw new Error("Chưa cấu hình Service Account cho Google Drive.");
  }
  return new google.auth.JWT({
    email: config.clientEmail,
    key: config.privateKey.replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/drive"],
  });
}

// Helper: Get or create Thi đua folder
async function getOrCreateEmulationFolder(drive) {
  const config = await DriveConfig.findOne();
  const parentId = config?.folderId || process.env.DRIVE_FOLDER_ID;
  if (!parentId) throw new Error("Chưa cấu hình folderId trên Google Drive.");

  const folderName = "ThiDua_KhenThuong";
  try {
    const query = `name='${folderName}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    const response = await drive.files.list({
      q: query,
      fields: "files(id, name)",
      spaces: "drive",
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

    if (response.data.files && response.data.files.length > 0) {
      return response.data.files[0].id;
    }

    const createResponse = await drive.files.create({
      resource: {
        name: folderName,
        mimeType: "application/vnd.google-apps.folder",
        parents: [parentId],
      },
      fields: "id",
      supportsAllDrives: true,
    });

    return createResponse.data.id;
  } catch (err) {
    console.error("Lỗi getOrCreateEmulationFolder:", err);
    return parentId; // fallback
  }
}

// Upload 1 hoặc nhiều file minh chứng lên Google Drive
const uploadEmulationFile = async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ success: false, message: "Không có file nào được tải lên" });
    }

    const auth = await authorizeDrive();
    const drive = google.drive({ version: "v3", auth });
    const targetFolderId = await getOrCreateEmulationFolder(drive);

    const uploaded = [];
    for (const file of req.files) {
      const originalName = Buffer.from(file.originalname, "latin1").toString("utf8");
      const sanitizedName = formatFileName(originalName);
      const fileMetadata = {
        name: sanitizedName,
        parents: [targetFolderId],
      };
      const media = {
        mimeType: file.mimetype,
        body: Readable.from(file.buffer),
      };

      const response = await drive.files.create({
        requestBody: fileMetadata,
        media: media,
        fields: "id, name, mimeType, size, webViewLink",
        supportsAllDrives: true,
      });

      uploaded.push({
        fileId: response.data.id,
        fileName: response.data.name || sanitizedName,
        mimeType: response.data.mimeType || file.mimetype,
        size: response.data.size ? `${(response.data.size / 1024).toFixed(1)} KB` : "",
        fileUrl: response.data.webViewLink || `https://drive.google.com/file/d/${response.data.id}/view`,
      });
    }

    res.status(200).json({
      success: true,
      message: "Tải file lên Google Drive thành công",
      data: uploaded,
    });
  } catch (error) {
    console.error("Lỗi uploadEmulationFile:", error);
    res.status(500).json({ success: false, message: "Lỗi tải file", error: error.message });
  }
};

// Lấy danh sách đăng ký thi đua (kèm phân quyền)
const getAllRegistrations = async (req, res) => {
  try {
    const { schoolYear, department, title, status, search, startDate, endDate, page = 1, limit = 50 } = req.query;
    const currentUser = await User.findById(req.user._id)
      .populate("department")
      .populate("position");

    const filter = {};

    // Phân quyền dữ liệu:
    // - Manager, Admin, BGH: Xem toàn bộ hồ sơ của các đơn vị gửi lên
    // - Cấp trưởng / Cán bộ khác: CHỈ xem hồ sơ đăng ký của chính đơn vị mình hoặc do mình lập
    const isBGH = isUserBGH(currentUser);
    const isHieuTruong = isUserHieuTruong(currentUser);
    const isManager = currentUser.role === "manager" || currentUser.role === "admin";
    const canViewAll = isManager || isBGH;

    if (canViewAll) {
      // Manager/Admin/BGH xem toàn trường -> Cho phép lọc theo department nếu có query
      if (department) {
        filter.department = department;
      }
    } else {
      // Cấp trưởng: chỉ xem hồ sơ của đơn vị mình hoặc do mình lập
      const myDeptId = currentUser.department?._id || currentUser.department;
      if (myDeptId) {
        filter.$or = [
          { department: myDeptId },
          { user: currentUser._id },
          { createdByUser: currentUser._id },
        ];
      } else {
        filter.$or = [
          { user: currentUser._id },
          { createdByUser: currentUser._id },
        ];
      }
    }

    if (schoolYear) {
      filter.schoolYear = schoolYear;
    }
    if (status) {
      filter.status = status;
    }
    if (title) {
      filter.titles = title;
    }
    if (search) {
      filter.name = { $regex: search.trim(), $options: "i" };
    }
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    const skip = (Number(page) - 1) * Number(limit);

    const [total, registrations] = await Promise.all([
      EmulationRegistration.countDocuments(filter),
      EmulationRegistration.find(filter)
        .populate("user", "name email mobile avatar")
        .populate("department", "departmentName departmentCode")
        .populate("position", "positionName positionCode")
        .populate("titles", "code name level targetType")
        .populate("members.titles", "code name level targetType")
        .populate("attachedFiles.documentType", "code name isRequired")
        .populate("managerReview.reviewedBy", "name")
        .populate("bghReview.reviewedBy", "name")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit)),
    ]);

    res.status(200).json({
      success: true,
      data: registrations,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
      userRoleInfo: {
        isBGH,
        isHieuTruong,
        isManager,
        isCapTruong: !canViewAll && (currentUser.role === "staff" || currentUser.role === "captruong"),
        isCapPho: currentUser.role === "cappho" || (!isBGH && currentUser.position?.positionName?.toLowerCase().includes("phó")),
        canViewAll,
        departmentId: currentUser.department?._id,
        departmentName: currentUser.department?.departmentName || "",
      },
    });
  } catch (error) {
    console.error("Lỗi getAllRegistrations:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Lấy thông tin đơn đăng ký của user hoặc theo department trong năm học cụ thể
const getMyRegistration = async (req, res) => {
  try {
    const { schoolYear, departmentId, targetUserId } = req.query;
    if (!schoolYear) {
      return res.status(400).json({ success: false, message: "Cần cung cấp năm học" });
    }

    const currentUser = await User.findById(req.user._id).populate("department");
    const isManagerOrAdmin = currentUser.role === "manager" || currentUser.role === "admin";

    let filter = { schoolYear: schoolYear.trim() };

    if (isManagerOrAdmin && departmentId) {
      filter.department = departmentId;
    } else if (isManagerOrAdmin && targetUserId) {
      filter.user = targetUserId;
    } else if (currentUser.department) {
      filter.$or = [
        { user: currentUser._id },
        { department: currentUser.department._id || currentUser.department },
      ];
    } else {
      filter.user = currentUser._id;
    }

    // Chỉ trả về hồ sơ cũ khi có tham số editRegistrationId hoặc người dùng cần tham khảo.
    // Khi người dùng bấm vào tạo đề nghị mới (/emulation/register), FE không truyền editRegistrationId,
    // BE sẽ trả data: null để FE luôn mở form mới tinh.
    const { editRegistrationId } = req.query;
    let reg = null;
    let previousApprovedReg = null;

    if (editRegistrationId) {
      reg = await EmulationRegistration.findOne({ _id: editRegistrationId, ...filter })
        .populate("department", "departmentName departmentCode")
        .populate("position", "positionName positionCode")
        .populate("titles")
        .populate("members.titles")
        .populate("attachedFiles.documentType");
    } else {
      // Tìm hồ sơ gần nhất để làm metadata tham khảo nếu người dùng muốn "Nạp lại danh sách đợt trước"
      const latestReg = await EmulationRegistration.findOne(filter)
        .sort({ createdAt: -1 })
        .populate("department", "departmentName departmentCode")
        .populate("position", "positionName positionCode")
        .populate("titles")
        .populate("members.titles")
        .populate("attachedFiles.documentType");

      if (latestReg) {
        previousApprovedReg = latestReg;
      }
    }

    res.status(200).json({ 
      success: true, 
      data: reg, 
      previousApprovedReg,
    });
  } catch (error) {
    console.error("Lỗi getMyRegistration:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Lấy chi tiết đơn theo ID
const getRegistrationById = async (req, res) => {
  try {
    const { id } = req.params;
    const reg = await EmulationRegistration.findById(id)
      .populate("user", "name email mobile avatar")
      .populate("department", "departmentName departmentCode")
      .populate("position", "positionName positionCode")
      .populate("titles")
      .populate("members.titles")
      .populate("attachedFiles.documentType")
      .populate("managerReview.reviewedBy", "name")
      .populate("bghReview.reviewedBy", "name")
      .populate("history.actor", "name role");

    if (!reg) {
      return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ đăng ký" });
    }

    // Kiểm tra quyền xem chi tiết hồ sơ:
    // Manager, Admin, BGH được xem toàn bộ; Cấp trưởng chỉ xem hồ sơ của đơn vị mình hoặc do mình lập
    const currentUser = await User.findById(req.user._id).populate("department");
    const isBGH = isUserBGH(currentUser);
    const isManager = currentUser.role === "manager" || currentUser.role === "admin";
    if (!isManager && !isBGH) {
      const myDeptId = String(currentUser.department?._id || currentUser.department || "");
      const regDeptId = String(reg.department?._id || reg.department || "");
      const isOwner =
        String(reg.user?._id || reg.user || "") === String(currentUser._id) ||
        String(reg.createdByUser?._id || reg.createdByUser || "") === String(currentUser._id);

      if (myDeptId !== regDeptId && !isOwner) {
        return res.status(403).json({
          success: false,
          message: "Bạn chỉ có quyền xem hồ sơ đăng ký của đơn vị mình",
        });
      }
    }

    res.status(200).json({ success: true, data: reg });
  } catch (error) {
    console.error("Lỗi getRegistrationById:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Tạo mới hồ sơ đăng ký thi đua
const createRegistration = async (req, res) => {
  try {
    const {
      schoolYear,
      titles,
      members,
      attachedFiles,
      notes,
      targetUserId,
      targetDepartmentId,
    } = req.body;

    if (!schoolYear) {
      return res.status(400).json({ success: false, message: "Năm học là bắt buộc" });
    }

    // Lấy thông tin user đăng nhập
    const currentUser = await User.findById(req.user._id)
      .populate("department")
      .populate("position");

    const isManagerOrAdmin = currentUser.role === "manager" || currentUser.role === "admin";
    const isCapTruong = currentUser.role === "staff" || currentUser.role === "captruong";
    const isCapPho =
      currentUser.role === "cappho" ||
      (!isUserBGH(currentUser) && currentUser.position?.positionName?.toLowerCase().includes("phó"));
    const isDeptLeader = isCapTruong || isCapPho;

    // Phân quyền tạo đơn: chỉ cho Cấp trưởng, Cấp phó hoặc Manager/Admin
    if (!isManagerOrAdmin && !isDeptLeader) {
      return res.status(403).json({
        success: false,
        message: "Chức năng lập hồ sơ đề nghị chỉ dành cho Cấp trưởng, Cấp phó đơn vị hoặc Quản trị viên/Manager.",
      });
    }

    // Xác định đối tượng đại diện và đơn vị của hồ sơ
    let regUser = currentUser;
    let regDepartment = currentUser.department?._id || currentUser.department;
    let regDepartmentName = currentUser.department?.departmentName || "";
    let regPosition = currentUser.position?._id || currentUser.position;
    let regPositionName = currentUser.position?.positionName || "";

    if (isManagerOrAdmin && targetUserId) {
      const targetUser = await User.findById(targetUserId)
        .populate("department")
        .populate("position");
      if (targetUser) {
        regUser = targetUser;
        regDepartment = targetUser.department?._id || targetUser.department;
        regDepartmentName = targetUser.department?.departmentName || "";
        regPosition = targetUser.position?._id || targetUser.position;
        regPositionName = targetUser.position?.positionName || "";
      }
    } else if (isManagerOrAdmin && targetDepartmentId) {
      const targetDept = await Department.findById(targetDepartmentId);
      if (targetDept) {
        regDepartment = targetDept._id;
        regDepartmentName = targetDept.departmentName;
      }
    }

    // Cho phép một đơn vị / cán bộ nộp nhiều đợt đề nghị khác nhau trong năm học.
    // Không chặn nộp đợt mới khi đã có hồ sơ PENDING.

    // Tổng hợp danh sách danh hiệu từ members nếu có
    let finalTitles = Array.isArray(titles) ? [...titles] : [];
    if (Array.isArray(members) && members.length > 0) {
      members.forEach((m) => {
        if (Array.isArray(m.titles)) {
          m.titles.forEach((t) => {
            const id = typeof t === "object" ? t._id || t : t;
            if (id && !finalTitles.includes(String(id))) {
              finalTitles.push(String(id));
            }
          });
        }
      });
    }

    if (finalTitles.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng chọn danh hiệu thi đua hoặc thêm thành viên đề nghị danh hiệu",
      });
    }

    const reg = await EmulationRegistration.create({
      user: regUser._id,
      createdByUser: currentUser._id,
      name: regUser.name,
      department: regDepartment,
      departmentName: regDepartmentName,
      position: regPosition,
      positionName: regPositionName,
      schoolYear: schoolYear.trim(),
      members: Array.isArray(members) ? members : [],
      titles: finalTitles,
      attachedFiles: Array.isArray(attachedFiles) ? attachedFiles : [],
      notes: notes || "",
      status: "PENDING",
      history: [
        {
          action: "CREATED",
          actor: currentUser._id,
          actorName: currentUser.name,
          actorRole: currentUser.role,
          details: `Lập hồ sơ đề nghị thi đua năm học ${schoolYear.trim()} cho ${regDepartmentName || regUser.name}`,
          timestamp: new Date(),
        },
      ],
    });

    const populated = await EmulationRegistration.findById(reg._id)
      .populate("titles")
      .populate("members.titles")
      .populate("attachedFiles.documentType");

    // Gửi email thông báo cho Manager và người nộp hồ sơ (không chặn response)
    (async () => {
      try {
        const managers = await User.find({
          role: { $in: ["manager", "admin"] },
        }).select("name email emailNotifications role");

        const submitterUser = await User.findById(currentUser._id).select(
          "name email emailNotifications role"
        );

        const recipientMap = new Map();
        if (submitterUser && submitterUser.email) {
          recipientMap.set(String(submitterUser._id), submitterUser);
        }
        managers.forEach((m) => {
          if (m.email) {
            recipientMap.set(String(m._id), m);
          }
        });

        const recipients = Array.from(recipientMap.values());
        await sendEmulationRegistrationEmail(recipients, populated, currentUser.name);
      } catch (mailErr) {
        console.error("Lỗi gửi email đăng ký thi đua:", mailErr);
      }
    })();

    res.status(201).json({
      success: true,
      message: "Gửi hồ sơ đề nghị thi đua thành công",
      data: populated,
    });
  } catch (error) {
    console.error("Lỗi createRegistration:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Cập nhật hồ sơ đăng ký
const updateRegistration = async (req, res) => {
  try {
    const { id } = req.params;
    const { titles, members, attachedFiles, notes, schoolYear } = req.body;

    const reg = await EmulationRegistration.findById(id);
    if (!reg) {
      return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ đăng ký" });
    }

    const isOwner = String(reg.user) === String(req.user._id) || String(reg.createdByUser) === String(req.user._id);
    const isSameDeptLeader =
      req.user.department &&
      reg.department &&
      String(reg.department._id || reg.department) === String(req.user.department._id || req.user.department) &&
      (req.user.role === "staff" || req.user.role === "captruong" || req.user.role === "cappho");
    const isBGH = isUserBGH(req.user);
    const isManagerOrAdmin = req.user.role === "manager" || req.user.role === "admin";

    // Cho phép sửa khi là người tạo, lãnh đạo cùng đơn vị, Manager/Admin hoặc BGH
    if (!isOwner && !isSameDeptLeader && !isBGH && !isManagerOrAdmin) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền sửa hồ sơ này" });
    }

    const isRejected = reg.status === "REJECTED";
    const isManagerAccepted =
      !isRejected &&
      (reg.managerReview?.status === "APPROVED" ||
        reg.status === "SUBMITTED_TO_BGH" ||
        reg.status === "SCHOOL_APPROVED");

    if (isManagerAccepted && !isManagerOrAdmin && !isBGH) {
      return res.status(400).json({
        success: false,
        message: "Hồ sơ đã được Quản lý/Manager chấp nhận và chuyển BGH, không thể chỉnh sửa.",
      });
    }

    if (reg.status === "SCHOOL_APPROVED" && !isBGH && !isManagerOrAdmin) {
      return res.status(400).json({
        success: false,
        message: "Hồ sơ đã được Ban Giám hiệu phê duyệt công nhận, không thể chỉnh sửa.",
      });
    }

    if (members && Array.isArray(members)) {
      reg.members = members;
      let finalTitles = Array.isArray(titles) && titles.length > 0 ? [...titles] : [];
      members.forEach((m) => {
        if (Array.isArray(m.titles)) {
          m.titles.forEach((t) => {
            const id = typeof t === "object" ? t._id || t : t;
            if (id && !finalTitles.includes(String(id))) {
              finalTitles.push(String(id));
            }
          });
        }
      });
      if (finalTitles.length > 0) {
        reg.titles = finalTitles;
      }
    } else if (titles && Array.isArray(titles)) {
      reg.titles = titles;
    }

    if (attachedFiles && Array.isArray(attachedFiles)) reg.attachedFiles = attachedFiles;
    if (notes !== undefined) reg.notes = notes;
    if (schoolYear) reg.schoolYear = schoolYear.trim();

    const wasRejected = isRejected;
    // Nếu hồ sơ trước đó bị REJECTED thì khi người dùng sửa và gửi lại, chuyển về PENDING để Quản lý duyệt lại
    if (wasRejected) {
      reg.status = "PENDING";
      if (!reg.managerReview) reg.managerReview = {};
      reg.managerReview.status = "PENDING";
      if (!reg.bghReview) reg.bghReview = {};
      reg.bghReview.status = "PENDING";
    }

    reg.history.push({
      action: wasRejected ? "RESUBMITTED" : "UPDATED",
      actor: req.user._id,
      actorName: req.user.name,
      actorRole: req.user.role,
      details: wasRejected
        ? "Cán bộ đã điều chỉnh lại hồ sơ theo ý kiến của Hội đồng và gửi lại Quản lý xét duyệt"
        : "Cập nhật lại thông tin hồ sơ đề nghị",
      timestamp: new Date(),
    });

    await reg.save();

    const populated = await EmulationRegistration.findById(reg._id)
      .populate("titles")
      .populate("members.titles")
      .populate("attachedFiles.documentType");

    res.status(200).json({
      success: true,
      message: "Cập nhật hồ sơ đăng ký thành công",
      data: populated,
    });
  } catch (error) {
    console.error("Lỗi updateRegistration:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Xóa hồ sơ đăng ký
const deleteRegistration = async (req, res) => {
  try {
    const { id } = req.params;
    const reg = await EmulationRegistration.findById(id);
    if (!reg) {
      return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ đăng ký" });
    }

    const isOwner = String(reg.user) === String(req.user._id) || String(reg.createdByUser) === String(req.user._id);
    const isSameDeptLeader =
      req.user.department &&
      reg.department &&
      String(reg.department._id || reg.department) === String(req.user.department._id || req.user.department) &&
      (req.user.role === "staff" || req.user.role === "captruong" || req.user.role === "cappho");
    const isBGH = isUserBGH(req.user);
    const isAdmin = req.user.role === "admin";
    const isManagerOrAdmin = req.user.role === "manager" || isAdmin;

    if (!isOwner && !isSameDeptLeader && !isBGH && !isManagerOrAdmin) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền xóa hồ sơ này" });
    }

    const isManagerAccepted =
      reg.managerReview?.status === "APPROVED" ||
      reg.status === "SUBMITTED_TO_BGH" ||
      reg.status === "SCHOOL_APPROVED";

    // Quản trị viên Admin và BGH có quyền xóa bất kể hồ sơ đang ở trạng thái nào
    if (isManagerAccepted && !isBGH && !isAdmin) {
      return res.status(400).json({
        success: false,
        message: "Hồ sơ đã được Quản lý chấp nhận, không thể xóa.",
      });
    }

    if (reg.status === "SCHOOL_APPROVED" && !isBGH && !isAdmin) {
      return res.status(400).json({
        success: false,
        message: "Hồ sơ đã được phê duyệt công nhận, không thể xóa.",
      });
    }

    await EmulationRegistration.findByIdAndDelete(id);
    res.status(200).json({ success: true, message: "Xóa hồ sơ đăng ký thành công" });
  } catch (error) {
    console.error("Lỗi deleteRegistration:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Xóa hàng loạt danh sách hồ sơ đăng ký (dành cho Admin / BGH)
const deleteBatchRegistrations = async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: "Vui lòng chọn danh sách hồ sơ cần xóa" });
    }

    const isBGH = isUserBGH(req.user);
    const isAdmin = req.user.role === "admin";

    if (!isAdmin && !isBGH) {
      return res.status(403).json({
        success: false,
        message: "Chỉ Quản trị viên Admin mới có quyền xóa danh sách hồ sơ",
      });
    }

    const result = await EmulationRegistration.deleteMany({ _id: { $in: ids } });
    res.status(200).json({
      success: true,
      message: `Đã xóa thành công ${result.deletedCount} hồ sơ khỏi danh sách`,
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    console.error("Lỗi deleteBatchRegistrations:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Xét duyệt hồ sơ theo quy trình 2 cấp:
// 1. Quản lý/Trưởng đơn vị xem xét & chuyển lên BGH (MANAGER_SUBMIT_BGH) hoặc từ chối (MANAGER_REJECT)
// 2. Ban Giám hiệu công nhận (BGH_APPROVE) hoặc từ chối (BGH_REJECT)
const reviewRegistration = async (req, res) => {
  try {
    const { id } = req.params;
    const { action, note } = req.body;

    const reg = await EmulationRegistration.findById(id);
    if (!reg) {
      return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ đăng ký" });
    }

    const currentUser = await User.findById(req.user._id)
      .populate("department")
      .populate("position");

    const isBGH = isUserBGH(currentUser);
    const isManager = currentUser.role === "manager" || currentUser.role === "admin";

    if (action === "MANAGER_SUBMIT_BGH" || action === "MANAGER_APPROVE") {
      if (!isManager && !isBGH) {
        return res.status(403).json({
          success: false,
          message: "Chỉ Quản trị viên/Manager mới có quyền duyệt hồ sơ này",
        });
      }

      reg.status = "SUBMITTED_TO_BGH";
      reg.managerReview = {
        status: "APPROVED",
        reviewedBy: currentUser._id,
        reviewedByName: currentUser.name,
        reviewedAt: new Date(),
        note: note || (action === "MANAGER_APPROVE" ? "Quản lý đã chấp nhận hồ sơ đề nghị" : "Đã duyệt và chuyển hồ sơ lên Ban Giám hiệu"),
      };

      reg.history.push({
        action: action,
        actor: currentUser._id,
        actorName: currentUser.name,
        actorRole: currentUser.role,
        details: action === "MANAGER_APPROVE"
          ? `Manager đã chấp nhận hồ sơ${note ? `: ${note}` : ""}`
          : `Manager duyệt và gửi lên Ban Giám hiệu${note ? `: ${note}` : ""}`,
        timestamp: new Date(),
      });
    } else if (action === "MANAGER_REJECT") {
      if (!isManager && !isBGH) {
        return res.status(403).json({
          success: false,
          message: "Chỉ Quản trị viên/Manager mới có quyền từ chối hồ sơ này",
        });
      }

      reg.status = "REJECTED";
      reg.managerReview = {
        status: "REJECTED",
        reviewedBy: currentUser._id,
        reviewedByName: currentUser.name,
        reviewedAt: new Date(),
        note: note || "Hồ sơ chưa đạt yêu cầu của đơn vị",
      };

      reg.history.push({
        action: "MANAGER_REJECT",
        actor: currentUser._id,
        actorName: currentUser.name,
        actorRole: currentUser.role,
        details: `Quản lý đơn vị từ chối: ${note || "Chưa đạt yêu cầu"}`,
        timestamp: new Date(),
      });
    } else if (action === "BGH_APPROVE") {
      const isHT = isUserHieuTruong(currentUser);
      if (!isHT) {
        return res.status(403).json({
          success: false,
          message: "Chỉ chức vụ Hiệu trưởng (hoặc Quản trị viên) mới có quyền phê duyệt công nhận",
        });
      }

      reg.status = "SCHOOL_APPROVED";
      reg.bghReview = {
        status: "APPROVED",
        reviewedBy: currentUser._id,
        reviewedByName: currentUser.name,
        reviewedAt: new Date(),
        note: note || "Hiệu trưởng phê duyệt công nhận danh hiệu",
      };

      reg.history.push({
        action: "BGH_APPROVE",
        actor: currentUser._id,
        actorName: currentUser.name,
        actorRole: currentUser.role,
        details: `Hiệu trưởng phê duyệt công nhận: ${note || "Đồng ý"}`,
        timestamp: new Date(),
      });
    } else if (action === "BGH_REJECT") {
      const isHT = isUserHieuTruong(currentUser);
      if (!isHT) {
        return res.status(403).json({
          success: false,
          message: "Chỉ chức vụ Hiệu trưởng (hoặc Quản trị viên) mới có quyền từ chối công nhận",
        });
      }

      if (!note || !note.trim()) {
        return res.status(400).json({
          success: false,
          message: "Vui lòng ghi rõ lý do từ chối để người nộp hồ sơ biết điều chỉnh theo ý Hội đồng",
        });
      }

      reg.status = "REJECTED";
      reg.bghReview = {
        status: "REJECTED",
        reviewedBy: currentUser._id,
        reviewedByName: currentUser.name,
        reviewedAt: new Date(),
        note: note.trim(),
      };

      reg.history.push({
        action: "BGH_REJECT",
        actor: currentUser._id,
        actorName: currentUser.name,
        actorRole: currentUser.role,
        details: `Hiệu trưởng từ chối công nhận: ${note.trim()}`,
        timestamp: new Date(),
      });
    } else {
      return res.status(400).json({ success: false, message: "Hành động xét duyệt không hợp lệ" });
    }

    await reg.save();

    const updated = await EmulationRegistration.findById(reg._id)
      .populate("user", "name email mobile")
      .populate("department", "departmentName departmentCode")
      .populate("position", "positionName positionCode")
      .populate("titles")
      .populate("members.titles")
      .populate("managerReview.reviewedBy", "name")
      .populate("bghReview.reviewedBy", "name")
      .populate("history.actor", "name role");

    // Gửi email thông báo cập nhật trạng thái hồ sơ (không chặn response)
    (async () => {
      try {
        const recipientMap = new Map();

        // 1. Người nộp hồ sơ & Đại diện hồ sơ
        const submitterIds = [reg.user, reg.createdByUser].filter(Boolean);
        if (submitterIds.length > 0) {
          const submitters = await User.find({ _id: { $in: submitterIds } }).select(
            "name email mobile emailNotifications zaloId zaloNotifications role"
          );
          submitters.forEach((u) => {
            recipientMap.set(String(u._id), u);
          });
        }

        // 2. Nếu Manager duyệt chuyển BGH: Gửi thêm cho Ban Giám hiệu (HT, PHT, Admin)
        if (action === "MANAGER_SUBMIT_BGH" || action === "MANAGER_APPROVE") {
          const bghUsers = await User.find({
            $or: [
              { role: "admin" },
              { "position.positionCode": { $in: ["HT", "PHT"] } },
            ],
          })
            .populate("position")
            .populate("department")
            .select("name email mobile emailNotifications zaloId zaloNotifications role position department");

          bghUsers.forEach((u) => {
            if (isUserBGH(u)) {
              recipientMap.set(String(u._id), u);
            }
          });
        }

        // 3. Nếu Hiệu trưởng duyệt/từ chối hoặc Manager từ chối: Gửi cho Manager để nắm kết quả
        if (action === "BGH_APPROVE" || action === "BGH_REJECT" || action === "MANAGER_REJECT") {
          const managers = await User.find({
            role: { $in: ["manager", "admin"] },
          }).select("name email mobile emailNotifications zaloId zaloNotifications role");
          managers.forEach((m) => {
            recipientMap.set(String(m._id), m);
          });
        }

        const recipients = Array.from(recipientMap.values());
        await sendEmulationStatusEmail(
          recipients.filter((r) => r.email),
          updated,
          action,
          note,
          currentUser.name,
          currentUser.role === "admin" ? "Ban Lãnh đạo" : currentUser.position?.positionName || "Quản lý"
        );

        const statusLabelMap = {
          MANAGER_APPROVE: "Quản lý đã chấp nhận hồ sơ",
          MANAGER_SUBMIT_BGH: "Quản lý đã duyệt và trình Ban Giám hiệu",
          MANAGER_REJECT: "Quản lý từ chối / Cần chỉnh sửa",
          BGH_APPROVE: "Ban Giám hiệu đã phê duyệt công nhận danh hiệu",
          BGH_REJECT: "Ban Giám hiệu từ chối công nhận",
        };
        await zaloOAService.notifyEmulationStatus({
          targetName: updated.name || updated.departmentName || "Đơn vị",
          schoolYear: updated.schoolYear,
          statusText: statusLabelMap[action] || action,
          actorName: currentUser.name,
          notes: note || "",
          recipientUsers: recipients,
        });
      } catch (mailErr) {
        console.error("Lỗi gửi email cập nhật trạng thái thi đua:", mailErr);
      }
    })();

    res.status(200).json({
      success: true,
      message: "Cập nhật trạng thái xét duyệt thành công",
      data: updated,
    });
  } catch (error) {
    console.error("Lỗi reviewRegistration:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Thống kê số liệu đăng ký thi đua
const getEmulationStats = async (req, res) => {
  try {
    const { schoolYear, startDate, endDate, department } = req.query;
    const filter = {};
    if (schoolYear && schoolYear !== "ALL" && schoolYear !== "Tất cả") {
      filter.schoolYear = schoolYear;
    }
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    // Phân quyền dữ liệu theo nhóm người dùng:
    // - Manager, Admin, BGH: Thống kê toàn trường (hoặc lọc theo đơn vị nếu có chọn)
    // - Cấp trưởng, Cấp phó, Chuyên viên: CHỈ thống kê số lượng hồ sơ thuộc đơn vị của mình
    const currentUser = await User.findById(req.user._id)
      .populate("department")
      .populate("position");

    const isBGH = isUserBGH(currentUser);
    const isManager = currentUser.role === "manager" || currentUser.role === "admin";
    const canViewAll = isManager || isBGH;

    if (canViewAll) {
      if (department) {
        filter.department = department;
      }
    } else {
      const myDeptId = currentUser.department?._id || currentUser.department;
      if (myDeptId) {
        filter.$or = [
          { department: myDeptId },
          { user: currentUser._id },
          { createdByUser: currentUser._id },
        ];
      } else {
        filter.$or = [
          { user: currentUser._id },
          { createdByUser: currentUser._id },
        ];
      }
    }

    const allRegs = await EmulationRegistration.find(filter)
      .populate("titles", "code name level targetType")
      .populate("members.titles", "code name level targetType")
      .populate("department", "departmentName departmentCode");

    const total = allRegs.length;
    let totalMembers = 0;
    const byStatus = {
      PENDING: 0,
      SUBMITTED_TO_BGH: 0,
      SCHOOL_APPROVED: 0,
      REJECTED: 0,
    };

    const byTitle = {};
    const byDepartment = {};

    allRegs.forEach((r) => {
      // Status
      if (byStatus[r.status] !== undefined) {
        byStatus[r.status]++;
      }

      // Count members & titles per member
      if (Array.isArray(r.members) && r.members.length > 0) {
        totalMembers += r.members.length;
        r.members.forEach((m) => {
          if (Array.isArray(m.titles)) {
            m.titles.forEach((t) => {
              const tName = t.name || t.code || "Khác";
              byTitle[tName] = (byTitle[tName] || 0) + 1;
            });
          }
        });
      } else {
        totalMembers += 1;
        if (Array.isArray(r.titles)) {
          r.titles.forEach((t) => {
            const tName = t.name || t.code || "Khác";
            byTitle[tName] = (byTitle[tName] || 0) + 1;
          });
        }
      }

      // Department
      const dName = r.department?.departmentName || r.departmentName || "Chưa phân khoa/phòng";
      byDepartment[dName] = (byDepartment[dName] || 0) + 1;
    });

    // Chuyển format cho biểu đồ Recharts
    const titleChartData = Object.keys(byTitle).map((key) => ({
      name: key,
      count: byTitle[key],
    }));

    const deptChartData = Object.keys(byDepartment).map((key) => ({
      name: key,
      count: byDepartment[key],
    }));

    res.status(200).json({
      success: true,
      data: {
        total,
        totalMembers,
        byStatus,
        byTitle: titleChartData,
        byDepartment: deptChartData,
      },
      userRoleInfo: {
        isBGH,
        isManager,
        canViewAll,
        departmentId: currentUser.department?._id,
        departmentName: currentUser.department?.departmentName || "",
      },
    });
  } catch (error) {
    console.error("Lỗi getEmulationStats:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

// Lấy số lượng hồ sơ đề nghị thi đua đang chờ xử lý theo vai trò người dùng (cho chuông thông báo)
const getEmulationPendingCount = async (req, res) => {
  try {
    const currentUser = await User.findById(req.user._id)
      .populate("department")
      .populate("position");

    if (!currentUser) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const isBGH = isUserBGH(currentUser);
    const isHT = isUserHieuTruong(currentUser);
    const isManager = currentUser.role === "manager";
    const isAdmin = currentUser.role === "admin";
    const isManagerOrAdmin = isManager || isAdmin;
    const posName = (currentUser.position?.positionName || "").toLowerCase();
    const isCapTruongOrPho = ["captruong", "cappho", "staff"].includes(currentUser.role) || posName.includes("trưởng") || posName.includes("phó");
    const isChuyenVien = !isManagerOrAdmin && !isBGH && !isCapTruongOrPho;

    let pendingForManager = 0;
    let pendingForBGH = 0;
    let rejectedForUser = 0;

    // 1. Đếm hồ sơ PENDING cho Manager và Admin (cấp xét duyệt hồ sơ cấp dưới)
    if (isManagerOrAdmin) {
      pendingForManager = await EmulationRegistration.countDocuments({
        status: "PENDING",
      });
    }

    // 2. Đếm hồ sơ SUBMITTED_TO_BGH cho Hiệu trưởng / BGH / Admin xem xét phê duyệt
    if (isHT || isBGH || isAdmin) {
      pendingForBGH = await EmulationRegistration.countDocuments({
        status: "SUBMITTED_TO_BGH",
      });
    }

    // 3. Đếm hồ sơ bị REJECTED hoặc đang chờ duyệt của đơn vị (Chỉ áp dụng cho Cấp trưởng / Cấp phó, không hiển thị cho Chuyên viên vì Chuyên viên không có menu Danh sách đề nghị)
    let pendingForUser = 0;
    if (!isChuyenVien && !isBGH && !isManagerOrAdmin) {
      const userPersonalConditions = [
        { user: currentUser._id },
        { createdByUser: currentUser._id },
      ];
      if (currentUser.department?._id || currentUser.department) {
        userPersonalConditions.push({
          department: currentUser.department?._id || currentUser.department,
        });
      }

      rejectedForUser = await EmulationRegistration.countDocuments({
        status: "REJECTED",
        $or: userPersonalConditions,
      });

      pendingForUser = await EmulationRegistration.countDocuments({
        status: { $in: ["PENDING", "SUBMITTED_TO_BGH"] },
        $or: userPersonalConditions,
      });
    }

    let totalActionableCount = 0;
    if (isAdmin) {
      totalActionableCount = pendingForManager + pendingForBGH;
    } else if (isHT || isBGH) {
      totalActionableCount = pendingForBGH;
    } else if (isManager) {
      totalActionableCount = pendingForManager;
    } else {
      // Người dùng đơn vị: Hiển thị số hồ sơ đang gửi (chờ duyệt hoặc cần sửa)
      totalActionableCount = pendingForUser > 0 ? pendingForUser : rejectedForUser;
    }

    res.status(200).json({
      success: true,
      data: {
        pendingForManager,
        pendingForBGH,
        rejectedForUser,
        pendingForUser,
        totalActionableCount,
      },
    });
  } catch (error) {
    console.error("Lỗi getEmulationPendingCount:", error);
    res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
  }
};

module.exports = {
  uploadEmulationFile,
  getAllRegistrations,
  getMyRegistration,
  getRegistrationById,
  createRegistration,
  updateRegistration,
  deleteRegistration,
  deleteBatchRegistrations,
  reviewRegistration,
  getEmulationStats,
  getEmulationPendingCount,
};
