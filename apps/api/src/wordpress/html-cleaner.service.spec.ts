import { of } from 'rxjs';
import { ZTTeamHtmlCleanerService } from './html-cleaner.service';

/** Ảnh nhúng base64 ~2KB, cỡ ảnh giả NYPost đặt đè lên trình phát video */
const SMALL_PNG = `data:image/png;base64,${Buffer.alloc(2000, 7).toString('base64')}`;
const BIG_PNG = `data:image/png;base64,${Buffer.alloc(20000, 7).toString('base64')}`;

function makeService() {
  const http = {
    get: jest.fn(() => of({ data: Buffer.alloc(30000, 1), headers: { 'content-type': 'image/jpeg' } })),
  };
  const upload = jest.fn(async (_b: Buffer, name: string) => `https://wp.example/${name}`);
  return { service: new ZTTeamHtmlCleanerService(http as any), upload, http };
}

describe('ZTTeamHtmlCleanerService', () => {
  it('drops the NYPost video overlay image instead of uploading it as the lead picture', async () => {
    const { service, upload } = makeService();
    const html = `<p><img id="nyp-player-lcp-overlay" src="${SMALL_PNG}" width="100" height="100"></p><p>Story text.</p>`;
    const out = await service.ztteam_cleanHtmlAndUploadImages(html, upload);
    expect(upload).not.toHaveBeenCalled();
    expect(out).not.toContain('<img');
    expect(out).not.toMatch(/<p>\s*<\/p>/);
    expect(out).toContain('Story text.');
  });

  it('drops small inline placeholders even without an overlay id', async () => {
    const { service, upload } = makeService();
    const out = await service.ztteam_cleanHtmlAndUploadImages(`<p><img src="${SMALL_PNG}"></p><p>Body</p>`, upload);
    expect(upload).not.toHaveBeenCalled();
    expect(out).not.toContain('<img');
  });

  it('still uploads real inline and remote photos', async () => {
    const { service, upload } = makeService();
    const html = `<p><img src="${BIG_PNG}"></p><figure><img src="https://news.example/a.jpg" alt="a"><figcaption>Cap</figcaption></figure>`;
    const out = await service.ztteam_cleanHtmlAndUploadImages(html, upload);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(out.match(/<img/g)).toHaveLength(2);
    expect(out).toContain('https://wp.example/');
  });
});
