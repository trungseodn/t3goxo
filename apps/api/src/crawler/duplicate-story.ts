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
  const matches = ztteam_findSimilarStories(story, recent);
  return matches.length ? matches[0] : null;
}

/** Mọi bài cũ trùng với bài mới, giống nhất đứng đầu. */
export function ztteam_findSimilarStories<T extends ZTTeamStoryText>(
  story: ZTTeamStoryText, recent: readonly T[],
): { match: T; score: number }[] {
  if (recent.length === 0) return [];
  const profile = ztteam_buildSmartProfile([...recent, story].map(item => ({
    page_id: null, wp_post_title: item.title, ai_caption: item.body, current_views: 0,
  })));
  const title = ztteam_vectorize(story.title, null, profile);
  const full = ztteam_vectorize(story.title, story.body.slice(0, 280), profile);
  const matches: { match: T; score: number }[] = [];
  for (const item of recent) {
    const titleScore = ztteam_cosine(title, ztteam_vectorize(item.title, null, profile));
    const bodyScore = ztteam_cosine(full, ztteam_vectorize(item.title, item.body, profile));
    if (titleScore < ZTTEAM_DUPLICATE_TITLE_SCORE && bodyScore < ZTTEAM_DUPLICATE_BODY_SCORE) continue;
    matches.push({ match: item, score: Math.max(titleScore, bodyScore) });
  }
  return matches.sort((a, b) => b.score - a.score);
}

/**
 * ZTTeam: Bám theo chuyện nóng. Dữ liệu 3-8/12/2026: 5 bản viết khác nhau về vụ mất tích ở Oregon trên 5 page
 * đều lên đề xuất (8k-39k view). Vì vậy bài trùng vẫn được nhận khi câu chuyện đang nóng, nhưng chỉ cho page chưa có nó.
 */
export const ZTTEAM_HOT_STORY_VIEWS = 5000;
export const ZTTEAM_HOT_STORY_HOURS = 48;
export const ZTTEAM_HOT_STORY_MAX_COPIES = 5;

export interface ZTTeamPostedCopy extends ZTTeamStoryText {
  page_id: string | null;
  wp_post_id: string;
  current_views: number;
  created_at: Date;
}

export function ztteam_hotStoryDecision(
  matches: readonly { match: ZTTeamPostedCopy }[], now: Date,
): { allow: boolean; hotViews: number; excludePageIds: Set<string> } {
  const excludePageIds = new Set(matches.map(m => m.match.page_id).filter((id): id is string => !!id));
  const hotViews = Math.max(0, ...matches.map(m => m.match.current_views));
  const newest = Math.max(...matches.map(m => m.match.created_at.getTime()));
  const copies = new Set(matches.map(m => m.match.wp_post_id)).size;
  const allow = matches.length > 0
    && hotViews >= ZTTEAM_HOT_STORY_VIEWS
    && now.getTime() - newest <= ZTTEAM_HOT_STORY_HOURS * 60 * 60 * 1000
    && copies < ZTTEAM_HOT_STORY_MAX_COPIES;
  return { allow, hotViews, excludePageIds };
}
