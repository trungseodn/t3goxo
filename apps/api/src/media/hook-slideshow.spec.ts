import { ztteam_buildHookSlideshowArgs, ztteam_getHookArticleImageUrls } from './hook-slideshow';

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
});
