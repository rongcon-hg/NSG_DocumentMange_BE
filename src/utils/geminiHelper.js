const GEMINI_REQUEST_OPTIONS = { timeout: 25000 };

const DEFAULT_GEMINI_MODELS = [
  "gemini-3-flash-preview",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite-preview",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-flash-latest",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.0-flash",
];

/**
 * Truy vấn động danh sách model Gemini khả dụng từ API nếu các model mặc định đều lỗi
 */
const fetchAvailableGeminiModels = async (apiKey) => {
  if (!apiKey) return [];
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
    );
    if (!res.ok) return [];
    const data = await res.json();
    const models = (data.models || [])
      .filter(
        (m) =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes("generateContent")
      )
      .map((m) => String(m.name || "").replace(/^models\//, ""))
      .filter(
        (name) =>
          name &&
          name.includes("gemini") &&
          !name.includes("embedding") &&
          !name.includes("imagen") &&
          !name.includes("image") &&
          !name.includes("veo") &&
          !name.includes("tts") &&
          !name.includes("audio") &&
          !name.includes("transcribe") &&
          !name.includes("robotics") &&
          !name.includes("computer-use")
      );

    // Ưu tiên các model flash text ổn định lên đầu
    models.sort((a, b) => {
      const score = (n) => {
        if (n === "gemini-flash-latest" || n === "gemini-flash-lite-latest") return 0;
        if (n.includes("flash") && !n.includes("omni")) return 1;
        if (n.includes("flash")) return 2;
        return 3;
      };
      return score(a) - score(b);
    });
    return models;
  } catch (err) {
    console.warn("[Gemini Helper] Không thể lấy danh sách model khả dụng:", err.message);
    return [];
  }
};

/**
 * Chuyển thông báo lỗi dài dòng / JSON thô từ Google Gemini thành thông báo tiếng Việt ngắn gọn, rõ ràng
 */
const formatGeminiErrorMessage = (err, fallbackPrefix = "AI không thể xử lý yêu cầu này") => {
  const raw = String(err?.message || err || "");
  const lower = raw.toLowerCase();

  if (
    lower.includes("429") ||
    lower.includes("quota exceeded") ||
    lower.includes("too many requests") ||
    lower.includes("resource_exhausted")
  ) {
    return `${fallbackPrefix}: Google Gemini API đã vượt giới hạn lượt gọi hoặc hết hạn mức miễn phí (429). Vui lòng thử lại sau ít phút hoặc cập nhật API Key / gói dịch vụ trong Cấu hình AI.`;
  }
  if (lower.includes("api_key_invalid") || lower.includes("api key not valid")) {
    return `${fallbackPrefix}: Google Gemini API Key không hợp lệ. Vui lòng kiểm tra lại trong Cấu hình AI.`;
  }
  if (lower.includes("403") || lower.includes("permission_denied")) {
    return `${fallbackPrefix}: Gemini API Key không có quyền truy cập model AI này.`;
  }
  if (lower.includes("503") || lower.includes("overloaded") || lower.includes("unavailable")) {
    return `${fallbackPrefix}: Máy chủ Google Gemini đang quá tải tạm thời. Vui lòng thử lại sau giây lát.`;
  }

  const concise = raw.replace(/\[\{"@type".*$/s, "").trim().slice(0, 220);
  return `${fallbackPrefix}: ${concise || "Lỗi kết nối dịch vụ AI"}`;
};

module.exports = {
  GEMINI_REQUEST_OPTIONS,
  DEFAULT_GEMINI_MODELS,
  fetchAvailableGeminiModels,
  formatGeminiErrorMessage,
};
