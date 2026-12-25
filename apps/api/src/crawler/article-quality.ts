import * as cheerio from 'cheerio';

/**
 * Các phân đoạn đường dẫn URL thuộc trang video, media, gallery, livestream hoặc hồ sơ tác giả
 * (không phải bài báo/câu chuyện văn bản chuẩn).
 */
export const ZTTEAM_NON_ARTICLE_MEDIA_PATHS = [
  '/video/',
  '/videos/',
  '/watch/',
  '/clip/',
  '/clips/',
  '/podcast/',
  '/podcasts/',
  '/audio/',
  '/gallery/',
  '/galleries/',
  '/photos/',
  '/pictures/',
  '/slideshow/',
  '/slideshows/',
  '/live/',
  '/live-updates/',
  '/live-blog/',
  '/livestream/',
  '/shows/',
  '/authors/',
  '/writers/',
  '/writer/',
  '/contributors/',
  '/contributor/',
  '/staff/',
];

/**
 * Kiểm tra URL có thuộc trang video/media/gallery/hồ sơ tác giả hay không.
 */
export function ztteam_isNonArticleMediaUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const rawPath = parsed.pathname || '/';
    const normalizedPath = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
    const pathLower = normalizedPath.toLowerCase();

    for (const keyword of ZTTEAM_NON_ARTICLE_MEDIA_PATHS) {
      if (pathLower.includes(keyword) || pathLower.endsWith(keyword.slice(0, -1))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Kiểm tra thẻ meta og:type có khai báo rõ là trang video/audio/profile không.
 */
export function ztteam_isNonArticleOgType(ogType?: string | null): boolean {
  const normalized = (ogType || '').trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === 'video' ||
    normalized.startsWith('video.') ||
    normalized === 'music' ||
    normalized.startsWith('music.') ||
    normalized === 'profile'
  );
}

/**
 * Loại bỏ các từ viết tắt phổ biến (U.S., A.I., Dr., Dec., ...) trước khi đếm dấu kết thúc câu
 * để tránh tiêu đề video chứa "U.S." hoặc "A.I." đánh lừa bộ đếm câu hoàn chỉnh.
 */
export function ztteam_countRealSentences(text: string): number {
  if (!text) return 0;
  const normalized = text
    .replace(/\b(?:[A-Za-z]\.){2,}/g, ' ')
    .replace(
      /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Gov|Sen|Rep|Gen|Sgt|Lt|Capt|Col|Rev|Inc|Ltd|Corp|Co|vs|etc|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\./gi,
      ' ',
    );
  return (normalized.match(/[.!?](\s+|$)/g) || []).length;
}

const TIMESTAMP_OR_UI_PARAGRAPH_REGEX =
  /^(?:up next|videos?|watch|more videos?|latest videos?|playlist|featured|recommended|advertisement|sponsored|\d{1,2}:\d{2}(?::\d{2})?|\d+\s*[smhd]\s*ago(?:\s*\(\d{1,2}:\d{2}\))?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)\.?\s+\d{1,2},?\s+\d{4}\s*(?:\d{1,2}:\d{2})?)$/i;

/**
 * Kiểm duyệt cấu trúc HTML bài viết sau khi bóc tách bằng Readability.
 * Chặn các trang danh sách video/playlist/lưới thẻ link (như CBS /video/ hoặc NBC /nightly-news/video/)
 * nơi nội dung chỉ gồm hàng chục thẻ <h2>/<h3> + ảnh thumbnail + thời lượng 01:29 mà không có đoạn văn thực sự.
 */
export function ztteam_validateArticleHtmlStructure(
  contentHtml: string,
): { isValid: boolean; reason?: string } {
  if (!contentHtml || !contentHtml.trim()) {
    return { isValid: true };
  }

  const $ = cheerio.load(contentHtml);

  const allParagraphs = $('p')
    .toArray()
    .map(el => $(el).text().replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const proseParagraphs = allParagraphs.filter(
    text => text.length >= 40 && !TIMESTAMP_OR_UI_PARAGRAPH_REGEX.test(text),
  );
  const proseChars = proseParagraphs.reduce((sum, p) => sum + p.length, 0);

  const headings = $('h1, h2, h3, h4')
    .toArray()
    .map(el => $(el).text().replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const headingCount = headings.length;
  const headingChars = headings.reduce((sum, h) => sum + h.length, 0);

  const listItemCount = $('li').length;
  const timestampCount = allParagraphs.filter(text =>
    /^(?:\d{1,2}:\d{2}(?::\d{2})?|\d+\s*[smhd]\s*ago(?:\s*\(\d{1,2}:\d{2}\))?)$/i.test(text),
  ).length;

  /** Trường hợp 1: Lưới thẻ video / tiêu đề liên quan dày đặc (VD CBS /video/ có 30-200 thẻ <h3>, 0-1 đoạn <p>) */
  if (
    headingCount >= 6 &&
    (proseParagraphs.length < 2 || proseChars < 250 || headingChars > proseChars * 1.5)
  ) {
    return {
      isValid: false,
      reason: `Cấu trúc dạng danh sách/lưới video (${headingCount} tiêu đề con, chỉ ${proseParagraphs.length} đoạn văn / ${proseChars} ký tự nội dung)`,
    };
  }

  /** Trường hợp 2: Playlist dạng <ul><li> kèm tiêu đề hoặc thời lượng video (VD NBC /nightly-news/video/) */
  if (listItemCount >= 6 && proseParagraphs.length < 2 && (headingCount >= 4 || timestampCount >= 4)) {
    return {
      isValid: false,
      reason: `Cấu trúc dạng playlist video (${listItemCount} mục danh sách, ${timestampCount} mốc thời lượng, ${proseParagraphs.length} đoạn văn)`,
    };
  }

  /** Trường hợp 3: Có nhiều thẻ tiêu đề thẻ bài nhưng hoàn toàn không có đoạn văn mô tả nào */
  if (headingCount >= 4 && proseParagraphs.length === 0 && proseChars === 0) {
    return {
      isValid: false,
      reason: `Nội dung chỉ gồm ${headingCount} tiêu đề thẻ bài mà không có đoạn văn bản bài báo`,
    };
  }

  return { isValid: true };
}
