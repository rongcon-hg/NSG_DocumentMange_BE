const Task = require("../models/task.model");
const User = require("../models/user.model");
const Notification = require("../models/notification.model");
const Department = require("../models/department.model");
const Position = require("../models/position.model");
const QuarterlyPlanItem = require("../models/quarterlyPlanItem.model");
const FocusAxis = require("../models/focusAxis.model");
const { DEFAULT_FOCUS_AXES } = require("./focusAxis.controller");
const { google } = require("googleapis");
const { Readable } = require("stream");
const mongoose = require("mongoose");
const dotenv = require("dotenv");
dotenv.config();

const DriveConfig = require('../models/driveConfig.model');

// Lấy Folder ID từ DB, nếu không có lấy từ .env
async function getDriveFolderId() {
    const config = await DriveConfig.findOne();
    if (config && config.folderId) return config.folderId;
    return process.env.DRIVE_FOLDER_ID;
}

// Google Drive Authentication using Service Account
async function authorize() {
    const config = await DriveConfig.findOne();
    if (!config || !config.clientEmail || !config.privateKey) {
      throw new Error(`Chưa cấu hình Service Account cho Google Drive. Vui lòng vào Cấu hình Google Drive để thiết lập.`);
    }

    const auth = new google.auth.JWT({
        email: config.clientEmail,
        key: config.privateKey.replace(/\\n/g, '\n'),
        scopes: ['https://www.googleapis.com/auth/drive'],
    });
    
    return auth;
}

const { formatFileName, sanitizeFileName } = require("../utils/formatFileName");


function formatDateStr(d) {
  if (!d) return "";
  const date = new Date(d);
  if (isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(date);
  } catch (e) {
    const dd = String(date.getDate()).padStart(2, '0');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const yyyy = date.getFullYear();
    const hh = String(date.getHours()).padStart(2, '0');
    const min = String(date.getMinutes()).padStart(2, '0');
    return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
  }
}

async function getOrCreateMonthFolder(drive) {
  const date = new Date();
  const folderName = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  const parentId = await getDriveFolderId();
  if (!parentId) throw new Error("Thư mục lưu trữ (Folder ID) chưa được cấu hình.");

  const query = `name='${folderName}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const response = await drive.files.list({
    q: query,
    fields: 'files(id, name)',
    spaces: 'drive',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true
  });

  if (response.data.files && response.data.files.length > 0) {
    return response.data.files[0].id;
  }

  const folderMetadata = {
    name: folderName,
    mimeType: 'application/vnd.google-apps.folder',
    parents: [parentId],
  };

  const createResponse = await drive.files.create({
    requestBody: folderMetadata,
    fields: 'id',
    supportsAllDrives: true
  });

  return createResponse.data.id;
}

// Lấy danh sách ID người thực hiện của 1 công việc con (tương thích cả field cũ `assignee` và mới `assignees`)
function getSubtaskAssigneeIds(subtask) {
    const idSet = new Set();
    if (!subtask) return [];
    if (Array.isArray(subtask.assignees)) {
        subtask.assignees.forEach(a => {
            if (a) idSet.add((a._id || a).toString());
        });
    }
    if (subtask.assignee) {
        idSet.add((subtask.assignee._id || subtask.assignee).toString());
    }
    return Array.from(idSet);
}

// Helper chuẩn hóa populate đầy đủ thông tin Task & Subtasks (cho chi tiết 1 Task)
function populateTaskFields(query) {
    return query
        .populate("assignees", "name email emailNotifications")
        .populate("collaborators", "name email emailNotifications")
        .populate("createdBy", "name email emailNotifications")
        .populate("history.user", "name email")
        .populate("evaluation.evaluatedBy", "name email")
        .populate("relatedDocument", "docCode docNum shortDescription title files docVariant sentBy")
        .populate("subtasks.assignee", "name email")
        .populate("subtasks.assignees", "name email avatar")
        .populate("subtasks.assigneeStatuses.user", "name email avatar")
        .populate("subtasks.createdBy", "name email")
        .populate("subtasks.history.user", "name email")
        .populate("assigneeStatuses.user", "name email avatar");
}

// Helper nhẹ hơn cho danh sách Task (/tasks): giảm số phép populate và dùng .lean()
function populateTaskListFields(query) {
    return query
        .populate("assignees", "name email")
        .populate("collaborators", "name email")
        .populate("createdBy", "name email")
        .populate("relatedDocument", "docCode docNum shortDescription title docVariant sentBy")
        .populate("subtasks.assignee", "name email")
        .populate("subtasks.assignees", "name email")
        .lean();
}

// Chuẩn hóa 1 subtask khi khởi tạo hoặc đồng bộ dữ liệu nhiều người thực hiện
function normalizeSubtaskItem(s, creatorId = null, existingSub = null) {
    const subAssigneeIds = getSubtaskAssigneeIds(s);
    const now = new Date();
    const existingStatuses = Array.isArray(s.assigneeStatuses)
        ? s.assigneeStatuses
        : (Array.isArray(existingSub?.assigneeStatuses) ? existingSub.assigneeStatuses : []);

    let normalizedStatuses = subAssigneeIds.map(uid => {
        const found = existingStatuses.find(item => (item.user?._id || item.user || '').toString() === uid);
        const stVal = found?.status || (s.status === 'DONE' ? 'DONE' : 'TODO');
        return {
            user: uid,
            status: stVal,
            resultReport: found?.resultReport !== undefined ? String(found.resultReport) : '',
            completedAt: stVal === 'DONE' ? (found?.completedAt || now) : null,
            updatedAt: found?.updatedAt || now
        };
    });

    let effectiveStatus = s.status || existingSub?.status || 'TODO';
    if (subAssigneeIds.length > 1) {
        const allDone = normalizedStatuses.length > 0 && normalizedStatuses.every(st => st.status === 'DONE');
        const allTodo = normalizedStatuses.length > 0 && normalizedStatuses.every(st => st.status === 'TODO');
        effectiveStatus = allDone ? 'DONE' : (allTodo ? 'TODO' : 'IN_PROGRESS');
    } else if (subAssigneeIds.length === 1) {
        if (s.status !== undefined) {
            normalizedStatuses[0].status = s.status;
            normalizedStatuses[0].completedAt = s.status === 'DONE' ? (normalizedStatuses[0].completedAt || now) : null;
        } else {
            effectiveStatus = normalizedStatuses[0].status;
        }
    }

    const rawHistory = Array.isArray(existingSub?.history)
        ? existingSub.history
        : (Array.isArray(s.history) ? s.history : []);
    const baseHistory = rawHistory.map(h => ({
        ...(h._id ? { _id: h._id } : {}),
        action: h.action || '',
        user: (h.user?._id || h.user || creatorId || null),
        details: h.details || '',
        timestamp: h.timestamp ? new Date(h.timestamp) : now
    }));
    const rawCreatedBy = existingSub?.createdBy || s.createdBy?._id || s.createdBy || creatorId;

    return {
        ...(s._id ? { _id: s._id } : (existingSub?._id ? { _id: existingSub._id } : {})),
        title: s.title ? s.title.trim() : (existingSub?.title || ""),
        assignee: subAssigneeIds[0] || null,
        assignees: subAssigneeIds,
        assigneeStatuses: normalizedStatuses,
        startDate: s.startDate ? new Date(s.startDate) : (existingSub?.startDate || null),
        endDate: s.endDate ? new Date(s.endDate) : (existingSub?.endDate || null),
        status: effectiveStatus,
        completedAt: effectiveStatus === 'DONE' ? (s.completedAt || existingSub?.completedAt || now) : null,
        createdBy: rawCreatedBy,
        createdAt: existingSub?.createdAt || s.createdAt || now,
        history: baseHistory,
        ...(existingSub?.evaluation ? { evaluation: existingSub.evaluation } : (s.evaluation ? { evaluation: s.evaluation } : {}))
    };
}

// Tự động đồng bộ người thực hiện công việc con vào danh sách người phối hợp (collaborators)
function syncCollaboratorsWithSubtasks(assignees = [], collaborators = [], subtasks = []) {
    const assigneeIds = new Set((assignees || []).map(a => (a._id || a).toString()));
    const collabIds = new Set((collaborators || []).map(c => (c._id || c).toString()));
    const newCollaborators = [...(collaborators || [])];

    if (Array.isArray(subtasks)) {
        subtasks.forEach(s => {
            const subIds = getSubtaskAssigneeIds(s);
            subIds.forEach(subAssigneeId => {
                if (!assigneeIds.has(subAssigneeId) && !collabIds.has(subAssigneeId)) {
                    newCollaborators.push(subAssigneeId);
                    collabIds.add(subAssigneeId);
                }
            });
        });
    }
    return newCollaborators;
}

// Kiểm tra trục kết quả trọng tâm có thuộc 1 trong 6 trục chuẩn không
async function isFocusAxisValid(val) {
    if (!val || typeof val !== 'string' || !val.trim()) return false;
    const clean = val.trim().toLowerCase();
    
    // Kiểm tra nhanh trong DEFAULT_FOCUS_AXES
    const inDefault = DEFAULT_FOCUS_AXES.some(item => {
        const itemCode = (item.code || '').trim().toLowerCase();
        const itemName = (item.name || '').trim().toLowerCase();
        const itemShort = (item.shortName || '').trim().toLowerCase();
        return clean === itemCode || clean === itemName || clean === itemShort;
    });
    if (inDefault) return true;

    // Kiểm tra trong DB (FocusAxis model)
    try {
        const dbAxes = await FocusAxis.find({ isActive: true });
        if (dbAxes && dbAxes.length > 0) {
            return dbAxes.some(item => {
                const itemCode = (item.code || '').trim().toLowerCase();
                const itemName = (item.name || '').trim().toLowerCase();
                const itemShort = (item.shortName || '').trim().toLowerCase();
                return clean === itemCode || clean === itemName || clean === itemShort;
            });
        }
    } catch (e) {
        console.error("Lỗi kiểm tra FocusAxis trong DB:", e);
    }

    return false;
}

// Lấy chuỗi ngày YYYY-MM-DD theo múi giờ Việt Nam (Asia/Ho_Chi_Minh)
function getVnDateStr(d) {
    if (!d) return "";
    const date = new Date(d);
    if (isNaN(date.getTime())) return "";
    try {
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Ho_Chi_Minh',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(date);
    } catch (e) {
        const vn = new Date(date.getTime() + 7 * 60 * 60 * 1000);
        return vn.toISOString().slice(0, 10);
    }
}

// Lấy mốc cuối ngày (23:59:59.999) theo giờ Việt Nam
function getVnEndOfDayMs(d) {
    const str = getVnDateStr(d);
    if (!str) return NaN;
    return new Date(`${str}T23:59:59.999+07:00`).getTime();
}

// Hàm tính số ngày làm việc bị trễ (bỏ qua Thứ Bảy và Chủ Nhật theo Phụ lục 4)
function getWorkingDaysLate(completedDate, deadlineDate) {
    if (!completedDate || !deadlineDate) return 0;
    const compDayStr = getVnDateStr(completedDate);
    const deadDayStr = getVnDateStr(deadlineDate);
    if (!compDayStr || !deadDayStr) return 0;

    // Nếu hoàn thành cùng ngày hoặc trước ngày hạn chót (theo lịch Việt Nam) -> Không trễ
    if (compDayStr <= deadDayStr) return 0;

    const cur = new Date(`${deadDayStr}T00:00:00.000Z`);
    cur.setUTCDate(cur.getUTCDate() + 1);
    const compEnd = new Date(`${compDayStr}T00:00:00.000Z`);

    let workingDays = 0;
    while (cur <= compEnd) {
        const day = cur.getUTCDay();
        if (day !== 0 && day !== 6) {
            workingDays++;
        }
        cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return Math.max(1, workingDays);
}

// Hàm tính Tiến độ % theo Phụ lục 4
function calculateProgressRate(isDone, workingDaysLate, isOverdue) {
    if (isDone) {
        if (workingDaysLate <= 0) return 100; // Hoàn thành đúng/trước hạn: 100%
        if (workingDaysLate <= 3) return 80;  // Chậm 1 - 3 ngày làm việc: 80%
        if (workingDaysLate <= 5) return 60;  // Chậm 4 - 5 ngày làm việc: 60%
        return 0;                             // Chậm trên 5 ngày làm việc: 0%
    } else {
        if (isOverdue) {
            if (workingDaysLate <= 0) return 100;
            if (workingDaysLate <= 3) return 80;  // Chậm 1 - 3 ngày làm việc: 80%
            if (workingDaysLate <= 5) return 60;  // Chậm 4 - 5 ngày làm việc: 60%
            return 0;                             // Chậm trên 5 ngày làm việc: 0%
        }
        return null; // Chưa làm hoặc đang làm mà chưa đến hết hạn xử lý: để trống
    }
}

const createTask = async (req, res) => {
    try {
        const { title, description, notes, startDate, endDate, relatedDocument, priority } = req.body;
        const createdBy = req.user ? req.user._id : req.body.createdBy;

        const parseJSON = (data) => {
          try {
            return typeof data === "string" ? JSON.parse(data) : data;
          } catch (error) {
            return [];
          }
        };

        const parsedAssignees = parseJSON(req.body.assignees);
        const assignees = (Array.isArray(parsedAssignees) && parsedAssignees.length > 0)
            ? parsedAssignees
            : (createdBy ? [createdBy] : []);
        let collaborators = parseJSON(req.body.collaborators);

        let uploadedFiles = [];
        if (req.body.uploadedFiles) {
            const parsedUploadedFiles = parseJSON(req.body.uploadedFiles);
            if (Array.isArray(parsedUploadedFiles)) {
                uploadedFiles = [...parsedUploadedFiles];
            }
        }

        if (req.files && req.files.length > 0) {
            const auth = await authorize();
            const drive = google.drive({ version: "v3", auth });
            const monthFolderId = await getOrCreateMonthFolder(drive);

            for (const file of req.files) {
                const fileMetadata = {
                    name: sanitizeFileName(file.originalname),
                    parents: [monthFolderId],
                };

                const media = {
                    mimeType: file.mimetype,
                    body: Readable.from(file.buffer),
                };

                const response = await drive.files.create({
                    requestBody: fileMetadata,
                    media: media,
                    fields: "id, name, mimeType, size",
                    supportsAllDrives: true
                });

                uploadedFiles.push({
                    fileId: response.data.id,
                    fileName: response.data.name,
                    fileMimeType: response.data.mimeType,
                });
            }
        }

        let subtasks = [];
        if (req.body.subtasks) {
            const parsedSubtasks = parseJSON(req.body.subtasks);
            if (Array.isArray(parsedSubtasks)) {
                subtasks = parsedSubtasks
                    .map(s => {
                        const normalized = normalizeSubtaskItem(s, createdBy);
                        if (normalized.title && (!normalized.history || normalized.history.length === 0)) {
                            normalized.history = [{
                                action: 'Tạo việc con',
                                user: createdBy,
                                details: `Khởi tạo công việc con "${normalized.title}"`,
                                timestamp: new Date()
                            }];
                        }
                        return normalized;
                    })
                    .filter(s => s.title);
            }
        }

        // Đồng bộ người thực hiện công việc con vào danh sách người phối hợp nếu chưa có
        collaborators = syncCollaboratorsWithSubtasks(assignees, collaborators, subtasks);

        // Các trường theo Phụ lục 3 & Phụ lục 4:
        // Hoạt động áp dụng CV 3818 (Thống nhất 1 loại công việc Thường xuyên, Điểm chuẩn 10đ)
        const taskType = 'REGULAR';
        const baseScore = 10;
        const outputResult = req.body.outputResult ? String(req.body.outputResult).trim() : '';
        const focusAxis = req.body.focusAxis ? String(req.body.focusAxis).trim() : '';
        const difficultyRate = req.body.difficultyRate !== undefined ? Number(req.body.difficultyRate) : 1.0;

        const initialAssigneeStatuses = (assignees || []).map(a => ({
            user: a._id || a,
            status: "TODO",
            updatedAt: new Date()
        }));

        const newTask = new Task({
            title,
            description,
            notes,
            startDate,
            endDate,
            assignees,
            assigneeStatuses: initialAssigneeStatuses,
            collaborators,
            subtasks,
            files: uploadedFiles,
            relatedDocument,
            priority: priority || 'NORMAL',
            taskType,
            baseScore,
            outputResult,
            focusAxis,
            difficultyRate,
            createdBy,
            history: [{
                action: 'Tạo mới',
                user: createdBy,
                details: subtasks.length > 0 ? `Khởi tạo công việc kèm ${subtasks.length} công việc con` : 'Khởi tạo công việc',
                timestamp: new Date()
            }]
        });

        await newTask.save();
        
        try {
            const populatedTask = await Task.findById(newTask._id)
                .populate("assignees", "name email mobile zaloId zaloNotifications emailNotifications")
                .populate("collaborators", "name email mobile zaloId zaloNotifications emailNotifications");
                
            const uniqueUsersMap = new Map();
            if (populatedTask.assignees) populatedTask.assignees.forEach(u => uniqueUsersMap.set(u._id.toString(), u));
            if (populatedTask.collaborators) populatedTask.collaborators.forEach(u => uniqueUsersMap.set(u._id.toString(), u));
            
            // Lấy thêm thông tin người tạo nếu chưa có
            if (!uniqueUsersMap.has(createdBy.toString())) {
                const creatorUser = await User.findById(createdBy);
                if (creatorUser) {
                    uniqueUsersMap.set(creatorUser._id.toString(), creatorUser);
                }
            }
            
            const uniqueUsers = Array.from(uniqueUsersMap.values());
            
            const { sendTaskNotificationEmail } = require('../service/NodeMailer.service/email');
            const { syncTaskToGoogleCalendar } = require('../service/Notification.service');
            if (uniqueUsers.length > 0) {
                sendTaskNotificationEmail(uniqueUsers, populatedTask, 'create');
                syncTaskToGoogleCalendar(populatedTask, uniqueUsers);

                // Gửi thông báo Zalo khi giao việc mới (Cá nhân & Nhóm Zalo)
                try {
                    const zaloOAService = require('../services/zaloOA.service');
                    const targetAssignees = uniqueUsers.filter(u => u._id.toString() !== createdBy.toString());
                    zaloOAService.notifyTaskAssigned(populatedTask, targetAssignees).catch(zErr => console.error("Zalo Task Notify Error:", zErr));
                } catch (zErr) {
                    console.error("Zalo Task invocation error:", zErr);
                }
            }

            // Gửi thông báo trong hệ thống (chuông & popup) + Web Push Notification cho người được phân công
            const creatorUser = uniqueUsersMap.get(createdBy.toString()) || await User.findById(createdBy).select("name");
            const creatorName = creatorUser?.name || "Lãnh đạo / Người giao việc";

            const assignedRecipientIds = uniqueUsers
                .filter(u => u._id.toString() !== createdBy.toString())
                .map(u => u._id);

            if (assignedRecipientIds.length > 0) {
                const notifs = assignedRecipientIds.map(recId => {
                    const isAssignee = Array.isArray(populatedTask.assignees) && populatedTask.assignees.some(a => (a._id || a).toString() === recId.toString());
                    const roleTitle = isAssignee ? "người thực hiện chính" : "người phối hợp";
                    return {
                        recipient: recId,
                        sender: createdBy,
                        type: "TASK_ASSIGNED",
                        title: "Bạn có công việc mới được phân công",
                        message: `${creatorName} đã phân công bạn làm ${roleTitle} công việc: "${populatedTask.title}". Hạn hoàn thành: ${new Date(populatedTask.endDate).toLocaleDateString("vi-VN")}.`,
                        task: populatedTask._id,
                        link: `/schedule?taskId=${populatedTask._id}`,
                        isRead: false,
                        isPopupShown: false,
                        metadata: {
                            taskId: populatedTask._id,
                            taskTitle: populatedTask.title,
                            creatorName,
                            roleTitle,
                        }
                    };
                });

                await Notification.insertMany(notifs);

                // Gửi Web Push Notification tức thời
                try {
                    const { sendPushToUsers } = require('../service/webPush.service');
                    sendPushToUsers(assignedRecipientIds, {
                        title: "Công việc mới được phân công",
                        body: `${creatorName} đã phân công bạn: ${populatedTask.title}`,
                        url: `/schedule?taskId=${populatedTask._id}`,
                    }).catch(pushErr => console.error("Error sending push for newTask:", pushErr));
                } catch (pushEx) {
                    console.error("Push notification invocation error:", pushEx);
                }
            }
        } catch (emailErr) {
            console.error("Lỗi gửi email/thông báo tạo task:", emailErr);
        }

        const fullPopulatedTask = await populateTaskFields(Task.findById(newTask._id));

        res.status(201).json({ success: true, message: "Task created successfully", data: fullPopulatedTask || newTask });
    } catch (error) {
        console.error("Error creating task:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};

const getTasks = async (req, res) => {
    try {
        const currentUser = req.user;
        const currentRole = currentUser?.role;

        // Xác định vai trò quản lý của user hiện tại
        let isBGH = currentRole === 'admin' || currentRole === 'manager' || currentRole === 'bgh';
        if (currentUser && currentUser.department) {
            const userDept = await Department.findById(currentUser.department).select("departmentCode departmentName").lean();
            if (userDept) {
                const userDeptCode = userDept.departmentCode;
                if (userDeptCode === 'BGH' || (userDept.departmentName && userDept.departmentName.toLowerCase().includes('ban giám hiệu'))) {
                    isBGH = true;
                }
            }
        }
        if (!isBGH && currentUser?.position) {
            const userPos = await Position.findById(currentUser.position).select("positionName abbreviation code").lean();
            if (userPos) {
                const pName = (userPos.positionName || '').toLowerCase();
                const pCode = (userPos.abbreviation || userPos.code || '').toUpperCase();
                const isFormer = pName.includes('nguyên') || pName.includes('cựu') || ['NHT', 'NPHT'].includes(pCode);
                if (!isFormer && (['HT', 'QHT', 'PHT'].includes(pCode) || pName.includes('quyền hiệu trưởng') || pName.includes('phó hiệu trưởng') || (pName.includes('hiệu trưởng') && !pName.includes('trợ lý') && !pName.includes('thư ký')))) {
                    isBGH = true;
                }
            }
        }
        const isCapTruong = !isBGH && (currentRole === 'staff' || currentRole === 'captruong');
        const isCapPho = !isBGH && !isCapTruong && currentRole === 'cappho';

        const { scope, month, year, quarter, departmentId } = req.query;
        const requestedUserId = req.query.userId;
        const currentUserId = currentUser?._id ? currentUser._id.toString() : requestedUserId;

        // Xử lý bộ lọc thời gian nếu có (month, year, quarter)
        let dateFilter = null;
        if (year || month || quarter) {
            const targetYear = year ? parseInt(year) : new Date().getFullYear();
            if (quarter) {
                const q = parseInt(quarter);
                const startMonth = Math.max(0, Math.min(3, q - 1)) * 3;
                const endMonth = startMonth + 2;
                const startDate = new Date(targetYear, startMonth, 1);
                const endDate = new Date(targetYear, endMonth + 1, 0, 23, 59, 59, 999);
                dateFilter = {
                    $or: [
                        { endDate: { $gte: startDate, $lte: endDate } },
                        { completedAt: { $gte: startDate, $lte: endDate } }
                    ]
                };
            } else if (month) {
                const targetMonth = parseInt(month) - 1;
                const startDate = new Date(targetYear, targetMonth, 1);
                const endDate = new Date(targetYear, targetMonth + 1, 0, 23, 59, 59, 999);
                dateFilter = {
                    $or: [
                        { endDate: { $gte: startDate, $lte: endDate } },
                        { completedAt: { $gte: startDate, $lte: endDate } }
                    ]
                };
            } else if (year) {
                const startDate = new Date(targetYear, 0, 1);
                const endDate = new Date(targetYear, 11, 31, 23, 59, 59, 999);
                dateFilter = {
                    $or: [
                        { endDate: { $gte: startDate, $lte: endDate } },
                        { completedAt: { $gte: startDate, $lte: endDate } }
                    ]
                };
            }
        }

        let filter = {};

        // 1. Nếu xem việc cá nhân (scope === 'personal') -> Lọc những công việc liên quan trực tiếp đến user (tạo, thực hiện, phối hợp, subtask)
        if (scope === 'personal') {
            const effectiveUserId = currentUser?._id ? currentUser._id.toString() : requestedUserId;
            if (effectiveUserId) {
                filter = {
                    $or: [
                        { createdBy: effectiveUserId },
                        { assignees: effectiveUserId },
                        { collaborators: effectiveUserId },
                        { "subtasks.assignee": effectiveUserId },
                        { "subtasks.assignees": effectiveUserId }
                    ]
                };
            }
        }
        // 2. Nếu xem toàn trường (scope === 'all' và có quyền BGH / manager / admin)
        else if (scope === 'all' && isBGH) {
            // Xem toàn bộ công việc không bị giới hạn
            filter = {};
        } 
        // 3. Nếu xem toàn đơn vị (scope === 'department' hoặc Cấp trưởng / Cấp phó xem 'all' / 'department')
        else if ((scope === 'department' && (isBGH || isCapTruong || isCapPho)) || (scope === 'all' && (isCapTruong || isCapPho))) {
            const targetDeptId = (isBGH && departmentId) ? departmentId : currentUser?.department;
            if (targetDeptId) {
                const deptUsers = await User.find({ department: targetDeptId, role: { $nin: [null, ""] } }).select("_id").lean();
                const deptUserIds = deptUsers.map(u => u._id);
                filter = {
                    $or: [
                        { createdBy: { $in: deptUserIds } },
                        { assignees: { $in: deptUserIds } },
                        { collaborators: { $in: deptUserIds } },
                        { "subtasks.assignee": { $in: deptUserIds } },
                        { "subtasks.assignees": { $in: deptUserIds } }
                    ]
                };
            }
        } 
        // 4. Mặc định: lọc theo requestedUserId hoặc currentUserId
        else {
            const effectiveUserId = (isBGH || isCapTruong || isCapPho) && requestedUserId && requestedUserId !== 'ALL'
                ? requestedUserId
                : currentUserId;

            if (effectiveUserId) {
                filter = {
                    $or: [
                        { createdBy: effectiveUserId },
                        { assignees: effectiveUserId },
                        { collaborators: effectiveUserId },
                        { "subtasks.assignee": effectiveUserId },
                        { "subtasks.assignees": effectiveUserId }
                    ]
                };
            }
        }

        // Kết hợp dateFilter nếu có
        if (dateFilter) {
            if (Object.keys(filter).length > 0) {
                filter = {
                    $and: [
                        filter,
                        dateFilter
                    ]
                };
            } else {
                filter = dateFilter;
            }
        }

        if (req.query.statsOnly === "1") {
            const baseFilter = Object.keys(filter).length > 0 ? [filter] : [];
            const withStatus = (s) =>
                baseFilter.length > 0 ? { $and: [...baseFilter, { status: s }] } : { status: s };
            const [todo, inProgress, done] = await Promise.all([
                Task.countDocuments(withStatus("TODO")),
                Task.countDocuments(withStatus("IN_PROGRESS")),
                Task.countDocuments(withStatus("DONE")),
            ]);
            return res.status(200).json({
                success: true,
                stats: {
                    total: todo + inProgress + done,
                    todo,
                    inProgress,
                    done,
                },
            });
        }

        // Lọc theo trạng thái (nếu FE truyền status hoặc excludeDone=1 để bỏ qua các công việc đã hoàn thành cũ)
        const extraStatusConditions = [];
        if (req.query.status && ["TODO", "IN_PROGRESS", "DONE"].includes(String(req.query.status))) {
            extraStatusConditions.push({ status: String(req.query.status) });
        } else if (req.query.excludeDone === "1") {
            extraStatusConditions.push({ status: { $ne: "DONE" } });
        }

        if (extraStatusConditions.length > 0) {
            if (Object.keys(filter).length > 0) {
                filter = { $and: [filter, ...extraStatusConditions] };
            } else {
                filter = extraStatusConditions[0];
            }
        }

        const tasks = await populateTaskListFields(Task.find(filter))
            .sort({ updatedAt: -1, completedAt: -1, startDate: -1 });

        res.status(200).json({ success: true, data: tasks });
    } catch (error) {
        console.error("Error fetching tasks:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};

const updateTask = async (req, res) => {
    try {
        const { taskId } = req.params;
        const updates = req.body;

        const existingTask = await Task.findById(taskId);
        if (!existingTask) {
            return res.status(404).json({ success: false, message: "Task not found" });
        }

        const parseJSON = (data) => {
          try {
            return typeof data === "string" ? JSON.parse(data) : data;
          } catch (error) {
            return data;
          }
        };

        if (updates.assignees) updates.assignees = parseJSON(updates.assignees);
        if (updates.collaborators) updates.collaborators = parseJSON(updates.collaborators);
        if (updates.subtasks) updates.subtasks = parseJSON(updates.subtasks);

        let updatedFiles = existingTask.files || [];
        if (req.body.existingFiles) {
            const parsedExistingFiles = parseJSON(req.body.existingFiles);
            updatedFiles = parsedExistingFiles;
        }

        if (req.body.uploadedFiles) {
            const parsedUploadedFiles = parseJSON(req.body.uploadedFiles);
            if (Array.isArray(parsedUploadedFiles)) {
                updatedFiles = [...updatedFiles, ...parsedUploadedFiles];
            }
        }

        if (req.files && req.files.length > 0) {
            const auth = await authorize();
            const drive = google.drive({ version: "v3", auth });
            const monthFolderId = await getOrCreateMonthFolder(drive);

            for (const file of req.files) {
                const fileMetadata = {
                    name: sanitizeFileName(file.originalname),
                    parents: [monthFolderId],
                };

                const media = {
                    mimeType: file.mimetype,
                    body: Readable.from(file.buffer),
                };

                const response = await drive.files.create({
                    requestBody: fileMetadata,
                    media: media,
                    fields: "id, name, mimeType, size",
                    supportsAllDrives: true
                });

                updatedFiles.push({
                    fileId: response.data.id,
                    fileName: response.data.name,
                    fileMimeType: response.data.mimeType,
                });
            }
        }
        
        updates.files = updatedFiles;
        const sanitizeMissingReason = (val) => {
            if (val === null || val === undefined) return '';
            if (typeof val === 'string') {
                const s = val.trim();
                return (s === '[object Object]' || s === 'null' || s === 'undefined') ? '' : s;
            }
            if (typeof val === 'object') {
                if (typeof val.target?.value === 'string') return sanitizeMissingReason(val.target.value);
                if (typeof val.value === 'string') return sanitizeMissingReason(val.value);
                return '';
            }
            const str = String(val).trim();
            return (str === '[object Object]' || str === 'null' || str === 'undefined') ? '' : str;
        };

        if (req.body.missingAttachmentReason !== undefined) {
            updates.missingAttachmentReason = sanitizeMissingReason(req.body.missingAttachmentReason);
        }

        const updaterId = (req.user?._id || req.user?.id || req.body?.updatedBy || existingTask.createdBy?._id || existingTask.createdBy || '').toString();
        const updater = req.user ? req.user._id : (req.body.updatedBy || existingTask.createdBy);
        const currentUserRole = req.user ? req.user.role : '';

        // 1. Kiểm tra quyền thay đổi thời gian: Chỉ người tạo, người chủ trì (assignees) hoặc admin/manager
        const creatorId = (existingTask.createdBy?._id || existingTask.createdBy || '').toString();
        const isCreator = Boolean(creatorId && updaterId && creatorId === updaterId);
        const isAssignee = Array.isArray(existingTask.assignees) && existingTask.assignees.some(a => (a._id || a).toString() === updaterId);
        const isAdminOrManager = ['admin', 'manager', 'cappho'].includes(currentUserRole);

        // Kiểm tra validation người thực hiện
        if (updates.assignees !== undefined && Array.isArray(updates.assignees) && updates.assignees.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Công việc phải có ít nhất một người thực hiện."
            });
        }

        // Kiểm tra quyền thay đổi người thực hiện: Chỉ người tạo công việc, người thực hiện hoặc quản lý
        if (updates.assignees && Array.isArray(updates.assignees)) {
            const oldIds = (existingTask.assignees || []).map(a => (a._id || a).toString()).sort();
            const newIds = updates.assignees.map(a => (a._id || a).toString()).sort();
            if (JSON.stringify(oldIds) !== JSON.stringify(newIds)) {
                if (!isCreator && !isAssignee && !isAdminOrManager) {
                    return res.status(403).json({
                        success: false,
                        message: "Chỉ người tạo công việc và người thực hiện mới có quyền thay đổi người thực hiện."
                    });
                }
            }
        }

        const oldStart = existingTask.startDate ? new Date(existingTask.startDate).getTime() : 0;
        const newStart = updates.startDate ? new Date(updates.startDate).getTime() : oldStart;
        const oldStartStr = formatDateStr(existingTask.startDate);
        const newStartStr = formatDateStr(updates.startDate || existingTask.startDate);
        const isStartModified = Boolean(updates.startDate && oldStartStr && newStartStr && oldStartStr !== newStartStr);

        const oldEnd = existingTask.endDate ? new Date(existingTask.endDate).getTime() : 0;
        const newEnd = updates.endDate ? new Date(updates.endDate).getTime() : oldEnd;
        const oldEndStr = formatDateStr(existingTask.endDate);
        const newEndStr = formatDateStr(updates.endDate || existingTask.endDate);
        const isEndModified = Boolean(updates.endDate && oldEndStr && newEndStr && oldEndStr !== newEndStr);

        const isTimeModified = isStartModified || isEndModified;

        if (isTimeModified && !isCreator && !isAssignee && !isAdminOrManager) {
            return res.status(403).json({
                success: false,
                message: "Chỉ người tạo công việc và người chủ trì mới được phép thay đổi thời gian thực hiện."
            });
        }

        // 2. Thu thập danh sách thay đổi chi tiết
        const changes = [];

        // Xử lý quyền hạn cập nhật tiến độ công việc từng người (assigneeStatuses):
        // - Tài khoản Manager/Admin hoặc Người tạo công việc: Cho phép hoàn thành/chỉnh sửa tất cả thành viên
        // - Bản thân thành viên: Được thay đổi trạng thái của chính mình
        // - Cấp trưởng: Được phép thay đổi trạng thái của cấp phó, GV-CV thuộc đơn vị mình hoặc bất kỳ ai trong công việc do mình tạo/chủ trì
        let isUpdaterBGH = currentUserRole === 'bgh';
        if (!isUpdaterBGH && req.user && req.user.department) {
            const updaterDept = await Department.findById(req.user.department).select("departmentCode departmentName").lean();
            if (updaterDept && (updaterDept.departmentCode === 'BGH' || (updaterDept.departmentName && updaterDept.departmentName.toLowerCase().includes('ban giám hiệu')))) {
                isUpdaterBGH = true;
            }
        }
        if (!isUpdaterBGH && req.user && req.user.position) {
            const updaterPos = await Position.findById(req.user.position).select("positionName abbreviation code").lean();
            if (updaterPos) {
                const pName = (updaterPos.positionName || '').toLowerCase();
                const pCode = (updaterPos.abbreviation || updaterPos.code || '').toUpperCase();
                const isFormer = pName.includes('nguyên') || pName.includes('cựu') || ['NHT', 'NPHT'].includes(pCode);
                if (!isFormer && (['HT', 'QHT', 'PHT'].includes(pCode) || pName.includes('quyền hiệu trưởng') || pName.includes('phó hiệu trưởng') || (pName.includes('hiệu trưởng') && !pName.includes('trợ lý') && !pName.includes('thư ký')))) {
                    isUpdaterBGH = true;
                }
            }
        }

        const isManagerRole = ['admin', 'manager'].includes(currentUserRole) || isUpdaterBGH;
        const canOverrideAllMembers = isCreator || isManagerRole;

        // Xác định xem updater có phải Cấp trưởng hay không
        let isUpdaterCapTruong = false;
        if (!isManagerRole && (currentUserRole === 'captruong' || currentUserRole === 'staff')) {
            isUpdaterCapTruong = true;
            if (req.user && req.user.position) {
                const pos = await Position.findById(req.user.position).select("positionName abbreviation code").lean();
                if (pos) {
                    const pName = (pos.positionName || '').toLowerCase();
                    const pCode = (pos.abbreviation || pos.code || '').toUpperCase();
                    if (['TP', 'TK', 'GD', 'BT'].includes(pCode) || /^(trưởng\s+(phòng|khoa|ban|trung tâm)|giám đốc|bí thư\s+đoàn)/i.test(pName) || (pName.includes('trưởng') && !pName.includes('phó'))) {
                        isUpdaterCapTruong = true;
                    } else if (pName.includes('phó') || currentUserRole === 'cappho') {
                        isUpdaterCapTruong = false;
                    }
                }
            }
        }

        // Xử lý trạng thái công việc nhiều người thực hiện (assigneeStatuses)
        const effectiveAssigneeList = (updates.assignees !== undefined ? updates.assignees : (existingTask.assignees || [])).map(a => (a._id || a).toString());
        let currentAssigneeStatuses = Array.isArray(existingTask.assigneeStatuses) ? [...existingTask.assigneeStatuses.map(s => ({
            user: (s.user?._id || s.user).toString(),
            status: s.status || "TODO",
            resultReport: s.resultReport || "",
            completedAt: s.completedAt,
            updatedAt: s.updatedAt
        }))] : [];

        // Đảm bảo tất cả người thực hiện hiện tại đều có trong danh sách assigneeStatuses
        effectiveAssigneeList.forEach(userIdStr => {
            if (!currentAssigneeStatuses.some(s => s.user === userIdStr)) {
                currentAssigneeStatuses.push({
                    user: userIdStr,
                    status: existingTask.status === "DONE" ? "DONE" : "TODO",
                    updatedAt: new Date()
                });
            }
        });
        // Lọc bỏ những người không còn trong danh sách assignees
        currentAssigneeStatuses = currentAssigneeStatuses.filter(s => effectiveAssigneeList.includes(s.user));

        // Hàm kiểm tra quyền thay đổi trạng thái của một người thực hiện cụ thể (targetUserId)
        const canUpdateTargetAssignee = async (targetUserIdStr) => {
            const cleanTarget = String(targetUserIdStr);
            if (cleanTarget === updaterId) return true;
            if (canOverrideAllMembers) return true;
            if (isUpdaterCapTruong) {
                // Nếu là cấp trưởng và là người tạo hoặc người chủ trì công việc này
                if (isCreator || isAssignee) return true;
                if (req.user?.department) {
                    const targetUserObj = await User.findById(cleanTarget).select("role department position").lean();
                    if (targetUserObj && targetUserObj.department) {
                        const sameDept = targetUserObj.department.toString() === req.user.department.toString();
                        const isSubordinateRole = ['cappho', 'chuyenvien', 'gv-cv', 'gv-vc', 'user', 'staff'].includes(targetUserObj.role || '');
                        if (sameDept && isSubordinateRole) {
                            return true;
                        }
                    }
                }
            }
            return false;
        };

        // Kiểm tra xem có cập nhật trạng thái cá nhân (myStatus) hoặc cập nhật assigneeStatuses không
        const reqMyStatus = req.body.myStatus;
        const reqAssigneeStatuses = req.body.assigneeStatuses ? parseJSON(req.body.assigneeStatuses) : null;
        let myStatusUpdated = false;

        if (reqMyStatus && isAssignee) {
            const myEntry = currentAssigneeStatuses.find(s => s.user === updater.toString());
            const reqMyResultReport = req.body.myResultReport !== undefined ? String(req.body.myResultReport).trim() : undefined;
            if (myEntry && (myEntry.status !== reqMyStatus || (reqMyResultReport !== undefined && reqMyResultReport !== (myEntry.resultReport || '')))) {
                const statusChangedSelf = myEntry.status !== reqMyStatus;
                myEntry.status = reqMyStatus;
                myEntry.updatedAt = new Date();
                if (reqMyResultReport !== undefined) myEntry.resultReport = reqMyResultReport;
                if (reqMyStatus === 'DONE') myEntry.completedAt = myEntry.completedAt || new Date();
                else myEntry.completedAt = null;
                myStatusUpdated = true;
                const statusLabels = { 'TODO': 'Chưa làm', 'IN_PROGRESS': 'Đang làm', 'DONE': 'Hoàn thành' };
                const reportSuffix = reqMyResultReport ? ` (Báo cáo kết quả: "${reqMyResultReport}")` : '';
                if (statusChangedSelf) {
                    changes.push(`Cá nhân cập nhật tiến độ phần việc sang "${statusLabels[reqMyStatus] || reqMyStatus}"${reportSuffix}`);
                } else {
                    changes.push(`Cá nhân cập nhật báo cáo kết quả phần việc: "${reqMyResultReport}"`);
                }
            }
        } else if (Array.isArray(reqAssigneeStatuses)) {
            const statusLabels = { 'TODO': 'Chưa làm', 'IN_PROGRESS': 'Đang làm', 'DONE': 'Hoàn thành' };
            for (const r of reqAssigneeStatuses) {
                const rUserId = (r.user?._id || r.user || '').toString();
                const target = currentAssigneeStatuses.find(s => s.user === rUserId);
                const newReport = r.resultReport !== undefined ? String(r.resultReport).trim() : undefined;
                const statusDiff = target && target.status !== r.status;
                const reportDiff = target && newReport !== undefined && newReport !== (target.resultReport || '');
                if (target && (statusDiff || reportDiff)) {
                    const hasPerm = await canUpdateTargetAssignee(rUserId);
                    if (hasPerm) {
                        if (statusDiff) {
                            target.status = r.status;
                            if (r.status === 'DONE') target.completedAt = new Date();
                            else target.completedAt = null;
                        }
                        if (newReport !== undefined) {
                            target.resultReport = newReport;
                        }
                        target.updatedAt = new Date();
                        myStatusUpdated = true;

                        // Tìm tên người thực hiện để ghi log lịch sử rõ ràng
                        const targetUserObj = await User.findById(rUserId).select("name").lean();
                        const targetName = targetUserObj?.name || 'Thành viên';
                        if (statusDiff) {
                            changes.push(`Cập nhật tiến độ của ${targetName} sang "${statusLabels[r.status] || r.status}"${newReport ? ` (Báo cáo: "${newReport}")` : ''}`);
                        } else {
                            changes.push(`Cập nhật báo cáo kết quả của ${targetName}: "${newReport}"`);
                        }
                    }
                }
            }
        }

        // Quyết định trạng thái tổng thể (overall status)
        let statusChanged = false;

        if (updates.status && updates.status === 'DONE') {
            // Trường hợp người dùng yêu cầu chuyển trạng thái tổng thể sang DONE:
            if (effectiveAssigneeList.length > 1) {
                if (canOverrideAllMembers && !Array.isArray(reqAssigneeStatuses)) {
                    // Người tạo hoặc Manager/Admin chủ động hoàn thành cho tất cả các thành viên (khi không gửi kèm mảng cá nhân riêng lẻ)
                    currentAssigneeStatuses.forEach(s => {
                        s.status = 'DONE';
                        if (!s.completedAt) s.completedAt = new Date();
                        s.updatedAt = new Date();
                    });
                } else if (!canOverrideAllMembers) {
                    // Thành viên thường hoặc người thực hiện: cập nhật hoàn thành phần việc của bản thân
                    for (const s of currentAssigneeStatuses) {
                        if (await canUpdateTargetAssignee(s.user)) {
                            s.status = 'DONE';
                            if (!s.completedAt) s.completedAt = new Date();
                            s.updatedAt = new Date();
                        }
                    }
                }
            } else if (effectiveAssigneeList.length === 1) {
                currentAssigneeStatuses.forEach(s => {
                    s.status = 'DONE';
                    if (!s.completedAt) s.completedAt = new Date();
                    s.updatedAt = new Date();
                });
            }
        } else if (updates.status && updates.status === 'TODO' && effectiveAssigneeList.length > 1) {
            // Nếu người tạo/manager đổi trạng thái tổng thể sang TODO mà không gửi kèm assigneeStatuses
            if (canOverrideAllMembers && !Array.isArray(reqAssigneeStatuses)) {
                currentAssigneeStatuses.forEach(s => {
                    s.status = 'TODO';
                    s.completedAt = null;
                    s.updatedAt = new Date();
                });
            }
        }

        // QUY TẮC BẮT BUỘC: Công việc nhiều người thực hiện CHỈ ĐƯỢC HOÀN THÀNH TỔNG THỂ khi TẤT CẢ người thực hiện đều ở trạng thái Hoàn thành (DONE)
        if (effectiveAssigneeList.length > 1) {
            const allAssigneesDone = currentAssigneeStatuses.length > 0 &&
                effectiveAssigneeList.every(uId => {
                    const s = currentAssigneeStatuses.find(item => item.user === uId);
                    return s && s.status === 'DONE';
                });
            const allAssigneesTodo = currentAssigneeStatuses.length > 0 &&
                effectiveAssigneeList.every(uId => {
                    const s = currentAssigneeStatuses.find(item => item.user === uId);
                    return !s || s.status === 'TODO';
                });

            if (allAssigneesDone) {
                // Chỉ khi tất cả người thực hiện đã Hoàn thành thì công việc tổng thể mới được ghi nhận DONE
                if (updates.status !== undefined || existingTask.status !== 'DONE') {
                    updates.status = 'DONE';
                }
            } else {
                // Vẫn còn người thực hiện chưa xong -> Tuyệt đối không được để tổng thể là DONE
                if (updates.status === 'DONE') {
                    updates.status = 'IN_PROGRESS';
                    changes.push(`Đang chờ các thành viên khác hoàn thành phần việc`);
                } else if (updates.status === undefined) {
                    if (existingTask.status === 'DONE') {
                        updates.status = 'IN_PROGRESS';
                    }
                } else if (allAssigneesTodo && updates.status !== 'IN_PROGRESS') {
                    updates.status = 'TODO';
                } else if (updates.status !== 'TODO') {
                    updates.status = 'IN_PROGRESS';
                }
            }
        }

        updates.assigneeStatuses = currentAssigneeStatuses;

        // Chuẩn hóa & ghi nhận lịch sử chi tiết thay đổi công việc con (trước khi kiểm tra trạng thái DONE của việc lớn)
        if (updates.subtasks && Array.isArray(updates.subtasks)) {
            const oldSubs = Array.isArray(existingTask.subtasks) ? existingTask.subtasks : [];
            const isStrictAdminManager = ['admin', 'manager'].includes(currentUserRole);
            if (existingTask.status === 'DONE' && updates.subtasks.length > oldSubs.length) {
                return res.status(400).json({
                    success: false,
                    message: "Công việc đã hoàn thành, không thể thêm công việc con mới."
                });
            }

            // Kiểm tra quyền xóa công việc con & sửa người thực hiện công việc con
            const incomingSubIds = new Set(
                updates.subtasks.filter(s => s && s._id).map(s => String(s._id))
            );
            const hasDeletedSubtask = oldSubs.some(os => os._id && !incomingSubIds.has(String(os._id)));
            if (hasDeletedSubtask && !isCreator && !isStrictAdminManager) {
                return res.status(403).json({
                    success: false,
                    message: "Chỉ người tạo công việc hoặc Manager mới có quyền xóa công việc con."
                });
            }

            for (const rawSub of updates.subtasks) {
                if (!rawSub || !rawSub.title || !String(rawSub.title).trim()) continue;
                const existingSub = rawSub._id ? existingTask.subtasks.id(rawSub._id) : null;
                if (!existingSub) {
                    if (!isCreator && !isStrictAdminManager && !isAssignee) {
                        return res.status(403).json({
                            success: false,
                            message: "Bạn không có quyền thêm công việc con mới."
                        });
                    }
                } else {
                    const oldSubIds = getSubtaskAssigneeIds(existingSub);
                    const nextSubIds = getSubtaskAssigneeIds(rawSub);
                    const removedMembers = oldSubIds.filter(id => !nextSubIds.includes(id));
                    const addedMembers = nextSubIds.filter(id => !oldSubIds.includes(id));
                    if (removedMembers.length > 0 && !isCreator && !isStrictAdminManager) {
                        return res.status(403).json({
                            success: false,
                            message: "Chỉ người tạo công việc hoặc Manager mới có quyền xóa người thực hiện khỏi công việc con."
                        });
                    }
                    if (addedMembers.length > 0 && !isCreator && !isStrictAdminManager && !isAssignee) {
                        return res.status(403).json({
                            success: false,
                            message: "Bạn không có quyền thêm hoặc thay đổi người thực hiện công việc con."
                        });
                    }
                }
            }

            const statusLabels = { 'TODO': 'Chưa làm', 'IN_PROGRESS': 'Đang làm', 'DONE': 'Hoàn thành' };
            const allSubUserIds = new Set();
            updates.subtasks.forEach(s => getSubtaskAssigneeIds(s).forEach(uid => allSubUserIds.add(uid)));
            oldSubs.forEach(s => getSubtaskAssigneeIds(s).forEach(uid => allSubUserIds.add(uid)));
            const subUsersList = allSubUserIds.size > 0
                ? await User.find({ _id: { $in: Array.from(allSubUserIds) } }).select("name").lean()
                : [];
            const subUserNameMap = new Map(subUsersList.map(u => [u._id.toString(), u.name]));

            const normalizedSubs = [];
            for (const rawSub of updates.subtasks) {
                if (!rawSub || !rawSub.title || !String(rawSub.title).trim()) continue;
                const existingSub = rawSub._id ? existingTask.subtasks.id(rawSub._id) : null;
                const normSub = normalizeSubtaskItem(rawSub, updater, existingSub);

                if (!existingSub) {
                    const namesStr = normSub.assignees.map(uid => subUserNameMap.get(uid) || 'Thành viên').join(', ');
                    const detailMsg = `Thêm công việc con "${normSub.title}"${namesStr ? ` (Giao cho: ${namesStr})` : ''}`;
                    normSub.history.push({ action: 'Tạo việc con', user: updater, details: detailMsg, timestamp: new Date() });
                    changes.push(detailMsg);
                } else {
                    const subLogDetails = [];
                    if (normSub.title !== existingSub.title) {
                        subLogDetails.push(`Đổi tên việc con từ "${existingSub.title}" sang "${normSub.title}"`);
                    }
                    const oldAssignees = getSubtaskAssigneeIds(existingSub).sort();
                    const newAssignees = [...normSub.assignees].sort();
                    if (JSON.stringify(oldAssignees) !== JSON.stringify(newAssignees)) {
                        const newNames = newAssignees.map(uid => subUserNameMap.get(uid) || 'Thành viên').join(', ');
                        subLogDetails.push(`Cập nhật người thực hiện việc con "${normSub.title}": ${newNames || 'Chưa phân công'}`);
                    }
                    // Ghi nhận thay đổi tiến độ / báo cáo riêng của từng thành viên trong việc con
                    normSub.assigneeStatuses.forEach(ns => {
                        const oldEntry = (existingSub.assigneeStatuses || []).find(os => (os.user?._id || os.user || '').toString() === ns.user);
                        const oldSt = oldEntry?.status || (existingSub.status === 'DONE' ? 'DONE' : 'TODO');
                        const oldRep = oldEntry?.resultReport || '';
                        const uName = subUserNameMap.get(ns.user) || 'Thành viên';
                        if (oldEntry && oldSt !== ns.status) {
                            const repPart = ns.resultReport ? ` (Báo cáo: "${ns.resultReport}")` : '';
                            subLogDetails.push(`Việc con "${normSub.title}": ${uName} chuyển tiến độ sang "${statusLabels[ns.status] || ns.status}"${repPart}`);
                        } else if (oldEntry && ns.resultReport && ns.resultReport !== oldRep) {
                            subLogDetails.push(`Việc con "${normSub.title}": ${uName} cập nhật báo cáo kết quả: "${ns.resultReport}"`);
                        }
                    });
                    if (normSub.status !== existingSub.status && subLogDetails.length === 0) {
                        subLogDetails.push(`Việc con "${normSub.title}": Chuyển trạng thái sang "${statusLabels[normSub.status] || normSub.status}"`);
                    }
                    if (subLogDetails.length > 0) {
                        const joined = subLogDetails.join('; ');
                        normSub.history.push({ action: 'Cập nhật việc con', user: updater, details: joined, timestamp: new Date() });
                        changes.push(joined);
                    }
                }
                normalizedSubs.push(normSub);
            }

            // Kiểm tra việc con bị xóa
            const newIdsSet = new Set(normalizedSubs.filter(s => s._id).map(s => s._id.toString()));
            oldSubs.forEach(os => {
                if (os._id && !newIdsSet.has(os._id.toString())) {
                    changes.push(`Xóa công việc con: "${os.title}"`);
                }
            });

            updates.subtasks = normalizedSubs;
        }

        if (updates.status && updates.status !== existingTask.status) {
            // Ràng buộc khi chuyển sang trạng thái Hoàn thành
            if (updates.status === 'DONE') {
                const effectiveSubtasks = updates.subtasks !== undefined ? updates.subtasks : (existingTask.subtasks || []);
                const hasUnfinishedSubtasks = Array.isArray(effectiveSubtasks) && effectiveSubtasks.some(s => s.status !== 'DONE');
                if (hasUnfinishedSubtasks) {
                    return res.status(400).json({
                        success: false,
                        message: "Không thể hoàn thành công việc lớn khi còn công việc con chưa hoàn thành. Vui lòng hoàn thành tất cả công việc con trước."
                    });
                }

                const effectiveTaskType = updates.taskType !== undefined ? updates.taskType : existingTask.taskType;
                const effectiveDifficultyRate = updates.difficultyRate !== undefined ? updates.difficultyRate : existingTask.difficultyRate;
                const effectiveOutputResult = updates.outputResult !== undefined ? updates.outputResult : existingTask.outputResult;
                const effectiveFocusAxis = updates.focusAxis !== undefined ? updates.focusAxis : existingTask.focusAxis;

                if (!effectiveTaskType) {
                    updates.taskType = 'REGULAR';
                    updates.baseScore = 10;
                }
                if (!effectiveDifficultyRate) {
                    return res.status(400).json({
                        success: false,
                        message: "Vui lòng chọn Hệ số độ khó (Phụ lục 3) khi chuyển sang trạng thái Hoàn thành."
                    });
                }
                if (!effectiveOutputResult || (typeof effectiveOutputResult === 'string' && !effectiveOutputResult.trim())) {
                    return res.status(400).json({
                        success: false,
                        message: "Vui lòng nhập hoặc chọn Kết quả đầu ra / Sản phẩm (Phụ lục 3) khi chuyển sang trạng thái Hoàn thành."
                    });
                }
                if (!effectiveFocusAxis || (typeof effectiveFocusAxis === 'string' && !effectiveFocusAxis.trim())) {
                    return res.status(400).json({
                        success: false,
                        message: "Vui lòng chọn Trục kết quả trọng tâm khi chuyển sang trạng thái Hoàn thành."
                    });
                }
                const isValidAxis = await isFocusAxisValid(effectiveFocusAxis);
                if (!isValidAxis) {
                    return res.status(400).json({
                        success: false,
                        message: "Trục kết quả trọng tâm bắt buộc phải là 1 trong 6 trục chuẩn hiện có khi hoàn thành công việc. Không được nhập từ khóa khác."
                    });
                }
            }

            statusChanged = true;
            const statusLabels = { 'TODO': 'Chưa làm', 'IN_PROGRESS': 'Đang làm', 'DONE': 'Hoàn thành' };
            const oldStatus = statusLabels[existingTask.status] || existingTask.status;
            const newStatus = statusLabels[updates.status] || updates.status;
            changes.push(`Chuyển trạng thái từ "${oldStatus}" sang "${newStatus}"`);

            if (updates.status === 'DONE') {
                if (!updates.completedAt) {
                    updates.completedAt = new Date();
                }

                // Kiểm tra nếu hoàn thành mà không có tệp đính kèm nào
                const totalFilesCount = (Array.isArray(updatedFiles) ? updatedFiles.length : 0);
                const missingReason = sanitizeMissingReason(req.body.missingAttachmentReason || updates.missingAttachmentReason || '');
                if (totalFilesCount === 0) {
                    if (!missingReason) {
                        return res.status(400).json({
                            success: false,
                            message: "Công việc khi Hoàn thành nếu không có tệp đính kèm bắt buộc phải nêu rõ lý do!"
                        });
                    }
                    updates.missingAttachmentReason = missingReason;
                    changes.push(`Lý do không có tệp đính kèm khi hoàn thành: "${missingReason}"`);
                } else if (missingReason) {
                    updates.missingAttachmentReason = missingReason;
                }
            } else if (existingTask.status === 'DONE') {
                updates.completedAt = null;
            }
        }

        // Thay đổi thời gian thực hiện
        let timeChanged = false;
        if (isTimeModified) {
            const timeParts = [];
            if (isStartModified && isEndModified) {
                timeParts.push(`Từ [${oldStartStr} - ${oldEndStr}] sang [${newStartStr} - ${newEndStr}]`);
            } else if (isEndModified) {
                timeParts.push(`Hạn hoàn thành từ ${oldEndStr} sang ${newEndStr}`);
            } else if (isStartModified) {
                timeParts.push(`Ngày bắt đầu từ ${oldStartStr} sang ${newStartStr}`);
            }

            if (timeParts.length > 0) {
                timeChanged = true;
                let timeLog = `Thay đổi thời gian: ${timeParts.join(', ')}`;
                const timeReason = req.body.timeChangeReason || updates.timeChangeReason;
                if (timeReason && timeReason.trim()) {
                    timeLog += `. Lý do: "${timeReason.trim()}"`;
                    updates.timeChangeReason = timeReason.trim();
                }
                changes.push(timeLog);
            }
        }

        // Thay đổi tệp đính kèm
        const oldFiles = Array.isArray(existingTask.files) ? existingTask.files : [];
        const newFiles = Array.isArray(updatedFiles) ? updatedFiles : [];
        const oldFileIds = new Set(oldFiles.map(f => f.fileId).filter(Boolean));
        const newFileIds = new Set(newFiles.map(f => f.fileId).filter(Boolean));

        const addedFiles = newFiles.filter(f => f.fileId && !oldFileIds.has(f.fileId));
        if (addedFiles.length > 0) {
            const addedNames = addedFiles.map(f => f.fileName || 'Tệp mới').join(', ');
            changes.push(`Thêm tệp đính kèm: ${addedNames}`);
        }

        const removedFiles = oldFiles.filter(f => f.fileId && !newFileIds.has(f.fileId));
        if (removedFiles.length > 0) {
            const removedNames = removedFiles.map(f => f.fileName || 'Tệp').join(', ');
            changes.push(`Xóa tệp đính kèm: ${removedNames}`);
        }

        // Thay đổi tiêu đề
        let titleChanged = false;
        if (updates.title && updates.title.trim() !== (existingTask.title || '').trim()) {
            titleChanged = true;
            changes.push(`Đổi tiêu đề từ "${existingTask.title}" sang "${updates.title.trim()}"`);
        }

        // Thay đổi mức độ ưu tiên
        let priorityChanged = false;
        const priorityLabels = { 'NORMAL': 'Bình thường', 'URGENT': 'Khẩn', 'FLASH': 'Hỏa tốc' };
        if (updates.priority && updates.priority !== existingTask.priority) {
            priorityChanged = true;
            const oldP = priorityLabels[existingTask.priority] || existingTask.priority;
            const newP = priorityLabels[updates.priority] || updates.priority;
            changes.push(`Thay đổi mức độ ưu tiên từ "${oldP}" sang "${newP}"`);
        }

        // Thay đổi người thực hiện
        let assigneesChanged = false;
        if (updates.assignees && Array.isArray(updates.assignees)) {
            const oldIds = (existingTask.assignees || []).map(a => (a._id || a).toString()).sort();
            const newIds = updates.assignees.map(a => (a._id || a).toString()).sort();
            if (JSON.stringify(oldIds) !== JSON.stringify(newIds)) {
                assigneesChanged = true;
                const addedIds = newIds.filter(id => !oldIds.includes(id));
                const removedIds = oldIds.filter(id => !newIds.includes(id));
                const aParts = [];
                if (addedIds.length > 0) {
                    const addedUsers = await User.find({ _id: { $in: addedIds } }).select('name email');
                    aParts.push(`Thêm: ${addedUsers.map(u => u.email ? `${u.name} (${u.email})` : u.name).join(', ')}`);
                }
                if (removedIds.length > 0) {
                    const removedUsers = await User.find({ _id: { $in: removedIds } }).select('name email');
                    aParts.push(`Bớt: ${removedUsers.map(u => u.email ? `${u.name} (${u.email})` : u.name).join(', ')}`);
                }
                changes.push(`Cập nhật người thực hiện (${aParts.join('; ') || 'Thay đổi danh sách'})`);
            }
        }

        // Tự động đồng bộ người thực hiện việc con vào danh sách người phối hợp
        const effectiveAssignees = updates.assignees || existingTask.assignees || [];
        const baseCollaborators = updates.collaborators !== undefined ? updates.collaborators : (existingTask.collaborators || []);
        const effectiveSubtasks = updates.subtasks !== undefined ? updates.subtasks : (existingTask.subtasks || []);
        updates.collaborators = syncCollaboratorsWithSubtasks(effectiveAssignees, baseCollaborators, effectiveSubtasks);

        // Thay đổi người phối hợp
        let collaboratorsChanged = false;
        if (updates.collaborators && Array.isArray(updates.collaborators)) {
            const oldIds = (existingTask.collaborators || []).map(c => (c._id || c).toString()).sort();
            const newIds = updates.collaborators.map(c => (c._id || c).toString()).sort();
            if (JSON.stringify(oldIds) !== JSON.stringify(newIds)) {
                collaboratorsChanged = true;
                const addedIds = newIds.filter(id => !oldIds.includes(id));
                const removedIds = oldIds.filter(id => !newIds.includes(id));
                const cParts = [];
                if (addedIds.length > 0) {
                    const addedUsers = await User.find({ _id: { $in: addedIds } }).select('name email');
                    cParts.push(`Thêm: ${addedUsers.map(u => u.email ? `${u.name} (${u.email})` : u.name).join(', ')}`);
                }
                if (removedIds.length > 0) {
                    const removedUsers = await User.find({ _id: { $in: removedIds } }).select('name email');
                    cParts.push(`Bớt: ${removedUsers.map(u => u.email ? `${u.name} (${u.email})` : u.name).join(', ')}`);
                }
                changes.push(`Cập nhật người phối hợp (${cParts.join('; ') || 'Thay đổi danh sách'})`);
            }
        }

        // Thay đổi mô tả / ghi chú
        let descChanged = false;
        if (updates.description !== undefined && updates.description !== existingTask.description) {
            descChanged = true;
            changes.push('Cập nhật mô tả nội dung công việc');
        }
        if (updates.notes !== undefined && updates.notes !== existingTask.notes) {
            changes.push('Cập nhật ghi chú công việc');
        }

        // Thay đổi loại công việc & hệ số độ khó (Phụ lục 3 & 4)
        const targetStartDate = updates.startDate || existingTask.startDate;
        const isFromOct2026 = targetStartDate ? (new Date(targetStartDate) >= new Date('2026-10-01T00:00:00.000Z')) : true;

        if (isFromOct2026) {
            // Từ 01/10/2026: Áp dụng CV 3818 (Thường xuyên, Điểm chuẩn 10đ)
            if (updates.taskType !== undefined) updates.taskType = 'REGULAR';
            if (updates.baseScore !== undefined) updates.baseScore = 10;
        } else {
            // Trước 01/10/2026: Giữ theo chuẩn cũ (10đ / 12đ)
            if (updates.taskType !== undefined) {
                updates.taskType = updates.taskType === 'URGENT' ? 'URGENT' : 'REGULAR';
                if (updates.baseScore === undefined) {
                    updates.baseScore = updates.taskType === 'URGENT' ? 12 : 10;
                }
            }
            if (updates.baseScore !== undefined) {
                updates.baseScore = Number(updates.baseScore);
            }
        }
        if (updates.outputResult !== undefined) {
            updates.outputResult = String(updates.outputResult).trim();
            if (updates.outputResult !== (existingTask.outputResult || '')) {
                changes.push(`Cập nhật kết quả đầu ra: "${updates.outputResult}"`);
            }
        }
        if (updates.focusAxis !== undefined) {
            updates.focusAxis = String(updates.focusAxis).trim();
            if (updates.focusAxis !== (existingTask.focusAxis || '')) {
                changes.push(`Cập nhật trục kết quả trọng tâm: "${updates.focusAxis}"`);
            }
        }
        if (updates.difficultyRate !== undefined) {
            updates.difficultyRate = Number(updates.difficultyRate);
            if (updates.difficultyRate !== existingTask.difficultyRate) {
                changes.push(`Thay đổi hệ số độ khó thành ${updates.difficultyRate}`);
            }
        }

        // 3. Xác định tên hành động và chi tiết
        let action = 'Cập nhật';
        let details = 'Cập nhật thông tin công việc';

        if (changes.length === 1) {
            if (statusChanged) action = 'Cập nhật trạng thái';
            else if (timeChanged) action = 'Thay đổi thời gian';
            else if (addedFiles.length > 0 && removedFiles.length > 0) action = 'Cập nhật tệp đính kèm';
            else if (addedFiles.length > 0) action = 'Thêm tệp đính kèm';
            else if (removedFiles.length > 0) action = 'Xóa tệp đính kèm';
            else if (titleChanged) action = 'Sửa tiêu đề';
            else if (priorityChanged) action = 'Thay đổi mức độ';
            else if (assigneesChanged) action = 'Thay đổi người thực hiện';
            else if (collaboratorsChanged) action = 'Thay đổi người phối hợp';
            else if (descChanged) action = 'Cập nhật mô tả';
            details = changes[0];
        } else if (changes.length > 1) {
            if (assigneesChanged && collaboratorsChanged && changes.length === 2) action = 'Thay đổi người thực hiện & phối hợp';
            else if (assigneesChanged) action = 'Thay đổi người thực hiện & thông tin';
            else if (statusChanged && timeChanged) action = 'Cập nhật trạng thái & thời gian';
            else if (statusChanged) action = 'Cập nhật trạng thái & thông tin';
            else if (timeChanged) action = 'Cập nhật thời gian & thông tin';
            else if (addedFiles.length > 0 || removedFiles.length > 0) action = 'Cập nhật tệp & thông tin';
            details = changes.map(c => `• ${c}`).join('\n');
        }

        // Xóa history khỏi updates nếu client gửi lên
        if (updates.history) delete updates.history;

        let updatedTask;
        if (changes.length > 0) {
            const historyEntry = {
                action,
                user: updater,
                details,
                timestamp: new Date()
            };
            updatedTask = await Task.findByIdAndUpdate(taskId, { $set: updates, $push: { history: historyEntry } }, { new: true });
        } else {
            updatedTask = await Task.findByIdAndUpdate(taskId, { $set: updates }, { new: true });
        }

        const updaterUser = await User.findById(updater).select("name");
        const updaterName = updaterUser?.name || "Người phụ trách";

        const populatedTask = await populateTaskFields(Task.findById(updatedTask._id));

        try {
            const uniqueUsersMap = new Map();
            if (populatedTask.assignees) populatedTask.assignees.forEach(u => uniqueUsersMap.set(u._id.toString(), u));
            if (populatedTask.collaborators) populatedTask.collaborators.forEach(u => uniqueUsersMap.set(u._id.toString(), u));
            if (populatedTask.createdBy) {
                uniqueUsersMap.set(populatedTask.createdBy._id.toString(), populatedTask.createdBy);
            }
            const uniqueUsers = Array.from(uniqueUsersMap.values());
            
            let actionType = 'update';
            if (statusChanged) {
                actionType = 'status_change';
            }

            const { sendTaskNotificationEmail } = require('../service/NodeMailer.service/email');
            if (changes.length > 0 && uniqueUsers.length > 0) {
                sendTaskNotificationEmail(uniqueUsers, populatedTask, actionType);
            }

            // Gửi thông báo chuông và Web Push cho các nhân sự trong công việc khi có cập nhật hoặc phân công mới
            // Danh sách người nhận (loại trừ chính người vừa thực hiện cập nhật)
            const notifyRecipients = uniqueUsers.filter(u => u._id.toString() !== updater.toString());
            if (changes.length > 0 && notifyRecipients.length > 0) {
                let notifTitle = "Công việc có cập nhật mới";
                let notifMsg = `${updaterName} đã cập nhật thông tin công việc: "${populatedTask.title}". (${details.replace(/\n/g, ', ')})`;

                if (assigneesChanged) {
                    notifTitle = "Phân công công việc đã thay đổi";
                } else if (statusChanged) {
                    notifTitle = "Trạng thái công việc đã thay đổi";
                }

                const notifDocs = notifyRecipients.map(u => ({
                    recipient: u._id,
                    sender: updater,
                    type: assigneesChanged ? "TASK_ASSIGNED" : "GENERAL",
                    title: notifTitle,
                    message: notifMsg,
                    task: populatedTask._id,
                    link: `/schedule?taskId=${populatedTask._id}`,
                    isRead: false,
                    isPopupShown: false,
                }));

                await Notification.insertMany(notifDocs);

                // Gửi Web Push Notification
                try {
                    const { sendPushToUsers } = require('../service/webPush.service');
                    sendPushToUsers(notifyRecipients.map(u => u._id), {
                        title: notifTitle,
                        body: `${updaterName}: ${populatedTask.title}`,
                        url: `/schedule?taskId=${populatedTask._id}`,
                    }).catch(err => console.error("Error sending push in updateTask:", err));
                } catch (pushErr) {}

                try {
                    const zaloOAService = require('../services/zaloOA.service');
                    const statusViMap = { TODO: 'Chưa làm', IN_PROGRESS: 'Đang làm', DONE: 'Hoàn thành' };
                    const deadlineStr = populatedTask.endDate ? new Date(populatedTask.endDate).toLocaleDateString('vi-VN') : '';
                    zaloOAService.notifyTaskEvent({
                        title: populatedTask.title,
                        statusText: statusChanged ? `Chuyển trạng thái: ${statusViMap[populatedTask.status] || populatedTask.status}` : notifTitle,
                        actorName: updaterName,
                        deadline: deadlineStr,
                        details: details.replace(/\n/g, '; '),
                        recipientUsers: notifyRecipients,
                        taskId: populatedTask._id,
                    }).catch(() => {});
                } catch (_) {}
            }
        } catch (emailErr) {
            console.error("Lỗi gửi email/thông báo cập nhật task:", emailErr);
        }

        // ==========================================
        // ĐỒNG BỘ 2 CHIỀU: NẾU TASK THUỘC KẾ HOẠCH QUÝ -> CẬP NHẬT NGƯỢC LẠI PLAN ITEM
        // ==========================================
        try {
            const planItemId = populatedTask.quarterlyPlanItem;
            const targetPlanItem = planItemId 
                ? await QuarterlyPlanItem.findById(planItemId) 
                : await QuarterlyPlanItem.findOne({ createdTaskId: populatedTask._id });

            if (targetPlanItem) {
                let planItemUpdated = false;

                // Đồng bộ trạng thái: DONE -> COMPLETED, IN_PROGRESS -> IN_PROGRESS, TODO -> NOT_STARTED
                if (statusChanged || populatedTask.status) {
                    let mappedStatus = targetPlanItem.status;
                    if (populatedTask.status === "DONE") {
                        mappedStatus = "COMPLETED";
                        targetPlanItem.actualCompletedDate = populatedTask.completedAt || new Date();
                        targetPlanItem.progressPercent = 100;
                    } else if (populatedTask.status === "IN_PROGRESS") {
                        mappedStatus = "IN_PROGRESS";
                        targetPlanItem.actualCompletedDate = null;
                        if (targetPlanItem.progressPercent === 100) targetPlanItem.progressPercent = 50;
                    } else if (populatedTask.status === "TODO") {
                        mappedStatus = "NOT_STARTED";
                        targetPlanItem.actualCompletedDate = null;
                        targetPlanItem.progressPercent = 0;
                    }

                    if (targetPlanItem.status !== mappedStatus) {
                        targetPlanItem.status = mappedStatus;
                        planItemUpdated = true;
                    }
                }

                // Đồng bộ outputResult nếu có thay đổi
                if (updates.outputResult !== undefined && updates.outputResult !== targetPlanItem.outputResult) {
                    targetPlanItem.outputResult = updates.outputResult;
                    planItemUpdated = true;
                }

                if (planItemUpdated) {
                    targetPlanItem.calculateAutoRemark();
                    if (!targetPlanItem.history) targetPlanItem.history = [];
                    targetPlanItem.history.push({
                        action: "Đồng bộ từ Công việc",
                        actor: updater,
                        actorName: updaterName || "Hệ thống",
                        details: `Đồng bộ trạng thái công việc [${populatedTask.status}] -> [${targetPlanItem.status}]`,
                        timestamp: new Date()
                    });
                    await targetPlanItem.save();
                }
            }
        } catch (planSyncErr) {
            console.error("Lỗi đồng bộ từ Task sang QuarterlyPlanItem:", planSyncErr);
        }

        res.status(200).json({ success: true, message: "Task updated", data: populatedTask });
    } catch (error) {
        console.error("Error updating task:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};

const evaluateTask = async (req, res) => {
    try {
        const { taskId } = req.params;
        const { score, rating, feedback, qualityRate, progressRate, isExceeded, bonusScore, subtaskId } = req.body;

        const existingTask = await Task.findById(taskId);
        if (!existingTask) {
            return res.status(404).json({ success: false, message: "Task not found" });
        }

        const currentUserId = req.user ? req.user._id : null;
        const currentUserRole = req.user ? req.user.role : null;

        // Xác định phân quyền: BGH (bgh, chức vụ BGH) / Admin / Manager / Cấp trưởng (staff, captruong) / Cấp phó (cappho)
        let isBGH = ['admin', 'manager', 'bgh'].includes(currentUserRole);
        if (req.user && req.user.department) {
            const userDept = await Department.findById(req.user.department).select("departmentCode departmentName").lean();
            if (userDept) {
                if (userDept.departmentCode === 'BGH' || (userDept.departmentName && userDept.departmentName.toLowerCase().includes('ban giám hiệu'))) {
                    isBGH = true;
                }
            }
        }
        if (!isBGH && req.user && req.user.position) {
            const userPos = await Position.findById(req.user.position).select("positionName abbreviation code").lean();
            if (userPos) {
                const pName = (userPos.positionName || '').toLowerCase();
                const pCode = (userPos.abbreviation || userPos.code || '').toUpperCase();
                const isFormer = pName.includes('nguyên') || pName.includes('cựu') || ['NHT', 'NPHT'].includes(pCode);
                if (!isFormer && (['HT', 'QHT', 'PHT'].includes(pCode) || pName.includes('quyền hiệu trưởng') || pName.includes('phó hiệu trưởng') || (pName.includes('hiệu trưởng') && !pName.includes('trợ lý') && !pName.includes('thư ký')))) {
                    isBGH = true;
                }
            }
        }

        const isCapTruong = (currentUserRole === 'staff' || currentUserRole === 'captruong');
        const isCapPho = currentUserRole === 'cappho';
        const isCreator = currentUserId && existingTask.createdBy && existingTask.createdBy.toString() === currentUserId.toString();

        if (!isBGH && !isCapTruong && !isCapPho && !isCreator) {
            return res.status(403).json({ success: false, message: "Bạn không có quyền đánh giá công việc này." });
        }

        // Cho phép chỉnh sửa tỷ lệ kết quả % ngay cả khi chưa chuyển trạng thái DONE
        if (existingTask.status !== 'DONE' && qualityRate === undefined) {
            return res.status(400).json({ success: false, message: "Chỉ có thể đánh giá công việc đã hoàn thành hoặc điều chỉnh tỷ lệ kết quả." });
        }

        // 1. Xác định thời điểm hoàn thành
        let completedTime = existingTask.completedAt;
        if (!completedTime) {
            if (Array.isArray(existingTask.history)) {
                const doneEntry = [...existingTask.history].reverse().find(h => 
                    h.details && h.details.includes('Hoàn thành')
                );
                if (doneEntry && doneEntry.timestamp) completedTime = doneEntry.timestamp;
            }
            if (!completedTime) completedTime = existingTask.updatedAt;
        }

        // 2. Tính Tiến độ % (Phụ lục 4)
        const workingDaysLate = getWorkingDaysLate(completedTime, existingTask.endDate);
        const autoProgressRate = calculateProgressRate(existingTask.status === 'DONE', workingDaysLate, false);
        const effectiveProgressRate = progressRate !== undefined && progressRate !== null 
            ? Number(progressRate) 
            : (autoProgressRate !== null ? autoProgressRate : 100);

        // 3. Tính Chất lượng / Kết quả % (Phụ lục 4: 100%, 80%, 60%, 0%)
        let effectiveQualityRate = existingTask.evaluation?.qualityRate !== undefined ? existingTask.evaluation.qualityRate : 100;
        if (qualityRate !== undefined && qualityRate !== null) {
            effectiveQualityRate = Number(qualityRate);
        } else if (score !== undefined && score !== null) {
            effectiveQualityRate = Number(score);
        } else if (rating !== undefined && rating !== null) {
            effectiveQualityRate = Number(rating) * 20;
        }

        let subtaskTitle = '';
        // Nếu đánh giá cho công việc con (subtask)
        if (subtaskId && Array.isArray(existingTask.subtasks)) {
            const subtask = existingTask.subtasks.id(subtaskId);
            if (subtask) {
                subtaskTitle = subtask.title;
                if (!subtask.evaluation) subtask.evaluation = {};
                if (qualityRate !== undefined && qualityRate !== null) {
                    subtask.evaluation.qualityRate = Number(qualityRate);
                }
                if (progressRate !== undefined && progressRate !== null) {
                    subtask.evaluation.progressRate = Number(progressRate);
                }
                subtask.evaluation.evaluatedBy = currentUserId;
                subtask.evaluation.evaluatedAt = new Date();
            }
        }

        // 4. Vượt yêu cầu về tiến độ và chất lượng (Cột 10 Phụ lục 4)
        // Công việc trễ hạn hoặc chưa hoàn thành KHÔNG BAO GIỜ được tính là vượt tiến độ
        const compDayStr = completedTime ? getVnDateStr(completedTime) : "";
        const deadDayStr = existingTask.endDate ? getVnDateStr(existingTask.endDate) : "";
        const isCompletedBeforeDeadline = Boolean(compDayStr && deadDayStr && compDayStr < deadDayStr);
        const canBeExceeded = existingTask.status === 'DONE' && workingDaysLate <= 0;
        const effectiveIsExceeded = canBeExceeded
            ? (isExceeded !== undefined
                ? Boolean(isExceeded)
                : (isCompletedBeforeDeadline && effectiveQualityRate === 100))
            : false;

        // 5. Điểm thưởng đề xuất (Cột 11 Phụ lục 4)
        const effectiveBonusScore = bonusScore !== undefined ? Math.max(0, Number(bonusScore)) : (existingTask.evaluation?.bonusScore || 0);

        // Điểm quy đổi thang 100: 30% tiến độ + 70% kết quả
        const calculatedScore = Math.round((0.3 * effectiveProgressRate) + (0.7 * effectiveQualityRate));
        const calculatedRating = rating !== undefined ? Number(rating) : Math.min(5, Math.max(1, Math.round(calculatedScore / 20)));

        const evaluationData = {
            score: calculatedScore,
            rating: calculatedRating,
            qualityRate: effectiveQualityRate,
            progressRate: effectiveProgressRate,
            isExceeded: effectiveIsExceeded,
            bonusScore: effectiveBonusScore,
            feedback: feedback || existingTask.evaluation?.feedback || '',
            evaluatedBy: currentUserId,
            evaluatedAt: new Date()
        };

        const targetName = subtaskTitle ? `việc con "${subtaskTitle}"` : `công việc "${existingTask.title}"`;
        const historyEntry = {
            action: 'Đánh giá KPI',
            user: currentUserId,
            details: `Đánh giá KPI cho ${targetName}: Kết quả ${effectiveQualityRate}%, Tiến độ ${effectiveProgressRate}% (Quy đổi: ${calculatedScore}/100đ)${effectiveIsExceeded ? ' [Vượt yêu cầu (X)]' : ''}${effectiveBonusScore > 0 ? ` [Thưởng: +${effectiveBonusScore}đ]` : ''}.${feedback ? ` Nhận xét: "${feedback}"` : ''}`,
            timestamp: new Date()
        };

        if (!subtaskId) {
            existingTask.evaluation = evaluationData;
        }
        existingTask.history.push(historyEntry);
        await existingTask.save();

        const populatedTask = await populateTaskFields(Task.findById(taskId));

        try {
            const uniqueUsersMap = new Map();
            if (populatedTask.assignees) populatedTask.assignees.forEach(u => uniqueUsersMap.set(u._id.toString(), u));
            if (populatedTask.collaborators) populatedTask.collaborators.forEach(u => uniqueUsersMap.set(u._id.toString(), u));
            if (populatedTask.createdBy) {
                uniqueUsersMap.set(populatedTask.createdBy._id.toString(), populatedTask.createdBy);
            }
            const uniqueUsers = Array.from(uniqueUsersMap.values());
            const { sendTaskNotificationEmail } = require('../service/NodeMailer.service/email');
            if (uniqueUsers.length > 0) {
                sendTaskNotificationEmail(uniqueUsers, populatedTask, 'evaluated');
                const evalRecipients = uniqueUsers.filter(u => String(u._id) !== String(currentUserId));
                if (evalRecipients.length > 0) {
                    const zaloOAService = require('../services/zaloOA.service');
                    zaloOAService.notifyTaskEvent({
                        title: populatedTask.title,
                        statusText: `Đã đánh giá KPI: ${calculatedScore}/100 điểm`,
                        actorName: req.user?.name || 'Cấp quản lý',
                        details: `Kết quả ${effectiveQualityRate}%, Tiến độ ${effectiveProgressRate}%${feedback ? ` | Nhận xét: ${feedback}` : ''}`,
                        recipientUsers: evalRecipients,
                        taskId: populatedTask._id,
                    }).catch(() => {});
                }
            }
        } catch (emailErr) {
            console.error("Lỗi gửi email đánh giá task:", emailErr);
        }

        // Đồng bộ kết quả đánh giá sang QuarterlyPlanItem nếu có
        try {
            const planItemId = populatedTask.quarterlyPlanItem;
            const targetPlanItem = planItemId 
                ? await QuarterlyPlanItem.findById(planItemId) 
                : await QuarterlyPlanItem.findOne({ createdTaskId: populatedTask._id });
            if (targetPlanItem) {
                if (feedback) {
                    targetPlanItem.manualRemark = targetPlanItem.manualRemark 
                        ? `${targetPlanItem.manualRemark}\n[Đánh giá KPI]: ${feedback}`
                        : `[Đánh giá KPI]: ${feedback}`;
                }
                if (populatedTask.status === "DONE" && targetPlanItem.status !== "COMPLETED") {
                    targetPlanItem.status = "COMPLETED";
                    targetPlanItem.actualCompletedDate = populatedTask.completedAt || new Date();
                    targetPlanItem.progressPercent = 100;
                }
                targetPlanItem.calculateAutoRemark();
                await targetPlanItem.save();
            }
        } catch (planEvalErr) {
            console.error("Lỗi đồng bộ đánh giá sang QuarterlyPlanItem:", planEvalErr);
        }

        res.status(200).json({ success: true, message: "Đánh giá công việc thành công", data: populatedTask });
    } catch (error) {
        console.error("Error evaluating task:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};

const kpiStatsCache = new Map();
const KPI_CACHE_TTL_MS = 60 * 1000;

const getKpiStats = async (req, res) => {
    try {
        const currentUser = req.user;
        const currentRole = currentUser?.role;

        // Lấy thông tin phòng ban & chức vụ của user hiện tại để xác định vai trò
        let userDeptCode = null;
        let isBGH = currentRole === 'admin' || currentRole === 'manager' || currentRole === 'bgh';
        if (currentUser && currentUser.department) {
            const userDept = await Department.findById(currentUser.department).select("departmentCode departmentName").lean();
            if (userDept) {
                userDeptCode = userDept.departmentCode;
                if (userDeptCode === 'BGH' || (userDept.departmentName && userDept.departmentName.toLowerCase().includes('ban giám hiệu'))) {
                    isBGH = true;
                }
            }
        }
        if (!isBGH && currentUser?.position) {
            const userPos = await Position.findById(currentUser.position).select("positionName abbreviation code").lean();
            if (userPos) {
                const pName = (userPos.positionName || '').toLowerCase();
                const pCode = (userPos.abbreviation || userPos.code || '').toUpperCase();
                const isFormer = pName.includes('nguyên') || pName.includes('cựu') || ['NHT', 'NPHT'].includes(pCode);
                if (!isFormer && (['HT', 'QHT', 'PHT'].includes(pCode) || pName.includes('quyền hiệu trưởng') || pName.includes('phó hiệu trưởng') || (pName.includes('hiệu trưởng') && !pName.includes('trợ lý') && !pName.includes('thư ký')))) {
                    isBGH = true;
                }
            }
        }

        const isCapTruong = !isBGH && (currentRole === 'staff' || currentRole === 'captruong');
        const isCapPhoOrChuyenVien = !isBGH && !isCapTruong;

        let { month, year, departmentId, userId, quarter } = req.query;

        // Phân quyền dữ liệu theo vai trò:
        // 1. Cấp phó và chuyên viên: CHỈ THẤY THÔNG TIN CÁ NHÂN MÌNH
        if (isCapPhoOrChuyenVien) {
            userId = currentUser?._id ? currentUser._id.toString() : null;
            departmentId = currentUser?.department ? currentUser.department.toString() : null;
        } 
        // 2. Cấp trưởng: CHỈ THẤY THÔNG TIN TRONG ĐƠN VỊ MÌNH
        else if (isCapTruong) {
            departmentId = currentUser?.department ? currentUser.department.toString() : null;
        }
        // 3. BGH / Admin / Manager: Được xem toàn bộ đơn vị và nhân sự

        // Filter khoảng thời gian (Quý, Tháng, Năm theo Phụ lục 3 & 4)
        let dateFilter = {};
        const targetYear = year ? parseInt(year) : new Date().getFullYear();
        if (quarter) {
            const q = parseInt(quarter);
            const startMonth = Math.max(0, Math.min(3, q - 1)) * 3;
            const endMonth = startMonth + 2;
            const startDate = new Date(targetYear, startMonth, 1);
            const endDate = new Date(targetYear, endMonth + 1, 0, 23, 59, 59, 999);
            dateFilter = {
                $or: [
                    { endDate: { $gte: startDate, $lte: endDate } },
                    { completedAt: { $gte: startDate, $lte: endDate } }
                ]
            };
        } else if (month) {
            const targetMonth = parseInt(month) - 1; // 0-indexed
            const startDate = new Date(targetYear, targetMonth, 1);
            const endDate = new Date(targetYear, targetMonth + 1, 0, 23, 59, 59, 999);
            dateFilter = {
                $or: [
                    { endDate: { $gte: startDate, $lte: endDate } },
                    { completedAt: { $gte: startDate, $lte: endDate } }
                ]
            };
        } else if (year) {
            const startDate = new Date(targetYear, 0, 1);
            const endDate = new Date(targetYear, 11, 31, 23, 59, 59, 999);
            dateFilter = {
                $or: [
                    { endDate: { $gte: startDate, $lte: endDate } },
                    { completedAt: { $gte: startDate, $lte: endDate } }
                ]
            };
        }

        let userFilter = {
            role: { $nin: [null, ""] },
            email: { $not: /^qlvb@nsgpc\.edu\.vn$/i }
        };
        if (isCapPhoOrChuyenVien) {
            userFilter._id = currentUser._id;
        } else if (isCapTruong) {
            userFilter.department = currentUser.department;
            if (userId && userId !== 'ALL') {
                userFilter._id = userId;
            }
        } else {
            // BGH / Admin / Manager
            if (userId && userId !== 'ALL') {
                userFilter._id = userId;
            } else if (departmentId) {
                userFilter.department = departmentId;
            }
        }

        const summaryOnly = req.query.summaryOnly === "1";
        const kpiCacheKey = summaryOnly
            ? `${isBGH ? "BGH" : isCapTruong ? `CT:${departmentId || ""}` : `U:${userId || ""}`}|${targetYear}|${month || ""}|${quarter || ""}|${departmentId || ""}|${userId || ""}`
            : null;
        if (kpiCacheKey && kpiStatsCache.has(kpiCacheKey)) {
            const cached = kpiStatsCache.get(kpiCacheKey);
            if (Date.now() - cached.ts < KPI_CACHE_TTL_MS) {
                return res.status(200).json(cached.payload);
            }
            kpiStatsCache.delete(kpiCacheKey);
        }

        const users = await User.find(userFilter)
            .select(
                summaryOnly
                    ? "name email department position role"
                    : "name email birthDate partyPosition unionPosition department position role signature"
            )
            .populate("department", "departmentName departmentCode")
            .populate("position", "positionName")
            .lean();

        const userIds = users.map(u => u._id.toString());

        let taskQuery = { ...dateFilter };
        const needsUserMatch = !(isBGH && !departmentId && (!userId || userId === "ALL"));
        if (needsUserMatch && userIds.length > 0) {
            const userMatch = {
                $or: [
                    { assignees: { $in: userIds } },
                    { collaborators: { $in: userIds } },
                    { createdBy: { $in: userIds } },
                    { "subtasks.assignee": { $in: userIds } },
                    { "subtasks.assignees": { $in: userIds } }
                ]
            };
            if (taskQuery.$or) {
                taskQuery = {
                    $and: [
                        { $or: taskQuery.$or },
                        userMatch
                    ]
                };
            } else {
                taskQuery = { ...taskQuery, ...userMatch };
            }
        }

        const tasks = summaryOnly
            ? await Task.find(taskQuery)
                  .select(
                      "title status taskType baseScore difficultyRate startDate endDate completedAt updatedAt assignees collaborators createdBy assigneeStatuses evaluation subtasks.status subtasks.assignee subtasks.assignees subtasks.assigneeStatuses subtasks.endDate subtasks.completedAt subtasks.updatedAt subtasks.evaluation history.details history.timestamp"
                  )
                  .lean()
            : await Task.find(taskQuery)
                  .populate("assignees", "name email department")
                  .populate("collaborators", "name email department")
                  .populate("createdBy", "name email department")
                  .populate("evaluation.evaluatedBy", "name email")
                  .populate("subtasks.assignee", "name email department")
                  .populate("subtasks.assignees", "name email department")
                  .populate("subtasks.assigneeStatuses.user", "name email")
                  .populate("subtasks.evaluation.evaluatedBy", "name email")
                  .populate("history.user", "name email")
                  .lean();

        // Khởi tạo bảng thống kê người dùng theo Phụ lục 4
        const userStatsMap = {};
        users.forEach(u => {
            userStatsMap[u._id.toString()] = {
                user: u,
                totalAssignedTasks: 0,
                totalCollaboratedTasks: 0,
                totalTasks: 0,
                completedTasks: 0,
                onTimeTasks: 0,
                lateTasks: 0,
                overdueTasks: 0,
                inProgressTasks: 0,
                totalMaxPossibleScore: 0, // Giá trị A (Tổng điểm quy đổi tối đa)
                totalActualScore: 0,      // Giá trị B (Tổng điểm quy đổi thực tế)
                totalBonusScore: 0,       // Tổng điểm thưởng đề xuất
                totalExceededTasks: 0,    // Số công việc vượt tiến độ/chất lượng
                evaluatedTasksCount: 0,
                totalEvaluationScore: 0,
                kpiScore70: 0,
                kpiScore100: 0,
                kpiScore: 0,
                rank: 'D',
                details: []
            };
        });

        const now = new Date();

        tasks.forEach(task => {
            const isDone = task.status === 'DONE';
            
            // Xác định thời điểm hoàn thành thực tế
            let completedTime = task.completedAt;
            if (!completedTime && isDone) {
                if (Array.isArray(task.history)) {
                    const doneEntry = [...task.history].reverse().find(h => 
                        h.details && h.details.includes('Hoàn thành')
                    );
                    if (doneEntry && doneEntry.timestamp) {
                        completedTime = doneEntry.timestamp;
                    }
                }
                if (!completedTime) completedTime = task.updatedAt;
            }

            // Hạn chót: 23:59:59.999 của ngày endDate (giờ Việt Nam)
            const deadlineTime = getVnEndOfDayMs(task.endDate);

            let isOnTime = false;
            let isLate = false;
            let isOverdue = false;
            let daysLate = 0;

            if (isDone) {
                const compTime = completedTime ? new Date(completedTime).getTime() : deadlineTime;
                daysLate = completedTime ? getWorkingDaysLate(completedTime, task.endDate) : 0;
                if (daysLate <= 0 && compTime <= deadlineTime) {
                    isOnTime = true;
                    daysLate = 0;
                } else {
                    isLate = true;
                    daysLate = Math.max(1, daysLate);
                }
            } else {
                if (now.getTime() > deadlineTime) {
                    isOverdue = true;
                    daysLate = getWorkingDaysLate(now, task.endDate);
                }
            }

            // Helper tích lũy dữ liệu cho từng cán bộ theo Phụ lục 4
            const accumulateForUser = (uId, roleType, subtaskInfo = null) => {
                const stat = userStatsMap[uId];
                if (!stat) return;

                let userSubtask = subtaskInfo;

                let effectiveIsDone = isDone;
                let effectiveIsOnTime = isOnTime;
                let effectiveIsLate = isLate;
                let effectiveIsOverdue = isOverdue;
                let effectiveDaysLate = daysLate;

                // Kiểm tra tiến độ/thời gian hoàn thành riêng của từng cá nhân (trong công việc có nhiều người cùng thực hiện)
                let userCompletedTime = null;
                let userCustomStatus = null;

                if (!userSubtask && Array.isArray(task.assigneeStatuses) && task.assigneeStatuses.length > 0) {
                    const myAssigneeStatus = task.assigneeStatuses.find(s => {
                        const sUid = (s.user?._id || s.user || '').toString();
                        return sUid === uId.toString();
                    });
                    if (myAssigneeStatus) {
                        userCustomStatus = myAssigneeStatus.status;
                        if (myAssigneeStatus.completedAt) {
                            userCompletedTime = myAssigneeStatus.completedAt;
                        }
                    }
                }

                // Nếu cá nhân hoàn thành nhưng chưa có completedAt trong assigneeStatuses, dò trong task.history
                if (!userSubtask && !userCompletedTime && Array.isArray(task.history)) {
                    const userDoneHistory = [...task.history].reverse().find(h => {
                        const hUid = (h.user?._id || h.user || '').toString();
                        return hUid === uId.toString() && h.details && h.details.includes('Hoàn thành');
                    });
                    if (userDoneHistory && userDoneHistory.timestamp) {
                        userCompletedTime = userDoneHistory.timestamp;
                    }
                }

                let subIndivEntry = null;
                let subEffectiveStatus = userSubtask ? userSubtask.status : null;
                let subEffectiveCompletedAt = userSubtask ? userSubtask.completedAt : null;

                if (userSubtask) {
                    subIndivEntry = Array.isArray(userSubtask.assigneeStatuses)
                        ? userSubtask.assigneeStatuses.find(st => (st.user?._id || st.user || '').toString() === uId.toString())
                        : null;
                    if (subIndivEntry) {
                        subEffectiveStatus = subIndivEntry.status || userSubtask.status;
                        subEffectiveCompletedAt = subIndivEntry.completedAt || (subEffectiveStatus === 'DONE' ? userSubtask.completedAt : null);
                    }
                    const subDone = subEffectiveStatus === 'DONE';
                    const subDeadlineSrc = userSubtask.endDate || task.endDate;
                    const subDeadlineTime = getVnEndOfDayMs(subDeadlineSrc);
                    const subCompTime = subEffectiveCompletedAt ? new Date(subEffectiveCompletedAt).getTime() : subDeadlineTime;

                    if (subDone) {
                        effectiveIsDone = true;
                        const subLateDays = subEffectiveCompletedAt ? getWorkingDaysLate(subEffectiveCompletedAt, subDeadlineSrc) : 0;
                        if (subLateDays <= 0 && subCompTime <= subDeadlineTime) {
                            effectiveIsOnTime = true;
                            effectiveIsLate = false;
                            effectiveIsOverdue = false;
                            effectiveDaysLate = 0;
                        } else {
                            effectiveIsOnTime = false;
                            effectiveIsLate = true;
                            effectiveIsOverdue = false;
                            effectiveDaysLate = Math.max(1, subLateDays);
                        }
                    } else {
                        effectiveIsDone = false;
                        effectiveIsOnTime = false;
                        effectiveIsLate = false;
                        if (now.getTime() > subDeadlineTime) {
                            effectiveIsOverdue = true;
                            effectiveDaysLate = getWorkingDaysLate(now, subDeadlineSrc);
                        } else {
                            effectiveIsOverdue = false;
                            effectiveDaysLate = 0;
                        }
                    }
                } else if (userCustomStatus) {
                    // Áp dụng trạng thái và thời gian hoàn thành riêng của cá nhân trong công việc nhiều người
                    const indivDone = userCustomStatus === 'DONE';
                    effectiveIsDone = indivDone;
                    if (indivDone) {
                        const indivComp = userCompletedTime || completedTime || task.updatedAt || deadlineTime;
                        const indivCompTime = new Date(indivComp).getTime();
                        const indivLateDays = getWorkingDaysLate(indivComp, task.endDate);
                        if (indivLateDays <= 0 && indivCompTime <= deadlineTime) {
                            effectiveIsOnTime = true;
                            effectiveIsLate = false;
                            effectiveIsOverdue = false;
                            effectiveDaysLate = 0;
                        } else {
                            effectiveIsOnTime = false;
                            effectiveIsLate = true;
                            effectiveIsOverdue = false;
                            effectiveDaysLate = Math.max(1, indivLateDays);
                        }
                    } else {
                        effectiveIsOnTime = false;
                        effectiveIsLate = false;
                        if (now.getTime() > deadlineTime) {
                            effectiveIsOverdue = true;
                            effectiveDaysLate = getWorkingDaysLate(now, task.endDate);
                        } else {
                            effectiveIsOverdue = false;
                            effectiveDaysLate = 0;
                        }
                    }
                }

                // --- PHÂN BIỆT CÔNG THỨC THEO MỐC THỜI GIAN: BẮT ĐẦU TỪ 01/10/2026 ÁP DỤNG CV 3818 ---
                const taskStartDate = userSubtask?.startDate || task.startDate;
                const isNewFormula = taskStartDate ? (new Date(taskStartDate) >= new Date('2026-10-01T00:00:00.000Z')) : true;

                let taskType = 'REGULAR';
                let taskTypeName = 'Thường xuyên';
                let baseScore = 10;

                if (isNewFormula) {
                    // Từ 01/10/2026: Theo Công văn 3818-CV/BTCTU: Thống nhất 1 loại Thường xuyên, Điểm chuẩn = 10
                    taskType = 'REGULAR';
                    taskTypeName = 'Thường xuyên';
                    baseScore = 10;
                } else {
                    // Trước 01/10/2026: Giữ theo chuẩn cũ (REGULAR: 10đ, URGENT: 12đ)
                    taskType = task.taskType || 'REGULAR';
                    taskTypeName = taskType === 'URGENT' ? 'Đột xuất' : 'Thường xuyên';
                    baseScore = task.baseScore !== undefined ? Number(task.baseScore) : (taskType === 'URGENT' ? 12 : 10);
                }

                const outputResult = task.outputResult || '';
                const difficultyRate = task.difficultyRate !== undefined ? Number(task.difficultyRate) : 1.0; // Cột 4

                // Cột 5: Điểm quy đổi tối đa = Cột 3 * Cột 4
                const maxPossibleScore = Number((baseScore * difficultyRate).toFixed(2));

                // Xác định công việc chưa làm hoặc đang làm mà chưa đến hết hạn xử lý (trong hạn)
                const isPendingWithinDeadline = !effectiveIsDone && !effectiveIsOverdue;

                const evalSource = (userSubtask && userSubtask.evaluation && (userSubtask.evaluation.qualityRate !== undefined || userSubtask.evaluation.evaluatedBy))
                    ? userSubtask.evaluation
                    : (task.evaluation || {});

                let effectiveProgressRate = null;
                let effectiveQualityRate = null;
                let executionScore = null;
                let actualScore = null;
                let isExceeded = false;

                if (!isPendingWithinDeadline) {
                    // Cột 6: Tiến độ % (100%, 80%, 60%, 0%)
                    const autoProgressRate = calculateProgressRate(effectiveIsDone, effectiveDaysLate, effectiveIsOverdue);
                    if (evalSource.evaluatedBy && evalSource.progressRate !== undefined && evalSource.progressRate !== null) {
                        effectiveProgressRate = Number(evalSource.progressRate);
                    } else {
                        effectiveProgressRate = autoProgressRate;
                    }

                    // Cột 7: Kết quả %
                    if (evalSource.evaluatedBy && evalSource.qualityRate !== undefined && evalSource.qualityRate !== null) {
                        effectiveQualityRate = Number(evalSource.qualityRate);
                    } else if (evalSource.evaluatedBy && evalSource.score !== undefined && evalSource.score !== null) {
                        effectiveQualityRate = Number(evalSource.score);
                    } else if (!effectiveIsDone) {
                        effectiveQualityRate = 0; // Chưa hoàn thành và quá hạn: 0%
                    } else {
                        effectiveQualityRate = 100; // Mặc định hoàn thành: 100%
                    }

                    // Cột 8: Điểm thực hiện = Cột 3 * (30% * Cột 6 + 70% * Cột 7)
                    executionScore = Number((baseScore * (0.3 * ((effectiveProgressRate || 0) / 100) + 0.7 * ((effectiveQualityRate || 0) / 100))).toFixed(2));

                    // Cột 9: Điểm quy đổi thực tế = Cột 8 * Cột 4
                    actualScore = Number((executionScore * difficultyRate).toFixed(2));

                    // Cột 10: Vượt yêu cầu về tiến độ/chất lượng ("X")
                    // Nếu chưa hoàn thành hoặc bị trễ hạn/quá hạn -> TUYỆT ĐỐI KHÔNG BAO GIỜ tính là vượt tiến độ
                    if (!effectiveIsDone || effectiveIsLate || effectiveIsOverdue || effectiveDaysLate > 0) {
                        isExceeded = false;
                    } else if (userSubtask && userSubtask.evaluation && userSubtask.evaluation.evaluatedBy && userSubtask.evaluation.isExceeded !== undefined) {
                        isExceeded = Boolean(userSubtask.evaluation.isExceeded);
                    } else if (!userSubtask && task.evaluation && task.evaluation.evaluatedBy && task.evaluation.isExceeded !== undefined) {
                        isExceeded = Boolean(task.evaluation.isExceeded);
                    } else if (effectiveQualityRate === 100) {
                        const deadlineSrc = userSubtask?.endDate || task.endDate;
                        const compSrc = userSubtask ? subEffectiveCompletedAt : (userCompletedTime || completedTime);
                        const compDayStr = compSrc ? getVnDateStr(compSrc) : "";
                        const deadDayStr = deadlineSrc ? getVnDateStr(deadlineSrc) : "";
                        if (compDayStr && deadDayStr && compDayStr < deadDayStr) {
                            isExceeded = true;
                        }
                    }
                }

                // Cột 11: Đề xuất khen thưởng (Điểm thưởng)
                const bonusScore = (evalSource && evalSource.bonusScore) ? Number(evalSource.bonusScore) : ((task.evaluation && task.evaluation.bonusScore) ? Number(task.evaluation.bonusScore) : 0);

                if (roleType === 'assignee') {
                    stat.totalAssignedTasks += 1;
                } else {
                    stat.totalCollaboratedTasks += 1;
                }
                stat.totalTasks += 1;

                if (effectiveIsDone) {
                    stat.completedTasks += 1;
                    if (effectiveIsOnTime) stat.onTimeTasks += 1;
                    if (effectiveIsLate) stat.lateTasks += 1;
                } else {
                    if (effectiveIsOverdue) stat.overdueTasks += 1;
                    else stat.inProgressTasks += 1;
                }

                if (evalSource && evalSource.score !== undefined && evalSource.evaluatedBy) {
                    stat.evaluatedTasksCount += 1;
                    stat.totalEvaluationScore += evalSource.score;
                }

                // Không tính điểm quy đổi vào tổng A và B đối với công việc chưa làm/đang làm còn trong hạn
                if (!isPendingWithinDeadline) {
                    stat.totalMaxPossibleScore += maxPossibleScore;
                    stat.totalActualScore += actualScore;
                }
                if (isExceeded) stat.totalExceededTasks += 1;
                if (bonusScore > 0) stat.totalBonusScore += bonusScore;

                if (!summaryOnly) stat.details.push({
                    taskId: task._id,
                    title: task.title,
                    description: task.description || '',
                    role: roleType,
                    priority: task.priority,
                    status: effectiveIsDone ? 'DONE' : (subEffectiveStatus || userCustomStatus || task.status),
                    startDate: task.startDate,
                    endDate: task.endDate,
                    completedAt: effectiveIsDone ? (subEffectiveCompletedAt || userCompletedTime || task.completedAt || completedTime) : null,
                    isOnTime: effectiveIsOnTime,
                    isLate: effectiveIsLate,
                    isOverdue: effectiveIsOverdue,
                    daysLate: effectiveDaysLate,
                    isPendingWithinDeadline,
                    // Các trường Phụ lục 3 & 4
                    taskType,
                    taskTypeName,
                    baseScore,
                    outputResult,
                    focusAxis: task.focusAxis || '',
                    notes: task.notes || '',
                    files: task.files || [],
                    difficultyRate,
                    maxPossibleScore,
                    progressRate: effectiveProgressRate,
                    qualityRate: effectiveQualityRate,
                    executionScore,
                    actualScore,
                    isExceeded,
                    bonusScore,
                    // Tương thích ngược với UI cũ
                    progressScore: effectiveProgressRate,
                    qualityScore: effectiveQualityRate,
                    combinedTaskScore: isPendingWithinDeadline ? null : Math.round((0.3 * (effectiveProgressRate || 0)) + (0.7 * (effectiveQualityRate || 0))),
                    evaluation: evalSource || task.evaluation || null,
                    history: Array.isArray(task.history) ? task.history : [],
                    subtaskInfo: userSubtask ? {
                        _id: userSubtask._id,
                        title: userSubtask.title,
                        status: subEffectiveStatus || userSubtask.status,
                        resultReport: subIndivEntry?.resultReport || '',
                        endDate: userSubtask.endDate,
                        completedAt: subEffectiveCompletedAt || userSubtask.completedAt,
                        evaluation: userSubtask.evaluation || null
                    } : null
                });
            };

            const hasSubtasks = Array.isArray(task.subtasks) && task.subtasks.length > 0;
            const usersWithSubtasks = new Set();

            if (hasSubtasks) {
                task.subtasks.forEach(s => {
                    if (s) {
                        let subAssigneeList = getSubtaskAssigneeIds(s);

                        // Nếu việc con chưa chỉ định người thực hiện riêng, mặc định thuộc về người chủ trì
                        if (subAssigneeList.length === 0) {
                            if (Array.isArray(task.assignees) && task.assignees.length > 0) {
                                subAssigneeList = [(task.assignees[0]._id || task.assignees[0]).toString()];
                            } else if (task.createdBy) {
                                subAssigneeList = [(task.createdBy._id || task.createdBy).toString()];
                            }
                        }

                        subAssigneeList.forEach(subAssigneeId => {
                            usersWithSubtasks.add(subAssigneeId);
                            const isMainAssignee = Array.isArray(task.assignees) && task.assignees.some(a => (a._id || a).toString() === subAssigneeId);
                            accumulateForUser(subAssigneeId, isMainAssignee ? 'assignee' : 'collaborator', s);
                        });
                    }
                });
            }

            // Đối với công việc cha:
            // 1. Nếu công việc KHÔNG có việc con: tích lũy công việc cha cho tất cả người chủ trì và phối hợp
            // 2. Nếu công việc CÓ việc con: chỉ tích lũy công việc cha cho những người tham gia mà KHÔNG phụ trách việc con cụ thể nào
            if (Array.isArray(task.assignees) && task.assignees.length > 0) {
                task.assignees.forEach(a => {
                    const id = (a._id || a).toString();
                    if (!hasSubtasks || !usersWithSubtasks.has(id)) {
                        accumulateForUser(id, 'assignee', null);
                    }
                });
            } else if (task.createdBy) {
                const creatorId = (task.createdBy._id || task.createdBy).toString();
                if (!hasSubtasks || !usersWithSubtasks.has(creatorId)) {
                    accumulateForUser(creatorId, 'assignee', null);
                }
            }

            if (Array.isArray(task.collaborators)) {
                task.collaborators.forEach(c => {
                    const id = (c._id || c).toString();
                    if (!hasSubtasks || !usersWithSubtasks.has(id)) {
                        accumulateForUser(id, 'collaborator', null);
                    }
                });
            }
        });

        // Tính điểm tổng kết theo Phụ lục 4
        const userStats = Object.values(userStatsMap)
            .filter(stat => {
                if (stat.totalTasks <= 0) return false;
                const u = stat.user;
                if (!u || !u.role) return false;
                if (u.email && u.email.toLowerCase() === 'qlvb@nsgpc.edu.vn') return false;
                return true;
            })
            .map(stat => {
                const valA = Number(stat.totalMaxPossibleScore.toFixed(2));
                const valB = Number(stat.totalActualScore.toFixed(2));

                // KPI Thang 70 theo Phụ lục 4: (B / A) * 70 (tối đa 70 điểm)
                const kpiScore70 = valA > 0 ? Number(Math.min(70, (valB / valA) * 70).toFixed(1)) : 0;
                // KPI Thang 100 tương đương: (B / A) * 100 (tối đa 100)
                const kpiScore100 = valA > 0 ? Math.min(100, Math.round((valB / valA) * 100)) : 0;

                // Xếp loại theo Phụ lục 4:
                // Hạng A (Xuất sắc): KPI >= 63 (hoặc >= 90%)
                // Hạng B (Tốt): 52.5 <= KPI < 63 (hoặc 75% - 89%)
                // Hạng C (Đạt): 35 <= KPI < 52.5 (hoặc 50% - 74%)
                // Hạng D (Chưa đạt): KPI < 35 (hoặc < 50%)
                let rank = 'D';
                if (kpiScore70 >= 63) rank = 'A';
                else if (kpiScore70 >= 52.5) rank = 'B';
                else if (kpiScore70 >= 35) rank = 'C';

                const onTimeRate = (stat.onTimeTasks + stat.lateTasks) > 0 
                    ? Math.round((stat.onTimeTasks / (stat.onTimeTasks + stat.lateTasks)) * 100) 
                    : 0;

                const averageQualityScore = stat.evaluatedTasksCount > 0 
                    ? Math.round(stat.totalEvaluationScore / stat.evaluatedTasksCount) 
                    : null;

                return {
                    ...stat,
                    valueA: valA,
                    valueB: valB,
                    kpiScore70,
                    kpiScore100,
                    kpiScore: kpiScore100, // Tương thích ngược
                    rank,
                    onTimeRate,
                    averageQualityScore
                };
            });

        // Sắp xếp theo tiêu chuẩn Phụ lục 4:
        // 1. Điểm KPI Thang 70 cao nhất
        // 2. Điểm thưởng đề xuất cao hơn (Cột 11)
        // 3. Số nhiệm vụ vượt yêu cầu tiến độ/chất lượng nhiều hơn (Cột 10 - dấu X)
        // 4. Tổng điểm quy đổi thực tế (Giá trị B - đóng góp khối lượng lớn hơn)
        // 5. Số lượng công việc hoàn thành đúng hạn
        // 6. Tổng số nhiệm vụ đảm nhận
        userStats.sort((a, b) => {
            if (b.kpiScore70 !== a.kpiScore70) return b.kpiScore70 - a.kpiScore70;
            if ((b.totalBonusScore || 0) !== (a.totalBonusScore || 0)) return (b.totalBonusScore || 0) - (a.totalBonusScore || 0);
            if ((b.totalExceededTasks || 0) !== (a.totalExceededTasks || 0)) return (b.totalExceededTasks || 0) - (a.totalExceededTasks || 0);
            if ((b.valueB || 0) !== (a.valueB || 0)) return (b.valueB || 0) - (a.valueB || 0);
            if ((b.onTimeTasks || 0) !== (a.onTimeTasks || 0)) return (b.onTimeTasks || 0) - (a.onTimeTasks || 0);
            return (b.totalTasks || 0) - (a.totalTasks || 0);
        });

        // Overall summary statistics
        const totalTasksCount = tasks.length;
        const totalCompletedTasks = tasks.filter(t => t.status === 'DONE').length;
        const totalOnTimeTasks = tasks.filter(t => {
            if (t.status !== 'DONE') return false;
            const endOfDay = new Date(t.endDate);
            endOfDay.setHours(23, 59, 59, 999);
            let compTime = t.completedAt;
            if (!compTime) {
                if (Array.isArray(t.history)) {
                    const doneEntry = [...t.history].reverse().find(h => 
                        h.details && h.details.includes('Hoàn thành')
                    );
                    if (doneEntry && doneEntry.timestamp) compTime = doneEntry.timestamp;
                }
                if (!compTime) compTime = t.updatedAt;
            }
            const comp = new Date(compTime);
            return comp.getTime() <= endOfDay.getTime();
        }).length;
        const totalLateTasks = totalCompletedTasks - totalOnTimeTasks;
        const totalOverdueTasks = tasks.filter(t => {
            if (t.status === 'DONE') return false;
            const endOfDay = new Date(t.endDate);
            endOfDay.setHours(23, 59, 59, 999);
            return now.getTime() > endOfDay.getTime();
        }).length;
        const totalInProgressTasks = tasks.filter(t => {
            if (t.status === 'DONE') return false;
            const endOfDay = new Date(t.endDate);
            endOfDay.setHours(23, 59, 59, 999);
            return now.getTime() <= endOfDay.getTime();
        }).length;
        const overallOnTimeRate = totalCompletedTasks > 0 ? Math.round((totalOnTimeTasks / totalCompletedTasks) * 100) : 0;
        
        const overallKpi70Average = userStats.length > 0 
            ? Number((userStats.reduce((sum, u) => sum + (u.kpiScore70 || 0), 0) / userStats.length).toFixed(1))
            : 0;
        const overallKpiAverage = userStats.length > 0 
            ? Math.round(userStats.reduce((sum, u) => sum + (u.kpiScore100 || 0), 0) / userStats.length)
            : 0;
        const totalExceededTasks = userStats.reduce((sum, u) => sum + (u.totalExceededTasks || 0), 0);

        const responsePayload = {
            success: true,
            data: {
                summary: {
                    totalTasksCount,
                    totalCompletedTasks,
                    totalInProgressTasks,
                    totalOnTimeTasks,
                    totalLateTasks,
                    totalOverdueTasks,
                    overallOnTimeRate,
                    overallKpi70Average,
                    overallKpiAverage,
                    totalExceededTasks,
                    totalUsersCount: userStats.length
                },
                leaderboard: userStats
            }
        };

        if (kpiCacheKey) {
            if (kpiStatsCache.size >= 100) {
                const oldestKey = kpiStatsCache.keys().next().value;
                kpiStatsCache.delete(oldestKey);
            }
            kpiStatsCache.set(kpiCacheKey, { ts: Date.now(), payload: responsePayload });
        }

        res.status(200).json(responsePayload);
    } catch (error) {
        console.error("Error calculating KPI stats:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};

const deleteTask = async (req, res) => {
    try {
        const { taskId } = req.params;
        
        const existingTask = await Task.findById(taskId);
        if (!existingTask) {
            return res.status(404).json({ success: false, message: "Task not found" });
        }
        
        const requestUserId = req.user ? req.user._id.toString() : null;
        const isStrictManager = ['admin', 'manager'].includes(req.user?.role || '');
        const taskCreatorId = (existingTask.createdBy?._id || existingTask.createdBy).toString();
        if (requestUserId && taskCreatorId !== requestUserId && !isStrictManager) {
            return res.status(403).json({ success: false, message: "Chỉ người tạo công việc hoặc Manager mới có quyền xóa công việc này." });
        }

        if (existingTask.status === 'DONE') {
            return res.status(400).json({ success: false, message: "Công việc đã hoàn thành, không thể xóa." });
        }

        await Task.findByIdAndDelete(taskId);

        // Nếu task này liên kết với một đầu việc trong Kế hoạch quý, cập nhật un-link để đầu việc không bị trỏ sai
        if (existingTask.quarterlyPlanItem) {
            await QuarterlyPlanItem.findByIdAndUpdate(existingTask.quarterlyPlanItem, {
                $unset: { createdTaskId: "" }
            }).catch(e => console.error("Error unlinking quarterly plan item:", e));
        } else {
            await QuarterlyPlanItem.updateMany(
                { createdTaskId: taskId },
                { $unset: { createdTaskId: "" } }
            ).catch(e => console.error("Error unlinking quarterly plan items:", e));
        }

        res.status(200).json({ success: true, message: "Task deleted successfully" });
    } catch (error) {
        console.error("Error deleting task:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};

const addSubtask = async (req, res) => {
    try {
        const { taskId } = req.params;
        const { title, assignee, assignees, startDate, endDate, status } = req.body;

        if (!title || !title.trim()) {
            return res.status(400).json({ success: false, message: "Tiêu đề công việc con không được để trống." });
        }

        const existingTask = await Task.findById(taskId);
        if (!existingTask) {
            return res.status(404).json({ success: false, message: "Không tìm thấy công việc." });
        }

        if (existingTask.status === 'DONE') {
            return res.status(400).json({ success: false, message: "Công việc đã hoàn thành, không thể thêm công việc con mới." });
        }

        const updater = req.user ? req.user._id : null;
        const updaterId = updater ? updater.toString() : '';
        const currentUserRole = req.user ? req.user.role : '';
        const isTaskCreator = Boolean(existingTask.createdBy && updaterId && existingTask.createdBy.toString() === updaterId);
        const isMainAssignee = Array.isArray(existingTask.assignees) && existingTask.assignees.some(a => (a._id || a).toString() === updaterId);
        const isStrictManager = ['admin', 'manager'].includes(currentUserRole);
        if (updaterId && !isTaskCreator && !isStrictManager && !isMainAssignee) {
            return res.status(403).json({
                success: false,
                message: "Chỉ người tạo công việc, Manager hoặc người chủ trì chính mới được thêm công việc con."
            });
        }
        const newSubtask = normalizeSubtaskItem(
            { title: title.trim(), assignee, assignees, startDate, endDate, status: status || 'TODO' },
            updater
        );

        let assigneeNamesStr = '';
        if (newSubtask.assignees.length > 0) {
            const assignedUsers = await User.find({ _id: { $in: newSubtask.assignees } }).select('name').lean();
            if (assignedUsers.length > 0) {
                assigneeNamesStr = ` (Giao cho: ${assignedUsers.map(u => u.name).join(', ')})`;
            }
        }

        const historyDetail = `Thêm công việc con: "${newSubtask.title}"${assigneeNamesStr}`;
        newSubtask.history = [{
            action: 'Thêm việc con',
            user: updater,
            details: historyDetail,
            timestamp: new Date()
        }];

        const historyEntry = {
            action: 'Thêm việc con',
            user: updater,
            details: historyDetail,
            timestamp: new Date()
        };

        existingTask.subtasks.push(newSubtask);
        existingTask.collaborators = syncCollaboratorsWithSubtasks(existingTask.assignees, existingTask.collaborators, existingTask.subtasks);
        existingTask.history.push(historyEntry);
        await existingTask.save();

        // Gửi thông báo cho các thành viên được giao việc con (trừ chính người tạo)
        try {
            const updaterStr = updater ? updater.toString() : '';
            const notifyIds = newSubtask.assignees.filter(id => id !== updaterStr);
            if (notifyIds.length > 0) {
                const creatorName = req.user?.name || "Lãnh đạo / Người giao việc";
                const notifs = notifyIds.map(recId => ({
                    recipient: recId,
                    sender: updater,
                    type: "TASK_ASSIGNED",
                    title: "Bạn được phân công công việc con mới",
                    message: `${creatorName} đã giao cho bạn công việc con "${newSubtask.title}" thuộc công việc "${existingTask.title}".`,
                    task: existingTask._id,
                    link: `/schedule?taskId=${existingTask._id}`,
                    isRead: false,
                    isPopupShown: false,
                    metadata: {
                        taskId: existingTask._id,
                        taskTitle: existingTask.title,
                        subtaskTitle: newSubtask.title,
                        creatorName,
                    }
                }));
                await Notification.insertMany(notifs);
                try {
                    const zaloOAService = require('../services/zaloOA.service');
                    zaloOAService.notifyTaskEvent({
                        title: existingTask.title,
                        statusText: `Phân công việc con mới: "${newSubtask.title}"`,
                        actorName: creatorName,
                        deadline: newSubtask.endDate ? new Date(newSubtask.endDate).toLocaleDateString('vi-VN') : '',
                        recipientUsers: notifyIds,
                        taskId: existingTask._id,
                    }).catch(() => {});
                } catch (_) {}
            }
        } catch (notifyErr) {
            console.error("Lỗi tạo thông báo khi thêm việc con:", notifyErr);
        }

        const populatedTask = await populateTaskFields(Task.findById(existingTask._id));

        res.status(201).json({ success: true, message: "Thêm công việc con thành công", data: populatedTask });
    } catch (error) {
        console.error("Error adding subtask:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};

const updateSubtask = async (req, res) => {
    try {
        const { taskId, subtaskId } = req.params;
        const {
            title,
            assignee,
            assignees,
            startDate,
            endDate,
            status,
            myStatus,
            myResultReport,
            targetUserId,
            assigneeStatuses: reqAssigneeStatuses,
            confirmAllDone
        } = req.body;

        const existingTask = await Task.findById(taskId);
        if (!existingTask) {
            return res.status(404).json({ success: false, message: "Không tìm thấy công việc." });
        }

        if (existingTask.status === 'DONE') {
            return res.status(400).json({ success: false, message: "Công việc đã hoàn thành, không thể chỉnh sửa công việc con." });
        }

        const subtask = existingTask.subtasks.id(subtaskId);
        if (!subtask) {
            return res.status(404).json({ success: false, message: "Không tìm thấy công việc con." });
        }

        const updater = req.user ? req.user._id : null;
        const updaterId = updater ? updater.toString() : '';
        const currentUserRole = req.user ? req.user.role : '';
        const statusLabels = { 'TODO': 'Chưa làm', 'IN_PROGRESS': 'Đang làm', 'DONE': 'Hoàn thành' };
        const historyDetails = [];

        // Kiểm tra quyền quản trị công việc con
        let isUpdaterBGH = currentUserRole === 'bgh';
        if (!isUpdaterBGH && req.user && req.user.department) {
            const updaterDept = await Department.findById(req.user.department).select("departmentCode departmentName").lean();
            if (updaterDept && (updaterDept.departmentCode === 'BGH' || (updaterDept.departmentName && updaterDept.departmentName.toLowerCase().includes('ban giám hiệu')))) {
                isUpdaterBGH = true;
            }
        }
        if (!isUpdaterBGH && req.user && req.user.position) {
            const updaterPos = await Position.findById(req.user.position).select("positionName abbreviation code").lean();
            if (updaterPos) {
                const pName = (updaterPos.positionName || '').toLowerCase();
                const pCode = (updaterPos.abbreviation || updaterPos.code || '').toUpperCase();
                const isFormer = pName.includes('nguyên') || pName.includes('cựu') || ['NHT', 'NPHT'].includes(pCode);
                if (!isFormer && (['HT', 'QHT', 'PHT'].includes(pCode) || pName.includes('quyền hiệu trưởng') || pName.includes('phó hiệu trưởng') || (pName.includes('hiệu trưởng') && !pName.includes('trợ lý') && !pName.includes('thư ký')))) {
                    isUpdaterBGH = true;
                }
            }
        }

        const isTaskCreator = Boolean(existingTask.createdBy && updaterId && existingTask.createdBy.toString() === updaterId);
        const isSubCreator = Boolean(subtask.createdBy && updaterId && subtask.createdBy.toString() === updaterId);
        const isMainAssignee = Array.isArray(existingTask.assignees) && existingTask.assignees.some(a => (a._id || a).toString() === updaterId);
        const isManagerRole = ['admin', 'manager'].includes(currentUserRole) || isUpdaterBGH;
        const canOverrideAll = isTaskCreator || isSubCreator || isMainAssignee || isManagerRole;

        let isUpdaterCapTruong = false;
        if (!isManagerRole && (currentUserRole === 'captruong' || currentUserRole === 'staff')) {
            isUpdaterCapTruong = true;
        }

        const canUpdateSubMember = async (memberIdStr) => {
            const cleanTarget = String(memberIdStr);
            if (cleanTarget === updaterId) return true;
            if (canOverrideAll) return true;
            if (isUpdaterCapTruong && req.user?.department) {
                const targetUserObj = await User.findById(cleanTarget).select("role department").lean();
                if (targetUserObj && targetUserObj.department) {
                    const sameDept = targetUserObj.department.toString() === req.user.department.toString();
                    const isSubordinate = ['cappho', 'chuyenvien', 'gv-cv', 'gv-vc', 'user', 'staff'].includes(targetUserObj.role || '');
                    if (sameDept && isSubordinate) return true;
                }
            }
            return false;
        };

        const isStrictAdminManager = ['admin', 'manager'].includes(currentUserRole);

        if (title && title.trim() !== subtask.title) {
            if (!isTaskCreator && !isStrictAdminManager && !isMainAssignee) {
                return res.status(403).json({
                    success: false,
                    message: "Bạn không có quyền đổi tên công việc con."
                });
            }
            historyDetails.push(`Đổi tên việc con từ "${subtask.title}" sang "${title.trim()}"`);
            subtask.title = title.trim();
        }

        // Cập nhật danh sách người thực hiện (hỗ trợ cả mảng assignees mới và field đơn assignee cũ)
        const oldSubAssignees = getSubtaskAssigneeIds(subtask);
        let effectiveSubAssignees = [...oldSubAssignees];

        if (assignees !== undefined || assignee !== undefined) {
            const requestedSubAssignees = getSubtaskAssigneeIds({ assignees, assignee });
            const removedSubAssignees = oldSubAssignees.filter(id => !requestedSubAssignees.includes(id));
            const addedSubAssignees = requestedSubAssignees.filter(id => !oldSubAssignees.includes(id));

            if (removedSubAssignees.length > 0 && !isTaskCreator && !isStrictAdminManager) {
                return res.status(403).json({
                    success: false,
                    message: "Chỉ người tạo công việc hoặc Manager mới có quyền xóa người thực hiện khỏi công việc con."
                });
            }
            if (addedSubAssignees.length > 0 && !isTaskCreator && !isStrictAdminManager && !isMainAssignee) {
                return res.status(403).json({
                    success: false,
                    message: "Bạn không có quyền thêm hoặc thay đổi người thực hiện công việc con."
                });
            }

            effectiveSubAssignees = requestedSubAssignees;
            const oldSorted = [...oldSubAssignees].sort();
            const newSorted = [...effectiveSubAssignees].sort();
            if (JSON.stringify(oldSorted) !== JSON.stringify(newSorted)) {
                if (effectiveSubAssignees.length > 0) {
                    const assignedUsers = await User.find({ _id: { $in: effectiveSubAssignees } }).select('name').lean();
                    historyDetails.push(`Phân công việc con "${subtask.title}" cho: ${assignedUsers.map(u => u.name).join(', ')}`);
                } else {
                    historyDetails.push(`Bỏ phân công việc con "${subtask.title}"`);
                }
            }
            subtask.assignees = effectiveSubAssignees;
            subtask.assignee = effectiveSubAssignees[0] || null;
        } else {
            // Đảm bảo field assignees được đồng bộ nếu là dữ liệu cũ chỉ có assignee
            subtask.assignees = effectiveSubAssignees;
        }

        if (startDate !== undefined) {
            subtask.startDate = startDate ? new Date(startDate) : null;
        }
        if (endDate !== undefined) {
            subtask.endDate = endDate ? new Date(endDate) : null;
        }

        // Chuẩn hóa danh sách trạng thái từng thành viên của công việc con (subtask.assigneeStatuses)
        const now = new Date();
        let currentSubStatuses = Array.isArray(subtask.assigneeStatuses)
            ? subtask.assigneeStatuses.map(s => ({
                user: (s.user?._id || s.user).toString(),
                status: s.status || 'TODO',
                resultReport: s.resultReport || '',
                completedAt: s.completedAt || null,
                updatedAt: s.updatedAt || now
            }))
            : [];

        effectiveSubAssignees.forEach(uid => {
            if (!currentSubStatuses.some(s => s.user === uid)) {
                currentSubStatuses.push({
                    user: uid,
                    status: subtask.status === 'DONE' ? 'DONE' : 'TODO',
                    resultReport: '',
                    completedAt: subtask.status === 'DONE' ? (subtask.completedAt || now) : null,
                    updatedAt: now
                });
            }
        });
        currentSubStatuses = currentSubStatuses.filter(s => effectiveSubAssignees.includes(s.user));

        const oldSubStatus = subtask.status;
        let indivCompletedNow = false;
        let indivCompletedActorName = req.user?.name || "Người thực hiện";

        // 1. Xác nhận hoàn thành cho tất cả thành viên việc con
        if (confirmAllDone && canOverrideAll && effectiveSubAssignees.length > 0) {
            currentSubStatuses.forEach(s => {
                s.status = 'DONE';
                if (!s.completedAt) s.completedAt = now;
                if (myResultReport !== undefined && s.user === updaterId) {
                    s.resultReport = String(myResultReport).trim();
                }
                s.updatedAt = now;
            });
            historyDetails.push(`Việc con "${subtask.title}": Xác nhận hoàn thành cho tất cả ${effectiveSubAssignees.length} thành viên`);
        }
        // 2. Cập nhật tiến độ / báo cáo kết quả cho 1 thành viên cụ thể (myStatus / targetUserId / myResultReport)
        else if (myStatus !== undefined || myResultReport !== undefined) {
            const actUserId = targetUserId ? String(targetUserId) : updaterId;
            const entry = currentSubStatuses.find(s => s.user === actUserId);
            if (entry) {
                const allowed = await canUpdateSubMember(actUserId);
                if (!allowed) {
                    return res.status(403).json({
                        success: false,
                        message: "Bạn không có quyền cập nhật kết quả công việc con của thành viên khác."
                    });
                }
                const targetUserObj = actUserId === updaterId
                    ? { name: req.user?.name || 'Thành viên' }
                    : await User.findById(actUserId).select('name').lean();
                const memberName = targetUserObj?.name || 'Thành viên';

                const nextSt = myStatus !== undefined ? myStatus : entry.status;
                const nextRep = myResultReport !== undefined ? String(myResultReport).trim() : (entry.resultReport || '');
                const stDiff = nextSt !== entry.status;
                const repDiff = myResultReport !== undefined && nextRep !== (entry.resultReport || '');

                if (stDiff || repDiff) {
                    const prevStLabel = statusLabels[entry.status] || entry.status;
                    const nextStLabel = statusLabels[nextSt] || nextSt;
                    if (stDiff && nextSt === 'DONE') {
                        indivCompletedNow = true;
                        indivCompletedActorName = memberName;
                    }
                    entry.status = nextSt;
                    entry.resultReport = nextRep;
                    entry.updatedAt = now;
                    if (stDiff) {
                        entry.completedAt = nextSt === 'DONE' ? now : null;
                    }

                    const repSuffix = nextRep ? ` (Báo cáo kết quả: "${nextRep}")` : '';
                    if (stDiff) {
                        historyDetails.push(`Việc con "${subtask.title}": ${memberName} chuyển tiến độ từ "${prevStLabel}" sang "${nextStLabel}"${repSuffix}`);
                    } else {
                        historyDetails.push(`Việc con "${subtask.title}": ${memberName} cập nhật báo cáo kết quả: "${nextRep}"`);
                    }
                }
            }
        }
        // 3. Cập nhật hàng loạt từ mảng assigneeStatuses
        else if (Array.isArray(reqAssigneeStatuses)) {
            for (const r of reqAssigneeStatuses) {
                const rUserId = (r.user?._id || r.user || '').toString();
                const target = currentSubStatuses.find(s => s.user === rUserId);
                if (!target) continue;
                const newSt = r.status || target.status;
                const newRep = r.resultReport !== undefined ? String(r.resultReport).trim() : (target.resultReport || '');
                const stDiff = target.status !== newSt;
                const repDiff = r.resultReport !== undefined && newRep !== (target.resultReport || '');

                if (stDiff || repDiff) {
                    const allowed = await canUpdateSubMember(rUserId);
                    if (allowed) {
                        const targetUserObj = await User.findById(rUserId).select('name').lean();
                        const targetName = targetUserObj?.name || 'Thành viên';
                        const prevStLabel = statusLabels[target.status] || target.status;
                        const nextStLabel = statusLabels[newSt] || newSt;
                        if (stDiff && newSt === 'DONE') {
                            indivCompletedNow = true;
                            indivCompletedActorName = targetName;
                        }
                        target.status = newSt;
                        target.resultReport = newRep;
                        target.updatedAt = now;
                        if (stDiff) {
                            target.completedAt = newSt === 'DONE' ? now : null;
                        }
                        const repSuffix = newRep ? ` (Báo cáo kết quả: "${newRep}")` : '';
                        if (stDiff) {
                            historyDetails.push(`Việc con "${subtask.title}": Cập nhật tiến độ của ${targetName} từ "${prevStLabel}" sang "${nextStLabel}"${repSuffix}`);
                        } else {
                            historyDetails.push(`Việc con "${subtask.title}": Cập nhật báo cáo kết quả của ${targetName}: "${newRep}"`);
                        }
                    }
                }
            }
        }
        // 4. Cập nhật qua field `status` tổng thể
        else if (status !== undefined) {
            if (effectiveSubAssignees.length > 1) {
                if (canOverrideAll && (status === 'DONE' || status === 'TODO')) {
                    currentSubStatuses.forEach(s => {
                        if (s.status !== status) {
                            s.status = status;
                            s.completedAt = status === 'DONE' ? (s.completedAt || now) : null;
                            s.updatedAt = now;
                        }
                    });
                    historyDetails.push(`Việc con "${subtask.title}": Chuyển trạng thái tất cả thành viên sang "${statusLabels[status] || status}"`);
                } else {
                    const myEntry = currentSubStatuses.find(s => s.user === updaterId);
                    if (myEntry && myEntry.status !== status) {
                        const prevLabel = statusLabels[myEntry.status] || myEntry.status;
                        const nextLabel = statusLabels[status] || status;
                        if (status === 'DONE') {
                            indivCompletedNow = true;
                            indivCompletedActorName = req.user?.name || 'Thành viên';
                        }
                        myEntry.status = status;
                        myEntry.completedAt = status === 'DONE' ? now : null;
                        myEntry.updatedAt = now;
                        historyDetails.push(`Việc con "${subtask.title}": ${req.user?.name || 'Thành viên'} chuyển tiến độ từ "${prevLabel}" sang "${nextLabel}"`);
                    }
                }
            } else if (effectiveSubAssignees.length === 1) {
                const onlyUid = effectiveSubAssignees[0];
                const allowed = await canUpdateSubMember(onlyUid);
                if (!allowed) {
                    return res.status(403).json({
                        success: false,
                        message: "Bạn không có quyền thay đổi trạng thái công việc con này."
                    });
                }
                const onlyEntry = currentSubStatuses[0];
                if (onlyEntry && onlyEntry.status !== status) {
                    onlyEntry.status = status;
                    onlyEntry.completedAt = status === 'DONE' ? now : null;
                    onlyEntry.updatedAt = now;
                }
            }
        }

        // Tính toán lại trạng thái tổng thể của việc con dựa trên tiến độ từng thành viên
        let computedSubStatus = subtask.status;
        if (effectiveSubAssignees.length > 1) {
            const allDone = currentSubStatuses.length > 0 && currentSubStatuses.every(s => s.status === 'DONE');
            const allTodo = currentSubStatuses.length > 0 && currentSubStatuses.every(s => s.status === 'TODO');
            computedSubStatus = allDone ? 'DONE' : (allTodo ? 'TODO' : 'IN_PROGRESS');
        } else if (effectiveSubAssignees.length === 1 && currentSubStatuses[0]) {
            computedSubStatus = currentSubStatuses[0].status;
        } else if (status) {
            computedSubStatus = status;
        }

        subtask.assigneeStatuses = currentSubStatuses;
        if (computedSubStatus !== oldSubStatus) {
            subtask.status = computedSubStatus;
            subtask.completedAt = computedSubStatus === 'DONE' ? (subtask.completedAt || now) : null;
            if (effectiveSubAssignees.length <= 1 || !historyDetails.some(d => d.includes('Trạng thái chung'))) {
                historyDetails.push(`Việc con "${subtask.title}": Trạng thái chung chuyển từ "${statusLabels[oldSubStatus] || oldSubStatus}" sang "${statusLabels[computedSubStatus] || computedSubStatus}"`);
            }
        }

        const isCompletedNow = subtask.status === 'DONE' && oldSubStatus !== 'DONE';

        if (historyDetails.length > 0) {
            const joinedDetails = historyDetails.join('; ');
            if (!Array.isArray(subtask.history)) subtask.history = [];
            subtask.history.push({
                action: 'Cập nhật việc con',
                user: updater,
                details: joinedDetails,
                timestamp: now
            });
            existingTask.history.push({
                action: 'Cập nhật việc con',
                user: updater,
                details: joinedDetails,
                timestamp: now
            });
        }

        existingTask.collaborators = syncCollaboratorsWithSubtasks(existingTask.assignees, existingTask.collaborators, existingTask.subtasks);
        await existingTask.save();

        // Gửi thông báo cho Người giao việc và Người phụ trách chính khi việc con hoàn thành (cá nhân hoặc toàn bộ)
        if (isCompletedNow || indivCompletedNow) {
            try {
                const recipientSet = new Set();

                // 1. Người giao việc chính (task.createdBy)
                if (existingTask.createdBy) {
                    recipientSet.add(existingTask.createdBy.toString());
                }

                // 2. Người phụ trách chính (task.assignees)
                if (Array.isArray(existingTask.assignees)) {
                    existingTask.assignees.forEach(a => {
                        const id = (a?._id || a)?.toString();
                        if (id) recipientSet.add(id);
                    });
                }

                // 3. Người tạo việc con (nếu có)
                if (subtask.createdBy) {
                    recipientSet.add(subtask.createdBy.toString());
                }

                // Loại trừ người vừa thao tác
                if (updater) {
                    recipientSet.delete(updater.toString());
                }

                const recipientIds = Array.from(recipientSet);
                if (recipientIds.length > 0) {
                    const performerName = indivCompletedActorName || req.user?.name || "Người thực hiện";
                    const titleStr = isCompletedNow
                        ? 'Công việc con đã hoàn thành'
                        : 'Thành viên đã hoàn thành phần việc con';
                    const msgStr = isCompletedNow
                        ? `${performerName} đã hoàn thành công việc con "${subtask.title}" thuộc công việc "${existingTask.title}".`
                        : `${performerName} đã hoàn thành phần việc của mình trong công việc con "${subtask.title}" thuộc công việc "${existingTask.title}".`;

                    const notificationsToInsert = recipientIds.map(recId => ({
                        recipient: recId,
                        sender: updater,
                        type: 'SUBTASK_COMPLETED',
                        title: titleStr,
                        message: msgStr,
                        task: existingTask._id,
                        subtaskId: subtask._id,
                        link: `/schedule?taskId=${existingTask._id}`,
                        isRead: false,
                        isPopupShown: false,
                        metadata: {
                            taskId: existingTask._id,
                            taskTitle: existingTask.title,
                            subtaskId: subtask._id,
                            subtaskTitle: subtask.title,
                            performerName,
                            completedAt: now
                        }
                    }));

                    await Notification.insertMany(notificationsToInsert);
                    try {
                        const zaloOAService = require('../services/zaloOA.service');
                        zaloOAService.notifyTaskEvent({
                            title: existingTask.title,
                            statusText: titleStr,
                            actorName: performerName,
                            details: msgStr,
                            recipientUsers: recipientIds,
                            taskId: existingTask._id,
                        }).catch(() => {});
                    } catch (_) {}
                }
            } catch (notifyErr) {
                console.error("Lỗi tạo thông báo khi hoàn thành việc con:", notifyErr);
            }
        }

        const populatedTask = await populateTaskFields(Task.findById(existingTask._id));

        res.status(200).json({ success: true, message: "Cập nhật công việc con thành công", data: populatedTask });
    } catch (error) {
        console.error("Error updating subtask:", error);
        res.status(500).json({ success: false, message: "Server Error", error: error.message });
    }
};

const deleteSubtask = async (req, res) => {
    try {
        const { taskId, subtaskId } = req.params;

        const existingTask = await Task.findById(taskId);
        if (!existingTask) {
            return res.status(404).json({ success: false, message: "Không tìm thấy công việc." });
        }

        if (existingTask.status === 'DONE') {
            return res.status(400).json({ success: false, message: "Công việc đã hoàn thành, không thể xóa công việc con." });
        }

        const subtask = existingTask.subtasks.id(subtaskId);
        if (!subtask) {
            return res.status(404).json({ success: false, message: "Không tìm thấy công việc con." });
        }

        const updater = req.user ? req.user._id : null;
        const updaterId = updater ? updater.toString() : '';
        const isTaskCreator = Boolean(existingTask.createdBy && updaterId && existingTask.createdBy.toString() === updaterId);
        const isStrictManager = ['admin', 'manager'].includes(req.user?.role || '');
        if (updaterId && !isTaskCreator && !isStrictManager) {
            return res.status(403).json({
                success: false,
                message: "Chỉ người tạo công việc hoặc Manager mới có quyền xóa công việc con."
            });
        }
        const deletedTitle = subtask.title;

        existingTask.subtasks.pull(subtaskId);
        existingTask.history.push({
            action: 'Xóa việc con',
            user: updater,
            details: `Xóa công việc con: "${deletedTitle}"`,
            timestamp: new Date()
        });

        await existingTask.save();

        const populatedTask = await populateTaskFields(Task.findById(existingTask._id));

        res.status(200).json({ success: true, message: "Đã xóa công việc con", data: populatedTask });
    } catch (error) {
        console.error("Error deleting subtask:", error);
        res.status(500).json({ success: false, message: "Lỗi xóa công việc con", error: error.message });
    }
};

/**
 * Import nhiều công việc từ file Excel (Bulk Create Tasks)
 */
const bulkCreateTasks = async (req, res) => {
    try {
        const createdBy = req.user ? req.user._id : req.body.createdBy;
        const { tasks } = req.body;

        if (!Array.isArray(tasks) || tasks.length === 0) {
            return res.status(400).json({ success: false, message: "Danh sách công việc nhập vào trống" });
        }

        const createdTasks = [];
        const allAssignedRecipients = new Set();

        for (const t of tasks) {
            if (!t.title || !t.title.trim()) continue;

            const taskType = t.taskType === 'URGENT' ? 'URGENT' : 'REGULAR';
            const baseScore = t.baseScore !== undefined ? Number(t.baseScore) : (taskType === 'URGENT' ? 12 : 10);
            const difficultyRate = t.difficultyRate !== undefined ? Number(t.difficultyRate) : 1.0;
            const assignees = Array.isArray(t.assignees) && t.assignees.length > 0 ? t.assignees : (createdBy ? [createdBy] : []);
            let collaborators = Array.isArray(t.collaborators) ? t.collaborators : [];
            const subtasks = Array.isArray(t.subtasks)
                ? t.subtasks.map(s => normalizeSubtaskItem(s, createdBy)).filter(s => s.title)
                : [];

            collaborators = syncCollaboratorsWithSubtasks(assignees, collaborators, subtasks);

            const initialAssigneeStatuses = assignees.map(a => ({
                user: a._id || a,
                status: t.status || 'TODO',
                completedAt: t.status === 'DONE' ? new Date() : null,
                updatedAt: new Date()
            }));

            const newTask = new Task({
                title: t.title.trim(),
                description: t.description || '',
                notes: t.notes || '',
                startDate: t.startDate ? new Date(t.startDate) : new Date(),
                endDate: t.endDate ? new Date(t.endDate) : new Date(),
                assignees,
                assigneeStatuses: initialAssigneeStatuses,
                collaborators,
                subtasks,
                files: [],
                priority: t.priority || 'NORMAL',
                status: t.status || 'TODO',
                taskType,
                baseScore,
                outputResult: t.outputResult ? String(t.outputResult).trim() : '',
                focusAxis: t.focusAxis ? String(t.focusAxis).trim() : '',
                difficultyRate,
                createdBy,
                history: [{
                    action: 'Import Excel',
                    user: createdBy,
                    details: subtasks.length > 0 
                        ? `Import từ file Excel kèm ${subtasks.length} công việc con` 
                        : 'Import từ file Excel',
                    timestamp: new Date()
                }]
            });

            await newTask.save();
            createdTasks.push(newTask);

            // Ghi nhận người nhận thông báo
            assignees.forEach(a => {
                if (a.toString() !== createdBy.toString()) allAssignedRecipients.add(a.toString());
            });
            collaborators.forEach(c => {
                if (c.toString() !== createdBy.toString()) allAssignedRecipients.add(c.toString());
            });
        }

        // Tạo thông báo trong hệ thống cho người nhận
        if (allAssignedRecipients.size > 0 && createdTasks.length > 0) {
            try {
                const creatorUser = await User.findById(createdBy).select("name");
                const creatorName = creatorUser?.name || "Lãnh đạo / Quản trị viên";
                const notifs = Array.from(allAssignedRecipients).map(recId => ({
                    recipient: recId,
                    sender: createdBy,
                    type: "TASK_ASSIGNED",
                    title: `Bạn được giao ${createdTasks.length} công việc mới (Import Excel)`,
                    message: `${creatorName} đã phân công bạn trong đợt nhập công việc mới (${createdTasks.length} việc). Vui lòng kiểm tra lịch làm việc.`,
                    link: `/schedule/all`,
                    isRead: false,
                    isPopupShown: false,
                    metadata: { count: createdTasks.length, creatorName }
                }));
                await Notification.insertMany(notifs);
                try {
                    const zaloOAService = require('../services/zaloOA.service');
                    zaloOAService.notifyTaskEvent({
                        title: `Đợt giao ${createdTasks.length} công việc mới (Import Excel)`,
                        statusText: `Bạn được phân công trong ${createdTasks.length} công việc mới`,
                        actorName: creatorName,
                        recipientUsers: Array.from(allAssignedRecipients),
                    }).catch(() => {});
                } catch (_) {}
            } catch (notifErr) {
                console.error("Lỗi tạo thông báo bulkCreateTasks:", notifErr);
            }
        }

        res.status(201).json({
            success: true,
            message: `Nhập thành công ${createdTasks.length} công việc từ file Excel`,
            data: createdTasks
        });
    } catch (error) {
        console.error("Error bulkCreateTasks:", error);
        res.status(500).json({ success: false, message: "Lỗi khi nhập công việc từ file", error: error.message });
    }
};

module.exports = {
    createTask,
    getTasks,
    updateTask,
    evaluateTask,
    getKpiStats,
    deleteTask,
    addSubtask,
    updateSubtask,
    deleteSubtask,
    bulkCreateTasks
};
