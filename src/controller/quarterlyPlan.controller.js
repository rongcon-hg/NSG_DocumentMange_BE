const QuarterlyPlan = require("../models/quarterlyPlan.model");
const QuarterlyPlanItem = require("../models/quarterlyPlanItem.model");
const Department = require("../models/department.model");
const User = require("../models/user.model");
const Position = require("../models/position.model");
const Task = require("../models/task.model");
const Notification = require("../models/notification.model");
const { sendTaskNotificationEmail } = require("../service/NodeMailer.service/email");
const { sendPushToUsers } = require("../service/webPush.service");
const { syncTaskToGoogleCalendar } = require("../service/Notification.service");

/**
 * Tìm Cấp trưởng của các phòng ban (với fallback cấp phó / đại diện đơn vị nếu phòng ban chưa có cấp trưởng)
 * Theo quy định: Cấp trưởng đơn vị gồm các vị trí TP, TK, GD, BT (Trưởng phòng, Trưởng khoa, Giám đốc, Bí thư Đoàn)
 */
const getDepartmentLeaders = async (deptIds) => {
  if (!deptIds || deptIds.length === 0) return [];
  const cleanDeptIds = deptIds.map((d) => (d._id ? d._id.toString() : d.toString())).filter(Boolean);
  if (cleanDeptIds.length === 0) return [];

  // Tìm các Position ID của Cấp trưởng (TP, TK, GD, BT) và loại trừ các chức vụ Phó (PTK, PTP, PBT,...)
  const leaderPositions = await Position.find({
    $and: [
      {
        $or: [
          { positionCode: { $in: ["TP", "TK", "GD", "BT"] } },
          { positionName: { $regex: /^(trưởng\s+(phòng|khoa|ban|trung tâm)|giám đốc|bí thư\s+đoàn)/i } },
        ],
      },
      {
        positionCode: { $nin: ["PTK", "PTP", "PBT", "PGD"] },
        positionName: { $not: /phó/i },
      },
    ],
  }).select("_id");
  const leaderPosIds = leaderPositions.map((p) => p._id);

  // Lấy các Cấp trưởng thuộc các phòng ban này:
  // Người dùng phải có position là Cấp trưởng HOẶC có role là 'staff'/'manager' (không phải 'cappho', không phải chức vụ phó)
  const phoPositions = await Position.find({
    $or: [
      { positionCode: { $in: ["PTK", "PTP", "PBT", "PGD"] } },
      { positionName: { $regex: /phó/i } },
    ],
  }).select("_id");
  const phoPosIds = phoPositions.map((p) => p._id);

  const leaders = await User.find({
    department: { $in: cleanDeptIds },
    role: { $nin: ["cappho", "chuyenvien"] },
    position: { $nin: phoPosIds, $in: leaderPosIds },
  })
    .populate("position", "positionName positionCode")
    .populate("department", "departmentName departmentCode")
    .select("_id name email position department role emailNotifications");

  // Kiểm tra từng phòng ban, nếu phòng ban nào chưa tìm được Cấp trưởng thì fallback sang Cấp phó hoặc nhân sự đại diện
  const foundDeptIds = new Set(leaders.map((u) => u.department?._id?.toString() || u.department?.toString()));
  const missingDeptIds = cleanDeptIds.filter((dId) => !foundDeptIds.has(dId));

  if (missingDeptIds.length > 0) {
    const fallbackUsers = await User.find({
      department: { $in: missingDeptIds },
      role: { $in: ["cappho", "manager", "staff"] },
    })
      .populate("position", "positionName positionCode")
      .populate("department", "departmentName departmentCode")
      .select("_id name email position department role emailNotifications")
      .sort({ role: 1 }); // ưu tiên cappho trước

    // Chọn mỗi phòng ban thiếu 1 người đại diện
    const fallbackDeptMap = new Map();
    for (const u of fallbackUsers) {
      const dId = u.department?._id?.toString() || u.department?.toString();
      if (!fallbackDeptMap.has(dId)) {
        fallbackDeptMap.set(dId, u);
      }
    }
    leaders.push(...Array.from(fallbackDeptMap.values()));
  }

  return leaders;
};

/**
 * Kiểm tra xem người dùng có quyền quản trị/nhập kế hoạch quý không
 * Manager và Admin có quyền quản trị toàn bộ
 */
const isManagerOrAdmin = (user) => {
  if (!user) return false;
  return user.role === "admin" || user.role === "manager";
};

/**
 * Kiểm tra xem người dùng có thuộc đối tượng được xem không:
 * Manager, Admin, Cấp trưởng, Cấp phó, Ban Giám hiệu
 */
const canViewQuarterlyPlan = (user) => {
  if (!user) return false;
  if (["admin", "manager", "bgh", "captruong", "staff", "cappho"].includes(user.role)) return true;

  const posName = (user.position?.positionName || "").toLowerCase();
  const isLeader =
    posName.includes("trưởng") ||
    posName.includes("phó") ||
    posName.includes("giám đốc") ||
    posName.includes("hiệu trưởng");

  return isLeader;
};

/**
 * Lấy danh sách lãnh đạo Ban Giám hiệu và toàn bộ đơn vị để hỗ trợ Form nhập liệu
 */
const getPlanMetadata = async (req, res) => {
  try {
    // 1. Lấy toàn bộ đơn vị (Khoa/Phòng/Trung tâm) đang hoạt động, loại trừ đơn vị có chữ "giải thể"
    const departments = await Department.find({
      departmentName: { $not: /giải thể/i },
    })
      .select("_id departmentName departmentCode")
      .sort({ departmentName: 1 });

    // 2. Lấy danh sách người dùng thuộc Ban Giám hiệu (Hiệu trưởng, Quyền Hiệu trưởng, Phó Hiệu trưởng) - LỌC CHUẨN XÁC
    const bghPositions = await Position.find({
      $or: [
        { positionCode: { $in: ["HT", "QHT", "PHT"] } },
        { positionName: { $regex: /hiệu trưởng/i } },
      ],
    }).select("_id");

    const bghPosIds = bghPositions.map((p) => p._id);
    const bghUsers = await User.find({
      $or: [
        { role: "bgh" },
        { position: { $in: bghPosIds } },
      ],
    })
      .populate("position", "positionName positionCode")
      .select("_id name email position role")
      .sort({ name: 1 });

    return res.status(200).json({
      success: true,
      data: {
        departments,
        bghUsers,
      },
    });
  } catch (error) {
    console.error("Lỗi getPlanMetadata:", error);
    return res.status(500).json({ success: false, message: "Lỗi tải danh mục kế hoạch quý", error: error.message });
  }
};

/**
 * Lấy danh sách các Kế hoạch quý (có lọc theo năm học / quý)
 */
const getQuarterlyPlans = async (req, res) => {
  try {
    const { academicYear, quarter } = req.query;
    const filter = {};
    if (academicYear) filter.academicYear = academicYear;
    if (quarter) filter.quarter = Number(quarter);

    const plans = await QuarterlyPlan.find(filter)
      .populate("creator", "name email")
      .sort({ academicYear: -1, quarter: -1, createdAt: -1 });

    return res.status(200).json({
      success: true,
      data: plans,
    });
  } catch (error) {
    console.error("Lỗi getQuarterlyPlans:", error);
    return res.status(500).json({ success: false, message: "Lỗi tải danh sách kế hoạch quý", error: error.message });
  }
};

/**
 * Tạo mới một Kế hoạch quý (Chỉ Manager / Admin)
 */
const createQuarterlyPlan = async (req, res) => {
  try {
    if (!isManagerOrAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền tạo kế hoạch quý mới." });
    }

    const { title, academicYear, year, quarter, startDate, endDate, note } = req.body;
    if (!title || !quarter) {
      return res.status(400).json({ success: false, message: "Vui lòng nhập tên kế hoạch và quý thực hiện." });
    }

    const plan = await QuarterlyPlan.create({
      title,
      academicYear: academicYear || "2026-2027",
      year: year || new Date().getFullYear(),
      quarter: Number(quarter),
      startDate,
      endDate,
      note,
      creator: req.user._id,
      status: "ACTIVE",
    });

    return res.status(201).json({
      success: true,
      message: "Đã tạo kế hoạch quý thành công!",
      data: plan,
    });
  } catch (error) {
    console.error("Lỗi createQuarterlyPlan:", error);
    return res.status(500).json({ success: false, message: "Lỗi tạo kế hoạch quý", error: error.message });
  }
};

/**
 * Cập nhật thông tin Kế hoạch quý (Manager / Admin)
 */
const updateQuarterlyPlan = async (req, res) => {
  try {
    if (!isManagerOrAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền chỉnh sửa kế hoạch quý." });
    }

    const { id } = req.params;
    const { title, academicYear, year, quarter, startDate, endDate, status, note } = req.body;

    const plan = await QuarterlyPlan.findById(id);
    if (!plan) {
      return res.status(404).json({ success: false, message: "Không tìm thấy kế hoạch quý." });
    }

    if (title !== undefined) plan.title = title;
    if (academicYear !== undefined) plan.academicYear = academicYear;
    if (year !== undefined) plan.year = year;
    if (quarter !== undefined) plan.quarter = quarter;
    if (startDate !== undefined) plan.startDate = startDate;
    if (endDate !== undefined) plan.endDate = endDate;
    if (status !== undefined) plan.status = status;
    if (note !== undefined) plan.note = note;

    await plan.save();

    return res.status(200).json({
      success: true,
      message: "Đã cập nhật kế hoạch quý thành công!",
      data: plan,
    });
  } catch (error) {
    console.error("Lỗi updateQuarterlyPlan:", error);
    return res.status(500).json({ success: false, message: "Lỗi cập nhật kế hoạch quý", error: error.message });
  }
};

/**
 * Xóa Kế hoạch quý và tất cả các nhiệm vụ thuộc kế hoạch đó (Manager / Admin)
 */
const deleteQuarterlyPlan = async (req, res) => {
  try {
    if (!isManagerOrAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền xóa kế hoạch quý." });
    }

    const { id } = req.params;
    const plan = await QuarterlyPlan.findById(id);
    if (!plan) {
      return res.status(404).json({ success: false, message: "Không tìm thấy kế hoạch quý." });
    }

    // Xóa tất cả các nhiệm vụ thuộc kế hoạch này và các task liên kết
    const planItems = await QuarterlyPlanItem.find({ planId: id }).select("createdTaskId");
    const taskIds = planItems.map((pi) => pi.createdTaskId).filter(Boolean);
    if (taskIds.length > 0) {
      await Task.deleteMany({ _id: { $in: taskIds } }).catch((e) => console.error("Error deleting linked tasks:", e));
    }
    await QuarterlyPlanItem.deleteMany({ planId: id });
    await QuarterlyPlan.findByIdAndDelete(id);

    return res.status(200).json({
      success: true,
      message: "Đã xóa kế hoạch quý và toàn bộ nhiệm vụ liên quan thành công!",
    });
  } catch (error) {
    console.error("Lỗi deleteQuarterlyPlan:", error);
    return res.status(500).json({ success: false, message: "Lỗi xóa kế hoạch quý", error: error.message });
  }
};

/**
 * Lấy chi tiết Kế hoạch quý kèm danh sách tất cả các mục nhiệm vụ đã phân công
 */
const getQuarterlyPlanDetail = async (req, res) => {
  try {
    const { id } = req.params;
    const plan = await QuarterlyPlan.findById(id).populate("creator", "name email");
    if (!plan) {
      return res.status(404).json({ success: false, message: "Không tìm thấy kế hoạch quý." });
    }

    // Lấy các mục nhiệm vụ
    const items = await QuarterlyPlanItem.find({ planId: id })
      .populate("assignedDepartments", "_id departmentName departmentCode")
      .populate("coordinatingDepartments", "_id departmentName departmentCode")
      .populate({
        path: "bghInCharge",
        select: "_id name email position",
        populate: { path: "position", select: "positionName positionCode" },
      })
      .populate("createdTaskId", "_id title status startDate endDate assignees collaborators")
      .populate("creator", "name email")
      .populate("history.actor", "name email role")
      .sort({ groupName: 1, order: 1, createdAt: 1 });

    // Tính toán lại tự động nhận xét theo thời gian hiện tại
    const updatedItems = items.map((item) => {
      item.calculateAutoRemark();
      return item;
    });

    return res.status(200).json({
      success: true,
      data: {
        plan,
        items: updatedItems,
      },
    });
  } catch (error) {
    console.error("Lỗi getQuarterlyPlanDetail:", error);
    return res.status(500).json({ success: false, message: "Lỗi tải chi tiết kế hoạch quý", error: error.message });
  }
};

/**
 * Thêm một mục nhiệm vụ vào Kế hoạch quý (Manager / Admin)
 */
const createPlanItem = async (req, res) => {
  try {
    if (!isManagerOrAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Chỉ tài khoản Quản lý mới có quyền thêm nhiệm vụ." });
    }

    const {
      planId,
      groupName,
      order,
      taskContent,
      expectedOutcome,
      outputResult,
      assignedDepartments,
      coordinatingDepartments,
      bghInCharge,
      startDate,
      expectedDeadline,
      manualRemark,
      files,
    } = req.body;

    if (!planId || !groupName || !taskContent || !expectedDeadline) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập nhóm nhiệm vụ, nội dung công việc và thời gian dự kiến hoàn thành.",
      });
    }

    const status = req.body.status || "NOT_STARTED";
    const pauseReason = req.body.pauseReason || "";

    const newItem = new QuarterlyPlanItem({
      planId,
      groupName: groupName.trim(),
      order: order || 0,
      taskContent: taskContent.trim(),
      expectedOutcome: expectedOutcome || "",
      outputResult: outputResult || "",
      assignedDepartments: assignedDepartments || [],
      coordinatingDepartments: coordinatingDepartments || [],
      bghInCharge: bghInCharge || [],
      startDate,
      expectedDeadline,
      manualRemark: manualRemark || "",
      files: files || [],
      creator: req.user._id,
      status,
      pauseReason,
      history: [
        {
          action: "CREATE",
          actor: req.user._id,
          actorName: req.user.name || "Quản trị viên",
          details: `Khởi tạo nhiệm vụ: "${taskContent.trim()}"`,
          timestamp: new Date(),
        },
      ],
    });

    newItem.calculateAutoRemark();
    await newItem.save();

    // ==========================================
    // TỰ ĐỘNG TẠO CÔNG VIỆC MỚI GIAO CHO CẤP TRƯỞNG ĐƠN VỊ VÀ GỬI THÔNG BÁO
    // ==========================================
    let createdTaskId = null;
    try {
      const plan = await QuarterlyPlan.findById(planId);

      // 1. Tìm Cấp trưởng của Đơn vị chủ trì thực hiện -> Người thực hiện chính (assignees)
      const primaryLeaders = await getDepartmentLeaders(assignedDepartments || []);
      const assigneeIds = primaryLeaders.map((u) => u._id);

      // 2. Tìm Cấp trưởng của Đơn vị phối hợp -> Người phối hợp (collaborators)
      const coordLeaders = await getDepartmentLeaders(coordinatingDepartments || []);
      const coordLeaderIds = coordLeaders.map((u) => u._id.toString());

      // 3. Ban Giám hiệu chỉ đạo -> Thêm vào danh sách phối hợp / theo dõi
      const bghIds = (bghInCharge || []).map((id) => (id._id ? id._id.toString() : id.toString()));

      // Gộp người phối hợp (loại trừ trùng lặp với người thực hiện chính)
      const collaboratorIds = Array.from(new Set([...coordLeaderIds, ...bghIds]))
        .filter((id) => !assigneeIds.some((aId) => aId.toString() === id.toString()));

      // Chuẩn bị ngày bắt đầu và ngày hạn hoàn thành
      const taskStart = startDate ? new Date(startDate) : (plan?.startDate || new Date());
      const taskEnd = new Date(expectedDeadline);
      taskEnd.setHours(23, 59, 59, 999);

      // Mô tả chi tiết kèm thông tin kế hoạch quý
      const planTitle = plan ? `${plan.title} (Quý ${plan.quarter}/${plan.academicYear})` : "Kế hoạch công tác quý";
      const taskDescription = [
        taskContent ? `Đầu việc: ${taskContent.trim()}` : "",
        expectedOutcome ? `Trình tự thực hiện: ${expectedOutcome.trim()}` : "",
        `Căn cứ Kế hoạch: ${planTitle}`,
        groupName ? `Nhóm nhiệm vụ / Trọng tâm: ${groupName}` : "",
        manualRemark ? `Ghi chú chỉ đạo: ${manualRemark}` : "",
      ]
        .filter(Boolean)
        .join("\n- ");

      // Khi tạo công việc từ Kế hoạch quý: Trình tự thực hiện đưa vào Tiêu đề công việc
      const taskMainTitle = (expectedOutcome && expectedOutcome.trim()) ? expectedOutcome.trim() : taskContent.trim();

      const newTask = new Task({
        title: taskMainTitle,
        description: `- ${taskDescription}`,
        startDate: taskStart,
        endDate: taskEnd,
        assignees: assigneeIds.length > 0 ? assigneeIds : [req.user._id],
        collaborators: collaboratorIds,
        files: (files || []).map((f) => ({
          fileId: f.fileId,
          fileName: f.fileName,
          fileMimeType: f.fileMimeType || f.mimeType,
        })),
        priority: "NORMAL",
        taskType: "REGULAR",
        baseScore: 10,
        outputResult: outputResult || expectedOutcome || "",
        focusAxis: groupName || "",
        quarterlyPlanItem: newItem._id,
        createdBy: req.user._id,
        history: [
          {
            action: "Khởi tạo từ Kế hoạch quý",
            user: req.user._id,
            details: `Tạo tự động từ Kế hoạch quý: "${planTitle}"`,
            timestamp: new Date(),
          },
        ],
      });

      await newTask.save();
      createdTaskId = newTask._id;
      newItem.createdTaskId = newTask._id;
      await newItem.save();

      // Thông báo Email, Chuông thông báo & Web Push cho Cấp trưởng và BGH được phân công
      const populatedTask = await Task.findById(newTask._id)
        .populate("assignees", "name email emailNotifications")
        .populate("collaborators", "name email emailNotifications");

      const uniqueRecipientsMap = new Map();
      if (populatedTask.assignees) {
        populatedTask.assignees.forEach((u) => uniqueRecipientsMap.set(u._id.toString(), u));
      }
      if (populatedTask.collaborators) {
        populatedTask.collaborators.forEach((u) => uniqueRecipientsMap.set(u._id.toString(), u));
      }

      const allAssignedUsers = Array.from(uniqueRecipientsMap.values());
      const creatorName = req.user.name || "Lãnh đạo Quản lý";

      // Gửi Email thông báo phân công công việc
      if (allAssignedUsers.length > 0) {
        sendTaskNotificationEmail(allAssignedUsers, populatedTask, "create").catch((e) =>
          console.error("Email quarterly plan task error:", e)
        );
        syncTaskToGoogleCalendar(populatedTask, allAssignedUsers);
      }

      // Gửi thông báo trong hệ thống (Chuông) & Web Push
      const notifTargetIds = allAssignedUsers
        .filter((u) => u._id.toString() !== req.user._id.toString())
        .map((u) => u._id);

      if (notifTargetIds.length > 0) {
        const notifDocs = notifTargetIds.map((recId) => {
          const isAssignee = Array.isArray(populatedTask.assignees) &&
            populatedTask.assignees.some((a) => (a._id || a).toString() === recId.toString());
          const roleTitle = isAssignee ? "người chủ trì thực hiện" : "người phối hợp";
          return {
            recipient: recId,
            sender: req.user._id,
            type: "TASK_ASSIGNED",
            title: "Công việc mới từ Kế hoạch quý",
            message: `${creatorName} đã phân công bạn làm ${roleTitle} cho nhiệm vụ: "${populatedTask.title}". Hạn hoàn thành: ${new Date(
              populatedTask.endDate
            ).toLocaleDateString("vi-VN")}.`,
            task: populatedTask._id,
            link: `/schedule?taskId=${populatedTask._id}`,
            isRead: false,
            metadata: {
              quarterlyPlanItemId: newItem._id,
              planId: planId,
            },
          };
        });

        await Notification.insertMany(notifDocs).catch((e) => console.error("Notif insert error:", e));

        sendPushToUsers(notifTargetIds, {
          title: "Công việc mới từ Kế hoạch quý",
          body: `${creatorName} đã giao bạn nhiệm vụ: "${populatedTask.title}" trong Kế hoạch quý.`,
          url: `/schedule?taskId=${populatedTask._id}`,
        }).catch((e) => console.error("Push notify error:", e));

        try {
          const zaloOAService = require("../services/zaloOA.service");
          zaloOAService.notifyQuarterlyPlan({
            title: populatedTask.title,
            deadlineStr: populatedTask.endDate ? new Date(populatedTask.endDate).toLocaleDateString("vi-VN") : "",
            statusText: "Phân công nhiệm vụ mới từ Kế hoạch quý",
            actorName: creatorName,
            recipientUsers: notifTargetIds,
          }).catch(() => {});
        } catch (_) {}
      }
    } catch (taskErr) {
      console.error("Lỗi tự động tạo Task từ Kế hoạch quý:", taskErr);
      // Không chặn phản hồi thành công của PlanItem nếu tạo task có vấn đề
    }

    const populatedItem = await QuarterlyPlanItem.findById(newItem._id)
      .populate("assignedDepartments", "_id departmentName departmentCode")
      .populate("coordinatingDepartments", "_id departmentName departmentCode")
      .populate({
        path: "bghInCharge",
        select: "_id name email position",
        populate: { path: "position", select: "positionName positionCode" },
      })
      .populate("createdTaskId", "_id title status startDate endDate assignees collaborators")
      .populate("creator", "name email")
      .populate("history.actor", "name email role");

    return res.status(201).json({
      success: true,
      message: "Đã thêm nhiệm vụ vào kế hoạch quý và tự động tạo công việc cho Cấp trưởng đơn vị!",
      data: populatedItem,
      createdTaskId: createdTaskId,
    });
  } catch (error) {
    console.error("Lỗi createPlanItem:", error);
    return res.status(500).json({ success: false, message: "Lỗi thêm nhiệm vụ kế hoạch", error: error.message });
  }
};

/**
 * Cập nhật một mục nhiệm vụ (Manager có thể cập nhật tất cả; Đơn vị thực hiện có thể cập nhật ngày hoàn thành thực tế và tiến độ)
 */
const updatePlanItem = async (req, res) => {
  try {
    const { itemId } = req.params;
    const item = await QuarterlyPlanItem.findById(itemId);
    if (!item) {
      return res.status(404).json({ success: false, message: "Không tìm thấy nhiệm vụ." });
    }

    const isManager = isManagerOrAdmin(req.user);
    const userDeptId = req.user.department?._id || req.user.department;
    const isAssignedDept = item.assignedDepartments.some((d) => d.toString() === userDeptId?.toString());

    if (!isManager && !isAssignedDept) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền chỉnh sửa nhiệm vụ này." });
    }

    const {
      groupName,
      order,
      taskContent,
      expectedOutcome,
      outputResult,
      assignedDepartments,
      coordinatingDepartments,
      bghInCharge,
      startDate,
      expectedDeadline,
      actualCompletedDate,
      progressPercent,
      status,
      pauseReason,
      manualRemark,
      files,
    } = req.body;

    const changes = [];
    const statusMap = {
      NOT_STARTED: "Chưa làm",
      IN_PROGRESS: "Đang thực hiện",
      COMPLETED: "Đã hoàn thành",
      OVERDUE: "Quá hạn",
      PAUSED: "Tạm dừng",
    };

    if (isManager) {
      if (taskContent !== undefined && taskContent !== item.taskContent) {
        changes.push(`Đổi nội dung: "${taskContent}"`);
        item.taskContent = taskContent;
      }
      if (groupName !== undefined && groupName !== item.groupName) {
        changes.push(`Đổi nhóm: "${groupName}"`);
        item.groupName = groupName;
      }
      if (order !== undefined && order !== item.order) {
        item.order = order;
      }
      if (expectedOutcome !== undefined && expectedOutcome !== item.expectedOutcome) {
        changes.push(`Đổi trình tự thực hiện: "${expectedOutcome}"`);
        item.expectedOutcome = expectedOutcome;
      }
      if (outputResult !== undefined && outputResult !== item.outputResult) {
        changes.push(`Đổi kết quả đầu ra: "${outputResult}"`);
        item.outputResult = outputResult;
      }
      if (assignedDepartments !== undefined) item.assignedDepartments = assignedDepartments;
      if (coordinatingDepartments !== undefined) item.coordinatingDepartments = coordinatingDepartments;
      if (bghInCharge !== undefined) item.bghInCharge = bghInCharge;
      if (startDate !== undefined) item.startDate = startDate;
      if (expectedDeadline !== undefined) item.expectedDeadline = expectedDeadline;
      if (manualRemark !== undefined && manualRemark !== item.manualRemark) {
        changes.push(`Cập nhật ghi chú`);
        item.manualRemark = manualRemark;
      }
    }

    if (status !== undefined && status !== item.status) {
      const oldStatusLabel = statusMap[item.status] || item.status;
      const newStatusLabel = statusMap[status] || status;
      changes.push(`Chuyển trạng thái từ [${oldStatusLabel}] sang [${newStatusLabel}]`);
      item.status = status;
      if (status !== "COMPLETED" && actualCompletedDate === undefined) {
        item.actualCompletedDate = null;
      }
    }

    if (pauseReason !== undefined && pauseReason !== item.pauseReason) {
      if (pauseReason) {
        changes.push(`Lý do tạm dừng: "${pauseReason}"`);
      }
      item.pauseReason = pauseReason;
    }

    if (actualCompletedDate !== undefined) {
      const oldDate = item.actualCompletedDate ? new Date(item.actualCompletedDate).toISOString().slice(0, 10) : "";
      const newDate = actualCompletedDate ? new Date(actualCompletedDate).toISOString().slice(0, 10) : "";
      if (oldDate !== newDate) {
        changes.push(newDate ? `Cập nhật ngày hoàn thành thực tế: ${newDate}` : `Hủy ngày hoàn thành thực tế`);
      }
      item.actualCompletedDate = actualCompletedDate;
      if (!actualCompletedDate && item.status === "COMPLETED") {
        item.status = "IN_PROGRESS";
      }
    }

    if (progressPercent !== undefined && progressPercent !== item.progressPercent) {
      changes.push(`Tiến độ: ${item.progressPercent}% -> ${progressPercent}%`);
      item.progressPercent = progressPercent;
    }

    if (files !== undefined) item.files = files;

    // Ghi nhận lịch sử nếu có thay đổi
    if (changes.length > 0) {
      if (!item.history) item.history = [];
      item.history.push({
        action: status !== undefined && status !== item.status ? "STATUS_CHANGE" : "UPDATE",
        actor: req.user._id,
        actorName: req.user.name || (isManager ? "Quản lý" : "Đơn vị thực hiện"),
        details: changes.join("; "),
        timestamp: new Date(),
      });
    }

    item.calculateAutoRemark();
    await item.save();

    // ==========================================
    // TỰ ĐỘNG ĐỒNG BỘ THAY ĐỔI SANG CÔNG VIỆC CÓ LIÊN QUAN (TASK)
    // ==========================================
    try {
      const linkedTask = item.createdTaskId
        ? await Task.findById(item.createdTaskId)
        : await Task.findOne({ quarterlyPlanItem: item._id });

      if (linkedTask) {
        let taskUpdated = false;

        // 1. Cập nhật Tiêu đề công việc = Trình tự thực hiện (expectedOutcome) hoặc Đầu việc (taskContent)
        const expectedTitle = (item.expectedOutcome && item.expectedOutcome.trim())
          ? item.expectedOutcome.trim()
          : item.taskContent.trim();
        if (linkedTask.title !== expectedTitle) {
          linkedTask.title = expectedTitle;
          taskUpdated = true;
        }

        // 2. Cập nhật outputResult và focusAxis
        const targetOutput = item.outputResult || item.expectedOutcome || "";
        if (linkedTask.outputResult !== targetOutput) {
          linkedTask.outputResult = targetOutput;
          taskUpdated = true;
        }
        // Không đồng bộ / ghi đè focusAxis nếu công việc đã hoàn thành (DONE)
        if (linkedTask.status !== "DONE" && linkedTask.focusAxis !== (item.groupName || "")) {
          linkedTask.focusAxis = item.groupName || "";
          taskUpdated = true;
        }

        // 3. Cập nhật ngày bắt đầu và hạn hoàn thành
        if (item.startDate) {
          const newStart = new Date(item.startDate);
          if (!linkedTask.startDate || linkedTask.startDate.getTime() !== newStart.getTime()) {
            linkedTask.startDate = newStart;
            taskUpdated = true;
          }
        }
        if (item.expectedDeadline) {
          const newEnd = new Date(item.expectedDeadline);
          newEnd.setHours(23, 59, 59, 999);
          if (!linkedTask.endDate || linkedTask.endDate.getTime() !== newEnd.getTime()) {
            linkedTask.endDate = newEnd;
            taskUpdated = true;
          }
        }

        // 4. Cập nhật Người thực hiện chính (assignees) từ Đơn vị chủ trì
        const primaryLeaders = await getDepartmentLeaders(item.assignedDepartments || []);
        const newAssigneeIds = primaryLeaders.map((u) => u._id);

        // 5. Cập nhật Người phối hợp (collaborators) từ Đơn vị phối hợp & BGH phụ trách
        const coordLeaders = await getDepartmentLeaders(item.coordinatingDepartments || []);
        const coordLeaderIds = coordLeaders.map((u) => u._id.toString());
        const bghIds = (item.bghInCharge || []).map((id) => (id._id ? id._id.toString() : id.toString()));

        const newCollaboratorIds = Array.from(new Set([...coordLeaderIds, ...bghIds]))
          .filter((id) => !newAssigneeIds.some((aId) => aId.toString() === id.toString()));

        if (newAssigneeIds.length > 0) {
          linkedTask.assignees = newAssigneeIds;
          taskUpdated = true;
        }
        linkedTask.collaborators = newCollaboratorIds;
        taskUpdated = true;

        // 6. Cập nhật trạng thái công việc (status) nếu có thay đổi
        if (item.status === "COMPLETED") {
          if (linkedTask.status !== "DONE") {
            linkedTask.status = "DONE";
            linkedTask.completedAt = item.actualCompletedDate ? new Date(item.actualCompletedDate) : new Date();
            taskUpdated = true;
          }
        } else if (item.status === "IN_PROGRESS" || item.status === "PAUSED") {
          if (linkedTask.status !== "IN_PROGRESS") {
            linkedTask.status = "IN_PROGRESS";
            linkedTask.completedAt = null;
            taskUpdated = true;
          }
        } else if (item.status === "NOT_STARTED") {
          if (linkedTask.status !== "TODO") {
            linkedTask.status = "TODO";
            linkedTask.completedAt = null;
            taskUpdated = true;
          }
        }

        // 7. Cập nhật tệp đính kèm nếu có
        if (item.files && item.files.length > 0) {
          linkedTask.files = item.files.map((f) => ({
            fileId: f.fileId,
            fileName: f.fileName,
            fileMimeType: f.fileMimeType || f.mimeType,
          }));
          taskUpdated = true;
        }

        // 8. Cập nhật lại description chi tiết
        const plan = await QuarterlyPlan.findById(item.planId);
        const planTitle = plan ? `${plan.title} (Quý ${plan.quarter}/${plan.academicYear})` : "Kế hoạch công tác quý";
        const taskDescription = [
          item.taskContent ? `Đầu việc: ${item.taskContent.trim()}` : "",
          item.expectedOutcome ? `Trình tự thực hiện: ${item.expectedOutcome.trim()}` : "",
          `Căn cứ Kế hoạch: ${planTitle}`,
          item.groupName ? `Nhóm nhiệm vụ / Trọng tâm: ${item.groupName}` : "",
          item.manualRemark ? `Ghi chú chỉ đạo: ${item.manualRemark}` : "",
        ]
          .filter(Boolean)
          .join("\n- ");
        linkedTask.description = `- ${taskDescription}`;
        taskUpdated = true;

        if (taskUpdated) {
          if (!linkedTask.history) linkedTask.history = [];
          linkedTask.history.push({
            action: "Đồng bộ từ Kế hoạch quý",
            user: req.user._id,
            details: `Tự động cập nhật thông tin theo thay đổi tại Kế hoạch quý: ${changes.join("; ") || "Cập nhật dữ liệu"}`,
            timestamp: new Date(),
          });
          await linkedTask.save();

          // Đảm bảo item lưu createdTaskId nếu trước đó chưa có
          if (!item.createdTaskId) {
            item.createdTaskId = linkedTask._id;
            await item.save();
          }

          try {
            const actorIdStr = req.user?._id ? String(req.user._id) : "";
            const targetIds = Array.from(new Set([
              ...((linkedTask.assignees || []).map((id) => id.toString())),
              ...((linkedTask.collaborators || []).map((id) => id.toString())),
            ])).filter((id) => id && id !== actorIdStr);
            if (targetIds.length > 0) {
              const zaloOAService = require("../services/zaloOA.service");
              zaloOAService.notifyQuarterlyPlan({
                title: linkedTask.title || item.taskContent,
                planName: planTitle,
                deadlineStr: linkedTask.endDate ? new Date(linkedTask.endDate).toLocaleDateString("vi-VN") : "",
                statusText: "Cập nhật nhiệm vụ từ Kế hoạch quý",
                actorName: req.user?.name || "Lãnh đạo",
                details: changes.join("; "),
                recipientUsers: targetIds,
              }).catch(() => {});
            }
          } catch (_) {}
        }
      }
    } catch (syncErr) {
      console.error("Lỗi đồng bộ sang Task khi cập nhật QuarterlyPlanItem:", syncErr);
    }

    const populatedItem = await QuarterlyPlanItem.findById(item._id)
      .populate("assignedDepartments", "_id departmentName departmentCode")
      .populate("coordinatingDepartments", "_id departmentName departmentCode")
      .populate({
        path: "bghInCharge",
        select: "_id name email position",
        populate: { path: "position", select: "positionName positionCode" },
      })
      .populate("creator", "name email")
      .populate("history.actor", "name email role");

    return res.status(200).json({
      success: true,
      message: "Đã cập nhật nhiệm vụ thành công!",
      data: populatedItem,
    });
  } catch (error) {
    console.error("Lỗi updatePlanItem:", error);
    return res.status(500).json({ success: false, message: "Lỗi cập nhật nhiệm vụ", error: error.message });
  }
};

/**
 * Xóa một mục nhiệm vụ (Chỉ Manager / Admin)
 */
const deletePlanItem = async (req, res) => {
  try {
    if (!isManagerOrAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Chỉ Quản lý mới có quyền xóa nhiệm vụ." });
    }

    const { itemId } = req.params;
    const item = await QuarterlyPlanItem.findById(itemId);
    if (item) {
      const taskDeleteConditions = [{ quarterlyPlanItem: item._id }];
      if (item.createdTaskId) {
        taskDeleteConditions.push({ _id: item.createdTaskId });
      }
      await Task.deleteMany({ $or: taskDeleteConditions }).catch((e) =>
        console.error("Error deleting linked task in deletePlanItem:", e)
      );
    }
    await QuarterlyPlanItem.findByIdAndDelete(itemId);

    return res.status(200).json({
      success: true,
      message: "Đã xóa nhiệm vụ và công việc liên quan thành công!",
    });
  } catch (error) {
    console.error("Lỗi deletePlanItem:", error);
    return res.status(500).json({ success: false, message: "Lỗi xóa nhiệm vụ", error: error.message });
  }
};

/**
 * Xóa nhiều mục nhiệm vụ cùng lúc (Chỉ Manager / Admin)
 */
const deleteMultiplePlanItems = async (req, res) => {
  try {
    if (!isManagerOrAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Chỉ Quản lý mới có quyền xóa nhiệm vụ." });
    }

    const { itemIds } = req.body;
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return res.status(400).json({ success: false, message: "Danh sách nhiệm vụ cần xóa không hợp lệ." });
    }

    // Tìm các task liên kết để xóa (cả theo createdTaskId và quarterlyPlanItem)
    const items = await QuarterlyPlanItem.find({ _id: { $in: itemIds } });
    const linkedTaskIds = items
      .map((item) => item.createdTaskId)
      .filter(Boolean);

    await Task.deleteMany({
      $or: [
        { _id: { $in: linkedTaskIds } },
        { quarterlyPlanItem: { $in: itemIds } },
      ],
    }).catch((e) =>
      console.error("Error deleting linked tasks in deleteMultiplePlanItems:", e)
    );

    const deleteResult = await QuarterlyPlanItem.deleteMany({ _id: { $in: itemIds } });

    return res.status(200).json({
      success: true,
      message: `Đã xóa thành công ${deleteResult.deletedCount} nhiệm vụ và các công việc liên quan!`,
      data: { deletedCount: deleteResult.deletedCount },
    });
  } catch (error) {
    console.error("Lỗi deleteMultiplePlanItems:", error);
    return res.status(500).json({ success: false, message: "Lỗi xóa nhiều nhiệm vụ", error: error.message });
  }
};

/**
 * Import danh sách nhiệm vụ từ Excel vào Kế hoạch quý (Chỉ Manager / Admin)
 */
const importPlanItems = async (req, res) => {
  try {
    if (!isManagerOrAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Chỉ Quản lý mới có quyền import nhiệm vụ." });
    }

    const { planId, items, autoCreateTasks = true } = req.body;
    if (!planId) {
      return res.status(400).json({ success: false, message: "Thiếu mã kế hoạch quý (planId)." });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "Danh sách nhiệm vụ trống." });
    }

    const plan = await QuarterlyPlan.findById(planId);
    if (!plan) {
      return res.status(404).json({ success: false, message: "Không tìm thấy kế hoạch quý." });
    }

    // Tra cứu danh sách phòng ban và BGH để map tên sang ObjectId
    const allDepts = await Department.find().select("_id departmentName");
    const bghPositions = await Position.find({
      $or: [{ positionCode: { $in: ["HT", "QHT", "PHT"] } }, { positionName: { $regex: /hiệu trưởng/i } }],
    }).select("_id");
    const allBgh = await User.find({ position: { $in: bghPositions.map((p) => p._id) } }).select("_id name");

    const createdItems = [];

    for (const raw of items) {
      if (!raw.taskContent || !raw.taskContent.trim()) continue;

      // Tìm assignedDepartments
      const assignedIds = [];
      if (raw.assignedDepartmentNames && Array.isArray(raw.assignedDepartmentNames)) {
        for (const name of raw.assignedDepartmentNames) {
          const match = allDepts.find(
            (d) => d.departmentName.trim().toLowerCase() === name.trim().toLowerCase()
          );
          if (match) assignedIds.push(match._id);
        }
      }

      // Tìm coordinatingDepartments
      const coordIds = [];
      if (raw.coordinatingDepartmentNames && Array.isArray(raw.coordinatingDepartmentNames)) {
        for (const name of raw.coordinatingDepartmentNames) {
          const match = allDepts.find(
            (d) => d.departmentName.trim().toLowerCase() === name.trim().toLowerCase()
          );
          if (match) coordIds.push(match._id);
        }
      }

      // Tìm BGH
      const bghIds = [];
      if (raw.bghNames && Array.isArray(raw.bghNames)) {
        for (const name of raw.bghNames) {
          const cleanName = name.replace(/^(ThS\.|TS\.|Thầy|Cô|Quyền Hiệu trưởng|Hiệu trưởng|Phó Hiệu trưởng|QHT|HT|PHT)[:\s]+/i, "").trim().toLowerCase();
          const match = allBgh.find(
            (u) => u.name.trim().toLowerCase().includes(cleanName) || cleanName.includes(u.name.trim().toLowerCase())
          );
          if (match) bghIds.push(match._id);
        }
      }

      const newItem = new QuarterlyPlanItem({
        planId,
        groupName: raw.groupName || "I. CÔNG TÁC CHÍNH TRỊ - TƯ TƯỞNG",
        order: raw.order || (createdItems.length + 1),
        taskContent: raw.taskContent.trim(),
        expectedOutcome: raw.expectedOutcome || "",
        outputResult: raw.outputResult || "",
        assignedDepartments: assignedIds,
        coordinatingDepartments: coordIds,
        bghInCharge: bghIds,
        startDate: raw.startDate ? new Date(raw.startDate) : null,
        expectedDeadline: raw.expectedDeadline ? new Date(raw.expectedDeadline) : (plan.endDate || new Date()),
        actualCompletedDate: raw.actualCompletedDate ? new Date(raw.actualCompletedDate) : null,
        manualRemark: raw.manualRemark || "",
        creator: req.user._id,
        status: raw.actualCompletedDate ? "COMPLETED" : "NOT_STARTED",
        history: [
          {
            action: "CREATE",
            actor: req.user._id,
            actorName: req.user.name || "Quản trị viên",
            details: `Import từ file Excel: "${raw.taskContent.trim()}"`,
            timestamp: new Date(),
          },
        ],
      });

      newItem.calculateAutoRemark();
      await newItem.save();

      // Nếu bật tự động tạo công việc
      if (autoCreateTasks) {
        try {
          const primaryLeaders = await getDepartmentLeaders(assignedIds);
          const assigneeIds = primaryLeaders.map((u) => u._id);
          const coordLeaders = await getDepartmentLeaders(coordIds);
          const coordLeaderIds = coordLeaders.map((u) => u._id.toString());
          const bghStrIds = bghIds.map((id) => id.toString());

          const collaboratorIds = Array.from(new Set([...coordLeaderIds, ...bghStrIds]))
            .filter((id) => !assigneeIds.some((aId) => aId.toString() === id.toString()));

          const taskStart = newItem.startDate || plan.startDate || new Date();
          const taskEnd = new Date(newItem.expectedDeadline);
          taskEnd.setHours(23, 59, 59, 999);

          const planTitle = `${plan.title} (Quý ${plan.quarter}/${plan.academicYear})`;
          const taskDescription = [
            newItem.taskContent ? `Đầu việc: ${newItem.taskContent}` : "",
            newItem.expectedOutcome ? `Trình tự thực hiện: ${newItem.expectedOutcome}` : "",
            `Căn cứ Kế hoạch: ${planTitle}`,
            newItem.groupName ? `Nhóm nhiệm vụ: ${newItem.groupName}` : "",
          ]
            .filter(Boolean)
            .join("\n- ");

          const taskMainTitle = (newItem.expectedOutcome && newItem.expectedOutcome.trim())
            ? newItem.expectedOutcome.trim()
            : newItem.taskContent.trim();

          const newTask = new Task({
            title: taskMainTitle,
            description: `- ${taskDescription}`,
            startDate: taskStart,
            endDate: taskEnd,
            assignees: assigneeIds.length > 0 ? assigneeIds : [req.user._id],
            collaborators: collaboratorIds,
            priority: "NORMAL",
            taskType: "REGULAR",
            baseScore: 10,
            outputResult: newItem.outputResult || newItem.expectedOutcome || "",
            focusAxis: newItem.groupName || "",
            quarterlyPlanItem: newItem._id,
            createdBy: req.user._id,
            history: [
              {
                action: "Khởi tạo từ Import Kế hoạch quý",
                user: req.user._id,
                details: `Import từ Kế hoạch quý: "${planTitle}"`,
                timestamp: new Date(),
              },
            ],
          });
          await newTask.save();
          newItem.createdTaskId = newTask._id;
          await newItem.save();
        } catch (tErr) {
          console.error("Lỗi tạo Task khi import:", tErr);
        }
      }

      createdItems.push(newItem);
    }

    return res.status(200).json({
      success: true,
      message: `Đã import thành công ${createdItems.length} nhiệm vụ vào kế hoạch!`,
      data: { count: createdItems.length },
    });
  } catch (error) {
    console.error("Lỗi importPlanItems:", error);
    return res.status(500).json({ success: false, message: "Lỗi import danh sách nhiệm vụ", error: error.message });
  }
};

/**
 * Kích hoạt thủ công việc quét và gửi email + chuông thông báo (Dành cho Manager/Admin)
 */
const triggerPlanReminders = async (req, res) => {
  try {
    if (!isManagerOrAdmin(req.user)) {
      return res.status(403).json({ success: false, message: "Bạn không có quyền thực hiện tính năng này." });
    }

    const { executeQuarterlyPlanReminders } = require("../service/quarterlyPlanCron.service");
    const result = await executeQuarterlyPlanReminders();

    return res.status(200).json({
      success: true,
      message: "Đã kích hoạt quét và gửi thông báo Kế hoạch quý thành công!",
      data: result,
    });
  } catch (error) {
    console.error("Lỗi triggerPlanReminders:", error);
    return res.status(500).json({ success: false, message: "Lỗi khi quét thông báo", error: error.message });
  }
};

module.exports = {
  getPlanMetadata,
  getQuarterlyPlans,
  createQuarterlyPlan,
  updateQuarterlyPlan,
  deleteQuarterlyPlan,
  getQuarterlyPlanDetail,
  createPlanItem,
  updatePlanItem,
  deletePlanItem,
  deleteMultiplePlanItems,
  importPlanItems,
  triggerPlanReminders,
};

