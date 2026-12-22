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
/** 21/12/2026: nâng mặc định lên 2 bản cho câu chuyện nóng (>=5k view trong 48h) để các page Tier A không bị đói bài.
 *  Có thể chỉnh qua env ZTTEAM_HOT_STORY_MAX_COPIES */
export const ZTTEAM_HOT_STORY_MAX_COPIES = Math.max(1, Number(process.env.ZTTEAM_HOT_STORY_MAX_COPIES || 2));

export interface ZTTeamPostedCopy extends ZTTeamStoryText {
  page_id: string | null;
  wp_post_id: string;
  current_views: number;
  created_at: Date;
}

/**
 * ZTTeam: Gom đủ các bản viết lại của cùng một câu chuyện. Các bản viết lại có tiêu đề khác nhau, nên bài mới
 * thường chỉ giống vài bản. Ngày 9-12/12/2026, tin Minnesota "Two Peas in a Pod" lọt khoảng 10 bản dù giới hạn là 5.
 * Vì vậy lấy thêm các bản giống với những bản đã khớp (tối đa `rounds` vòng).
 */
export function ztteam_expandStoryCluster<T extends ZTTeamStoryText>(
  matches: readonly { match: T; score: number }[], recent: readonly T[], rounds = 2,
): { match: T; score: number }[] {
  const found = new Map<T, { match: T; score: number }>(matches.map(m => [m.match, m]));
  let frontier = matches.map(m => m.match);
  for (let round = 0; round < rounds && frontier.length; round++) {
    const next: T[] = [];
    for (const item of frontier) {
      for (const similar of ztteam_findSimilarStories(item, recent.filter(post => post !== item))) {
        if (found.has(similar.match)) continue;
        found.set(similar.match, similar);
        next.push(similar.match);
      }
    }
    frontier = next;
  }
  return [...found.values()];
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

/**
 * ZTTeam: Chống trùng theo tên người (15/12/2026). Bản viết lại đổi tiêu đề nhiều nên so chữ bỏ sót
 * (VD "She attended a charity gala..." và "Missing socialite Linda Beall found dead..."). Tên nạn nhân thì giữ nguyên.
 */
const ZTTEAM_NAME_STOP_WORDS = new Set((
  'the a an and or of in on at to for from by with as after before during over under into near about against without '
  + 'he she his her him they them their we our you your i it its this that these those who what when where why how '
  + 'mr mrs ms dr sir lady st saint fort port mount mt lake river creek beach bay island islands county city town state '
  + 'states united kingdom new north south east west central upper lower great little big old los las san santa el la de del '
  + 'police department dept sheriff sheriffs office court supreme federal district high school university college academy '
  + 'airport airlines airline air force army navy marine marines coast guard fire rescue hospital medical center centre '
  + 'church house senate congress white black red blue green gold golden national international world global american '
  + 'news daily times post fox cnn nbc abc cbs bbc nypd fbi cia ice tsa nasa got talent street road avenue highway park '
  + 'family families mother father mom dad son daughter wife husband boy girl man woman teen baby brother sister friends '
  + 'home invasion found dead death row behind bars hills islamic eye opener killer suspect victim '
  + 'breaking update exclusive heartbreaking tragic watch video photos inside family christmas thanksgiving halloween easter '
  + 'january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday '
  + 'texas florida california oregon ohio indiana minnesota georgia nevada utah arizona alaska hawaii washington york jersey carolina dakota virginia '
  + 'mexico canada england scotland ireland wales australia london paris yorkshire portugal israel china russia ukraine iran '
  + 'angeles vegas francisco diego antonio jose orleans brooklyn manhattan queens bronx chicago boston miami houston dallas atlanta seattle philadelphia philly'
).split(/\s+/));

/** Người nổi tiếng xuất hiện ở nhiều tin khác nhau: không chặn theo tên. Thêm bằng env ZTTEAM_DEDUPE_NAME_IGNORE (phân cách dấu phẩy). */
const ZTTEAM_PUBLIC_NAMES = [
  'donald trump', 'joe biden', 'kamala harris', 'jd vance', 'elon musk', 'barack obama', 'hillary clinton', 'bill clinton',
  'gavin newsom', 'kathy hochul', 'zohran mamdani', 'eric adams', 'ron desantis', 'greg abbott', 'vladimir putin',
  'volodymyr zelensky', 'benjamin netanyahu', 'king charles', 'prince harry', 'prince william', 'meghan markle',
  'kate middleton', 'taylor swift', 'pope leo', 'mike johnson', 'chuck schumer', 'nancy pelosi', 'kristi noem',
  'pete hegseth', 'marco rubio', 'karoline leavitt', 'kash patel', 'pam bondi', 'tom homan', 'scott bessent',
];

export function ztteam_normalizeName(text: string): string {
  return ` ${(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]+/g, ' ').trim()} `;
}

/** Cặp "Tên Họ" viết hoa chữ cái đầu trong văn bản thường (tiêu đề VIẾT HOA toàn bộ thì không tách được, dùng mở bài) */
export function ztteam_extractPersonNames(text: string): string[] {
  const names = new Set<string>();
  const tokens = (text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^A-Za-z'’-]+/);
  for (let i = 0; i + 1 < tokens.length; i++) {
    const a = tokens[i].replace(/['’]s$/, ''), b = tokens[i + 1].replace(/['’]s$/, '');
    const isCap = (w: string) => /^[A-Z][a-z]+(?:-[A-Z]?[a-z]+)?$/.test(w) && w.length >= 3;
    if (!isCap(a) || !isCap(b)) continue;
    const la = a.toLowerCase(), lb = b.toLowerCase();
    if (ZTTEAM_NAME_STOP_WORDS.has(la) || ZTTEAM_NAME_STOP_WORDS.has(lb)) continue;
    names.add(`${la} ${lb}`.replace(/-/g, ' '));
  }
  const ignore = new Set([...ZTTEAM_PUBLIC_NAMES,
    ...(process.env.ZTTEAM_DEDUPE_NAME_IGNORE || '').split(',').map(n => n.trim().toLowerCase()).filter(Boolean)]);
  return [...names].filter(n => !ignore.has(n));
}

/**
 * Tên nhân vật chính của bài: tên trong tiêu đề. Tiêu đề VIẾT HOA toàn bộ thì lấy tên ở mở bài có mặt trong tiêu đề;
 * tiêu đề không nêu tên (VD "NEWLYWED, 70, VANISHES...") thì lấy tên ở 300 ký tự đầu của mở bài.
 */
export function ztteam_storyPersonNames(story: ZTTeamStoryText): string[] {
  const title = story.title || '';
  const allCaps = title === title.toUpperCase();
  if (!allCaps) return ztteam_extractPersonNames(title);
  const normTitle = ztteam_normalizeName(title);
  const bodyNames = ztteam_extractPersonNames(story.body.slice(0, 600));
  const inTitle = bodyNames.filter(n => normTitle.includes(` ${n} `));
  if (inTitle.length) return inTitle;
  /** Tiêu đề có tên mà mở bài không có -> không đoán */
  return ztteam_extractPersonNames(story.body.slice(0, 300));
}

/** Bài cũ có tiêu đề chứa tên người của bài mới */
export function ztteam_findNameDuplicates<T extends ZTTeamStoryText>(
  story: ZTTeamStoryText, recent: readonly T[],
): { match: T; name: string }[] {
  const names = ztteam_storyPersonNames(story);
  if (!names.length) return [];
  const out: { match: T; name: string }[] = [];
  for (const item of recent) {
    const title = ztteam_normalizeName(item.title);
    const name = names.find(n => title.includes(` ${n} `));
    if (name) out.push({ match: item, name });
  }
  return out;
}

/**
 * ZTTeam: Giữ chỗ câu chuyện đang được cào. imsb.info và mv.imsb.info thường cào cùng 1 bài trong cùng phút,
 * cả hai kiểm tra trùng trước khi bài kia kịp lưu (15/12/2026: James Turner, Christa Pike lên 2 page cùng lúc).
 */
const ZTTEAM_CLAIM_HOURS = 6;
const ztteam_storyClaims = new Map<string, ZTTeamStoryText & { at: number }>();

export function ztteam_claimStory(key: string, story: ZTTeamStoryText, now = Date.now()):
  { ok: true } | { ok: false; title: string; reason: string } {
  for (const [k, claim] of ztteam_storyClaims) {
    if (now - claim.at > ZTTEAM_CLAIM_HOURS * 3600e3) ztteam_storyClaims.delete(k);
  }
  const claims = [...ztteam_storyClaims.entries()].filter(([k]) => k !== key).map(([, c]) => c);
  const similar = ztteam_findSimilarStories(story, claims);
  if (similar.length) return { ok: false, title: similar[0].match.title, reason: `giống ${(similar[0].score * 100).toFixed(0)}%` };
  const byName = ztteam_findNameDuplicates(story, claims);
  if (byName.length) return { ok: false, title: byName[0].match.title, reason: `cùng nhân vật "${byName[0].name}"` };
  ztteam_storyClaims.set(key, { ...story, at: now });
  return { ok: true };
}

export function ztteam_releaseStory(key: string): void {
  ztteam_storyClaims.delete(key);
}
