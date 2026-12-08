import mammoth from 'mammoth';

export interface ParsedGeminiPart {
  text?: string;
  inlineData?: {
    data: string;
    mimeType: string;
  };
}

export interface ParsedDocumentResult {
  kind: 'docx' | 'text' | 'pdf' | 'image' | 'unknown';
  extractedText: string;
  inlineParts: ParsedGeminiPart[];
  embeddedImageCount: number;
  warnings: string[];
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return '';
      }
    });
}

function stripTagsClean(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<br\s*\/?>/gi, ' / ')
      .replace(/<\/p>\s*<p[^>]*>/gi, ' ; ')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Chuyển đổi HTML từ mammoth sang Markdown có cấu trúc chuẩn xác:
 * - Giữ nguyên cấu trúc bảng (<table> -> Markdown table `| col1 | col2 |`) để không bao giờ bị lệch cột từ vựng - nghĩa - phiên âm.
 * - Giữ nguyên tiêu đề mục/bài học (<h1>..<h6> -> # ..) để nhận diện chính xác Bài 1, Bài 2, Unit...
 * - Giữ nguyên danh sách gạch đầu dòng và đoạn văn.
 */
function htmlToStructuredMarkdown(html: string): string {
  if (!html) return '';

  // 1. Chuyển từng <table> sang bảng Markdown chuẩn
  let out = html.replace(/<table[\s\S]*?<\/table>/gi, (tableHtml) => {
    const rows: string[][] = [];
    const rowMatches = tableHtml.match(/<tr[\s\S]*?<\/tr>/gi) || [];

    for (const rowHtml of rowMatches) {
      const cells: string[] = [];
      const cellMatches = rowHtml.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) || [];
      for (const cellHtml of cellMatches) {
        const cleanCell = stripTagsClean(cellHtml).replace(/\|/g, '\\|');
        cells.push(cleanCell);
      }
      if (cells.some((c) => c.length > 0)) {
        rows.push(cells);
      }
    }

    if (rows.length === 0) return '\n';

    const maxCols = Math.max(...rows.map((r) => r.length));
    const normalized = rows.map((r) => {
      const copy = [...r];
      while (copy.length < maxCols) copy.push('');
      return `| ${copy.join(' | ')} |`;
    });

    if (normalized.length >= 2) {
      const sep = `| ${Array(maxCols).fill('---').join(' | ')} |`;
      normalized.splice(1, 0, sep);
    }

    return `\n\n${normalized.join('\n')}\n\n`;
  });

  // 2. Chuyển tiêu đề (giúp bảo toàn tên Bài học / Chương / Unit)
  out = out.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, content) => {
    const hashes = '#'.repeat(Math.min(6, Math.max(1, Number(level))));
    const text = stripTagsClean(content);
    return text ? `\n\n${hashes} ${text}\n` : '\n';
  });

  // 3. Chuyển danh sách
  out = out.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, content) => {
    const text = stripTagsClean(content);
    return text ? `\n- ${text}` : '';
  });

  // 4. Chuyển đoạn văn & xuống dòng
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<\/p>/gi, '\n');
  out = out.replace(/<\/div>/gi, '\n');

  // 5. Loại bỏ các thẻ HTML còn lại (nhưng giữ chữ bên trong)
  out = out.replace(/<img[^>]*>/gi, '');
  out = out.replace(/<[^>]+>/g, '');
  out = decodeHtmlEntities(out);

  // 6. Chuẩn hóa khoảng trắng thừa nhưng giữ nguyên ngắt dòng
  return out
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractBase64AndMime(
  input: string,
  fallbackMime = 'application/octet-stream'
): { base64: string; mimeType: string } {
  let base64 = (input || '').trim();
  let mimeType = fallbackMime;

  if (base64.startsWith('data:')) {
    const match = base64.match(/^data:([^;]+);base64,(.+)$/s);
    if (match) {
      mimeType = match[1] || mimeType;
      base64 = match[2];
    } else {
      base64 = base64.replace(/^data:[^;]+;base64,/, '');
    }
  }

  return { base64, mimeType };
}

export function detectDocumentKind(fileName?: string, mimeType?: string): ParsedDocumentResult['kind'] {
  const lowerName = (fileName || '').toLowerCase();
  const lowerMime = (mimeType || '').toLowerCase();

  if (
    lowerName.endsWith('.docx') ||
    lowerMime === DOCX_MIME ||
    lowerMime.includes('wordprocessingml')
  ) {
    return 'docx';
  }

  if (lowerName.endsWith('.pdf') || lowerMime === 'application/pdf') {
    return 'pdf';
  }

  if (
    lowerMime.startsWith('image/') ||
    /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(lowerName)
  ) {
    return 'image';
  }

  if (
    lowerMime.startsWith('text/') ||
    lowerMime === 'application/csv' ||
    /\.(txt|md|csv|tsv|json)$/i.test(lowerName)
  ) {
    return 'text';
  }

  return 'unknown';
}

/**
 * Bộ phân tích tài liệu đa định dạng cho AI:
 * - `.docx`: dùng mammoth giữ nguyên bảng từ vựng, tiêu đề bài học VÀ trích xuất cả ảnh nhúng bên trong file Word (nếu có).
 * - `.txt` / `.md` / `.csv`: giải mã UTF-8 chuẩn xác.
 * - `.pdf` / ảnh: đóng gói inlineData để Gemini Vision đọc trực tiếp.
 */
export async function parseDocumentForGemini(options: {
  base64Data?: string;
  mimeType?: string;
  fileName?: string;
  maxEmbeddedImages?: number;
}): Promise<ParsedDocumentResult> {
  const { base64Data, mimeType, fileName, maxEmbeddedImages = 6 } = options;

  if (!base64Data) {
    return {
      kind: 'unknown',
      extractedText: '',
      inlineParts: [],
      embeddedImageCount: 0,
      warnings: [],
    };
  }

  const { base64, mimeType: detectedMime } = extractBase64AndMime(
    base64Data,
    mimeType || 'application/octet-stream'
  );
  const effectiveMime = mimeType || detectedMime;
  const kind = detectDocumentKind(fileName, effectiveMime);
  const warnings: string[] = [];

  // 1. Xử lý file Word .docx (hỗ trợ cả văn bản, bảng biểu nhiều cột và ảnh nhúng trong Word)
  if (kind === 'docx') {
    const buffer = Buffer.from(base64, 'base64');
    const embeddedImages: ParsedGeminiPart[] = [];

    try {
      const htmlResult = await mammoth.convertToHtml(
        { buffer },
        {
          convertImage: mammoth.images.imgElement(async (image: any) => {
            try {
              const imgMime = image.contentType || 'image/png';
              if (
                embeddedImages.length < maxEmbeddedImages &&
                (imgMime.startsWith('image/png') ||
                  imgMime.startsWith('image/jpeg') ||
                  imgMime.startsWith('image/webp'))
              ) {
                const imgBase64 = await image.read('base64');
                if (imgBase64 && imgBase64.length < 12 * 1024 * 1024) {
                  embeddedImages.push({
                    inlineData: {
                      data: imgBase64,
                      mimeType: imgMime,
                    },
                  });
                }
              }
            } catch {
              // Bỏ qua ảnh nhúng lỗi định dạng (vd EMF/WMF cũ)
            }
            return { src: '' };
          }),
        }
      );

      let structuredText = htmlToStructuredMarkdown(htmlResult.value || '');

      // Dự phòng extractRawText nếu HTML rỗng hoặc thiếu chữ
      if (!structuredText || structuredText.length < 10) {
        const rawRes = await mammoth.extractRawText({ buffer });
        if (rawRes.value && rawRes.value.trim().length > structuredText.length) {
          structuredText = rawRes.value.trim();
        }
      }

      if (htmlResult.messages && htmlResult.messages.length > 0) {
        warnings.push(...htmlResult.messages.slice(0, 3).map((m: any) => m.message || String(m)));
      }

      if (!structuredText && embeddedImages.length === 0) {
        throw new Error(
          'Không tìm thấy nội dung văn bản hoặc hình ảnh đọc được trong tệp .docx này. Vui lòng kiểm tra xem tệp có bị mã hóa hoặc trống không.'
        );
      }

      return {
        kind: 'docx',
        extractedText: structuredText,
        inlineParts: embeddedImages,
        embeddedImageCount: embeddedImages.length,
        warnings,
      };
    } catch (err: any) {
      const msg = err?.message || String(err);
      if (msg.includes('central directory') || msg.includes('zip')) {
        throw new Error(
          'Tệp .docx không hợp lệ hoặc là định dạng Word cũ (.doc). Vui lòng lưu lại dưới dạng .docx (Word 2007+) hoặc PDF rồi tải lên lại.'
        );
      }
      throw new Error(`Không thể đọc tệp .docx "${fileName || ''}": ${msg}`);
    }
  }

  // 2. Xử lý văn bản thuần (.txt, .md, .csv)
  if (kind === 'text') {
    const decodedText = Buffer.from(base64, 'base64').toString('utf-8').trim();
    return {
      kind: 'text',
      extractedText: decodedText,
      inlineParts: [],
      embeddedImageCount: 0,
      warnings,
    };
  }

  // 3. Xử lý PDF và Ảnh (đưa thẳng vào Gemini multimodal inlineData)
  if (kind === 'pdf' || kind === 'image') {
    const safeMime = kind === 'pdf' ? 'application/pdf' : effectiveMime.startsWith('image/') ? effectiveMime : 'image/jpeg';
    return {
      kind,
      extractedText: '',
      inlineParts: [
        {
          inlineData: {
            data: base64,
            mimeType: safeMime,
          },
        },
      ],
      embeddedImageCount: 0,
      warnings,
    };
  }

  // 4. Kiểm tra chữ ký ZIP PK\x03\x04 để tự nhận diện file .docx ngay cả khi trình duyệt không gửi MIME chuẩn
  try {
    const buf = Buffer.from(base64.slice(0, 64), 'base64');
    if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
      return parseDocumentForGemini({
        base64Data: base64,
        mimeType: DOCX_MIME,
        fileName: fileName || 'document.docx',
        maxEmbeddedImages,
      });
    }
  } catch {}

  return {
    kind: 'unknown',
    extractedText: '',
    inlineParts: [
      {
        inlineData: {
          data: base64,
          mimeType: effectiveMime || 'application/pdf',
        },
      },
    ],
    embeddedImageCount: 0,
    warnings: ['Không nhận diện rõ định dạng, đang thử đọc trực tiếp bằng AI.'],
  };
}

/**
 * Chia nhỏ văn bản tài liệu rất dài (ví dụ file Word hàng chục trang) theo ranh giới đoạn/dòng
 * để trích xuất trọn vẹn 100% từ vựng & ngữ pháp mà không bị cắt cụt đầu ra JSON.
 */
export function chunkDocumentText(text: string, maxChunkChars = 16000): string[] {
  const trimmed = (text || '').trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChunkChars) return [trimmed];

  const lines = trimmed.split('\n');
  const chunks: string[] = [];
  let current = '';

  for (const line of lines) {
    if (current.length + line.length + 1 > maxChunkChars && current.trim().length > 0) {
      chunks.push(current.trim());
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current.trim().length > 0) {
    chunks.push(current.trim());
  }

  return chunks;
}
