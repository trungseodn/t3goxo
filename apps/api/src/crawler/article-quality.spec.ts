jest.mock('linkedom', () => ({ parseHTML: jest.fn() }));

import {
  ztteam_countRealSentences,
  ztteam_isNonArticleMediaUrl,
  ztteam_isNonArticleOgType,
  ztteam_validateArticleHtmlStructure,
} from './article-quality';
import { ZTTeamFetcherService } from './fetcher.service';

describe('Article quality & non-article video/playlist filters', () => {
  const fetcher = new ZTTeamFetcherService();

  describe('URL filtering (ztteam_isNonArticleMediaUrl & ztteam_isArticleUrl)', () => {
    it('blocks CBS, NBC, The Dodo video/media/author URLs', () => {
      const blocked = [
        ['https://www.cbsnews.com/video/ways-to-keep-heating-costs-down-this-winter/', 'www.cbsnews.com'],
        ['https://www.nbcnews.com/nightly-news/video/powerful-storm-brings-severe-flooding-on-christmas-eve-275880005531', 'www.nbcnews.com'],
        ['https://www.nbcnews.com/now/video/eisenkot-calls-trump-the-best-friend-of-israel-275754565864', 'www.nbcnews.com'],
        ['https://www.nbcnews.com/meet-the-press/video/thomas-massie-defends-comments-275615301691', 'www.nbcnews.com'],
        ['https://www.nbcnews.com/video/dashcam-video-shows-moment-leading-up-to-tesla-crash-275148357752', 'www.nbcnews.com'],
        ['https://www.thedodo.com/videos/rescued-puppy-gets-strong-enough-to-annoy-her-new-big-brothers', 'www.thedodo.com'],
        ['https://www.thedodo.com/authors/marlo-jappen-porto', 'www.thedodo.com'],
        ['https://www.foxnews.com/watch/live-coverage-winter-storm-update', 'www.foxnews.com'],
        ['https://www.cbsnews.com/podcasts/daily-briefing-episode-42/', 'www.cbsnews.com'],
        ['https://www.cbsnews.com/pictures/best-winter-storm-photos-2026/', 'www.cbsnews.com'],
      ];

      for (const [url, host] of blocked) {
        expect(ztteam_isNonArticleMediaUrl(url)).toBe(true);
        expect(fetcher.ztteam_isArticleUrl(url, host)).toBe(false);
      }
    });

    it('allows real text articles including slugs containing words like video or watch', () => {
      const allowed = [
        ['https://www.cbsnews.com/news/1880-tom-boy-shipwreck-found-lake-superior/', 'www.cbsnews.com'],
        ['https://www.cbsnews.com/news/dashcam-video-shows-dramatic-rescue-on-icy-highway/', 'www.cbsnews.com'],
        ['https://www.nbcnews.com/news/crime-courts/6-arrested-deaths-2-american-women-found-shot-panama-cacao-farm-rcna616117', 'www.nbcnews.com'],
        ['https://www.thedodo.com/daily-dodo/cat-who-lived-in-a-shelter-for-4434-days-gets-his-first-ever-home', 'www.thedodo.com'],
        ['https://www.foxnews.com/us/12-alleged-tren-de-aragua-members-charged-connection-crime-spree', 'www.foxnews.com'],
        ['https://www.dailymail.com/news/article-16118677/Clint-Eastwood-legendary-Hollywood-star-dead-96.html', 'www.dailymail.com'],
        ['https://nypost.com/2026/12/11/business/nycs-restaurant-community-mourns-brutal-slaying-of-chef-jacky-liang/', 'nypost.com'],
        ['https://www.fox35orlando.com/news/neighbor-watches-as-rescue-crews-save-stranded-dog', 'www.fox35orlando.com'],
      ];

      for (const [url, host] of allowed) {
        expect(ztteam_isNonArticleMediaUrl(url)).toBe(false);
        expect(fetcher.ztteam_isArticleUrl(url, host)).toBe(true);
      }
    });
  });

  describe('og:type check (ztteam_isNonArticleOgType)', () => {
    it('flags video, music, and profile og:type values', () => {
      expect(ztteam_isNonArticleOgType('video')).toBe(true);
      expect(ztteam_isNonArticleOgType('video.other')).toBe(true);
      expect(ztteam_isNonArticleOgType('video.episode')).toBe(true);
      expect(ztteam_isNonArticleOgType('music.song')).toBe(true);
      expect(ztteam_isNonArticleOgType('profile')).toBe(true);
    });

    it('accepts article, website, or empty og:type values', () => {
      expect(ztteam_isNonArticleOgType('article')).toBe(false);
      expect(ztteam_isNonArticleOgType('website')).toBe(false);
      expect(ztteam_isNonArticleOgType('')).toBe(false);
      expect(ztteam_isNonArticleOgType(undefined)).toBe(false);
    });
  });

  describe('Sentence counter (ztteam_countRealSentences)', () => {
    it('does not treat abbreviations in video headlines as complete sentences', () => {
      const videoHeadlines =
        'Rain, wind gusts slam U.S. for Thanksgiving\nWarning for parents over A.I. toys\nDec. 25 briefing from Dr. Smith';
      expect(ztteam_countRealSentences(videoHeadlines)).toBe(0);
    });

    it('counts real prose sentences accurately', () => {
      const prose =
        'Investigators in Panama arrested six suspects in connection with the deaths of two U.S. citizens. ' +
        'Authorities said the victims were found on Nov. 14 at a cacao farm. ' +
        'Prosecutors plan to seek felony charges next week.';
      expect(ztteam_countRealSentences(prose)).toBe(3);
    });
  });

  describe('HTML structure validator (ztteam_validateArticleHtmlStructure)', () => {
    it('rejects CBS video carousel grid with many h3 cards and zero prose paragraphs (imsb.info/147319 case)', () => {
      const cbsCarouselHtml = Array.from({ length: 15 }, (_, i) =>
        `<p><img src="https://assets.cbsnewsstatic.com/thumb_${i}.jpg" /></p><h3>Latest video headline number ${i + 1} across U.S.</h3>`,
      ).join('\n');

      const result = ztteam_validateArticleHtmlStructure(cbsCarouselHtml);
      expect(result.isValid).toBe(false);
    });

    it('rejects CBS video page with 1 short blurb plus dozens of related video h3 cards (imsb.info/147552 case)', () => {
      const blurb =
        '<p>President Trump defended his administration deal with the Red Cross to acquire its headquarters site. Jonah Kaplan reports.</p>' +
        '<p>2h ago (03:17)</p><p>Videos</p>';
      const cards = Array.from({ length: 20 }, (_, i) =>
        `<h3>Where to get the latest CBS Mornings Deals episode ${i + 1}</h3><p><img src="https://assets.cbsnewsstatic.com/v${i}.jpg" /></p>`,
      ).join('\n');

      const result = ztteam_validateArticleHtmlStructure(blurb + cards);
      expect(result.isValid).toBe(false);
    });

    it('rejects NBC Nightly News video playlist with li items, h2 titles, and timestamps (mv.imsb.info/156961 case)', () => {
      const nbcPlaylistHtml =
        '<p>Dec. 25, 2026 01:39</p><p>UP NEXT</p><ul>' +
        Array.from({ length: 12 }, (_, i) =>
          `<li><picture><img src="https://media-cldnry.s-nbcnews.com/v${i}.jpg" /></picture><h2>Winter storm delays flights across U.S. clip ${i + 1}</h2><p>01:2${i % 9}</p></li>`,
        ).join('\n') +
        '</ul>';

      const result = ztteam_validateArticleHtmlStructure(nbcPlaylistHtml);
      expect(result.isValid).toBe(false);
    });

    it('accepts standard news articles with real prose paragraphs', () => {
      const newsHtml = `
        <p>Six people have been arrested in connection with the deaths of two American women found on a cacao farm in Panama, local authorities announced Friday.</p>
        <p>The suspects, all Panamanian nationals, were taken into custody after investigators executed multiple early-morning search warrants across the province.</p>
        <h3>Investigation timeline</h3>
        <p>Family members reported the two women missing in mid-November after they failed to check in with relatives back in the United States.</p>
        <p>Officials said forensic teams are continuing to process evidence recovered from the property while prosecutors prepare formal charges.</p>
      `;

      expect(ztteam_validateArticleHtmlStructure(newsHtml)).toEqual({ isValid: true });
    });

    it('accepts legitimate listicle articles where each heading is backed by real prose paragraphs', () => {
      const listicleHtml = Array.from({ length: 8 }, (_, i) => `
        <h3>Tip ${i + 1}: Seal drafty windows before temperatures drop</h3>
        <p>Adding weatherstripping around older window frames prevents warm indoor air from escaping and can lower monthly winter heating bills by up to 15 percent according to energy auditors.</p>
        <p>Homeowners should also check exterior door sweeps and attic hatches, since small gaps near ceilings often create continuous cold drafts throughout living areas.</p>
      `).join('\n');

      expect(ztteam_validateArticleHtmlStructure(listicleHtml)).toEqual({ isValid: true });
    });
  });

  describe('ztteam_fetchUrlData guard', () => {
    it('immediately rejects video URLs without fetching HTML or calling bypass proxy', async () => {
      const fetchHtmlSpy = jest.spyOn(fetcher, 'ztteam_fetchHtml');
      const proxySpy = jest.spyOn(fetcher, 'ztteam_fetchViaBypassProxy');

      await expect(
        fetcher.ztteam_fetchUrlData('https://www.cbsnews.com/video/ways-to-keep-heating-costs-down-this-winter/'),
      ).rejects.toThrow('Không phải bài viết hợp lệ');

      expect(fetchHtmlSpy).not.toHaveBeenCalled();
      expect(proxySpy).not.toHaveBeenCalled();
    });
  });
});
