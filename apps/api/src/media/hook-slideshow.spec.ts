import sharp from 'sharp';
import { ztteam_buildHookSlideshowArgs, ztteam_fitHookSlide, ztteam_getHookArticleImageUrls } from './hook-slideshow';

describe('Hook article slideshow', () => {
  it('selects article images in order and skips duplicate sizes and decorative images', () => {
    const html = `
      <img src="/uploads/cover-600x400.jpg">
      <img src="/uploads/cover.jpg">
      <img src="/uploads/logo.png">
      <img src="data:image/gif;base64,abc" data-src="../street.webp">
      <img srcset="/bridge-400x300.jpg 400w, /bridge-1200x900.jpg 1200w">
      <img src="http://127.0.0.1/something.png">
    `;
    expect(ztteam_getHookArticleImageUrls(html, 'https://example.com/posts/story/').map(url => url.href))
      .toEqual([
        'https://example.com/uploads/cover-600x400.jpg',
        'https://example.com/posts/street.webp',
        'https://example.com/bridge-1200x900.jpg',
      ]);
  });

  it.each([10, 14, 18])('recalculates the crossfade and audio for a %ds video', duration => {
    const args = ztteam_buildHookSlideshowArgs(['hook.png', 'article.png'], 'overlay.png', 'bgm.mp4', 'out.mp4', duration);
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph).toContain(`xfade=transition=fade:duration=0.45:offset=${duration / 2}`);
    expect(graph).toContain('[base][2:v]overlay=0:0');
    expect(graph).toContain(`asetpts=N/SR/TB,apad=whole_dur=${duration},atrim=duration=${duration}`);
    expect(graph).toContain(`afade=t=out:st=${duration - 2}:d=2`);
    expect(args.slice(-3)).toEqual(['-t', String(duration), 'out.mp4']);
  });

  it('renders a single Hook image without a crossfade when there are no article photos', () => {
    const args = ztteam_buildHookSlideshowArgs(['hook.png'], 'overlay.png', 'bgm.mp4', 'out.mp4', 11);
    const graph = args[args.indexOf('-filter_complex') + 1];
    expect(graph).not.toContain('xfade');
    expect(graph).toContain('d=330');
  });

  it.each([[1600, 500], [500, 1600], [900, 900], [360, 180]])(
    'fits a %dx%d photo without distorting it, enlarging small photos at most 3x',
    async (width, height) => {
      const input = await sharp({
        create: { width, height, channels: 3, background: { r: 220, g: 145, b: 45 } },
      }).png().toBuffer();
      const { data, info } = await sharp(await ztteam_fitHookSlide(input)).removeAlpha().raw()
        .toBuffer({ resolveWithObject: true });
      expect([info.width, info.height]).toEqual([1080, 774]);
      const isForeground = (x: number, y: number) => data[(y * info.width + x) * info.channels] === 220;
      const foregroundWidth = Array.from({ length: info.width }, (_, x) => isForeground(x, 387))
        .filter(Boolean).length;
      const foregroundHeight = Array.from({ length: info.height }, (_, y) => isForeground(540, y))
        .filter(Boolean).length;
      expect(foregroundWidth).toBeGreaterThan(0);
      expect(foregroundHeight).toBeGreaterThan(0);
      expect(Math.abs(foregroundWidth - foregroundHeight * width / height)).toBeLessThanOrEqual(2);
      expect(foregroundWidth).toBeLessThanOrEqual(Math.min(width * 3, Math.floor(1080 / 1.07)));
      expect(foregroundHeight).toBeLessThanOrEqual(Math.min(height * 3, Math.floor(774 / 1.07)));
    },
  );

  it('applies EXIF rotation before fitting the photo', async () => {
    const input = await sharp({
      create: { width: 640, height: 320, channels: 3, background: { r: 220, g: 145, b: 45 } },
    }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const { data, info } = await sharp(await ztteam_fitHookSlide(input)).removeAlpha().raw()
      .toBuffer({ resolveWithObject: true });
    const red = (x: number, y: number) => data[(y * info.width + x) * info.channels];
    expect(red(540, 120)).toBeGreaterThan(200);
    expect(red(795, 387)).toBeLessThan(200);
  });
});
