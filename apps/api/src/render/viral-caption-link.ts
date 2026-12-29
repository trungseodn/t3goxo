import { ZTTEAM_NEWS_COMMENT_PREFIXES } from '../common/ztteam_news_comment.util';

export const ZTTEAM_DEFAULT_CAPTION_LINK_THRESHOLD = 10000;

/**
 * Kiểm tra bài viết đã từng gắn link vào caption (hoặc đã xác định lỗi vĩnh viễn không thể sửa caption) hay chưa.
 */
export function ztteam_hasCaptionLinkInjected(linkInjectedType?: string | null): boolean {
  if (!linkInjectedType) return false;
  const normalized = linkInjectedType.trim().toLowerCase();
  return (
    normalized === 'caption' ||
    normalized === 'both' ||
    normalized === 'caption_failed' ||
    normalized === 'comment_caption_failed'
  );
}

/**
 * Xác định video có đủ điều kiện kích hoạt gắn link vào Caption (giai đoạn 2 khi video đạt mốc >= 10k view) hay không.
 */
export function ztteam_shouldInjectViralCaptionLink(params: {
  views: number;
  threshold?: number | null;
  isVideo: boolean;
  wpPostUrl?: string | null;
  linkMode?: string | null;
  linkInjectedType?: string | null;
}): boolean {
  const { views, threshold, isVideo, wpPostUrl, linkMode, linkInjectedType } = params;
  if (!isVideo) return false;
  if (!wpPostUrl || !wpPostUrl.trim()) return false;
  if (linkMode === 'disabled') return false;
  if (ztteam_hasCaptionLinkInjected(linkInjectedType)) return false;

  const effectiveThreshold =
    threshold !== undefined && threshold !== null
      ? Number(threshold)
      : ZTTEAM_DEFAULT_CAPTION_LINK_THRESHOLD;

  if (!Number.isFinite(effectiveThreshold) || effectiveThreshold <= 0) {
    return false;
  }

  return Number(views || 0) >= effectiveThreshold;
}

/**
 * Tính giá trị `link_injected_type` mới sau khi thử gắn link vào caption.
 * - Thành công: 'comment' -> 'both', còn lại -> 'caption'
 * - Lỗi vĩnh viễn (app khác tạo bài / video bị xóa / không hỗ trợ sửa): đánh dấu failed để không spam Graph API
 * - Lỗi tạm thời (mạng / rate limit): giữ nguyên để thử lại ở nhịp cron kế tiếp
 */
export function ztteam_nextCaptionLinkInjectedType(
  prevType: string | null | undefined,
  captionSuccess: boolean,
  permanentFailure: boolean,
): string | null {
  const normalized = (prevType || '').trim().toLowerCase();
  if (captionSuccess) {
    return normalized === 'comment' ? 'both' : 'caption';
  }
  if (permanentFailure) {
    return normalized === 'comment' ? 'comment_caption_failed' : 'caption_failed';
  }
  return prevType || null;
}

/**
 * Phân biệt lỗi Graph API vĩnh viễn (không nên thử lại) và lỗi tạm thời (rate limit / timeout).
 */
export function ztteam_isPermanentCaptionEditError(err: any): boolean {
  const fbErr = err?.response?.data?.error;
  const code = Number(fbErr?.code);
  const subcode = Number(fbErr?.error_subcode);
  const msg = String(fbErr?.message || err?.message || '').toLowerCase();

  /** Rate limit / tạm thời -> luôn cho thử lại */
  if ([4, 17, 32, 368, 613].includes(code)) {
    return false;
  }
  /** Token hết hạn -> không đánh dấu vĩnh viễn để sau khi đổi token có thể chạy lại */
  if (code === 190) {
    return false;
  }

  /** Lỗi quyền sở hữu app hoặc object không tồn tại / không hỗ trợ chỉnh sửa */
  if (code === 10 || code === 200) {
    return true;
  }
  if (code === 100 && subcode === 33) {
    return true;
  }
  if (
    msg.includes('does not exist') ||
    msg.includes('unsupported post request') ||
    msg.includes('not created by the application') ||
    msg.includes('does not have permission for this action') ||
    msg.includes('cannot be edited') ||
    msg.includes('singular statuses api is deprecated')
  ) {
    return true;
  }

  return false;
}

/**
 * Tạo nội dung Caption mới có chèn link bài viết chuẩn báo chí (không spam emoji).
 * - Idempotent: Nếu caption đã chứa URL bài viết (bỏ qua query string) thì giữ nguyên, không gắn trùng.
 * - Nếu cuối caption là dòng hashtag (#news #usnews ...), chèn dòng link ngay phía trên khối hashtag để dễ thấy trên mobile.
 */
export function ztteam_buildCaptionWithLink(
  currentCaption: string | null | undefined,
  trackingLink: string,
  wpPostUrl: string,
  prefix?: string,
): { caption: string; alreadyPresent: boolean } {
  const rawCaption = (currentCaption || '').trim();
  const baseUrl = (wpPostUrl || '').split('?')[0].trim().replace(/\/+$/, '');

  if (baseUrl && rawCaption.toLowerCase().includes(baseUrl.toLowerCase())) {
    return { caption: rawCaption, alreadyPresent: true };
  }

  const chosenPrefix =
    prefix ||
    ZTTEAM_NEWS_COMMENT_PREFIXES[
      Math.floor(Math.random() * ZTTEAM_NEWS_COMMENT_PREFIXES.length)
    ];
  const linkLine = `${chosenPrefix} ${trackingLink}`.trim();

  if (!rawCaption) {
    return { caption: linkLine, alreadyPresent: false };
  }

  const lines = rawCaption.split('\n');
  let lastNonEmptyIdx = lines.length - 1;
  while (lastNonEmptyIdx >= 0 && !lines[lastNonEmptyIdx].trim()) {
    lastNonEmptyIdx--;
  }

  const lastLine = lastNonEmptyIdx >= 0 ? lines[lastNonEmptyIdx].trim() : '';
  const isTrailingHashtagLine =
    lastLine.length > 0 && /^(?:#[A-Za-z0-9_]+\s*)+$/.test(lastLine);

  if (isTrailingHashtagLine) {
    const beforeHashtags = lines.slice(0, lastNonEmptyIdx).join('\n').trim();
    if (beforeHashtags) {
      return {
        caption: `${beforeHashtags}\n\n${linkLine}\n\n${lastLine}`,
        alreadyPresent: false,
      };
    }
    return {
      caption: `${linkLine}\n\n${lastLine}`,
      alreadyPresent: false,
    };
  }

  return {
    caption: `${rawCaption}\n\n${linkLine}`,
    alreadyPresent: false,
  };
}
