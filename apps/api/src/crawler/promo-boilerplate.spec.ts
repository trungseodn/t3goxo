import * as cheerio from 'cheerio';
import { ztteam_isPromoLine, ztteam_stripPromoBoilerplateHtml, ztteam_stripPromoBoilerplateText } from './promo-boilerplate';

describe('source promo boilerplate', () => {
  const block = `<p>She has been seen posing for pictures with Kamala Harris.</p>
<hr class="wp-block-separator" />
<h2><strong>Download The California Post App, follow us on social, and subscribe to our newsletters </strong></h2>
<div class="wp-block-group"><p><strong>California Post News</strong>: <a>Facebook</a>, <a>Instagram</a>, <a>TikTok</a>, <a>X</a>, <a>YouTube</a>, <a>WhatsApp</a>, <a>LinkedIn</a><br><strong>California Post Sports</strong> <a>Facebook</a>, <a>Instagram</a>, <a>TikTok</a>, <a>YouTube</a>, <a>X</a><br><strong>California Post </strong><a>Opinion</a> <br><strong>California Post Newsletters</strong>: <a>Sign up here!</a><br><strong>California Post App</strong>: <a>Download here!</a><br><strong>Home delivery</strong>: <a>Sign up here!</a><a>Page Six Hollywood: Sign up here!</a></p></div>`;

  it('removes the California Post promo block from html and keeps the story', () => {
    const $ = cheerio.load(`<article>${block}</article>`);
    ztteam_stripPromoBoilerplateHtml($);
    const text = $('article').text();
    expect(text).toContain('Kamala Harris');
    expect(text).not.toMatch(/California Post|Sign up here|follow us on social/);
    expect($('hr').length).toBe(0);
  });

  it('removes promo lines from plain text but keeps sentences that mention social networks', () => {
    const content = [
      'Police said the video spread on Facebook, Instagram, TikTok and X within hours.',
      'Download The California Post App, follow us on social, and subscribe to our newsletters',
      'California Post News: Facebook, Instagram, TikTok, X, YouTube, WhatsApp, LinkedIn',
      'California Post Opinion',
      'Home delivery: Sign up here!Page Six Hollywood: Sign up here!',
    ].join('\n');
    expect(ztteam_stripPromoBoilerplateText(content)).toBe('Police said the video spread on Facebook, Instagram, TikTok and X within hours.');
    expect(ztteam_isPromoLine('Family members told the California Post that they are relieved.')).toBe(false);
  });
});
