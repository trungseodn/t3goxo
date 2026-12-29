import {
  ZTTEAM_DEFAULT_CAPTION_LINK_THRESHOLD,
  ztteam_buildCaptionWithLink,
  ztteam_hasCaptionLinkInjected,
  ztteam_isPermanentCaptionEditError,
  ztteam_nextCaptionLinkInjectedType,
  ztteam_shouldInjectViralCaptionLink,
} from './viral-caption-link';

describe('Viral video >=10k caption link helper', () => {
  describe('ztteam_shouldInjectViralCaptionLink', () => {
    it('triggers when a video reaches >= 10,000 views and only comment link was injected', () => {
      expect(
        ztteam_shouldInjectViralCaptionLink({
          views: 10000,
          threshold: 10000,
          isVideo: true,
          wpPostUrl: 'https://imsb.info/149174/',
          linkMode: 'view_threshold',
          linkInjectedType: 'comment',
        }),
      ).toBe(true);

      expect(
        ztteam_shouldInjectViralCaptionLink({
          views: 18826,
          threshold: undefined,
          isVideo: true,
          wpPostUrl: 'https://imsb.info/149174/',
          linkMode: 'instant',
          linkInjectedType: null,
        }),
      ).toBe(true);
    });

    it('does not trigger below threshold, for non-videos, disabled link mode, or already-injected captions', () => {
      expect(ZTTEAM_DEFAULT_CAPTION_LINK_THRESHOLD).toBe(10000);

      /** Below 10k views */
      expect(
        ztteam_shouldInjectViralCaptionLink({
          views: 9999,
          threshold: 10000,
          isVideo: true,
          wpPostUrl: 'https://imsb.info/149174/',
          linkMode: 'view_threshold',
          linkInjectedType: 'comment',
        }),
      ).toBe(false);

      /** Image-only post (not a video) */
      expect(
        ztteam_shouldInjectViralCaptionLink({
          views: 25000,
          threshold: 10000,
          isVideo: false,
          wpPostUrl: 'https://imsb.info/149174/',
          linkMode: 'view_threshold',
          linkInjectedType: 'comment',
        }),
      ).toBe(false);

      /** Disabled caption threshold (0) */
      expect(
        ztteam_shouldInjectViralCaptionLink({
          views: 25000,
          threshold: 0,
          isVideo: true,
          wpPostUrl: 'https://imsb.info/149174/',
          linkMode: 'view_threshold',
          linkInjectedType: 'comment',
        }),
      ).toBe(false);

      /** Page link_mode disabled */
      expect(
        ztteam_shouldInjectViralCaptionLink({
          views: 25000,
          threshold: 10000,
          isVideo: true,
          wpPostUrl: 'https://imsb.info/149174/',
          linkMode: 'disabled',
          linkInjectedType: null,
        }),
      ).toBe(false);

      /** Already injected into caption or both or permanently failed */
      for (const doneType of ['caption', 'both', 'caption_failed', 'comment_caption_failed']) {
        expect(ztteam_hasCaptionLinkInjected(doneType)).toBe(true);
        expect(
          ztteam_shouldInjectViralCaptionLink({
            views: 50000,
            threshold: 10000,
            isVideo: true,
            wpPostUrl: 'https://imsb.info/149174/',
            linkMode: 'view_threshold',
            linkInjectedType: doneType,
          }),
        ).toBe(false);
      }
    });
  });

  describe('ztteam_nextCaptionLinkInjectedType', () => {
    it('upgrades comment -> both and null -> caption on success', () => {
      expect(ztteam_nextCaptionLinkInjectedType('comment', true, false)).toBe('both');
      expect(ztteam_nextCaptionLinkInjectedType(null, true, false)).toBe('caption');
    });

    it('marks permanent failures without erasing comment status, and preserves state on transient failure', () => {
      expect(ztteam_nextCaptionLinkInjectedType('comment', false, true)).toBe('comment_caption_failed');
      expect(ztteam_nextCaptionLinkInjectedType(null, false, true)).toBe('caption_failed');
      expect(ztteam_nextCaptionLinkInjectedType('comment', false, false)).toBe('comment');
      expect(ztteam_nextCaptionLinkInjectedType(null, false, false)).toBeNull();
    });
  });

  describe('ztteam_isPermanentCaptionEditError', () => {
    it('identifies app-ownership / missing-object errors as permanent and rate limits / token expiry as transient', () => {
      expect(
        ztteam_isPermanentCaptionEditError({
          response: { data: { error: { code: 200, message: '(#200) Permissions error' } } },
        }),
      ).toBe(true);

      expect(
        ztteam_isPermanentCaptionEditError({
          response: { data: { error: { code: 100, error_subcode: 33, message: 'Unsupported post request. Object does not exist' } } },
        }),
      ).toBe(true);

      expect(
        ztteam_isPermanentCaptionEditError({
          response: { data: { error: { code: 32, message: 'Page request limit reached' } } },
        }),
      ).toBe(false);

      expect(
        ztteam_isPermanentCaptionEditError({
          response: { data: { error: { code: 190, message: 'Error validating access token' } } },
        }),
      ).toBe(false);

      expect(ztteam_isPermanentCaptionEditError(new Error('ETIMEDOUT'))).toBe(false);
    });
  });

  describe('ztteam_buildCaptionWithLink', () => {
    const wpUrl = 'https://imsb.info/149174/';
    const tracking = 'https://imsb.info/149174/?utm_source=video_10k_caption&utm_medium=acc&utm_campaign=page';

    it('inserts the link right above trailing hashtags cleanly', () => {
      const existing =
        'HEARTBREAKING TRIBUTES POUR IN\n\nFriends remembered him fondly.\n\n#news #truecrime #justice';
      const res = ztteam_buildCaptionWithLink(existing, tracking, wpUrl, 'Full story:');
      expect(res.alreadyPresent).toBe(false);
      expect(res.caption).toBe(
        `HEARTBREAKING TRIBUTES POUR IN\n\nFriends remembered him fondly.\n\nFull story: ${tracking}\n\n#news #truecrime #justice`,
      );
    });

    it('appends the link at the end when there are no trailing hashtags', () => {
      const existing = 'Police confirmed six arrests following the investigation.';
      const res = ztteam_buildCaptionWithLink(existing, tracking, wpUrl, 'Read more:');
      expect(res.alreadyPresent).toBe(false);
      expect(res.caption).toBe(`${existing}\n\nRead more: ${tracking}`);
    });

    it('is idempotent when the article URL is already inside the caption', () => {
      const existing = `Breaking news update.\n\nFull story: ${wpUrl}?utm_source=image`;
      const res = ztteam_buildCaptionWithLink(existing, tracking, wpUrl, 'Full story:');
      expect(res.alreadyPresent).toBe(true);
      expect(res.caption).toBe(existing);
    });
  });
});
