const { GoogleGenerativeAI } = require("@google/generative-ai");
const mammoth = require("mammoth");
const ChatbotConfig = require("../models/chatbotConfig.model");
const DocumentDraft = require("../models/documentDraft.model");
const LegalBasis = require("../models/legalBasis.model");
const User = require("../models/user.model");
const { DEFAULT_GEMINI_MODELS, formatGeminiErrorMessage } = require("../utils/geminiHelper");

const DOC_TYPE_LABELS = {
  TO_TRINH: "TỜ TRÌNH",
  THONG_BAO: "THÔNG BÁO",
  QUYET_DINH: "QUYẾT ĐỊNH",
  KE_HOACH: "KẾ HOẠCH",
  CONG_VAN: "CÔNG VĂN",
  BAO_CAO: "BÁO CÁO",
  BIEN_BAN: "BIÊN BẢN",
  KHAC: "VĂN BẢN HÀNH CHÍNH",
};

/**
 * Trợ lý AI Soạn thảo văn bản hành chính theo chuẩn Nghị định 30/2020/NĐ-CP
 */
const generateAIDraft = async (req, res) => {
  try {
    const { docType, title, requestSummary, departmentName, signerPosition } = req.body;
    const userId = req.user?._id || req.user?.id;

    if (!title || !requestSummary) {
      return res.status(400).json({ success: false, message: "Vui lòng nhập trích yếu tiêu đề và nội dung tóm tắt yêu cầu." });
    }

    const config = await ChatbotConfig.findOne();
    if (!config || !config.geminiApiKey) {
      return res.status(400).json({ success: false, message: "Chưa cấu hình Gemini API Key trong hệ thống." });
    }

    const genAI = new GoogleGenerativeAI(config.geminiApiKey);

    // Danh sách model ưu tiên tự động fallback nếu gặp lỗi 503 (quá tải) hoặc lỗi mạng
    const candidateModels = DEFAULT_GEMINI_MODELS;
    const callGeminiWithFallback = async (contentPrompt) => {
      let lastErr = null;
      for (const m of candidateModels) {
        try {
          const modelInstance = genAI.getGenerativeModel({ model: m });
          const res = await modelInstance.generateContent(contentPrompt);
          return res.response.text();
        } catch (err) {
          lastErr = err;
          console.warn(`[AI Draft] Model ${m} gặp lỗi:`, err.message, "Đang thử model tiếp theo...");
        }
      }
      throw new Error(formatGeminiErrorMessage(lastErr, "Không thể kết nối đến dịch vụ AI"));
    };

    const typeLabel = DOC_TYPE_LABELS[docType] || "VĂN BẢN HÀNH CHÍNH";

    const prompt = `
Bạn là chuyên gia soạn thảo văn bản hành chính nhà nước của Trường Cao đẳng Bách khoa Nam Sài Gòn (NSG).
Nhiệm vụ của bạn là soạn thảo một văn bản hành chính hoàn chỉnh, chuyên nghiệp, chuẩn mực theo đúng quy định tại NGHỊ ĐỊNH 30/2020/NĐ-CP của Chính phủ về công tác văn thư.

Thông tin đầu vào:
- Loại văn bản: ${typeLabel}
- Trích yếu / Tiêu đề: ${title}
- Đơn vị đề xuất / tham mưu: ${departmentName || "Phòng / Khoa"}
- Người ký / Chức danh ký: ${signerPosition || "HIỆU TRƯỞNG"}
- Tóm tắt ý tưởng & nội dung chính cần soạn thảo:
"""
${requestSummary}
"""

QUY ĐỊNH BẮT BUỘC VỀ THỂ THỨC VÀ BỐ CỤC (NGHỊ ĐỊNH 30/2020/NĐ-CP):
1. TUYỆT ĐỐI KHÔNG thêm bất kỳ lời chào, lời dẫn (như "Tuyệt vời!", "Dưới đây là...", "Kính gửi...").
2. Chỉ xuất DUY NHẤT mã HTML hợp lệ chuẩn bắt đầu bằng thẻ <div ...> và kết thúc bằng </div>.

3. ĐẦU VĂN BẢN (Bắt buộc dùng table không viền để chia 2 cột đều nhau):
<table style="width: 100%; border: none; border-collapse: collapse; margin-bottom: 20px;">
  <tr>
    <td style="width: 50%; text-align: center; vertical-align: top; font-family: 'Times New Roman', serif;">
      <div style="font-size: 12pt; font-weight: normal; text-transform: uppercase; line-height: 1.3;">ỦY BAN NHÂN DÂN<br>THÀNH PHỐ HỒ CHÍ MINH</div>
      <div style="font-size: 13pt; font-weight: bold; text-transform: uppercase; line-height: 1.3; margin-top: 4px;">TRƯỜNG CAO ĐẲNG BÁCH KHOA<br>NAM SÀI GÒN</div>
      <div style="width: 140px; height: 1px; background-color: #000; margin: 4px auto 8px auto;"></div>
      <div style="font-size: 13pt; margin-top: 4px;">Số: ....../${docType === 'TO_TRINH' ? 'TTr' : docType === 'THONG_BAO' ? 'TB' : docType === 'QUYET_DINH' ? 'QĐ' : 'CV'}-CĐNSG</div>
    </td>
    <td style="width: 50%; text-align: center; vertical-align: top; font-family: 'Times New Roman', serif;">
      <div style="font-size: 12pt; font-weight: bold; text-transform: uppercase; line-height: 1.3;">CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM</div>
      <div style="font-size: 13pt; font-weight: bold; line-height: 1.3; margin-top: 4px;">Độc lập - Tự do - Hạnh phúc</div>
      <div style="width: 160px; height: 1px; background-color: #000; margin: 4px auto 8px auto;"></div>
      <div style="font-size: 13pt; font-style: italic; margin-top: 4px;">Thành phố Hồ Chí Minh, ngày ..... tháng ..... năm 20....</div>
    </td>
  </tr>
</table>

LƯU Ý ĐẶC BIỆT VỀ CƠ QUAN BAN HÀNH:
- KHÔNG VIẾT TẮT "UBND". Bắt buộc ghi đầy đủ chữ: "ỦY BAN NHÂN DÂN" và xuống dòng "THÀNH PHỐ HỒ CHÍ MINH".
- Dòng chữ "ỦY BAN NHÂN DÂN" và "THÀNH PHỐ HỒ CHÍ MINH" TUYỆT ĐỐI KHÔNG ĐƯỢC IN ĐẬM (font-weight: normal), chữ in hoa.
- Dòng chữ "TRƯỜNG CAO ĐẲNG BÁCH KHOA" và "NAM SÀI GÒN" BẮT BUỘC PHẢI IN ĐẬM (font-weight: bold), chữ in hoa, xuống dòng thành 2 dòng như mẫu trên.

4. TÊN LOẠI VĂN BẢN VÀ TRÍCH YẾU:
- Tên loại văn bản: In hoa, đậm, cỡ chữ 14-15pt, căn giữa (Ví dụ: TỜ TRÌNH, THÔNG BÁO, QUYẾT ĐỊNH).
- Trích yếu nội dung: Cỡ chữ 13-14pt, in đậm, căn giữa (Ví dụ: Về việc mua sắm thiết bị máy tính mới).

5. NỘI DUNG VĂN BẢN:
- Font chữ: 'Times New Roman', cỡ chữ 13-14pt, màu chữ #000000.
- Căn lề đều 2 bên (text-align: justify), giãn dòng 1.3 - 1.4.
- Thụt đầu dòng đoạn văn bản: 1cm đến 1.27cm (text-indent: 1.27cm).
- Các Căn cứ pháp lý: In nghiêng, thụt dòng (font-style: italic; text-align: justify;).
- Các điều khoản, mục lục: Trình bày mạch lạc theo Điều / Khoản / Điểm chuẩn văn bản hành chính nhà nước.

6. PHẦN CUỐI VĂN BẢN (NƠI NHẬN VÀ CHỮ KÝ - CHUẨN NGHỊ ĐỊNH 30/2020/NĐ-CP):
Bắt buộc dùng bảng không viền 2 cột:
<table style="width: 100%; border: none; border-collapse: collapse; margin-top: 30px;">
  <tr>
    <td style="width: 50%; vertical-align: top; text-align: left; font-family: 'Times New Roman', serif;">
      <div style="font-size: 12pt; font-weight: bold; font-style: italic;">Nơi nhận:</div>
      <div style="font-size: 11pt; line-height: 1.4; margin-top: 4px;">
        - Như kính gửi;<br>
        - Ban Giám hiệu (để b/c);<br>
        - Lưu: VT, ${departmentName || "đơn vị"}.
      </div>
    </td>
    <td style="width: 50%; vertical-align: top; text-align: center; font-family: 'Times New Roman', serif;">
      <div style="font-size: 13pt; font-weight: bold; text-transform: uppercase;">${signerPosition || "HIỆU TRƯỞNG"}</div>
      <div style="font-size: 12pt; font-style: italic; margin-top: 2px;">(Ký, ghi rõ họ tên và đóng dấu)</div>
      <div style="height: 70px;"></div>
      <div style="font-size: 13pt; font-weight: bold;">[Họ và tên người ký]</div>
    </td>
  </tr>
</table>
`;

    let generatedText = await callGeminiWithFallback(prompt);

    // Làm sạch nếu AI lỡ bọc code block markdown ```html ... ``` hoặc ``` ... ```
    generatedText = generatedText
      .replace(/^```html\s*/i, "")
      .replace(/^```markdown\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    // Loại bỏ các dòng chào hỏi đằng trước nếu có
    const htmlStartIndex = generatedText.indexOf("<");
    if (htmlStartIndex > 0) {
      const prefixText = generatedText.substring(0, htmlStartIndex);
      if (prefixText.includes("Tuyệt vời") || prefixText.includes("Dưới đây") || prefixText.includes("Chào")) {
        generatedText = generatedText.substring(htmlStartIndex);
      }
    }

    // Lưu bản nháp vào CSDL
    const newDraft = await DocumentDraft.create({
      title,
      docType: docType || "TO_TRINH",
      creator: userId,
      prompt: requestSummary,
      content: generatedText,
      metadata: {
        signerPosition: signerPosition || "HIỆU TRƯỞNG",
        recipient: "Như trên; Lưu: VT.",
      },
      status: "DRAFT",
    });

    return res.json({
      success: true,
      message: "AI đã soạn thảo xong văn bản!",
      data: newDraft,
    });
  } catch (error) {
    console.error("Lỗi generateAIDraft:", error);
    return res.status(500).json({ success: false, message: "Lỗi xử lý AI Soạn thảo văn bản: " + (error.message || ""), error: error.message });
  }
};

/**
 * Thẩm định thể thức văn bản theo Nghị định 30/2020/NĐ-CP và Thẩm định hiệu lực của các căn cứ pháp lý
 */
const auditDocumentCompliance = async (req, res) => {
  try {
    const { content } = req.body;
    if (!content) {
      return res.status(400).json({ success: false, message: "Vui lòng cung cấp nội dung văn bản cần thẩm định." });
    }

    const config = await ChatbotConfig.findOne();
    if (!config || !config.geminiApiKey) {
      return res.status(400).json({ success: false, message: "Chưa cấu hình Gemini API Key." });
    }

    const genAI = new GoogleGenerativeAI(config.geminiApiKey);
    const candidateModels = DEFAULT_GEMINI_MODELS;
    const callGeminiWithFallback = async (contentPrompt) => {
      let lastErr = null;
      for (const m of candidateModels) {
        try {
          const modelInstance = genAI.getGenerativeModel({ model: m });
          const res = await modelInstance.generateContent(contentPrompt);
          return res.response.text();
        } catch (err) {
          lastErr = err;
          console.warn(`[AI Audit] Model ${m} gặp lỗi:`, err.message, "Đang thử model tiếp theo...");
        }
      }
      throw new Error(formatGeminiErrorMessage(lastErr, "Không thể kết nối đến dịch vụ AI"));
    };

    const auditPrompt = `
Bạn là chuyên gia thẩm định văn bản hành chính nhà nước và chuyên gia pháp chế pháp luật Việt Nam.
Nhiệm vụ của bạn là thẩm định toàn diện văn bản hành chính dưới đây theo 2 nội dung trọng tâm:

PHẦN 1: THẨM ĐỊNH THỂ THỨC VĂN BẢN (Theo Nghị định 30/2020/NĐ-CP của Chính phủ):
1. Cơ quan ban hành: Tuyệt đối KHÔNG viết tắt "UBND" (phải viết đầy đủ "ỦY BAN NHÂN DÂN", không in đậm).
   Đơn vị ban hành: "TRƯỜNG CAO ĐẲNG BÁCH KHOA NAM SÀI GÒN" (phải in đậm, viết hoa).
2. Quốc hiệu & Tiêu ngữ: "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM" in hoa đậm; Tiêu ngữ "Độc lập - Tự do - Hạnh phúc" in thường đứng đậm, có dấu gạch nối giữa các từ.
3. Địa danh và ngày tháng năm ban hành văn bản: Chữ in nghiêng.
4. Tên loại văn bản & Trích yếu nội dung: Tên loại in hoa đậm ở giữa, trích yếu in đậm ở giữa.
5. Căn cứ ban hành, bố cục nội dung, thụt đầu dòng (1 - 1.27cm), căn lề 2 bên (justify).
6. Chức danh người ký & Nơi nhận: Nơi nhận in đậm nghiêng, danh sách nơi nhận 11pt gạch đầu dòng; Chức danh người ký in hoa đậm.

PHẦN 2: THẨM ĐỊNH TÍNH HIỆU LỰC CỦA CÁC CĂN CỨ PHÁP LUẬT:
Rà soát toàn bộ các điều khoản căn cứ pháp lý được viện dẫn trong văn bản (ví dụ: Luật, Nghị định, Thông tư, Quyết định...):
- Liệt kê từng căn cứ pháp luật có trong văn bản.
- Đánh giá tình trạng hiệu lực: "Còn hiệu lực", "Đã hết hiệu lực" (được thay thế bởi văn bản nào), "Hết hiệu lực một phần", hoặc "Chưa có căn cứ pháp lý rõ ràng".
- Ghi chú phân tích chi tiết và đề xuất văn bản pháp luật mới nhất hiện hành cần thay thế (nếu căn cứ cũ đã hết hiệu lực).

Văn bản cần thẩm định:
"""
${content}
"""

YÊU CẦU: Trả về ĐÚNG DUY NHẤT một chuỗi JSON thuần (không có bất kỳ từ dẫn dắt nào, không markdown bọc ngoài):
{
  "score": 90,
  "issues": ["Danh sách các lỗi thể thức phát hiện được..."],
  "suggestions": ["Danh sách các gợi ý hoàn thiện thể thức..."],
  "legalReview": [
    {
      "basis": "Tên căn cứ được trích dẫn trong văn bản (ví dụ: Nghị định số 110/2004/NĐ-CP...)",
      "status": "Đã hết hiệu lực",
      "note": "Đã được thay thế bởi Nghị định số 30/2020/NĐ-CP ngày 05/03/2020 của Chính phủ về công tác văn thư.",
      "replacement": "Nghị định số 30/2020/NĐ-CP"
    }
  ]
}
`;

    const rawOutput = (await callGeminiWithFallback(auditPrompt)).trim();
    
    let auditData = { score: 92, issues: [], suggestions: [], legalReview: [] };
    try {
      const cleaned = rawOutput.replace(/```json/gi, "").replace(/```/g, "").trim();
      auditData = JSON.parse(cleaned);
    } catch (parseErr) {
      console.warn("Lỗi parse JSON audit:", parseErr.message, "Raw:", rawOutput);
      auditData = {
        score: 88,
        issues: ["Không thể phân tích tự động chi tiết"],
        suggestions: [rawOutput.substring(0, 300)],
        legalReview: [],
      };
    }

    // Tích hợp đối soát trực tiếp với Cơ sở dữ liệu Căn cứ Pháp luật trong hệ thống:
    if (Array.isArray(auditData.legalReview) && auditData.legalReview.length > 0) {
      try {
        const dbBases = await LegalBasis.find();
        auditData.legalReview = auditData.legalReview.map((rev) => {
          const basisText = (rev.basis || "").toLowerCase();
          // Tìm trong DB xem có khớp số hiệu văn bản không
          const matched = dbBases.find((dbItem) => {
            const dbCode = (dbItem.code || "").toLowerCase();
            return basisText.includes(dbCode) || dbCode.includes(basisText);
          });

          if (matched) {
            const statusMap = {
              ACTIVE: "Còn hiệu lực",
              EXPIRED: "Đã hết hiệu lực",
              PARTIALLY_EXPIRED: "Hết hiệu lực một phần",
            };
            return {
              ...rev,
              status: statusMap[matched.status] || rev.status,
              note: matched.notes || rev.note,
              replacement: matched.replacedBy || rev.replacement,
              dbVerified: true,
              documentUrl: matched.documentUrl || "",
            };
          }
          return rev;
        });
      } catch (dbErr) {
        console.warn("Lỗi đối soát LegalBasis DB:", dbErr.message);
      }
    }

    return res.json({
      success: true,
      data: auditData,
    });
  } catch (error) {
    console.error("Lỗi auditDocumentCompliance:", error);
    return res.status(500).json({ success: false, message: "Lỗi khi thẩm định văn bản: " + (error.message || ""), error: error.message });
  }
};

/**
 * Tự động chỉnh sửa văn bản chuẩn theo thể thức Nghị định 30/2020/NĐ-CP dựa trên các gợi ý / phát hiện
 */
const fixDocumentCompliance = async (req, res) => {
  try {
    const { content, suggestions } = req.body;
    if (!content) {
      return res.status(400).json({ success: false, message: "Vui lòng cung cấp nội dung văn bản cần chỉnh sửa." });
    }

    const config = await ChatbotConfig.findOne();
    if (!config || !config.geminiApiKey) {
      return res.status(400).json({ success: false, message: "Chưa cấu hình Gemini API Key." });
    }

    const genAI = new GoogleGenerativeAI(config.geminiApiKey);
    const candidateModels = DEFAULT_GEMINI_MODELS;
    const callGeminiWithFallback = async (contentPrompt) => {
      let lastErr = null;
      for (const m of candidateModels) {
        try {
          const modelInstance = genAI.getGenerativeModel({ model: m });
          const res = await modelInstance.generateContent(contentPrompt);
          return res.response.text();
        } catch (err) {
          lastErr = err;
          console.warn(`[AI Fix] Model ${m} gặp lỗi:`, err.message, "Đang thử model tiếp theo...");
        }
      }
      throw new Error(formatGeminiErrorMessage(lastErr, "Không thể kết nối đến dịch vụ AI"));
    };

    const fixPrompt = `
Bạn là chuyên gia hiệu đính và chuẩn hóa thể thức văn bản hành chính theo đúng NGHỊ ĐỊNH 30/2020/NĐ-CP của Chính phủ.
Nhiệm vụ của bạn: Tiếp nhận văn bản HTML hiện tại và các gợi ý sửa đổi, sau đó CHỈNH SỬA LẠI TOÀN BỘ VĂN BẢN sao cho chuẩn 100% Nghị định 30.

CÁC YÊU CẦU BẮT BUỘC VỀ THỂ THỨC (NGHỊ ĐỊNH 30/2020/NĐ-CP):
1. ĐẦU VĂN BẢN (Bảng 2 cột cân đối, không viền):
   - Bên trái (Cơ quan ban hành):
     <div style="font-size: 12pt; font-weight: normal; text-transform: uppercase; line-height: 1.3;">ỦY BAN NHÂN DÂN<br>THÀNH PHỐ HỒ CHÍ MINH</div>
     <div style="font-size: 13pt; font-weight: bold; text-transform: uppercase; line-height: 1.3; margin-top: 4px;">TRƯỜNG CAO ĐẲNG BÁCH KHOA<br>NAM SÀI GÒN</div>
     <div style="width: 140px; height: 1px; background-color: #000; margin: 4px auto 8px auto;"></div>
     <div style="font-size: 13pt; margin-top: 4px;">Số: ......</div>
     (Lưu ý: "ỦY BAN NHÂN DÂN THÀNH PHỐ HỒ CHÍ MINH" không được viết tắt, KHÔNG ĐƯỢC IN ĐẬM, viết hoa, xuống dòng 2 dòng. "TRƯỜNG CAO ĐẲNG BÁCH KHOA NAM SÀI GÒN" IN ĐẬM, viết hoa, xuống dòng 2 dòng).
   - Bên phải (Quốc hiệu & Tiêu ngữ):
     <div style="font-size: 12pt; font-weight: bold; text-transform: uppercase; line-height: 1.3;">CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM</div>
     <div style="font-size: 13pt; font-weight: bold; line-height: 1.3; margin-top: 4px;">Độc lập - Tự do - Hạnh phúc</div>
     <div style="width: 160px; height: 1px; background-color: #000; margin: 4px auto 8px auto;"></div>
     <div style="font-size: 13pt; font-style: italic; margin-top: 4px;">Thành phố Hồ Chí Minh, ngày ..... tháng ..... năm 20....</div>

2. TÊN LOẠI VĂN BẢN & TRÍCH YẾU:
   - Tên loại văn bản (TỜ TRÌNH, THÔNG BÁO...): Cỡ chữ 14pt-15pt, in hoa, in đậm, căn giữa.
   - Trích yếu nội dung: Cỡ chữ 13pt-14pt, in đậm, căn giữa (Ví dụ: Về việc mua sắm máy tính mới).

3. NỘI DUNG VĂN BẢN:
   - Font chữ: 'Times New Roman', cỡ chữ 13-14pt, giãn dòng 1.3 - 1.4, căn lề 2 bên (text-align: justify).
   - Thụt đầu dòng: text-indent: 1.27cm (hoặc 1cm).
   - Căn cứ pháp lý: In nghiêng, thụt lề đầu dòng.

4. NƠI NHẬN VÀ CHỮ KÝ (Bảng 2 cột cân đối ở cuối):
   - Bên trái: "Nơi nhận:" cỡ 12pt, in đậm, nghiêng. Danh sách nơi nhận cỡ 11pt, dòng giãn 1.3, có dấu gạch đầu dòng.
   - Bên phải: Chức danh người ký in hoa, in đậm, cỡ 13pt. Dưới có khoảng trống ký và họ tên người ký in đậm.

CÁC GỢI Ý ĐỀ XUẤT CHỈNH SỬA CẦN ÁP DỤNG:
"""
${Array.isArray(suggestions) ? suggestions.join("\n") : (suggestions || "Chuẩn hóa theo Nghị định 30")}
"""

VĂN BẢN GỐC HIỆN TẠI:
"""
${content}
"""

QUY CÁCH ĐẦU RA:
- TUYỆT ĐỐI KHÔNG thêm bất kỳ lời chào, lời dẫn (như "Dưới đây là...", "Tôi đã sửa...").
- Chỉ xuất DUY NHẤT mã HTML hợp lệ chuẩn bắt đầu bằng <div ...> và kết thúc bằng </div>.
`;

    let fixedHtml = (await callGeminiWithFallback(fixPrompt)).trim();
    fixedHtml = fixedHtml
      .replace(/^```html\s*/i, "")
      .replace(/^```markdown\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    const htmlStartIndex = fixedHtml.indexOf("<");
    if (htmlStartIndex > 0) {
      fixedHtml = fixedHtml.substring(htmlStartIndex);
    }

    return res.json({
      success: true,
      message: "Đã tự động chỉnh sửa văn bản theo chuẩn thể thức Nghị định 30 thành công!",
      data: {
        content: fixedHtml,
      },
    });
  } catch (error) {
    console.error("Lỗi fixDocumentCompliance:", error);
    return res.status(500).json({ success: false, message: "Lỗi khi tự động chỉnh sửa thể thức: " + (error.message || ""), error: error.message });
  }
};

/**
 * Lấy lịch sử các bản nháp văn bản do người dùng tạo
 */
const getDraftHistory = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const drafts = await DocumentDraft.find({ creator: userId }).sort({ createdAt: -1 }).limit(20);
    return res.json({ success: true, data: drafts });
  } catch (error) {
    console.error("Lỗi getDraftHistory:", error);
    return res.status(500).json({ success: false, message: "Lỗi tải lịch sử bản nháp" });
  }
};

/**
 * Tải lên tệp Word (.docx) và trích xuất nội dung HTML / văn bản
 */
const uploadAndParseWord = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: "Vui lòng chọn tệp Word (.docx) để tải lên." });
    }

    const fileBuffer = req.file.buffer;
    if (!fileBuffer || fileBuffer.length === 0) {
      return res.status(400).json({ success: false, message: "Tệp tin tải lên rỗng." });
    }

    // 1. Kiểm tra nếu tệp là định dạng .doc nhị phân cũ (magic bytes D0 CF 11 E0)
    if (fileBuffer.length >= 4 && fileBuffer[0] === 0xD0 && fileBuffer[1] === 0xCF && fileBuffer[2] === 0x11 && fileBuffer[3] === 0xE0) {
      return res.status(400).json({
        success: false,
        message: "Tệp tin của bạn thuộc định dạng Word .doc đời cũ (Microsoft Word 97-2003). Vui lòng mở tệp trong Word trên máy tính, chọn 'Lưu thành' (Save As) dạng .docx rồi tải lên lại để AI thẩm định chính xác nhất!",
      });
    }

    // 2. Kiểm tra nếu tệp thực chất là HTML/MHTML/XML được lưu dưới đuôi .doc / .docx (rất phổ biến khi xuất văn bản từ web)
    const headerPrefix = fileBuffer.slice(0, 1024).toString("utf-8").toLowerCase();
    const isHtmlDoc =
      headerPrefix.includes("<html") ||
      headerPrefix.includes("<!doctype html") ||
      headerPrefix.includes("xmlns:w=\"urn:schemas-microsoft-com:office:word\"") ||
      headerPrefix.includes("xmlns:o=\"urn:schemas-microsoft-com:office:office\"") ||
      headerPrefix.includes("<body") ||
      headerPrefix.includes("<table");

    let htmlContent = "";

    if (isHtmlDoc) {
      // Đọc trực tiếp nội dung HTML từ fileBuffer
      const fullText = fileBuffer.toString("utf-8");
      // Trích xuất phần thân bên trong <body>...</body> nếu có
      const bodyMatch = fullText.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
      if (bodyMatch && bodyMatch[1]) {
        htmlContent = bodyMatch[1].trim();
      } else {
        htmlContent = fullText.trim();
      }
    } else {
      // 3. Kiểm tra xem có phải chuẩn tệp nén ZIP (.docx chuẩn luôn bắt đầu bằng magic bytes PK\x03\x04 hoặc PK\x05\x06)
      const isZip = fileBuffer.length >= 4 && fileBuffer[0] === 0x50 && fileBuffer[1] === 0x4B;

      if (!isZip) {
        return res.status(400).json({
          success: false,
          message: "Tệp tải lên không phải là định dạng Word .docx chuẩn. Vui lòng mở tệp trong Microsoft Word hoặc Google Docs, chọn 'Lưu thành' (Save As) tệp .docx rồi tải lên lại!",
        });
      }

      // Chuyển đổi DOCX sang HTML bằng mammoth
      const options = {
        styleMap: [
          "p[style-name='Heading 1'] => h1:fresh",
          "p[style-name='Heading 2'] => h2:fresh",
          "p[style-name='Heading 3'] => h3:fresh",
        ],
      };

      try {
        const conversionResult = await mammoth.convertToHtml({ buffer: fileBuffer }, options);
        htmlContent = conversionResult.value || "";
      } catch (parseErr) {
        // Fallback thử trích xuất raw text nếu convert HTML thất bại
        try {
          const rawResult = await mammoth.extractRawText({ buffer: fileBuffer });
          if (rawResult.value) {
            htmlContent = rawResult.value.split("\n").filter(l => l.trim()).map(l => `<p>${l}</p>`).join("");
          } else {
            throw parseErr;
          }
        } catch (fallbackErr) {
          console.warn("Lỗi mammoth parse:", parseErr.message);
          return res.status(400).json({
            success: false,
            message: "Không thể đọc nội dung tệp .docx do tệp bị lỗi hoặc không đúng chuẩn. Vui lòng mở tệp bằng Word, lưu lại thành .docx mới và thử lại!",
            error: parseErr.message,
          });
        }
      }
    }

    if (!htmlContent || htmlContent.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: "Không tìm thấy nội dung văn bản trong tệp tin Word đã tải lên.",
      });
    }

    // Bọc nội dung trong thẻ div chuẩn hiển thị nếu chưa có bọc
    if (!htmlContent.startsWith("<div") && !htmlContent.startsWith("<table")) {
      htmlContent = `<div style="font-family: 'Times New Roman', Times, serif; font-size: 13pt; line-height: 1.45; text-align: justify;">${htmlContent}</div>`;
    }

    return res.json({
      success: true,
      message: "Trích xuất nội dung tệp Word thành công!",
      data: {
        fileName: req.file.originalname,
        content: htmlContent,
      },
    });
  } catch (error) {
    console.error("Lỗi uploadAndParseWord:", error);
    return res.status(500).json({
      success: false,
      message: "Không thể đọc nội dung tệp Word. Vui lòng đảm bảo tệp có định dạng .docx hợp lệ. Chi tiết: " + (error.message || ""),
      error: error.message,
    });
  }
};

module.exports = {
  generateAIDraft,
  auditDocumentCompliance,
  fixDocumentCompliance,
  uploadAndParseWord,
  getDraftHistory,
};
