import { ztteam_captionBody, ztteam_findDuplicateStory, ztteam_isDedupeSite } from './duplicate-story';

describe('duplicate story detection', () => {
  const recent = [
    { title: 'PILOT RECEIVED CHILLING WEATHER WARNING JUST MINUTES BEFORE PLANE PLUNGED INTO THE GULF OF MEXICO, KI//ING SIX FAMILY MEMBERS', body: '' },
    { title: 'TWO FRIENDS VANISH NEAR OREGON RIVER — THEIR TRUCK, PHONES AND DOG LEFT BEHIND', body: '' },
    { title: 'Large earthquake rocks Los Angeles', body: '' },
  ];

  it('matches a rewritten headline of the same story', () => {
    const result = ztteam_findDuplicateStory({
      title: 'Pilot Received Chilling Weather Warning Minutes Before Plane Crashed Into the Gulf of Mexico, Killing Six Family Members', body: '',
    }, recent);
    expect(result?.match).toBe(recent[0]);
  });

  it('keeps a new development of the same story and unrelated stories', () => {
    for (const title of [
      'New surveillance footage reveals Misty Aalto and Cyrus Buchholz’s final known movements — missing Oregon pair seen heading to coast',
      'Senate passes new border funding bill after overnight debate',
    ]) expect(ztteam_findDuplicateStory({ title, body: '' }, recent)).toBeNull();
    expect(ztteam_findDuplicateStory({ title: 'Anything', body: '' }, [])).toBeNull();
  });

  it('reads only the opening text of a stored caption and is enabled for the two news sites only', () => {
    expect(ztteam_captionBody('TITLE\n\nOpening text.\n\n#news')).toBe('Opening text. #news');
    expect(['https://mv.imsb.info/', 'https://imsb.info', 'https://an.imsb.info', null].map(ztteam_isDedupeSite)).toEqual([true, true, false, false]);
  });
});

describe('hot story follow-up', () => {
  const { ztteam_hotStoryDecision } = require('./duplicate-story');
  const now = new Date('2026-12-09T12:00:00Z');
  const copy = (page_id: string, wp_post_id: string, current_views: number, hoursAgo: number) => ({
    match: { title: 'x', body: '', page_id, wp_post_id, current_views, created_at: new Date(now.getTime() - hoursAgo * 3600e3) },
  });

  it('allows another copy of a hot story on a page that does not have it', () => {
    const d = ztteam_hotStoryDecision([copy('p1', '1', 39000, 20), copy('p2', '2', 300, 5)], now);
    expect(d.allow).toBe(true);
    expect([...d.excludePageIds].sort()).toEqual(['p1', 'p2']);
  });

  it('still blocks ordinary duplicates, stale stories and too many copies', () => {
    expect(ztteam_hotStoryDecision([copy('p1', '1', 900, 5)], now).allow).toBe(false);
    expect(ztteam_hotStoryDecision([copy('p1', '1', 9000, 60)], now).allow).toBe(false);
    const many = ['1', '2', '3', '4', '5'].map((id, i) => copy('p' + i, id, 9000, 3));
    expect(ztteam_hotStoryDecision(many, now).allow).toBe(false);
  });
});
