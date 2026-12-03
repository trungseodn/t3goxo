import { ztteam_buildSmartProfile, ztteam_canBoostNow, ztteam_rankBySimilarity, ZTTeamSmartPost } from './smart-select';

const post = (page_id: string, wp_post_title: string, current_views: number): ZTTeamSmartPost =>
  ({ page_id, wp_post_title, ai_caption: null, current_views });

describe('smart post selection', () => {
  const history = [
    post('a', 'Pilot radio warning before Learjet plane crash in Gulf', 2400),
    post('a', 'Senate votes on border funding bill', 40),
    post('a', 'Bakery wins regional bread award', 30),
    post('b', 'Puppy rescued from frozen lake by firefighters', 60),
    post('b', 'School board approves budget', 20),
  ];
  const queue = [
    { data: { wp_post_title: 'Local bakery opens second shop', ai_caption: null } },
    { data: { wp_post_title: 'Learjet crash: final radio call from pilot revealed', ai_caption: null } },
  ];

  it('moves posts similar to a recommended post to the front', () => {
    const ranked = ztteam_rankBySimilarity(queue, ztteam_buildSmartProfile(history), 'a');
    expect(ranked.items[0]).toBe(queue[1]);
    expect(ranked.topScore).toBeGreaterThan(0.14);
  });

  it('keeps the original order for pages without a recommended post', () => {
    const ranked = ztteam_rankBySimilarity(queue, ztteam_buildSmartProfile(history), 'b');
    expect(ranked).toEqual({ items: queue, topScore: 0 });
  });

  it('only boosts in US waking hours and three hours after the last post', () => {
    expect(ztteam_canBoostNow(new Date('2026-12-03T18:00:00Z'), 180)).toBe(true);
    expect(ztteam_canBoostNow(new Date('2026-12-03T18:00:00Z'), 179)).toBe(false);
    expect(ztteam_canBoostNow(new Date('2026-12-03T08:00:00Z'), 600)).toBe(false);
  });
});
