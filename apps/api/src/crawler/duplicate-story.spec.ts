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

  it('by default allows up to 2 copies of a hot story on different pages and blocks the 3rd', () => {
    expect(ztteam_hotStoryDecision([copy('p1', '1', 39000, 20)], now).allow).toBe(true);
    expect(ztteam_hotStoryDecision([copy('p1', '1', 39000, 20), copy('p2', '2', 300, 5)], now).allow).toBe(false);
  });

  it('allows another copy of a hot story on a page that does not have it when copies are enabled', () => {
    process.env.ZTTEAM_HOT_STORY_MAX_COPIES = '5';
    jest.isolateModules(() => {
      const { ztteam_hotStoryDecision: decide } = require('./duplicate-story');
      const d = decide([copy('p1', '1', 39000, 20), copy('p2', '2', 300, 5)], now);
      expect(d.allow).toBe(true);
      expect([...d.excludePageIds].sort()).toEqual(['p1', 'p2']);
    });
    delete process.env.ZTTEAM_HOT_STORY_MAX_COPIES;
  });

  it('still blocks ordinary duplicates, stale stories and too many copies', () => {
    expect(ztteam_hotStoryDecision([copy('p1', '1', 900, 5)], now).allow).toBe(false);
    expect(ztteam_hotStoryDecision([copy('p1', '1', 9000, 60)], now).allow).toBe(false);
    const many = ['1', '2', '3', '4', '5'].map((id, i) => copy('p' + i, id, 9000, 3));
    expect(ztteam_hotStoryDecision(many, now).allow).toBe(false);
  });
});

describe('story cluster', () => {
  const { ztteam_expandStoryCluster } = require('./duplicate-story');

  it('counts rewrites that resemble an earlier copy but not the new article', () => {
    const a = { title: '“TWO PEAS IN A POD” — FAMILY REMEMBERS 3-YEAR-OLD BOY AND HIS FATHER AFTER FARM TRACTOR ACCIDENT IN MINNESOTA', body: '' };
    const b = { title: '“TWO PEAS IN A POD”: FAMILY REMEMBERS 3-YEAR-OLD BOY AND HIS FATHER AFTER TRAGIC MINNESOTA FARM TRACTOR ACCIDENT', body: '' };
    const other = { title: 'Large earthquake rocks Los Angeles', body: '' };
    const filler = ['Senate passes new border funding bill after overnight debate', 'Pilot warned of storm minutes before plane plunged into Gulf', 'Missing Oregon friends last seen near coast highway', 'NYPD officer busted for drunk driving on Long Island']
      .map(title => ({ title, body: '' }));
    const cluster = ztteam_expandStoryCluster([{ match: a, score: 0.8 }], [a, b, other, ...filler]);
    expect(cluster.map((m: { match: unknown }) => m.match)).toEqual([a, b]);
    expect(ztteam_expandStoryCluster([], [a, b])).toEqual([]);
  });
});

describe('person name duplicates', () => {
  const d = require('./duplicate-story');

  it('catches a rewrite that only shares the victim name', () => {
    const recent = [{ title: 'SHE ATTENDED A CHARITY GALA WITH HER NEW HUSBAND, THEN DISAPPEARED — LINDA BEALL, 70, FOUND DEAD', body: '' }];
    const story = { title: 'Missing socialite Linda Beall, 70, found dead in wooded ravine — husband charged', body: '' };
    expect(d.ztteam_findNameDuplicates(story, recent)[0]?.name).toBe('linda beall');
  });

  it('reads names from the opening when the title is all caps, and ignores common phrases and public figures', () => {
    expect(d.ztteam_storyPersonNames({ title: 'MISSING TEXAS MOM CHRISSY MUNN-HOLLIDAY PRESUMED DEAD', body: 'Police say Chrissy Munn-Holliday crashed.' }))
      .toEqual(['chrissy munn holliday']);
    expect(d.ztteam_extractPersonNames('Woman Found Dead Behind Bars in New York as Donald Trump speaks')).toEqual([]);
    expect(d.ztteam_storyPersonNames({ title: 'Eye Opener: Cyberattacks hit 17 states', body: 'Thomas Markle was extradited.' })).toEqual([]);
  });

  it('blocks the same story claimed by another site at the same time', () => {
    const story = { title: 'Where is James Turner? Fresh searches planned for missing 37-year-old', body: '' };
    expect(d.ztteam_claimStory('src|siteA', story).ok).toBe(true);
    expect(d.ztteam_claimStory('src|siteB', story).ok).toBe(false);
    d.ztteam_releaseStory('src|siteA');
    expect(d.ztteam_claimStory('src|siteB', story).ok).toBe(true);
    d.ztteam_releaseStory('src|siteB');
  });
});
