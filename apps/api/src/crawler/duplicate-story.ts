import { ztteam_buildSmartProfile, ztteam_cosine, ztteam_vectorize } from '../render/smart-select';

/**
 * ZTTeam: Chống cào trùng. Hai bài được coi là trùng khi gần như cùng tiêu đề, hoặc cùng tiêu đề + mở bài.
 * Ngưỡng đo trên 757 bài mv.imsb.info (11-12/2026): bài viết lại bị loại, diễn biến mới của cùng vụ việc được giữ.
 */
export const ZTTEAM_DUPLICATE_TITLE_SCORE = 0.7;
export const ZTTEAM_DUPLICATE_BODY_SCORE = 0.6;
export const ZTTEAM_DUPLICATE_DAYS = 5;

/** Website bật chống trùng, phân cách bằng dấu phẩy trong env ZTTEAM_DEDUPE_SITES. */
export function ztteam_isDedupeSite(wpUrl?: string | null): boolean {
  const hosts = (process.env.ZTTEAM_DEDUPE_SITES || 'mv.imsb.info,imsb.info').split(',').map(host => host.trim().toLowerCase());
  try {
    return hosts.includes(new URL(wpUrl || '').hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface ZTTeamStoryText {
  title: string;
  body: string;
}

/** Caption lưu dạng "TIÊU ĐỀ\n\nmở bài\n\n#hashtag"; chỉ lấy phần mở bài để so với bài mới. */
export function ztteam_captionBody(caption?: string | null): string {
  return (caption || '').split(/\n\s*\n/).slice(1).join(' ').slice(0, 280);
}

export function ztteam_findDuplicateStory<T extends ZTTeamStoryText>(
  story: ZTTeamStoryText, recent: readonly T[],
): { match: T; score: number } | null {
  if (recent.length === 0) return null;
  const profile = ztteam_buildSmartProfile([...recent, story].map(item => ({
    page_id: null, wp_post_title: item.title, ai_caption: item.body, current_views: 0,
  })));
  const title = ztteam_vectorize(story.title, null, profile);
  const full = ztteam_vectorize(story.title, story.body.slice(0, 280), profile);
  let best: { match: T; score: number } | null = null;
  for (const item of recent) {
    const titleScore = ztteam_cosine(title, ztteam_vectorize(item.title, null, profile));
    const bodyScore = ztteam_cosine(full, ztteam_vectorize(item.title, item.body, profile));
    if (titleScore < ZTTEAM_DUPLICATE_TITLE_SCORE && bodyScore < ZTTEAM_DUPLICATE_BODY_SCORE) continue;
    const score = Math.max(titleScore, bodyScore);
    if (!best || score > best.score) best = { match: item, score };
  }
  return best;
}
