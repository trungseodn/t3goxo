import * as cheerio from 'cheerio';
import { ztteam_isFoxNewsUrl, ztteam_stripFoxBoilerplateHtml, ztteam_stripFoxBoilerplateText } from './fox-boilerplate';

describe('Fox News boilerplate', () => {
  const html = `
    <p>NEWYou can now listen to Fox News articles!</p>
    <p>Before he was charged, Garry Odom served six years in the Navy.</p>
    <p><strong>HUSBAND ACCUSED OF MURDERING SOCIALITE USED ‘IMAGINATION’ TO HELP WITH NOVEL</strong></p>
    <h3>READ THE AFFIDAVIT HERE:</h3>
    <p>The National Guard said Odom received an Air Medal for Valor in 1991.</p>
    <p>CLICK HERE TO DOWNLOAD THE FOX NEWS APP</p>
    <p>GOT A TIP?</p>
    <p><img src="https://a.foxnews.com/x.jpg"></p>
    <p>FBI agents searched the home, officials said.</p>
    <p>Adam Sabes is a reporter for Fox News Digital. Story tips can be sent to Adam.Sabes@fox.com.</p>`;

  it('only applies to Fox News hosts', () => {
    expect(['https://www.foxnews.com/us/a', 'https://moxie.foxnews.com/x.xml', 'https://nypost.com/a', 'https://notfoxnews.com/a'].map(ztteam_isFoxNewsUrl))
      .toEqual([true, true, false, false]);
  });

  it('removes the listen line, shouting links and calls to action, and the reporter bio', () => {
    const $ = cheerio.load(html);
    ztteam_stripFoxBoilerplateHtml($);
    const kept = $('p, h3').toArray().map(el => $(el).text().trim());
    expect(kept).toEqual([
      'Before he was charged, Garry Odom served six years in the Navy.',
      'The National Guard said Odom received an Air Medal for Valor in 1991.',
      '',
      'FBI agents searched the home, officials said.',
    ]);
    expect($('img')).toHaveLength(1);
  });

  it('cleans the plain text used for captions', () => {
    const text = 'NEWYou can now listen to Fox News articles! Before he was charged, Odom served in the Navy.\nGOT A TIP?\nFBI agents searched the home.';
    expect(ztteam_stripFoxBoilerplateText(text)).toBe('Before he was charged, Odom served in the Navy.\nFBI agents searched the home.');
  });
});
