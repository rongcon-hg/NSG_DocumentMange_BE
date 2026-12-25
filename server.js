// Thiết lập múi giờ Việt Nam (UTC+7) cho toàn bộ hệ thống
process.env.TZ = 'Asia/Ho_Chi_Minh';

const express = require('express');
require('dotenv').config();
const path = require('path');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const app = express();
app.set('trust proxy', 1);
const port = process.env.PORT || 8888;
const hostname = process.env.HOST_NAME;

const connection = require('./src/config/db');
const mongoose = require('mongoose');
const cookieParser = require("cookie-parser");  
const cors = require("cors");
const compression = require("compression");

// Ẩn thông tin nền tảng Express
app.disable('x-powered-by');

// Security Headers bảo vệ chống tấn công web
app.use(
  helmet({
    crossOriginResourcePolicy: false,
    hidePoweredBy: true,
    xssFilter: true,
    noSniff: true,
    frameguard: { action: 'sameorigin' },
  })
);

// Compress API responses (bỏ qua định dạng nhị phân/PDF/ZIP đã nén sẵn để tránh tốn RAM zlib buffer)
app.use(
  compression({
    filter: (req, res) => {
      if (req.headers['x-no-compression']) return false;
      const contentType = String(res.getHeader('Content-Type') || '').toLowerCase();
      if (
        contentType.includes('application/pdf') ||
        contentType.includes('application/zip') ||
        contentType.includes('application/octet-stream') ||
        contentType.startsWith('image/') ||
        contentType.startsWith('video/') ||
        contentType.startsWith('audio/')
      ) {
        return false;
      }
      return compression.filter(req, res);
    },
  })
);

const corsOptions = {
    origin: [
      "http://localhost:5173", 
      "https://nsg-document-mange-fe.vercel.app",
      "https://qlvb.nsgpc.edu.vn",
      "https://qlvb.namsaigon.edu.vn"
    ],
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    credentials: true, // Allow sending cookies
    optionsSuccessStatus: 204,
    maxAge: 86400, // Cache CORS preflight trong 24h để giảm request OPTIONS
};
app.use(cors(corsOptions));

// Rate Limiting to prevent Brute-Force/DDoS (tách quota theo user đã xác thực để tránh các máy dùng chung IP trường bị 429 lẫn nhau)
const jwt = require('jsonwebtoken');
const { ipKeyGenerator } = rateLimit;
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 phút
  max: 5000, // Giới hạn 5000 requests / 15 phút mỗi user (hoặc mỗi IP nếu chưa đăng nhập)
  skip: (req) => req.method === 'OPTIONS',
  keyGenerator: (req) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.slice(7), process.env.ACCESS_TOKEN_SECRET);
        if (decoded?.userId) return `user:${decoded.userId}`;
      } catch (_) {
        // Token hết hạn hoặc không hợp lệ -> fallback theo IP
      }
    }
    return ipKeyGenerator(req.ip);
  },
  message: { success: false, message: "Hệ thống đang nhận quá nhiều yêu cầu, vui lòng thử lại sau ít phút." },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false }
});
app.use(limiter);

app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));



// Static file configuration
// app.use(express.static(path.join(__dirname, 'public')));

// Cookie parser middleware
app.use(cookieParser());

// Đường dẫn tải trực tiếp gói dịch vụ ký số USB Token
app.get(["/downloads/NSG_SignBridge.zip", "/downloads/NSG_SignBridge", "/NSG_SignBridge.zip"], (req, res) => {
    const fs = require("fs");
    const candidatePaths = [
        "/var/www/nsg-be/NSG_SignBridge.zip",
        path.join(__dirname, "NSG_SignBridge.zip"),
        path.join(__dirname, "../NSG_SignBridge.zip"),
        path.join(__dirname, "../NSG_DocumentMange_FE/public/downloads/NSG_SignBridge.zip")
    ];
    for (const p of candidatePaths) {
        if (fs.existsSync(p)) {
            res.setHeader("Content-Disposition", 'attachment; filename="NSG_SignBridge.zip"');
            res.setHeader("Content-Type", "application/zip");
            return res.sendFile(path.resolve(p));
        }
    }
    return res.status(404).send("File not found");
});

const authRoutes = require("./src/routes/authRoutes");
const departmentRoutes = require("./src/routes/departmentRoutes");
const positionRoutes = require("./src/routes/positionRoutes");
const uploadRoutes = require("./src/routes/uploadFile");
const docVariantRoutes = require("./src/routes/docVariantRoutes")
const replyDocRoutes = require("./src/routes/repliedDocRoutes");
const unitRoutes = require("./src/routes/unitRoutes");
const chartRoutes = require("./src/routes/chartRoutes")
const exportDocumentsToExcel =require('./src/routes/exportFile.Controller')
const statisticRoutes = require('./src/routes/statisticRoutes')
const googleRoutes = require('./src/routes/googleRouutes')
const taskRoutes = require('./src/routes/taskRoutes')
const chatbotConfigRoutes = require('./src/routes/chatbotConfig.routes');
const chatbotRoutes = require('./src/routes/chatbot.routes');
const driveConfigRoutes = require('./src/routes/driveConfig');
const driveRoutes = require('./src/routes/driveRoutes');
const backupRoutes = require("./src/routes/backupRoutes");
const signatureRoutes = require("./src/routes/signatureRoutes");
const smtpConfigRoutes = require("./src/routes/smtpConfig.routes");
const googleLoginConfigRoutes = require("./src/routes/googleLoginConfig.routes");
const emulationTitleRoutes = require("./src/routes/emulationTitle.routes");
const emulationDocumentTypeRoutes = require("./src/routes/emulationDocumentType.routes");
const emulationRegistrationRoutes = require("./src/routes/emulationRegistration.routes");
const emulationAchievementRoutes = require("./src/routes/emulationAchievement.routes");
const systemConfigRoutes = require("./src/routes/systemConfig.routes");
const notificationRoutes = require("./src/routes/notification.routes");
const trainingRegistrationRoutes = require("./src/routes/trainingRegistration.routes");
const onlineRecordRoutes = require("./src/routes/onlineRecord.routes");
const externalMenuRoutes = require("./src/routes/externalMenu.routes");
const focusAxisRoutes = require("./src/routes/focusAxis.routes");
const quarterlyTaskGroupRoutes = require("./src/routes/quarterlyTaskGroup.routes");

// Ensure DB connection is established before handling requests in Vercel Serverless
app.use(async (req, res, next) => {
    try {
        await connection();
        next();
    } catch (error) {
        res.status(500).json({ message: "Database connection failed", error: error.message });
    }
});

app.use('/authen', authRoutes);
app.use('/departments',departmentRoutes);
app.use('/positions', positionRoutes);
app.use('/documents',uploadRoutes);
app.use('/docVariants',docVariantRoutes);
app.use('/replyDoc',replyDocRoutes);
app.use('/units',unitRoutes);
app.use('/charts',chartRoutes);
app.use('/exports', exportDocumentsToExcel)
app.use('/statistics', statisticRoutes)
app.use('/google', googleRoutes);
app.use('/tasks', taskRoutes);
app.use('/chatbot-config', chatbotConfigRoutes);
app.use('/chatbot', chatbotRoutes);
app.use('/api/drive-config', driveConfigRoutes);
app.use('/api/drive', driveRoutes);
app.use('/api/backup', backupRoutes);
app.use('/api/signature', signatureRoutes);
app.use('/api/smtp-config', smtpConfigRoutes);
app.use('/api/google-login-config', googleLoginConfigRoutes);
app.use('/api/emulation/titles', emulationTitleRoutes);
app.use('/api/emulation/document-types', emulationDocumentTypeRoutes);
app.use('/api/emulation/registrations', emulationRegistrationRoutes);
app.use('/api/emulation/achievements', emulationAchievementRoutes);
app.use('/api/system-config', systemConfigRoutes);
app.use('/notifications', notificationRoutes);
app.use('/api/training/registrations', trainingRegistrationRoutes);
app.use('/api/online-records', onlineRecordRoutes);
app.use('/api/external-menus', externalMenuRoutes);
app.use('/api/focus-axes', focusAxisRoutes);
app.use('/api/quarterly-task-groups', quarterlyTaskGroupRoutes);
app.use('/quarterly-task-groups', quarterlyTaskGroupRoutes);
const recurringTaskRoutes = require('./src/routes/recurringTaskRoutes');
app.use('/api/recurring-tasks', recurringTaskRoutes);
app.use('/recurring-tasks', recurringTaskRoutes);
const workScheduleRoutes = require('./src/routes/workSchedule.routes');
app.use('/api/work-schedules', workScheduleRoutes);
app.use('/work-schedules', workScheduleRoutes);

// Handover Assistant routes
const handoverRoutes = require('./src/routes/handover.routes');
app.use('/api/handover', handoverRoutes);
app.use('/handover', handoverRoutes);

// Thread Discussion Comments routes
const commentRoutes = require('./src/routes/comment.routes');
app.use('/api/comments', commentRoutes);
app.use('/comments', commentRoutes);

// Zalo OA routes
const zaloOARoutes = require('./src/routes/zaloOA.routes');
app.use('/api/zalo', zaloOARoutes);
app.use('/zalo', zaloOARoutes);
const zaloOAService = require('./src/services/zaloOA.service');

// Digital Archiving (e-Archive) routes
const archiveRoutes = require('./src/routes/archive.routes');
app.use('/api/archives', archiveRoutes);
app.use('/archives', archiveRoutes);

// AI Document Drafter & Compliance routes
const aiDraftRoutes = require('./src/routes/aiDraft.routes');
app.use('/api/ai-draft', aiDraftRoutes);
app.use('/ai-draft', aiDraftRoutes);

// Legal Basis Database routes
const legalBasisRoutes = require('./src/routes/legalBasis.routes');
app.use('/api/legal-bases', legalBasisRoutes);
app.use('/legal-bases', legalBasisRoutes);

// Document Templates (Kho văn bản mẫu) routes
const documentTemplateRoutes = require('./src/routes/documentTemplate.routes');
app.use('/api/document-templates', documentTemplateRoutes);
app.use('/document-templates', documentTemplateRoutes);

// Quarterly Work Plan (Kế hoạch quý) routes
const quarterlyPlanRoutes = require('./src/routes/quarterlyPlan.routes');
app.use('/api/quarterly-plans', quarterlyPlanRoutes);
app.use('/quarterly-plans', quarterlyPlanRoutes);

// Paperless Meeting (Phòng họp không giấy tờ) routes
const meetingRoutes = require('./src/routes/meeting.routes');
app.use('/api/meetings', meetingRoutes);
app.use('/meetings', meetingRoutes);
// Digital Approval & Signature Workflow (Số hóa trình ký & ký số) routes
const approvalDocumentRoutes = require('./src/routes/approvalDocument.routes');
app.use('/api/approval-documents', approvalDocumentRoutes);
app.use('/approval-documents', approvalDocumentRoutes);

// Approval Workflows Configuration routes
const approvalWorkflowRoutes = require('./src/routes/approvalWorkflow.routes');
app.use('/api/approval-workflows', approvalWorkflowRoutes);
app.use('/approval-workflows', approvalWorkflowRoutes);

// Vehicle & Driver Management & Dispatch routes
const vehicleRoutes = require('./src/routes/vehicle.routes');
app.use('/api/vehicles', vehicleRoutes);
app.use('/vehicles', vehicleRoutes);

// Direct Private Messages (Tin nhắn cá nhân nội bộ) routes
const directMessageRoutes = require('./src/routes/directMessage.routes');
app.use('/api/messages', directMessageRoutes);
app.use('/messages', directMessageRoutes);

// Phụ lục 1B (Bản tự đánh giá cá nhân) routes
const phuLuc1BRoutes = require('./src/routes/phuLuc1B.routes');
app.use('/api/pl1b', phuLuc1BRoutes);
app.use('/pl1b', phuLuc1BRoutes);

// Leave Management (Quản lý nghỉ phép & AI trích xuất đơn) routes
const leaveManagementRoutes = require('./src/routes/leaveManagement.routes');
app.use('/api/leave-management', leaveManagementRoutes);
app.use('/leave-management', leaveManagementRoutes);

// Cron endpoint for Vercel
const cronRoutes = require('./src/routes/cronRoutes');
app.use('/api/cron', cronRoutes);

app.get("/test", (req, res) => {
  res.json({message: "Hello World! Backend is online successfully."});
});

// Middleware xử lý lỗi tập trung (Global Error Handler)
app.use((err, req, res, next) => {
  console.error('[Global Error]', err);
  if (res.headersSent) {
    return next(err);
  }
  return res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Lỗi máy chủ nội bộ',
  });
});

// Bắt các ngoại lệ không đồng bộ để tránh crash tiến trình Node.js
process.on('unhandledRejection', (reason, promise) => {
  console.error('[Process] Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception thrown:', err);
});

(async () => {
    try {
      await connection();
      zaloOAService.startBotPolling();

      // Tự động quét kiểm tra & sinh Công việc & Lịch công tác định kỳ khi server khởi động
      setTimeout(async () => {
        try {
          console.log(">>> [Startup] Tự động quét lịch công tác & công việc định kỳ...");
          await executeRecurringWorkSchedulesGeneration();
          await executeRecurringTasksGeneration();
        } catch (err) {
          console.error("Lỗi khi quét định kỳ lúc khởi động:", err);
        }
      }, 5000);

      // Chạy app.listen khi không phải môi trường serverless Vercel
      if (!process.env.VERCEL) {
        app.listen(port, () => {
          console.log(`Ứng dụng đang nghe trên cổng http://localhost:${port}`);
        });
      }
    } catch (error) {
      console.log(">>> lỗi kết nối đến db", error);
    }
})();

// --- RUN CRON JOBS LOCALLY ON VPS ---
const cron = require('node-cron');
const { executeTaskReminders, executeAutoBackup } = require('./src/service/TaskCron.service');
const { executeRecurringTasksGeneration } = require('./src/service/recurringTask.service');
const { executeRecurringWorkSchedulesGeneration } = require('./src/service/recurringWorkSchedule.service');
const { executeQuarterlyPlanReminders } = require('./src/service/quarterlyPlanCron.service');
const { autoUpdateEffectiveStatuses } = require('./src/controller/legalBasis.controller');
const { autoUpdateMeetingStatuses } = require('./src/controller/meeting.controller');
const { executeMeetingReminders } = require('./src/service/meetingReminder.service');

// Quét cập nhật trạng thái Bắt đầu và Kết thúc cuộc họp mỗi phút
cron.schedule('* * * * *', async () => {
    try {
        await autoUpdateMeetingStatuses();
    } catch (e) {
        console.error('Lỗi chạy Cron tự động cập nhật trạng thái cuộc họp:', e);
    }
});

// Quét nhắc lịch họp mỗi 5 phút (trước 1 ngày, trước 30 phút và khi bắt đầu)
cron.schedule('*/5 * * * *', async () => {
    try {
        await executeMeetingReminders();
    } catch (e) {
        console.error('Lỗi chạy Cron nhắc lịch họp:', e);
    }
});

// Chạy hàng ngày vào lúc 00:05 (Nhắc việc, Kế hoạch quý, Cập nhật hiệu lực căn cứ pháp luật & Sao lưu)
cron.schedule('5 0 * * *', async () => {
    console.log('--- Bắt đầu chạy Cron Jobs (Nhắc nhở & Backup) ---');
    await executeTaskReminders();
    await executeQuarterlyPlanReminders();
    await autoUpdateEffectiveStatuses();
    await executeMeetingReminders();
    await executeAutoBackup();
    console.log('--- Hoàn tất Cron Jobs ---');
}, { timezone: 'Asia/Ho_Chi_Minh' });

// Chạy hàng ngày vào lúc 06:30 sáng (Tự động sinh Công việc Định kỳ, Lịch công tác định kỳ & Nhắc việc Kế hoạch quý buổi sáng)
cron.schedule('30 6 * * *', async () => {
    console.log('--- Bắt đầu quét & sinh Công việc & Lịch công tác định kỳ hàng ngày (06:30) ---');
    await executeRecurringTasksGeneration();
    await executeRecurringWorkSchedulesGeneration();
    await executeQuarterlyPlanReminders();
    await autoUpdateEffectiveStatuses();
    await executeMeetingReminders();
    console.log('--- Hoàn tất sinh Công việc & Lịch công tác định kỳ ---');
}, { timezone: 'Asia/Ho_Chi_Minh' });

module.exports = app;
