import { execFile } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { promises as fs } from 'node:fs';
import { BlockList, isIPv4 } from 'node:net';
import * as path from 'node:path';
import { promisify } from 'node:util';
import axios from 'axios';
import { load } from 'cheerio';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);
const HOOK_FRAME_WIDTH = 1080;
const HOOK_FRAME_HEIGHT = 774;
const SINGLE_SLIDE_ZOOM = 0.07;
const HOOK_BACKGROUND = '#011114';
const resolver = new Resolver({ timeout: 1500, tries: 1 });
const nonPublic = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(network, bits);

function publicHttpUrl(raw: string, base?: string): URL | null {
  try {
    const url = new URL(raw, base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
      || url.port || !url.hostname.includes('.') || url.hostname.endsWith('.local')
      || (isIPv4(url.hostname) && nonPublic.check(url.hostname))) return null;
    return url;
  } catch {
    return null;
  }
}

async function download(url: URL, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const addresses = isIPv4(url.hostname) ? [url.hostname] : await resolver.resolve4(url.hostname);
  const address = addresses.find(ip => !nonPublic.check(ip));
  if (!address) throw new Error('No public IPv4 address');
  const res = await axios.get<Buffer>(url.href, {
    responseType: 'arraybuffer',
    lookup: async () => address,
    timeout: 3000,
    signal,
    maxRedirects: 0,
    maxContentLength: maxBytes,
    proxy: false,
  });
  return Buffer.from(res.data);
}

export function ztteam_getHookArticleImageUrls(html: string, permalink: string): URL[] {
  const $ = load(html);
  const urls = new Map<string, URL>();
  for (const image of $('img').toArray()) {
    const element = $(image);
    const srcset = element.attr('data-srcset') || element.attr('srcset') || '';
    const largerSrc = srcset.split(',').map(value => value.trim().split(/\s+/))
      .sort((a, b) => parseFloat(b[1] || '0') - parseFloat(a[1] || '0'))[0]?.[0];
    for (const raw of [element.attr('data-src'), element.attr('data-lazy-src'), largerSrc, element.attr('src')]) {
      const url = raw && publicHttpUrl(raw, permalink);
      if (!url || /(?:placeholder|tracking|\b(?:logo|icon|avatar|pixel)\b|\.svg$)/i.test(url.pathname)) continue;
      url.hash = '';
      const key = url.origin + url.pathname.replace(/-\d+x\d+(?=\.[^.]+$)/i, '');
      if (!urls.has(key)) urls.set(key, url);
      break;
    }
    if (urls.size >= 10) break;
  }
  return [...urls.values()];
}

async function fingerprint(input: Buffer | string): Promise<Buffer> {
  return sharp(input, { limitInputPixels: 24_000_000 })
    .rotate().resize(9, 8, { fit: 'fill' }).toColourspace('b-w').removeAlpha().raw().toBuffer();
}

function similar(a: Buffer, b: Buffer): boolean {
  let differences = 0;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const i = row * 9 + col;
      if ((a[i] > a[i + 1]) !== (b[i] > b[i + 1])) differences++;
    }
  }
  return differences <= 5;
}

export async function ztteam_prepareHookArticleSlides(
  permalink: string | null,
  postId: string,
  hookImagePath: string,
  workDir: string,
): Promise<string[]> {
  const article = permalink && publicHttpUrl(permalink);
  if (!article || !/^\d+$/.test(postId)) return [];
  const signal = AbortSignal.timeout(15_000);
  const restUrl = new URL(`/wp-json/wp/v2/posts/${postId}?_fields=content`, article);
  let html: string;
  try {
    const data = await download(restUrl, 1_500_000, signal);
    html = JSON.parse(data.toString('utf8')).content?.rendered || '';
  } catch {
    const document = load((await download(article, 2_000_000, signal)).toString('utf8'));
    html = document('.entry-content, .post-content, .wp-block-post-content, [itemprop="articleBody"]').first().html()
      || document('article').first().html() || '';
  }
  const seen = [await fingerprint(hookImagePath)];
  const slides: string[] = [];
  for (const url of ztteam_getHookArticleImageUrls(html, article.href)) {
    if (slides.length >= 3 || signal.aborted) break;
    try {
      const bytes = await download(url, 5_000_000, signal);
      /** Ảnh thật luôn > 8KB; ảnh nhỏ hơn là placeholder (VD: khung đen phủ video của NYPost, 480x360 ~2KB) */
      if (bytes.length < 8 * 1024) continue;
      const picture = sharp(bytes, { limitInputPixels: 24_000_000 });
      const metadata = await picture.metadata();
      const width = metadata.width || 0;
      const height = metadata.height || 0;
      if (!['jpeg', 'png', 'webp', 'heif'].includes(metadata.format || '')
        || Math.max(width, height) < 480 || Math.min(width, height) < 300) continue;
      const signature = await fingerprint(bytes);
      if (seen.some(previous => similar(previous, signature))) continue;
      const filename = path.join(workDir, `article-slide-${slides.length}.png`);
      await picture.rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).png().toFile(filename);
      seen.push(signature);
      slides.push(filename);
    } catch {
      // A broken or unsupported image can be skipped independently of the other slides.
    }
  }
  return slides;
}

export async function ztteam_fitHookSlide(input: Buffer | string): Promise<Buffer> {
  const photo = sharp(input, { limitInputPixels: 24_000_000 })
    .rotate().flatten({ background: HOOK_BACKGROUND }).toColourspace('srgb');
  // Leave room for the strongest zoom and for FFmpeg's crop rounding.
  const safeWidth = Math.floor(HOOK_FRAME_WIDTH / (1 + SINGLE_SLIDE_ZOOM)) - 2;
  const safeHeight = Math.floor(HOOK_FRAME_HEIGHT / (1 + SINGLE_SLIDE_ZOOM)) - 2;
  const background = await photo.clone()
    .resize(HOOK_FRAME_WIDTH, HOOK_FRAME_HEIGHT, { fit: 'cover' })
    .blur(24).modulate({ brightness: 0.72 }).png().toBuffer();
  // Small sources must still fill the frame, but beyond 3x they turn into visible blocks.
  const metadata = await sharp(input).metadata();
  const swapped = (metadata.orientation || 1) >= 5;
  const width = (swapped ? metadata.height : metadata.width) || safeWidth;
  const height = (swapped ? metadata.width : metadata.height) || safeHeight;
  const foreground = await photo
    .resize(Math.min(safeWidth, width * 3), Math.min(safeHeight, height * 3), { fit: 'inside' })
    .png().toBuffer();
  return sharp(background).composite([{ input: foreground, gravity: 'centre' }]).png().toBuffer();
}

export function ztteam_buildHookSlideshowArgs(
  slides: readonly string[], overlay: string, audio: string, output: string, duration: number,
): string[] {
  const fps = 30;
  const fade = 0.45;
  const interval = duration / slides.length;
  const zoom = slides.length > 1 ? 0.045 : SINGLE_SLIDE_ZOOM;
  const filters = slides.map((_, i) => {
    const frames = Math.ceil((interval + (slides.length > 1 ? fade : 0)) * fps);
    return `[${i}:v]setsar=1,scale=${HOOK_FRAME_WIDTH * 2}:${HOOK_FRAME_HEIGHT * 2},zoompan=z='1+${zoom}*on/${frames - 1}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=${frames}:s=${HOOK_FRAME_WIDTH}x${HOOK_FRAME_HEIGHT}:fps=${fps},format=yuv420p,settb=AVTB[slide${i}]`;
  });
  let top = 'slide0';
  for (let i = 1; i < slides.length; i++) {
    const next = `fade${i}`;
    filters.push(`[${top}][slide${i}]xfade=transition=fade:duration=${fade}:offset=${interval * i}[${next}]`);
    top = next;
  }
  filters.push(
    `[${top}]pad=${HOOK_FRAME_WIDTH}:1920:0:0:color=0x${HOOK_BACKGROUND.slice(1)}[base]`,
    `[base][${slides.length}:v]overlay=0:0:format=auto,format=yuv420p[vout]`,
    `[${slides.length + 1}:a]asetpts=N/SR/TB,apad=whole_dur=${duration},atrim=duration=${duration},afade=t=in:st=0:d=0.4,afade=t=out:st=${duration - 2}:d=2,volume=0.85[aout]`,
  );
  return [
    '-hide_banner', '-loglevel', 'error', '-y', '-filter_complex_threads', '2',
    ...slides.flatMap(slide => ['-threads', '2', '-i', slide]),
    '-i', overlay, '-stream_loop', '-1', '-i', audio, '-filter_complex', filters.join(';'),
    '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-threads', '2',
    '-preset', 'veryfast', '-crf', '18', '-maxrate', '12M', '-bufsize', '16M',
    '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', '-t', String(duration), output,
  ];
}

export async function ztteam_renderHookSlideshow(
  slides: readonly string[], overlay: string, audio: string, output: string, workDir: string, duration: number,
): Promise<void> {
  const temporaryVideo = path.join(workDir, 'rendered.mp4');
  const framedSlides: string[] = [];
  for (const slide of slides) {
    const filename = path.join(workDir, `framed-slide-${framedSlides.length}.png`);
    await fs.writeFile(filename, await ztteam_fitHookSlide(slide));
    framedSlides.push(filename);
  }
  const args = ztteam_buildHookSlideshowArgs(framedSlides, overlay, audio, temporaryVideo, duration);
  const command = process.platform === 'linux' ? 'nice' : 'ffmpeg';
  await execFileAsync(command, command === 'nice' ? ['-n', '15', 'ffmpeg', ...args] : args, {
    // The shared VPS is often overloaded; 150s killed valid renders.
    timeout: 480_000,
    maxBuffer: 1024 * 1024,
  });
  await fs.rename(temporaryVideo, output);
}
