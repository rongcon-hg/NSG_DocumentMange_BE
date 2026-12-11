const RecurringWorkSchedule = require("../models/recurringWorkSchedule.model");
const Department = require("../models/department.model");
const Position = require("../models/position.model");
const {
  calculateNextRunDate,
  generateSingleScheduleFromRecurring,
  executeRecurringWorkSchedulesGeneration,
} = require("../service/recurringWorkSchedule.service");

/**
 * Kiểm tra quyền truy cập và phạm vi xem mẫu lịch định kỳ
 * - Admin, Manager: Toàn quyền xem và quản lý tất cả mẫu lịch
 * - Hiệu trưởng / Q.Hiệu trưởng, Cấp trưởng, Cấp phó: Chỉ xem và thao tác mẫu lịch do chính mình tạo
 */
const getRecurringAccessInfo = async (user) => {
  if (!user) return { canAccess: false, canViewAll: false };

  const role = user.role;
  const isAdmin = role === "admin";
  const isManager = role === "manager";
  if (isAdmin || isManager) {
    return { canAccess: true, canViewAll: true };
  }

  let isBGH = role === "bgh";
  let isHieuTruong = false;
  let pCode = "";
  let pName = "";

  if (user.position) {
    const pos = await Position.findById(user.position)
      .select("positionName positionCode abbreviation code")
      .lean();
    pCode = (pos?.positionCode || pos?.abbreviation || pos?.code || "").toUpperCase();
    pName = (pos?.positionName || "").toLowerCase();
    if (
      ["HT", "QHT"].includes(pCode) ||
      (pName.includes("hiệu trưởng") && !pName.includes("phó") && !pName.includes("nguyên")) ||
      pName.includes("quyền hiệu trưởng")
    ) {
      isHieuTruong = true;
      isBGH = true;
    } else if (
      pCode === "PHT" ||
      pName.includes("phó hiệu trưởng") ||
      (pName.includes("phó") && pName.includes("hiệu trưởng"))
    ) {
      isBGH = true;
    }
  }

  if (!isBGH && user.department) {
    const dept = await Department.findById(user.department)
      .select("departmentCode departmentName")
      .lean();
    if (
      dept &&
      (dept.departmentCode === "BGH" ||
        (dept.departmentName && dept.departmentName.toLowerCase().includes("ban giám hiệu")))
    ) {
      isBGH = true;
    }
  }

  const isCapTruong = !isBGH && (role === "captruong" || role === "staff" || pName.includes("trưởng"));
  const isCapPho = !isBGH && !isCapTruong && (role === "cappho" || pName.includes("phó"));

  return {
    canAccess: isHieuTruong || isCapTruong || isCapPho,
    canViewAll: false,
  };
};

const parseVnDateStart = (d) => {
  if (!d) return null;
  const str = typeof d === "string" ? d.substring(0, 10) : new Date(d).toISOString().substring(0, 10);
  return new Date(`${str}T00:00:00+07:00`);
};

const parseVnDateEnd = (d) => {
  if (!d) return null;
  const str = typeof d === "string" ? d.substring(0, 10) : new Date(d).toISOString().substring(0, 10);
  return new Date(`${str}T23:59:59.999+07:00`);
};

/**
 * [GET] /api/work-schedules/recurring
 * Lấy danh sách các mẫu lịch định kỳ
 */
exports.getRecurringWorkSchedules = async (req, res) => {
  try {
    const access = await getRecurringAccessInfo(req.user);
    if (!access.canAccess) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền quản lý mẫu lịch công tác định kỳ.",
      });
    }

    const { keyword = "", frequency } = req.query;
    const filter = {};

    if (!access.canViewAll) {
      filter.createdBy = req.user._id;
    }

    if (frequency) {
      filter.frequency = frequency;
    }

    if (keyword && keyword.trim()) {
      const reg = new RegExp(keyword.trim(), "i");
      filter.$or = [{ title: reg }, { content: reg }, { location: reg }, { host: reg }];
    }

    const templates = await RecurringWorkSchedule.find(filter)
      .populate("createdBy", "name email")
      .populate("department", "departmentName departmentCode")
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      data: templates,
      total: templates.length,
    });
  } catch (error) {
    console.error("Lỗi khi lấy danh sách mẫu lịch định kỳ:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi hệ thống khi tải danh sách mẫu lịch định kỳ.",
      error: error.message,
    });
  }
};

/**
 * [POST] /api/work-schedules/recurring
 * Tạo mới một mẫu lịch công tác định kỳ
 */
exports.createRecurringWorkSchedule = async (req, res) => {
  try {
    const access = await getRecurringAccessInfo(req.user);
    if (!access.canAccess) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền tạo mẫu lịch công tác định kỳ.",
      });
    }

    const {
      title,
      content,
      participants,
      location,
      notes,
      host,
      department,
      startTime,
      endTime,
      durationDays,
      frequency,
      repeatDaysOfWeek,
      repeatDayOfMonth,
      repeatQuarterMonth,
      repeatQuarters,
      repeatMonthOfYear,
      recurringStartDate,
      recurringEndDate,
      startDate, // Ngày bắt đầu tính chu kỳ
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: "Tiêu đề mẫu lịch không được để trống." });
    }

    if (!content || !content.trim()) {
      return res.status(400).json({ success: false, message: "Nội dung công tác không được để trống." });
    }

    const newTemplate = new RecurringWorkSchedule({
      title: title.trim(),
      content: content.trim(),
      participants: participants?.trim() || "",
      location: location?.trim() || "",
      notes: notes?.trim() || "",
      host: host?.trim() || "Ban Giám Hiệu",
      department: department || req.user.department,
      createdBy: req.user._id,
      startTime: startTime || "08:00",
      endTime: endTime || "10:30",
      durationDays: Number(durationDays) || 1,
      frequency: frequency || "WEEKLY",
      repeatDaysOfWeek: Array.isArray(repeatDaysOfWeek) ? repeatDaysOfWeek : [1],
      repeatDayOfMonth: Number(repeatDayOfMonth) || 1,
      repeatQuarterMonth: Number(repeatQuarterMonth) || 1,
      repeatQuarters: Array.isArray(repeatQuarters) ? repeatQuarters : [1, 2, 3, 4],
      repeatMonthOfYear: Number(repeatMonthOfYear) || 1,
      recurringStartDate: parseVnDateStart(recurringStartDate || startDate),
      recurringEndDate: parseVnDateEnd(recurringEndDate),
      isActive: true,
    });

    const baseD = recurringStartDate
      ? parseVnDateStart(recurringStartDate)
      : startDate
      ? parseVnDateStart(startDate)
      : new Date();
    newTemplate.nextRunDate = calculateNextRunDate(newTemplate, baseD, true);

    await newTemplate.save();

    // Tự động quét sinh lịch cho tuần/thời gian kế tiếp ngay khi tạo mẫu mới (nếu sự kiện sắp diễn ra trong 10 ngày tới)
    executeRecurringWorkSchedulesGeneration().catch((err) =>
      console.warn("Lỗi auto generate schedule sau khi tạo mẫu:", err.message)
    );

    const populated = await RecurringWorkSchedule.findById(newTemplate._id)
      .populate("createdBy", "name email")
      .populate("department", "departmentName departmentCode");

    return res.status(201).json({
      success: true,
      message: "Tạo mẫu lịch công tác định kỳ thành công.",
      data: populated,
    });
  } catch (error) {
    console.error("Lỗi tạo mẫu lịch định kỳ:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi hệ thống khi tạo mẫu lịch định kỳ.",
      error: error.message,
    });
  }
};

/**
 * [PUT] /api/work-schedules/recurring/:id
 * Cập nhật mẫu lịch định kỳ
 */
exports.updateRecurringWorkSchedule = async (req, res) => {
  try {
    const access = await getRecurringAccessInfo(req.user);
    if (!access.canAccess) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền cập nhật mẫu lịch định kỳ.",
      });
    }

    const { id } = req.params;
    const template = await RecurringWorkSchedule.findById(id);
    if (!template) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu lịch định kỳ." });
    }
    if (!access.canViewAll && String(template.createdBy) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Bạn chỉ có quyền chỉnh sửa mẫu lịch do chính mình tạo.",
      });
    }

    const {
      title,
      content,
      participants,
      location,
      notes,
      host,
      department,
      startTime,
      endTime,
      durationDays,
      frequency,
      repeatDaysOfWeek,
      repeatDayOfMonth,
      repeatQuarterMonth,
      repeatQuarters,
      repeatMonthOfYear,
      recurringStartDate,
      recurringEndDate,
      isActive,
    } = req.body;

    if (title !== undefined) template.title = title.trim();
    if (content !== undefined) template.content = content.trim();
    if (participants !== undefined) template.participants = participants.trim();
    if (location !== undefined) template.location = location.trim();
    if (notes !== undefined) template.notes = notes.trim();
    if (host !== undefined) template.host = host.trim();
    if (department !== undefined) template.department = department;
    if (startTime !== undefined) template.startTime = startTime;
    if (endTime !== undefined) template.endTime = endTime;
    if (durationDays !== undefined) template.durationDays = Number(durationDays) || 1;
    if (frequency !== undefined) template.frequency = frequency;
    if (repeatDaysOfWeek !== undefined) template.repeatDaysOfWeek = repeatDaysOfWeek;
    if (repeatDayOfMonth !== undefined) template.repeatDayOfMonth = Number(repeatDayOfMonth);
    if (repeatQuarterMonth !== undefined) template.repeatQuarterMonth = Number(repeatQuarterMonth);
    if (repeatQuarters !== undefined) template.repeatQuarters = repeatQuarters;
    if (repeatMonthOfYear !== undefined) template.repeatMonthOfYear = Number(repeatMonthOfYear);
    if (recurringStartDate !== undefined) {
      template.recurringStartDate = parseVnDateStart(recurringStartDate);
    }
    if (recurringEndDate !== undefined) {
      template.recurringEndDate = parseVnDateEnd(recurringEndDate);
    }
    if (isActive !== undefined) template.isActive = Boolean(isActive);

    // Tính lại nextRunDate nếu chu kỳ thay đổi
    template.nextRunDate = calculateNextRunDate(template, new Date());

    await template.save();

    const populated = await RecurringWorkSchedule.findById(template._id)
      .populate("createdBy", "name email")
      .populate("department", "departmentName departmentCode");

    return res.status(200).json({
      success: true,
      message: "Cập nhật mẫu lịch định kỳ thành công.",
      data: populated,
    });
  } catch (error) {
    console.error("Lỗi cập nhật mẫu lịch định kỳ:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi hệ thống khi cập nhật mẫu lịch định kỳ.",
      error: error.message,
    });
  }
};

/**
 * [DELETE] /api/work-schedules/recurring/:id
 * Xóa mẫu lịch định kỳ
 */
exports.deleteRecurringWorkSchedule = async (req, res) => {
  try {
    const access = await getRecurringAccessInfo(req.user);
    if (!access.canAccess) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền xóa mẫu lịch định kỳ.",
      });
    }

    const { id } = req.params;
    const template = await RecurringWorkSchedule.findById(id);
    if (!template) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu lịch định kỳ." });
    }
    if (!access.canViewAll && String(template.createdBy) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Bạn chỉ có quyền xóa mẫu lịch do chính mình tạo.",
      });
    }

    await RecurringWorkSchedule.findByIdAndDelete(id);

    return res.status(200).json({
      success: true,
      message: "Đã xóa mẫu lịch định kỳ thành công.",
    });
  } catch (error) {
    console.error("Lỗi xóa mẫu lịch định kỳ:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi hệ thống khi xóa mẫu lịch định kỳ.",
      error: error.message,
    });
  }
};

/**
 * [PATCH] /api/work-schedules/recurring/:id/toggle
 * Bật / tắt kích hoạt mẫu lịch
 */
exports.toggleRecurringWorkSchedule = async (req, res) => {
  try {
    const access = await getRecurringAccessInfo(req.user);
    if (!access.canAccess) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền thay đổi trạng thái mẫu lịch.",
      });
    }

    const { id } = req.params;
    const template = await RecurringWorkSchedule.findById(id);
    if (!template) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu lịch." });
    }
    if (!access.canViewAll && String(template.createdBy) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Bạn chỉ có quyền bật/tắt mẫu lịch do chính mình tạo.",
      });
    }

    template.isActive = !template.isActive;
    if (template.isActive) {
      template.nextRunDate = calculateNextRunDate(template, new Date());
    }
    await template.save();

    return res.status(200).json({
      success: true,
      message: template.isActive ? "Đã kích hoạt mẫu lịch." : "Đã tạm dừng mẫu lịch.",
      data: template,
    });
  } catch (error) {
    console.error("Lỗi toggle mẫu lịch định kỳ:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi hệ thống.",
      error: error.message,
    });
  }
};

const runningTemplateIds = new Set();

/**
 * [POST] /api/work-schedules/recurring/:id/run-now
 * Kích hoạt sinh lịch công tác ngay lập tức từ mẫu
 */
exports.runRecurringWorkScheduleNow = async (req, res) => {
  const { id } = req.params;
  if (runningTemplateIds.has(String(id))) {
    return res.status(409).json({
      success: false,
      message: "Mẫu lịch đang được xử lý, vui lòng không bấm liên tiếp.",
    });
  }
  runningTemplateIds.add(String(id));
  try {
    const access = await getRecurringAccessInfo(req.user);
    if (!access.canAccess) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền thực thi sinh lịch từ mẫu.",
      });
    }

    const { targetDate } = req.body; // Ngày muốn sinh lịch (mặc định hôm nay hoặc ngày tiếp theo)

    const template = await RecurringWorkSchedule.findById(id);
    if (!template) {
      return res.status(404).json({ success: false, message: "Không tìm thấy mẫu lịch." });
    }
    if (!access.canViewAll && String(template.createdBy) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Bạn chỉ có quyền chạy ngay mẫu lịch do chính mình tạo.",
      });
    }

    let runDate = targetDate ? new Date(targetDate) : template.nextRunDate;
    if (!runDate) {
      const candidate = calculateNextRunDate(template, new Date(), true);
      if (!candidate && template.recurringEndDate) {
        return res.status(400).json({
          success: false,
          message: `Mẫu lịch này đã hoàn tất hoặc đã quá hạn kết thúc lặp (${new Date(template.recurringEndDate).toLocaleDateString("vi-VN")}).`,
        });
      }
      runDate = candidate || new Date();
    }
    const generatedSchedule = await generateSingleScheduleFromRecurring(
      template,
      runDate,
      req.user._id
    );

    if (!generatedSchedule) {
      const dateStr = new Date(runDate).toLocaleDateString("vi-VN");
      if (template.recurringStartDate && new Date(runDate) < new Date(template.recurringStartDate)) {
        return res.status(400).json({
          success: false,
          message: `Không thể sinh lịch: Ngày ${dateStr} nằm trước thời gian bắt đầu lặp (${new Date(template.recurringStartDate).toLocaleDateString("vi-VN")}).`,
        });
      }
      if (template.recurringEndDate && new Date(runDate) > new Date(template.recurringEndDate)) {
        return res.status(400).json({
          success: false,
          message: `Không thể sinh lịch: Mẫu lịch này đã kết thúc chu kỳ lặp vào ngày ${new Date(template.recurringEndDate).toLocaleDateString("vi-VN")}.`,
        });
      }
      return res.status(200).json({
        success: true,
        message: `Lịch công tác cho ngày ${dateStr} đã tồn tại trong hệ thống. Lần chạy kế tiếp đã được cập nhật.`,
        data: null,
      });
    }

    return res.status(200).json({
      success: true,
      message: `Đã ban hành lịch công tác thành công từ mẫu "${template.title}" cho ngày ${new Date(runDate).toLocaleDateString("vi-VN")}.`,
      data: generatedSchedule,
    });
  } catch (error) {
    console.error("Lỗi chạy ngay mẫu lịch định kỳ:", error);
    return res.status(500).json({
      success: false,
      message: "Lỗi khi sinh lịch công tác từ mẫu.",
      error: error.message,
    });
  } finally {
    runningTemplateIds.delete(String(id));
  }
};
