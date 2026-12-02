const ApprovalDocument = require("../models/approvalDocument.model");
const User = require("../models/user.model");
const { google } = require("googleapis");
const { Readable } = require("stream");
const { authorize, getOrCreateMonthFolder, sanitizeFileName } = require("./uploadfile.Controller");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const libre = require("libreoffice-convert");
const { promisify } = require("util");
const libreConvert = promisify(libre.convert);
const QRCode = require("qrcode");

// Helper: Tải file từ Google Drive về Buffer
const getDriveFileBuffer = async (drive, fileId) => {
    const response = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
    return Buffer.from(response.data);
};

// Helper: Bỏ dấu tiếng Việt phục vụ vẽ văn bản PDF với StandardFonts (Helvetica)
const removeVietnameseTones = (str) => {
    if (!str) return "";
    str = String(str);
    str = str.replace(/à|á|ạ|ả|ã|â|ầ|ấ|ậ|ẩ|ẫ|ă|ằ|ắ|ặ|ẳ|ẵ/g, "a");
    str = str.replace(/è|é|ẹ|ẻ|ẽ|ê|ề|ế|ệ|ể|ễ/g, "e");
    str = str.replace(/ì|í|ị|ỉ|ĩ/g, "i");
    str = str.replace(/ò|ó|ọ|ỏ|õ|ô|ồ|ố|ộ|ổ|ỗ|ơ|ờ|ớ|ợ|ở|ỡ/g, "o");
    str = str.replace(/ù|ú|ụ|ủ|ũ|ư|ừ|ứ|ự|ử|ữ/g, "u");
    str = str.replace(/ỳ|ý|ỵ|ỷ|ỹ/g, "y");
    str = str.replace(/đ/g, "d");
    str = str.replace(/À|Á|Ạ|Ả|Ã|Â|Ầ|Ấ|Ậ|Ẩ|Ẫ|Ă|Ằ|Ắ|Ặ|Ẳ|Ẵ/g, "A");
    str = str.replace(/È|É|Ẹ|Ẻ|Ẽ|Ê|Ề|Ế|Ệ|Ể|Ễ/g, "E");
    str = str.replace(/Ì|Í|Ị|Ỉ|Ĩ/g, "I");
    str = str.replace(/Ò|Ó|Ọ|Ỏ|Õ|Ô|Ồ|Ố|Ộ|Ổ|Ỗ|Ơ|Ờ|Ớ|Ợ|Ở|Ỡ/g, "O");
    str = str.replace(/Ù|Ú|Ụ|Ủ|Ũ|Ư|Ừ|Ứ|Ự|Ử|Ữ/g, "U");
    str = str.replace(/Ỳ|Ý|Ỵ|Ỷ|Ỹ/g, "Y");
    str = str.replace(/Đ/g, "D");
    return str;
};

// 1. Tạo hồ sơ trình ký mới
const createApprovalDocument = async (req, res) => {
    try {
        const userId = req.user._id;
        const file = req.file;
        const { title, description, docVariant, urgency, signSteps } = req.body;

        if (!file) {
            return res.status(400).json({ success: false, message: "Vui lòng đính kèm file văn bản cần trình ký" });
        }
        if (!title) {
            return res.status(400).json({ success: false, message: "Vui lòng nhập trích yếu/tiêu đề hồ sơ" });
        }

        let parsedSteps = [];
        if (signSteps) {
            try {
                parsedSteps = typeof signSteps === "string" ? JSON.parse(signSteps) : signSteps;
            } catch (err) {
                return res.status(400).json({ success: false, message: "Định dạng các bước duyệt không hợp lệ" });
            }
        }

        if (!Array.isArray(parsedSteps) || parsedSteps.length === 0) {
            return res.status(400).json({ success: false, message: "Vui lòng chỉ định ít nhất một người duyệt/ký" });
        }

        // Định dạng lại các bước duyệt
        const formattedSteps = parsedSteps.map((step, idx) => ({
            stepIndex: idx + 1,
            stepName: step.stepName || `Bước ${idx + 1}`,
            assignee: step.assignee,
            actionType: step.actionType || "SIGN",
            action: "PENDING"
        }));

        const auth = await authorize();
        const drive = google.drive({ version: "v3", auth });
        const folderId = await getOrCreateMonthFolder(drive);

        // Upload file gốc lên Drive
        const fileMetadata = {
            name: `${Date.now()}_${sanitizeFileName(file.originalname)}`,
            parents: [folderId],
        };
        const media = {
            mimeType: file.mimetype,
            body: Readable.from(file.buffer),
        };
        const driveUploadRes = await drive.files.create({
            requestBody: fileMetadata,
            media: media,
            fields: "id, name, mimeType",
            supportsAllDrives: true
        });

        // Nếu file là Word (.docx, .doc), chuyển sang PDF để làm currentFile cho việc ký
        let currentFile = {
            fileName: driveUploadRes.data.name,
            fileId: driveUploadRes.data.id,
            mimeType: driveUploadRes.data.mimeType
        };

        if (file.mimetype.includes("word") || file.originalname.endsWith(".docx") || file.originalname.endsWith(".doc")) {
            try {
                const pdfBuffer = await libreConvert(file.buffer, ".pdf", undefined);
                const pdfName = `${sanitizeFileName(file.originalname.replace(/\.[^/.]+$/, ""))}_preview.pdf`;
                const pdfUploadRes = await drive.files.create({
                    requestBody: { name: pdfName, parents: [folderId] },
                    media: { mimeType: "application/pdf", body: Readable.from(pdfBuffer) },
                    fields: "id, name, mimeType",
                    supportsAllDrives: true
                });
                currentFile = {
                    fileName: pdfUploadRes.data.name,
                    fileId: pdfUploadRes.data.id,
                    mimeType: "application/pdf"
                };
            } catch (convErr) {
                console.warn("Could not auto-convert Word to PDF upon creation:", convErr.message);
            }
        }

        const user = await User.findById(userId).select("department");

        const newDoc = new ApprovalDocument({
            title,
            description: description || "",
            creator: userId,
            department: user?.department,
            docVariant: docVariant || null,
            urgency: urgency || "NORMAL",
            originalFile: {
                fileName: file.originalname,
                fileId: driveUploadRes.data.id,
                mimeType: driveUploadRes.data.mimeType,
                fileSize: file.size
            },
            currentFile: currentFile,
            status: "IN_PROGRESS",
            currentStepIndex: 1,
            signSteps: formattedSteps
        });

        await newDoc.save();

        const populated = await ApprovalDocument.findById(newDoc._id)
            .populate("creator", "name email avatar")
            .populate("department", "departmentName departmentCode")
            .populate("signSteps.assignee", "name email avatar position");

        try {
            const firstStep = formattedSteps[0];
            if (firstStep && firstStep.assignee && String(firstStep.assignee) !== String(userId)) {
                const zaloOAService = require("../services/zaloOA.service");
                zaloOAService.notifyApprovalDocument({
                    title: newDoc.title,
                    statusText: `Hồ sơ trình ký số mới cần xử lý (Bước 1: ${firstStep.roleLabel || 'Ký duyệt'})`,
                    actorName: populated?.creator?.name || req.user?.name || 'Cán bộ',
                    creatorName: populated?.creator?.name || '',
                    recipientUsers: [firstStep.assignee],
                }).catch(e => console.warn("Zalo createApprovalDocument err:", e.message));
            }
        } catch (zErr) {
            console.warn("Zalo approval create err:", zErr.message);
        }

        res.status(201).json({
            success: true,
            message: "Tạo hồ sơ trình ký thành công",
            data: populated
        });

    } catch (error) {
        console.error("Error creating approval document:", error);
        res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
    }
};

// 2. Lấy danh sách hồ sơ trình ký
// query: type = 'pending_my_action' (Cần tôi duyệt/ký) | 'my_submitted' (Tôi đã gửi) | 'all' (Tất cả nếu là admin/manager)
const getApprovalDocuments = async (req, res) => {
    try {
        const userId = req.user._id;
        const userRole = req.user.role;
        const { type = "pending_my_action", status, search, page = 1, limit = 20 } = req.query;

        let query = {};

        if (type === "pending_my_action") {
            // Đang ở trạng thái IN_PROGRESS và người dùng hiện tại là assignee của currentStepIndex
            query = {
                status: "IN_PROGRESS",
                signSteps: {
                    $elemMatch: {
                        assignee: userId,
                        action: "PENDING"
                    }
                }
            };
        } else if (type === "my_submitted") {
            // Do chính người dùng tạo
            query = { creator: userId };
        } else if (type === "all") {
            // Cho phép xem nếu là admin hoặc manager hoặc xem các văn bản mà mình tham gia
            if (!["admin", "manager"].includes(userRole)) {
                query = {
                    $or: [
                        { creator: userId },
                        { "signSteps.assignee": userId }
                    ]
                };
            }
        }

        if (status) {
            query.status = status;
        }

        if (search) {
            query.$or = [
                { title: { $regex: search, $options: "i" } },
                { documentCode: { $regex: search, $options: "i" } }
            ];
        }

        const skip = (parseInt(page) - 1) * parseInt(limit);

        // Tính toán số lượng hồ sơ đang xử lý (IN_PROGRESS) cho từng Tab để hiển thị Badge thông báo
        const myActionInProgressQuery = {
            status: "IN_PROGRESS",
            signSteps: {
                $elemMatch: {
                    assignee: userId,
                    action: "PENDING"
                }
            }
        };

        const mySubmittedInProgressQuery = {
            creator: userId,
            status: "IN_PROGRESS"
        };

        const allInProgressQuery = ["admin", "manager"].includes(userRole)
            ? { status: "IN_PROGRESS" }
            : {
                status: "IN_PROGRESS",
                $or: [
                    { creator: userId },
                    { "signSteps.assignee": userId }
                ]
            };

        const [docs, total, pendingMyActionCount, mySubmittedPendingCount, allInProgressCount] = await Promise.all([
            ApprovalDocument.find(query)
                .sort({ updatedAt: -1 })
                .skip(skip)
                .limit(parseInt(limit))
                .populate("creator", "name email avatar")
                .populate("department", "departmentName departmentCode")
                .populate("signSteps.assignee", "name email avatar position")
                .lean(),
            ApprovalDocument.countDocuments(query),
            ApprovalDocument.countDocuments(myActionInProgressQuery),
            ApprovalDocument.countDocuments(mySubmittedInProgressQuery),
            ApprovalDocument.countDocuments(allInProgressQuery)
        ]);

        // Số lượng thông báo ưu tiên cho Sidebar: Nếu có hồ sơ cần ký duyệt trực tiếp thì ưu tiên hiển thị, hoặc tổng số hồ sơ đang xử lý liên quan/của đơn vị
        const sidebarBadgeCount = ["admin", "manager"].includes(userRole)
            ? allInProgressCount
            : (pendingMyActionCount > 0 ? pendingMyActionCount : mySubmittedPendingCount);

        res.status(200).json({
            success: true,
            data: docs,
            counts: {
                pendingMyActionCount,
                mySubmittedPendingCount,
                allInProgressCount,
                sidebarBadgeCount
            },
            pagination: {
                total,
                page: parseInt(page),
                limit: parseInt(limit),
                pages: Math.ceil(total / parseInt(limit))
            }
        });
    } catch (error) {
        console.error("Error fetching approval documents:", error);
        res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
    }
};

// 3. Lấy chi tiết một hồ sơ trình ký
const getApprovalDocumentById = async (req, res) => {
    try {
        const { id } = req.params;
        const doc = await ApprovalDocument.findById(id)
            .populate("creator", "name email avatar mobile position department")
            .populate("department", "departmentName departmentCode")
            .populate("signSteps.assignee", "name email avatar position department signature")
            .populate("docVariant", "variantName");

        if (!doc) {
            return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ trình ký" });
        }

        res.status(200).json({ success: true, data: doc });
    } catch (error) {
        console.error("Error fetching approval document detail:", error);
        res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
    }
};

// 4. Ký số hoặc Thẩm định hồ sơ (Approve / Sign)
const signAndApproveStep = async (req, res) => {
    try {
        const userId = req.user._id;
        const { id } = req.params;
        const { comment = "", signaturePositions = [], signatureMethod = "INTERNAL_IMAGE", certificateInfo } = req.body;

        const doc = await ApprovalDocument.findById(id);
        if (!doc) {
            return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ trình ký" });
        }

        if (doc.status !== "IN_PROGRESS") {
            return res.status(400).json({ success: false, message: "Hồ sơ không ở trạng thái chờ ký duyệt" });
        }

        // Tìm bước hiện tại của user
        const currentStep = doc.signSteps.find(s => s.stepIndex === doc.currentStepIndex);
        if (!currentStep || String(currentStep.assignee) !== String(userId)) {
            return res.status(403).json({ success: false, message: "Bạn không có quyền duyệt ở bước này" });
        }

        const user = await User.findById(userId);
        const auth = await authorize();
        const drive = google.drive({ version: "v3", auth });

        const isSignStep = currentStep.actionType === "SIGN";
        const isReviewStep = currentStep.actionType === "REVIEW";
        const hasPositions = Array.isArray(signaturePositions) && signaturePositions.length > 0;

        // Nếu bước này yêu cầu ký (SIGN) hoặc thẩm định/ký nháy (REVIEW) và có vị trí chữ ký
        if ((isSignStep || isReviewStep) && hasPositions) {
            // Lấy buffer file hiện tại
            const targetFileId = doc.currentFile?.fileId || doc.originalFile?.fileId;
            const currentPdfBuffer = await getDriveFileBuffer(drive, targetFileId);

            // Xử lý đóng dấu chữ ký vào PDF bằng pdf-lib
            const pdfDoc = await PDFDocument.load(currentPdfBuffer);
            const pages = pdfDoc.getPages();
            const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
            const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);

            let image = null;

            // 1. Ký bằng ảnh cá nhân hoặc Token kèm ảnh
            if (user.signature && user.signature.fileId) {
                const signatureImageBuffer = await getDriveFileBuffer(drive, user.signature.fileId);
                if (user.signature.mimeType === "image/png") {
                    image = await pdfDoc.embedPng(signatureImageBuffer);
                } else {
                    try {
                        image = await pdfDoc.embedPng(signatureImageBuffer);
                    } catch (e) {
                        image = await pdfDoc.embedJpg(signatureImageBuffer);
                    }
                }
            }

            for (const sig of signaturePositions) {
                const targetPage = pages[parseInt(sig.pageNum) - 1];
                if (!targetPage) continue;

                const posX = parseFloat(sig.x);
                const posY = parseFloat(sig.y);
                const posW = parseFloat(sig.width);
                const posH = parseFloat(sig.height);

                if (isReviewStep) {
                    // XỬ LÝ KÝ NHÁY / THẨM ĐỊNH (REVIEW)
                    if (image) {
                        // Nếu người ký nháy đã có ảnh chữ ký: Đóng dấu ảnh vào vị trí ký nháy
                        targetPage.drawImage(image, {
                            x: posX,
                            y: posY,
                            width: posW,
                            height: posH
                        });
                    } else {
                        // Nếu chưa tải ảnh chữ ký: Vẽ con dấu ký nháy hành chính chuẩn (không chặn người dùng)
                        targetPage.drawRectangle({
                            x: posX,
                            y: posY,
                            width: posW,
                            height: posH,
                            borderColor: rgb(0.12, 0.55, 0.3),
                            borderWidth: 1,
                            color: rgb(0.95, 0.99, 0.96)
                        });

                        const cleanName = removeVietnameseTones(user.name || "Can bo").toUpperCase();
                        const dateStr = new Date().toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });

                        const titleText = `KN: ${cleanName}`;
                        const titleFontSize = Math.min(8, Math.max(5.5, posH * 0.28));
                        const dateFontSize = Math.min(6.5, Math.max(4.5, posH * 0.22));

                        targetPage.drawText(titleText, {
                            x: posX + 4,
                            y: posY + posH - titleFontSize - 3,
                            size: titleFontSize,
                            font: font,
                            color: rgb(0.1, 0.45, 0.25)
                        });

                        if (posH >= 20) {
                            targetPage.drawText(dateStr, {
                                x: posX + 4,
                                y: posY + 3,
                                size: dateFontSize,
                                font: regularFont,
                                color: rgb(0.3, 0.3, 0.3)
                            });
                        }
                    }
                } else if (signatureMethod === "USB_TOKEN") {
                    // Bước KÝ DUYỆT CHÍNH (SIGN) bằng USB Token
                    if (image) {
                        // Nếu có ảnh chữ ký: Chỉ hiển thị ảnh chữ ký của người ký
                        targetPage.drawImage(image, {
                            x: posX,
                            y: posY,
                            width: posW,
                            height: posH
                        });
                    } else {
                        // Nếu không có ảnh chữ ký: Vẽ khung thông tin chứng thư số
                        const signerRaw = certificateInfo?.subject || user.digitalCertificate?.subject || "TRUONG CAO DANG BACH KHOA NAM SAI GON";
                        const signerName = removeVietnameseTones(signerRaw).toUpperCase();
                        const caRaw = certificateInfo?.issuer || user.digitalCertificate?.issuer || "Viettel-CA SHA2";
                        const caName = removeVietnameseTones(caRaw).toUpperCase();
                        const signTimeStr = new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });

                        targetPage.drawRectangle({
                            x: posX,
                            y: posY,
                            width: posW,
                            height: posH,
                            borderColor: rgb(0.1, 0.45, 0.85),
                            borderWidth: 1.5,
                            color: rgb(0.96, 0.98, 1.0)
                        });

                        const textOffsetX = posX + 8;
                        targetPage.drawText("KY BOI: " + signerName, {
                            x: textOffsetX,
                            y: posY + posH - 16,
                            size: 8.5,
                            font: font,
                            color: rgb(0.1, 0.35, 0.8)
                        });
                        targetPage.drawText("CHUNG THU SO: " + caName, {
                            x: textOffsetX,
                            y: posY + posH - 28,
                            size: 7.5,
                            font: regularFont,
                            color: rgb(0.2, 0.2, 0.2)
                        });
                        targetPage.drawText("THOI GIAN: " + signTimeStr, {
                            x: textOffsetX,
                            y: posY + posH - 40,
                            size: 7.5,
                            font: regularFont,
                            color: rgb(0.2, 0.2, 0.2)
                        });
                    }
                } else {
                    // Bước KÝ DUYỆT CHÍNH (SIGN) bằng chữ ký nội bộ
                    if (!image) {
                        return res.status(400).json({ success: false, message: "Bạn chưa cấu hình chữ ký cá nhân" });
                    }
                    targetPage.drawImage(image, {
                        x: posX,
                        y: posY,
                        width: posW,
                        height: posH
                    });
                }
            }

            const signedBytes = await pdfDoc.save();
            const folderId = await getOrCreateMonthFolder(drive);

            // Upload PDF mới lên Drive
            const newSignedFileName = `signed_${isReviewStep ? "review_kn" : signatureMethod.toLowerCase()}_step${doc.currentStepIndex}_${sanitizeFileName(doc.title)}.pdf`;
            const uploadRes = await drive.files.create({
                requestBody: { name: newSignedFileName, parents: [folderId] },
                media: { mimeType: "application/pdf", body: Readable.from(Buffer.from(signedBytes)) },
                fields: "id, name, mimeType",
                supportsAllDrives: true
            });

            // Cập nhật currentFile
            doc.currentFile = {
                fileName: uploadRes.data.name,
                fileId: uploadRes.data.id,
                mimeType: "application/pdf"
            };

            currentStep.signaturePositions = signaturePositions;
            currentStep.signatureMethod = isReviewStep ? (image ? "REVIEW_IMAGE" : "REVIEW_BADGE") : signatureMethod;
            if (certificateInfo) {
                currentStep.certificateInfo = certificateInfo;
            }
        }

        // Cập nhật trạng thái bước hiện tại
        currentStep.action = "APPROVED";
        currentStep.comment = comment;
        currentStep.actionAt = new Date();

        // Kiểm tra xem đã hoàn tất tất cả các bước chưa
        if (doc.currentStepIndex >= doc.signSteps.length) {
            doc.status = "APPROVED";
        } else {
            doc.currentStepIndex += 1;
        }

        await doc.save();

        const updated = await ApprovalDocument.findById(doc._id)
            .populate("creator", "name email avatar")
            .populate("signSteps.assignee", "name email avatar position");

        try {
            const zaloOAService = require("../services/zaloOA.service");
            const actorName = req.user?.name || currentStep?.assigneeName || "Lãnh đạo";
            if (doc.status === "APPROVED") {
                const recIds = [
                    doc.creator,
                    ...(doc.signSteps || []).map(s => s.assignee),
                ].filter(id => id && String(id) !== String(userId));
                if (recIds.length > 0) {
                    zaloOAService.notifyApprovalDocument({
                        title: doc.title,
                        creatorName: updated?.creator?.name || "",
                        statusText: "Đã phê duyệt & ký hoàn tất tất cả các bước ✅",
                        actorName,
                        notes: comment || "",
                        recipientUsers: recIds,
                    }).catch(() => {});
                }
            } else {
                const nextStep = doc.signSteps.find(s => s.stepIndex === doc.currentStepIndex);
                const recIds = [
                    nextStep?.assignee,
                    doc.creator,
                ].filter(id => id && String(id) !== String(userId));
                if (recIds.length > 0) {
                    zaloOAService.notifyApprovalDocument({
                        title: doc.title,
                        creatorName: updated?.creator?.name || "",
                        statusText: `Đã duyệt bước ${currentStep.stepIndex}, chuyển tiếp bước ${doc.currentStepIndex} (${nextStep?.roleLabel || "Ký duyệt"})`,
                        actorName,
                        notes: comment || "",
                        recipientUsers: recIds,
                    }).catch(() => {});
                }
            }
        } catch (_) {}

        res.status(200).json({
            success: true,
            message: doc.status === "APPROVED" ? "Hồ sơ đã được phê duyệt và ký hoàn tất!" : "Đã duyệt và chuyển tiếp bước tiếp theo",
            data: updated
        });

    } catch (error) {
        console.error("Error approving step:", error);
        res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
    }
};

// 5. Từ chối hồ sơ (Reject)
const rejectApprovalDocument = async (req, res) => {
    try {
        const userId = req.user._id;
        const { id } = req.params;
        const { reason } = req.body;

        if (!reason) {
            return res.status(400).json({ success: false, message: "Vui lòng nhập lý do từ chối" });
        }

        const doc = await ApprovalDocument.findById(id);
        if (!doc) {
            return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ trình ký" });
        }

        const currentStep = doc.signSteps.find(s => s.stepIndex === doc.currentStepIndex);
        if (!currentStep || String(currentStep.assignee) !== String(userId)) {
            return res.status(403).json({ success: false, message: "Bạn không có quyền từ chối ở bước này" });
        }

        currentStep.action = "REJECTED";
        currentStep.comment = reason;
        currentStep.actionAt = new Date();

        doc.status = "REJECTED";
        doc.rejectionReason = reason;
        doc.rejectedBy = userId;

        await doc.save();

        try {
            const zaloOAService = require("../services/zaloOA.service");
            const recIds = [
                doc.creator,
                ...(doc.signSteps || []).filter(s => s.stepIndex < doc.currentStepIndex).map(s => s.assignee),
            ].filter(id => id && String(id) !== String(userId));
            if (recIds.length > 0) {
                zaloOAService.notifyApprovalDocument({
                    title: doc.title,
                    statusText: `Hồ sơ bị từ chối ở bước ${currentStep.stepIndex}`,
                    actorName: req.user?.name || "Người duyệt",
                    notes: reason,
                    recipientUsers: recIds,
                }).catch(() => {});
            }
        } catch (_) {}

        res.status(200).json({
            success: true,
            message: "Đã từ chối hồ sơ trình ký",
            data: doc
        });

    } catch (error) {
        console.error("Error rejecting approval document:", error);
        res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
    }
};

// 6. Lấy stream PDF xem trước (Tự động convert nếu file gốc là Word chưa convert sang PDF)
const getPreviewPdfStream = async (req, res) => {
    try {
        const { id } = req.params;
        const doc = await ApprovalDocument.findById(id);
        if (!doc) {
            return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ trình ký" });
        }

        const auth = await authorize();
        const drive = google.drive({ version: "v3", auth });

        // Nếu currentFile là PDF hợp lệ, stream về
        if (doc.currentFile?.fileId && doc.currentFile.mimeType === "application/pdf") {
            const pdfBuffer = await getDriveFileBuffer(drive, doc.currentFile.fileId);
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(doc.currentFile.fileName || "preview.pdf")}"`);
            return res.send(pdfBuffer);
        }

        // Nếu file gốc là PDF
        if (doc.originalFile?.mimeType === "application/pdf" || doc.originalFile?.fileName?.toLowerCase().endsWith(".pdf")) {
            const pdfBuffer = await getDriveFileBuffer(drive, doc.originalFile.fileId);
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(doc.originalFile.fileName || "preview.pdf")}"`);
            return res.send(pdfBuffer);
        }

        // Trường hợp file gốc là Word (.doc, .docx) nhưng chưa được convert sang PDF
        const wordBuffer = await getDriveFileBuffer(drive, doc.originalFile.fileId);
        let pdfBuffer;
        try {
            pdfBuffer = await libreConvert(wordBuffer, ".pdf", undefined);
        } catch (convErr) {
            console.error("Lỗi convert Word sang PDF:", convErr.message);
            return res.status(500).json({
                success: false,
                message: "Không thể chuyển đổi file văn bản Word sang PDF để xem trước. " + convErr.message
            });
        }

        // Lưu PDF này vào Drive và cập nhật doc.currentFile để các lần sau không cần convert lại
        try {
            const folderId = await getOrCreateMonthFolder(drive);
            const pdfName = `${sanitizeFileName(doc.originalFile.fileName.replace(/\.[^/.]+$/, ""))}_preview.pdf`;
            const pdfUploadRes = await drive.files.create({
                requestBody: { name: pdfName, parents: [folderId] },
                media: { mimeType: "application/pdf", body: Readable.from(pdfBuffer) },
                fields: "id, name, mimeType",
                supportsAllDrives: true
            });

            doc.currentFile = {
                fileName: pdfUploadRes.data.name,
                fileId: pdfUploadRes.data.id,
                mimeType: "application/pdf"
            };
            await doc.save();
        } catch (saveErr) {
            console.warn("Không thể lưu cache PDF lên Drive:", saveErr.message);
        }

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(doc.currentFile?.fileName || "preview.pdf")}"`);
        return res.send(pdfBuffer);

    } catch (error) {
        console.error("Error streaming preview PDF:", error);
        res.status(500).json({ success: false, message: "Lỗi tải bản xem trước PDF", error: error.message });
    }
};

// 7. Xóa hồ sơ trình ký (Chỉ Admin hoặc người tạo nếu hồ sơ chưa qua bước 1)
const deleteApprovalDocument = async (req, res) => {
    try {
        const userId = req.user._id;
        const userRole = req.user.role;
        const { id } = req.params;

        const doc = await ApprovalDocument.findById(id);
        if (!doc) {
            return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ trình ký" });
        }

        // Quyền xóa: Admin được xóa mọi hồ sơ; Người tạo chỉ được xóa nếu chưa ai duyệt (currentStepIndex === 1 và chưa APPROVED)
        const isAdmin = userRole === "admin" || userRole === "manager";
        const isOwner = String(doc.creator) === String(userId);

        if (!isAdmin) {
            if (!isOwner) {
                return res.status(403).json({ success: false, message: "Bạn không có quyền xóa hồ sơ này" });
            }
            if (doc.status === "APPROVED") {
                return res.status(400).json({ success: false, message: "Hồ sơ đã được phê duyệt hoàn tất, không thể xóa" });
            }
        }

        // Xóa file trên Google Drive (nếu có)
        try {
            const auth = await authorize();
            const drive = google.drive({ version: "v3", auth });
            if (doc.originalFile?.fileId) {
                await drive.files.delete({ fileId: doc.originalFile.fileId, supportsAllDrives: true }).catch(() => {});
            }
            if (doc.currentFile?.fileId && doc.currentFile.fileId !== doc.originalFile?.fileId) {
                await drive.files.delete({ fileId: doc.currentFile.fileId, supportsAllDrives: true }).catch(() => {});
            }
        } catch (e) {
            console.warn("Không thể xóa file drive liên kết:", e.message);
        }

        await ApprovalDocument.findByIdAndDelete(id);

        res.status(200).json({
            success: true,
            message: "Đã xóa hồ sơ trình ký thành công"
        });
    } catch (error) {
        console.error("Error deleting approval document:", error);
        res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
    }
};


// 6. Manager vào số và phát hành hồ sơ ban hành
const issueApprovalDocument = async (req, res) => {
    try {
        const userId = req.user._id;
        const userRole = req.user.role;
        const { id } = req.params;
        const { issuedNumber, note } = req.body;

        if (!issuedNumber) {
            return res.status(400).json({ success: false, message: "Vui lòng nhập số văn bản ban hành" });
        }

        const doc = await ApprovalDocument.findById(id);
        if (!doc) {
            return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ trình ký" });
        }

        const currentStep = doc.signSteps.find(s => s.stepIndex === doc.currentStepIndex);
        const isManagerOrAdmin = userRole === "admin" || userRole === "manager";
        const isAssignee = currentStep && String(currentStep.assignee) === String(userId);

        if (!isManagerOrAdmin && !isAssignee) {
            return res.status(403).json({ success: false, message: "Chỉ Manager/Quản trị viên hoặc người được phân công mới có quyền vào số ban hành hồ sơ" });
        }

        if (currentStep) {
            currentStep.action = "APPROVED";
            currentStep.comment = note || `Đã vào số ban hành: ${issuedNumber}`;
            currentStep.actionAt = new Date();
        }

        doc.issuedNumber = issuedNumber;
        doc.issuedAt = new Date();
        doc.status = "APPROVED"; // Hoặc APPROVED hoàn tất

        // Kiểm tra xem đã qua hết các bước chưa
        if (doc.currentStepIndex >= doc.signSteps.length) {
            doc.status = "APPROVED";
        } else {
            doc.currentStepIndex += 1;
        }

        await doc.save();

        const updated = await ApprovalDocument.findById(doc._id)
            .populate("creator", "name email avatar")
            .populate("signSteps.assignee", "name email avatar position");

        try {
            const zaloOAService = require("../services/zaloOA.service");
            const actorName = req.user?.name || "Văn thư / Quản lý";
            const recIds = [
                doc.creator,
                ...(doc.signSteps || []).map(s => s.assignee),
            ].filter(id => id && String(id) !== String(userId));
            if (recIds.length > 0) {
                zaloOAService.notifyApprovalDocument({
                    title: doc.title,
                    creatorName: updated?.creator?.name || "",
                    statusText: `Đã vào số ban hành: ${issuedNumber} ✅`,
                    actorName,
                    notes: note || "",
                    recipientUsers: recIds,
                }).catch(() => {});
            }
        } catch (_) {}

        res.status(200).json({
            success: true,
            message: "Đã vào số và ban hành hồ sơ thành công!",
            data: updated
        });

    } catch (error) {
        console.error("Error issuing approval document:", error);
        res.status(500).json({ success: false, message: "Lỗi máy chủ", error: error.message });
    }
};

module.exports = {
    createApprovalDocument,
    getApprovalDocuments,
    getApprovalDocumentById,
    signAndApproveStep,
    rejectApprovalDocument,
    getPreviewPdfStream,
    deleteApprovalDocument,
    issueApprovalDocument
};

