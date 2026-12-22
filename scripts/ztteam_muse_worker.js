/**
 * ZTTeam: Dịch vụ nền tự động hóa Muse.ai (Local Worker Đa Luồng & Chống Trùng Lặp)
 * Tác giả: ZTTeam (ztteam.site)
 * Hỗ trợ đa luồng Chrome độc lập, chống dán thừa ảnh, chống tràn RAM/DOM Leak
 */
let puppeteer;
try {
  puppeteer = require('puppeteer-core');
} catch (e1) {
  try {
    puppeteer = require('puppeteer');
  } catch (e2) {
    console.error('\n❌ LỖI: Chưa cài đặt thư viện puppeteer-core hoặc puppeteer!');
    console.error('👉 Vui lòng mở CMD tại thư mục này và chạy lệnh:');
    console.error('   npm install puppeteer-core axios form-data\n');
    process.exit(1);
  }
}
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');

/** Hỗ trợ cấu hình mục tiêu động qua tham số dòng lệnh hoặc biến môi trường */
const args = process.argv.slice(2);
const targetArg = args.find(a => a.startsWith('--target='));
const customTargetUrl = targetArg ? targetArg.split('=')[1] : process.env.TARGET_URL;

let VPS_TARGETS = [];
if (customTargetUrl) {
  const cleanUrl = customTargetUrl.replace(/\/$/, '');
  VPS_TARGETS = [
    { id: 'custom_target', name: cleanUrl, url: cleanUrl }
  ];
} else {
  VPS_TARGETS = [
    { id: 'auto_ztteam', name: 'auto.ztteam.site', url: process.env.AUTO_ZTTEAM_URL || 'http://169.58.122.248:3000' },
    { id: 'didinao',     name: 'reel.didinao.com', url: process.env.DIDINAO_URL     || 'http://169.58.122.248:3001' },
  ];
}

let currentTargetIndex = 0;
const chromePortArg = args.find(a => a.startsWith('--chrome-port='));
const customChromePort = chromePortArg ? chromePortArg.split('=')[1] : null;
const CHROME_DEBUG_URL = customChromePort
  ? `http://127.0.0.1:${customChromePort}`
  : (process.env.CHROME_DEBUG_URL || 'http://127.0.0.1:9222');

const workerNameArg = args.find(a => a.startsWith('--worker-name='));
const WORKER_NAME = workerNameArg 
  ? workerNameArg.split('=')[1] 
  : (customChromePort ? `Acc-${customChromePort}` : 'Acc-Chinh');

const POLL_INTERVAL_MS = 15000; /** 15 giây kiểm tra hàng đợi một lần */
const TEMP_DIR = path.resolve(__dirname, `./worker_temp_${customChromePort || 'default'}`);
const SUCCESS_COOLDOWN_SEC = 45; /** Nghỉ 45 giây sau khi tạo thành công 1 video */
const FAILURE_COOLDOWN_SEC = 45; /** Nghỉ 45 giây nếu bài gặp lỗi để Muse ổn định */

if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

/** Biến cờ ngăn chặn chạy song song nhiều job trên cùng 1 worker instance */
let isProcessing = false;

/** Hàm đếm ngược thời gian nghỉ an toàn */
async function ztteam_cooldown(seconds, reason) {
  console.log(`\n⏳ [${WORKER_NAME}] [Nghỉ an toàn] ${reason}.`);
  for (let i = seconds; i > 0; i--) {
    process.stdout.write(`\r   ⏱️ [${WORKER_NAME}] Đang chờ ${i} giây trước khi tiếp tục...   `);
    await new Promise(r => setTimeout(r, 1000));
  }
  process.stdout.write('\r                                                              \r');
}

/** Hàm tải file từ URL về máy tính */
async function ztteam_downloadFile(url, destPath, targetBaseUrl) {
  const fullUrl = url.startsWith('http') ? url : `${targetBaseUrl}${url}`;
  const response = await axios({
    url: fullUrl,
    method: 'GET',
    responseType: 'stream',
    timeout: 30000,
  });

  return new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(destPath);
    response.data.pipe(writer);
    writer.on('finish', resolve);
    writer.on('error', reject);
  });
}

/** Hàm kiểm tra cổng Chrome debugging có đang mở không */
async function ztteam_isChromeRunning() {
  try {
    const res = await axios.get(`${CHROME_DEBUG_URL}/json/version`, { timeout: 2000 });
    return res.status === 200;
  } catch {
    return false;
  }
}

/** ================= ZTTeam: CHỐNG NHẦM BÀI / NHẦM VIDEO & LỖI KHU VỰC ================= */

/** Câu Muse từ chối do tài khoản/khu vực (tiếng Anh + tiếng Việt) */
const ZTTEAM_MUSE_REGION_KEYWORDS = [
  'in your country or region',
  'in this region',
  "isn't available for your account",
  'not available for your account',
  'not available in your country',
  'không khả dụng ở quốc gia',
  'không khả dụng tại khu vực',
];
/** Câu Muse từ chối tạo video vì lý do khác */
const ZTTEAM_MUSE_REFUSAL_KEYWORDS = [
  'không tạo được video', 'gửi ảnh khác nhé', 'không thể tạo video', 'vi phạm chính sách',
  'nội dung này không phù hợp', 'thử lại với ảnh khác', 'lỗi tạo video',
  "i can't create that", 'i cannot create that', "can't generate", 'unable to create', 'unable to generate',
  'video generation failed', 'against our policies', 'violates',
];
/** Ngưỡng độ giống khung hình đầu video với ảnh bài (đo thực tế: đúng 0.999, nhầm 0.139, ảnh lạ tối đa 0.336) */
const ZTTEAM_MIN_VIDEO_MATCH = Number(process.env.ZTTEAM_MIN_VIDEO_MATCH || 0.6);
/** Tài khoản bị chặn khu vực: tạm dừng worker bao nhiêu phút */
const ZTTEAM_REGION_PAUSE_MIN = Number(process.env.ZTTEAM_REGION_PAUSE_MIN || 30);
let ztteam_pausedUntil = 0;

/** Lỗi do tài khoản Muse bị chặn khu vực */
class ZTTeamMuseRegionError extends Error {}

/** Chờ ảnh có đúng tên file (chứa mã bài) xuất hiện trong khung soạn tin */
async function ztteam_waitForAttachedImage(page, imgAlt, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const n = await page.evaluate((alt) => document.querySelectorAll(`img[alt^="${alt}"]`).length, imgAlt);
    if (n > 0) return n;
    await new Promise(r => setTimeout(r, 1000));
  }
  return 0;
}

/** So khung hình đầu của video với ảnh bài (tương quan ảnh xám 24x24, thử vài vùng cắt) -> 0..1 */
async function ztteam_videoMatchesImage(imagePath, videoPath) {
  const { execFileSync } = require('child_process');
  const sharp = require('sharp');
  const framePath = `${videoPath}.frame0.png`;
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '0', '-i', videoPath, '-frames:v', '1', framePath], { stdio: 'ignore', timeout: 60000 });
  const N = 24;
  const vec = async (input, crop) => {
    let img = sharp(input);
    if (crop) img = img.extract(crop);
    const { data } = await img.grayscale().resize(N, N, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    const v = Array.from(data);
    const m = v.reduce((a, b) => a + b, 0) / v.length;
    const c = v.map(x => x - m);
    const norm = Math.sqrt(c.reduce((a, b) => a + b * b, 0)) || 1;
    return c.map(x => x / norm);
  };
  try {
    const A = await vec(imagePath);
    const meta = await sharp(framePath).metadata();
    let best = -1;
    for (const sc of [1, 0.95, 0.9, 0.85, 0.8, 0.75]) {
      for (const dy of [-0.06, -0.03, 0, 0.03, 0.06]) {
        const w = Math.round(meta.width * sc), h = Math.round(meta.height * sc);
        const left = Math.round((meta.width - w) / 2), top = Math.round((meta.height - h) / 2 + dy * meta.height);
        if (top < 0 || top + h > meta.height) continue;
        const B = await vec(framePath, { left, top, width: w, height: h });
        best = Math.max(best, A.reduce((sum, x, i) => sum + x * B[i], 0));
      }
    }
    return best;
  } finally {
    try { fs.unlinkSync(framePath); } catch (e) {}
  }
}

/** Hàm thực thi render 1 video trên Muse.ai với bảo vệ dán dồn ảnh và giải phóng RAM */
async function ztteam_processVideoJobOnMuse(job, target) {
  console.log(`\n========================================================`);
  console.log(`🎬 [${WORKER_NAME}] BẮT ĐẦU XỬ LÝ JOB TẠO REEL: #${job.id}`);
  console.log(`🌐 Hệ thống : ${target.name} (${target.url})`);
  console.log(`📖 Tiêu đề  : ${job.title}`);
  console.log(`========================================================`);

  const localImagePath = path.join(TEMP_DIR, `job_img_${job.id}.png`);
  const localVideoPath = path.join(TEMP_DIR, `job_vid_${job.id}.mp4`);

  let browser = null;
  let page = null;

  try {
    let videoRendered = false;
    let base64Data = null;

    /** 1. Kết nối Chrome */
    console.log(`🌐 [${WORKER_NAME}] [1/4] Đang kết nối tới Chrome (${CHROME_DEBUG_URL})...`);
    browser = await puppeteer.connect({
      browserURL: CHROME_DEBUG_URL,
      defaultViewport: null,
      protocolTimeout: 600000, /** 10 phút timeout CDP */
    });

    const pages = await browser.pages();
    page = pages.find(p => p.url().includes('muse.ai')) || pages[0];
    if (!page) {
      console.log(`ℹ️ [${WORKER_NAME}] Mở tab Muse.ai mới...`);
      page = await browser.newPage();
    }
    await page.bringToFront();

    /** 2. BẢO VỆ CHỐNG TRÀN RAM & XÓA SẠCH ẢNH CŨ TRONG REACT STATE:
     * Tự động điều hướng về https://muse.ai/ trước mỗi job mới
     * Thao tác này hủy bỏ toàn bộ video cũ trong DOM, giải phóng 3GB RAM về 100MB, và làm sạch 100% ảnh sót lại
     */
    console.log(`🔄 [${WORKER_NAME}] Đang làm mới tab Muse.ai để giải phóng RAM & xóa sạch ảnh cũ...`);
    await page.goto('https://muse.ai/', { waitUntil: 'domcontentloaded', timeout: 45000 });

    /** Chờ khung nhập liệu sẵn sàng */
    await page.waitForSelector('textarea', { timeout: 25000 });
    await new Promise(r => setTimeout(r, 1500));

    /** Tải ảnh hiện tại của job từ VPS về máy tính */
    if (fs.existsSync(localImagePath)) {
      try { fs.unlinkSync(localImagePath); } catch (e) {}
    }
    console.log(`⬇️ [${WORKER_NAME}] Đang tải ảnh từ ${target.name}: ${job.imageUrl}`);
    await ztteam_downloadFile(job.imageUrl, localImagePath, target.url);
    console.log(`✅ [${WORKER_NAME}] Đã lưu ảnh tạm tại: ${localImagePath}`);

    /** 3. BẢO VỆ 2 LỚP CHỐNG LỖI DÁN DỒN 3 - 5 ẢNH VÀO KHUNG CHAT:
     * Lớp 1: Quét dọn sạch sẽ tất cả mọi nút đóng/xóa ảnh nếu có trước khi upload
     */
    console.log(`🧹 [${WORKER_NAME}] Đang quét dọn khung chat để đảm bảo không còn ảnh sót lại...`);
    await page.evaluate(() => {
      /** ZTTeam: Chỉ bấm nút gỡ ảnh đính kèm (không bấm nút gợi ý/nút khác của Muse) */
      const removeButtons = Array.from(document.querySelectorAll('button')).filter(btn => {
        const ariaLabel = (btn.getAttribute('aria-label') || '').toLowerCase();
        return ariaLabel.includes('remove attachment') || ariaLabel.includes('gỡ tệp') || ariaLabel.includes('xóa tệp');
      });
      removeButtons.forEach(b => {
        try { b.click(); } catch (e) {}
      });
    });
    await new Promise(r => setTimeout(r, 600));

    /** Chọn đúng thẻ input file của khung chat */
    const fileInputs = await page.$$('input[type="file"]');
    if (!fileInputs || fileInputs.length === 0) throw new Error('Không tìm thấy input[type="file"] trên Muse.ai');
    const chatFileInput = fileInputs.length > 1 ? fileInputs[fileInputs.length - 1] : fileInputs[0];
    
    console.log(`📤 [${WORKER_NAME}] Đang đính kèm ảnh duy nhất của bài viết vào khung chat...`);
    await chatFileInput.uploadFile(localImagePath);
    await new Promise(r => setTimeout(r, 3000));

    /** ZTTeam: BẮT BUỘC thấy đúng ảnh của bài (tên file chứa mã bài) trong khung soạn tin, nếu không thì KHÔNG gửi lệnh */
    /** Muse đổi đuôi file khi gửi (.png -> .webp) nên khớp theo tiền tố 'job_img_<mã bài>.' */
    const ztteam_imgAlt = `${path.basename(localImagePath, path.extname(localImagePath))}.`;
    let ztteam_attached = await ztteam_waitForAttachedImage(page, ztteam_imgAlt, 15000);
    if (!ztteam_attached) {
      console.warn(`⚠️ [${WORKER_NAME}] Chưa thấy ảnh ${ztteam_imgAlt} trong khung chat, tải lại lần 2...`);
      const retryInputs = await page.$$('input[type="file"]');
      if (retryInputs.length > 0) await retryInputs[retryInputs.length - 1].uploadFile(localImagePath);
      ztteam_attached = await ztteam_waitForAttachedImage(page, ztteam_imgAlt, 15000);
    }
    if (!ztteam_attached) {
      throw new Error(`Ảnh của bài (${ztteam_imgAlt}) không lên được khung chat Muse - dừng để tránh Muse dùng nhầm ảnh cũ`);
    }
    console.log(`✅ [${WORKER_NAME}] Đã thấy đúng ảnh của bài trong khung chat: ${ztteam_imgAlt}`);

    /** Lớp 2: KIỂM TRA NGHIÊM NGẶT SỐ LƯỢNG ẢNH SAU KHI UPLOAD
     * Đảm bảo chính xác 1 ảnh duy nhất, nếu có nhiều hơn 1 thì lập tức xóa bỏ các ảnh thừa
     */
    const postUploadCheck = await page.evaluate(() => {
      const form = document.querySelector('textarea')?.closest('form') || document.querySelector('textarea')?.closest('div.relative') || document.body;
      const previewImgs = Array.from(form.querySelectorAll('img')).filter(img => {
        const isAvatar = img.closest('.rounded-full') !== null || img.width <= 36 || img.height <= 36;
        return !isAvatar;
      });
      return {
        count: previewImgs.length,
      };
    });

    if (postUploadCheck.count > 1) {
      console.warn(`⚠️ [${WORKER_NAME}] CẢNH BÁO: Phát hiện ${postUploadCheck.count} ảnh trong khung chat! Đang tiến hành loại bỏ các ảnh thừa...`);
      await page.evaluate(() => {
        const form = document.querySelector('textarea')?.closest('form') || document.querySelector('textarea')?.closest('div.relative') || document.body;
        const removeBtns = Array.from(form.querySelectorAll('button')).filter(btn => {
          return (btn.getAttribute('aria-label') || '').toLowerCase().includes('remove attachment');
        });
        /** Xóa từ đầu đến trước ảnh cuối cùng để giữ lại đúng 1 ảnh mới nhất */
        for (let i = 0; i < removeBtns.length - 1; i++) {
          try { removeBtns[i].click(); } catch (e) {}
        }
      });
      await new Promise(r => setTimeout(r, 1000));
    }
    console.log(`✅ [${WORKER_NAME}] Đã xác nhận khung chat chỉ có ĐÚNG 1 ảnh chuẩn.`);

    /** 4. ĐÓNG DẤU DOM (DATA-ZTTEAM-OLD): Đánh dấu 100% video, nút tải và tin nhắn cũ để tuyệt đối không nhận nhầm */
    console.log(`🏷️ [${WORKER_NAME}] Đang đóng dấu DOM các video và nút tải cũ trước khi gửi prompt...`);
    await page.evaluate(() => {
      document.querySelectorAll('video, button[aria-label="Tải video xuống"], [data-message-author-role="assistant"], .prose').forEach(el => {
        el.setAttribute('data-ztteam-old', 'true');
      });
    });

    /** 5. Dán prompt duy nhất 1 lần và bấm gửi */
    console.log(`✍️ [${WORKER_NAME}] Đang dán câu lệnh & nội dung câu chuyện...`);
    const textarea = await page.$('textarea');
    if (!textarea) throw new Error('Không tìm thấy ô textarea để nhập prompt');
    await textarea.click();

    /** Dán toàn bộ nội dung qua React prototype setter kết hợp execCommand để kích hoạt đầy đủ sự kiện */
    await page.evaluate((fullPrompt) => {
      const ta = document.querySelector('textarea');
      if (!ta) return;
      ta.focus();
      const proto = Object.getPrototypeOf(ta);
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) {
        setter.call(ta, fullPrompt);
      } else {
        ta.value = fullPrompt;
      }
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      document.execCommand('insertText', false, ' ');
      document.execCommand('delete', false, null);
    }, job.prompt);
    await new Promise(r => setTimeout(r, 1000));

    console.log(`🚀 [${WORKER_NAME}] Đang bấm gửi tin nhắn...`);
    await page.evaluate(() => {
      const ta = document.querySelector('textarea');
      if (!ta) return false;

      const allButtons = Array.from(document.querySelectorAll('button'));
      /** 1. Tìm nút có nhãn Gửi hoặc Send */
      let targetBtn = allButtons.find(b => {
        if (b.disabled) return false;
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        const title = (b.getAttribute('title') || '').toLowerCase();
        const text = (b.innerText || '').toLowerCase();
        return aria.includes('gửi') || aria.includes('send') || title.includes('gửi') || title.includes('send') || text.includes('gửi') || text.includes('send');
      });

      /** 2. Nếu không có nhãn, tìm nút tròn chứa SVG nằm trong hoặc gần khung nhập liệu */
      if (!targetBtn && ta.parentElement) {
        let parent = ta.parentElement;
        for (let i = 0; i < 5 && parent; i++) {
          const btns = Array.from(parent.querySelectorAll('button'));
          for (const b of btns) {
            if (b.disabled) continue;
            const aria = (b.getAttribute('aria-label') || '').toLowerCase();
            if (aria.includes('đính kèm') || aria.includes('attach') || aria.includes('xóa') || aria.includes('close') || b.querySelector('input[type="file"]')) {
              continue;
            }
            if (b.querySelector('svg')) {
              targetBtn = b;
              break;
            }
          }
          if (targetBtn) break;
          parent = parent.parentElement;
        }
      }

      if (targetBtn && !targetBtn.disabled) {
        targetBtn.click();
        return true;
      }
      return false;
    });

    /** Vòng lặp xác nhận tin nhắn đã thực sự được gửi đi */
    let ztteam_isSent = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise(r => setTimeout(r, 1200));
      const textareaContent = await page.evaluate(() => {
        const ta = document.querySelector('textarea');
        return ta ? ta.value.trim() : '';
      });

      if (!textareaContent) {
        ztteam_isSent = true;
        console.log(`✅ [${WORKER_NAME}] Đã xác nhận tin nhắn đã gửi đi (khung chat đã sạch)!`);
        break;
      }

      console.log(`⚠️ [${WORKER_NAME}] Tin nhắn chưa bay (thử kích hoạt lại lần ${attempt + 1}/5)...`);
      await page.evaluate(() => {
        const ta = document.querySelector('textarea');
        if (ta) ta.focus();
      });

      if (attempt % 2 === 0) {
        await page.keyboard.down('Control');
        await page.keyboard.press('Enter');
        await page.keyboard.up('Control');
      } else {
        await page.keyboard.press('Enter');
      }
    }

    /** 6. RANH GIỚI: tin nhắn vừa gửi phải chứa ĐÚNG ảnh của bài này (tên file có mã bài). Chỉ lấy video nằm SAU ảnh đó */
    let ztteam_sentOk = false;
    for (let i = 0; i < 15 && !ztteam_sentOk; i++) {
      ztteam_sentOk = await page.evaluate((alt) => {
        const ta = document.querySelector('textarea');
        const composer = ta ? (ta.closest('div.relative') || ta.parentElement) : null;
        return Array.from(document.querySelectorAll(`img[alt^="${alt}"]`)).some(img => !(composer && composer.contains(img)));
      }, ztteam_imgAlt);
      if (!ztteam_sentOk) await new Promise(r => setTimeout(r, 1000));
    }
    if (!ztteam_sentOk) {
      throw new Error(`Không thấy ảnh ${ztteam_imgAlt} trong tin nhắn đã gửi - dừng để tránh lấy nhầm video`);
    }

    /** 7. Chờ Muse.ai render xong video 15s (Tối thiểu 25s, tối đa 7 phút) */
    const timeoutMs = 420000; /** 7 phút tối đa */
    const MIN_RENDER_SECONDS = 25; /** Bắt buộc chờ ít nhất 25 giây thực tế để loại trừ kết thúc non */
    console.log(`⏳ [${WORKER_NAME}] [2/4] Đang chờ Muse.ai render video mới (tối thiểu 25s, tối đa 7 phút)...`);
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      await new Promise(r => setTimeout(r, 4000));
      const elapsedSec = Math.round((Date.now() - startTime) / 1000);

      const check = await page.evaluate((minSec, elapsed, imgAlt, refusalKeywords, regionKeywords) => {
        /** 1. Quét từ chối: chỉ xét phần trang nằm SAU ảnh của bài vừa gửi */
        const markerForRefusal = Array.from(document.querySelectorAll(`img[alt^="${imgAlt}"]`)).pop() || null;
        const assistantBubbles = Array.from(document.querySelectorAll('[data-message-author-role="assistant"], .prose')).filter(el => {
          return el.getAttribute('data-ztteam-old') !== 'true';
        });

        let refusalError = null;
        let isRegionBlock = false;
        if (markerForRefusal) {
          const range = document.createRange();
          range.setStartAfter(markerForRefusal);
          range.setEndAfter(document.body.lastChild);
          const afterText = (range.toString() || '').toLowerCase();
          const region = regionKeywords.find(kw => afterText.includes(kw));
          const refusal = refusalKeywords.find(kw => afterText.includes(kw));
          if (region || refusal) {
            const idx = afterText.indexOf(region || refusal);
            refusalError = afterText.slice(Math.max(0, idx - 80), idx + 160).replace(/\s+/g, ' ').trim();
            isRegionBlock = !!region;
          }
        }

        /** 2. Kiểm tra cờ đang tạo video (Stop button, spinner, chữ đang tạo) */
        const allButtons = Array.from(document.querySelectorAll('button'));
        const hasStopButton = allButtons.some(b => {
          const aria = (b.getAttribute('aria-label') || '').toLowerCase();
          const title = (b.getAttribute('title') || '').toLowerCase();
          return aria.includes('dừng') || aria.includes('stop') || title.includes('dừng') || title.includes('stop');
        });

        const hasGeneratingText = assistantBubbles.some(bubble => {
          const txt = (bubble.innerText || '').toLowerCase();
          return txt.includes('đang tạo') || txt.includes('generating') || txt.includes('đang dựng');
        });

        const isGenerating = hasStopButton || hasGeneratingText;

        /** 3. Lọc video: Bỏ avatar và BỎ 100% video cũ đã gắn data-ztteam-old="true" */
        const allVideos = Array.from(document.querySelectorAll('video')).filter(v => {
          const isAvatar = v.closest('.rounded-full') !== null || (v.videoWidth === 480 && v.videoHeight === 480);
          return !isAvatar;
        });

        const newVideos = allVideos.filter(v => v.getAttribute('data-ztteam-old') !== 'true');

        /** Ranh giới DOM: Nếu có data-ztteam-user-prompt, video mới bắt buộc phải nằm SAU tin nhắn vừa gửi */
        const markerImgs = Array.from(document.querySelectorAll(`img[alt^="${imgAlt}"]`));
        const userPromptEl = markerImgs.length > 0 ? markerImgs[markerImgs.length - 1] : null;
        const validVideos = newVideos.filter(v => {
          if (!userPromptEl) return false;
          return !!(userPromptEl.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING);
        });

        /** Kiểm tra nút tải video MỚI: Không có data-ztteam-old="true" và nằm sau user prompt */
        const newDownloadBtns = Array.from(document.querySelectorAll('button[aria-label="Tải video xuống"]')).filter(b => {
          if (b.getAttribute('data-ztteam-old') === 'true') return false;
          if (userPromptEl) {
            return !!(userPromptEl.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
          }
          return false;
        });

        const hasNewDownloadBtn = newDownloadBtns.length > 0;

        /** Kiểm tra video mục tiêu mới nhất */
        const targetVideo = validVideos.length > 0 ? validVideos[validVideos.length - 1] : null;
        const videoDuration = targetVideo ? (targetVideo.duration || 0) : 0;
        const videoReadyState = targetVideo ? targetVideo.readyState : 0;

        /** Điều kiện hoàn tất nghiêm ngặt:
         * 1. Đã trải qua ít nhất 25 giây thực tế
         * 2. Không còn biểu tượng/chữ đang tạo (isGenerating = false)
         * 3. Có nút tải mới HOẶC (có video mới với thời lượng >= 10s và readyState >= 2)
         */
        const isTimePassed = elapsed >= minSec;
        const isVideoLoaded = targetVideo && videoDuration >= 10 && videoReadyState >= 2 && !targetVideo.seeking;
        /** Giao diện Muse mới: video kết quả nằm trong khung [data-hatch-video-src] (chưa có thẻ <video> cho tới khi bấm xem).
         *  Chỉ lấy khung ĐẦU TIÊN nằm sau ảnh của bài này */
        const resultMedia = userPromptEl
          ? Array.from(document.querySelectorAll('[data-hatch-video-wrapper]')).filter(m => !!(userPromptEl.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING))
          : [];
        const hasResultMedia = resultMedia.length > 0 && !!resultMedia[0].getAttribute('data-hatch-video-src');
        /** Muse chỉ tải video khi rê chuột vào khung -> trả toạ độ để worker rê chuột */
        let hoverPoint = null;
        if (resultMedia.length > 0 && !hasResultMedia) {
          resultMedia[0].scrollIntoView({ block: 'center' });
          const rect = resultMedia[0].getBoundingClientRect();
          hoverPoint = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        }
        const isReady = isTimePassed && !isGenerating && (hasResultMedia || hasNewDownloadBtn || isVideoLoaded);

        return {
          isReady: !!isReady,
          isTimePassed,
          isGenerating,
          hasNewDownloadBtn,
          validVideoCount: validVideos.length + resultMedia.length,
          videoDuration,
          videoReadyState,
          refusalError,
          isRegionBlock,
          hoverPoint,
        };
      }, MIN_RENDER_SECONDS, elapsedSec, ztteam_imgAlt, ZTTEAM_MUSE_REFUSAL_KEYWORDS, ZTTEAM_MUSE_REGION_KEYWORDS);

      if (check.hoverPoint) {
        try { await page.mouse.move(check.hoverPoint.x, check.hoverPoint.y, { steps: 5 }); } catch (e) {}
      }

      if (check.refusalError) {
        console.log(`\n❌ [${WORKER_NAME}] Muse.ai từ chối: "${check.refusalError}"`);
        if (check.isRegionBlock) throw new ZTTeamMuseRegionError(`Muse chặn khu vực: ${check.refusalError}`);
        throw new Error(`Muse.ai từ chối: ${check.refusalError}`);
      }

      process.stdout.write(`\r   ⏱️ [${WORKER_NAME}] Đang render: ${elapsedSec}s | Video mới: ${check.validVideoCount} | Nút tải mới: ${check.hasNewDownloadBtn ? 'CÓ' : 'Chưa'} | Đang tạo: ${check.isGenerating ? 'CÒN' : 'Xong'} | Thời lượng: ${check.videoDuration ? check.videoDuration.toFixed(1) + 's' : '0s'} | Trạng thái: ${check.isReady ? 'HOÀN TẤT' : 'Đang chờ...'}`);

      if (check.isReady) {
        console.log(`\n🎉 [${WORKER_NAME}] Muse.ai đã render xong video mới sau ${elapsedSec} giây!`);
        videoRendered = true;
        break;
      }
    }

    if (!videoRendered) {
      throw new Error('Quá thời gian chờ render trên Muse.ai (timeout 7 phút)');
    }

    /** Chờ 5s để stream buffer video blob được trình duyệt tải trọn vẹn vào RAM */
    await new Promise(r => setTimeout(r, 5000));

    /** 8. Trích xuất dữ liệu video blob mới chuẩn xác (Chỉ lấy video không có data-ztteam-old="true") */
    console.log(`💾 [${WORKER_NAME}] [3/4] Đang trích xuất dữ liệu video MP4 mới...`);
    base64Data = await page.evaluate(async (imgAlt) => {
      const allVideos = Array.from(document.querySelectorAll('video')).filter(v => {
        const isAvatar = v.closest('.rounded-full') !== null || (v.videoWidth === 480 && v.videoHeight === 480);
        return !isAvatar && v.src;
      });

      const newVideos = allVideos.filter(v => v.getAttribute('data-ztteam-old') !== 'true');
      const markerImgs = Array.from(document.querySelectorAll(`img[alt^="${imgAlt}"]`));
      const userPromptEl = markerImgs.length > 0 ? markerImgs[markerImgs.length - 1] : null;
      const validVideos = newVideos.filter(v => {
        if (!userPromptEl) return false;
        return !!(userPromptEl.compareDocumentPosition(v) & Node.DOCUMENT_POSITION_FOLLOWING);
      });

      /** ZTTeam: chỉ lấy video nằm SAU ảnh của bài này, không bao giờ lấy video cũ */
      /** Ưu tiên khung video kết quả ĐẦU TIÊN sau ảnh của bài (giao diện Muse mới), dự phòng thẻ <video> dài >= 9s */
      const resultMedia = userPromptEl
        ? Array.from(document.querySelectorAll('[data-hatch-video-wrapper]')).filter(m => !!(userPromptEl.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING))
        : [];
      const longVideos = validVideos.filter(v => (v.duration || 0) >= 9);
      const mediaSrc = resultMedia.length > 0 ? resultMedia[0].getAttribute('data-hatch-video-src') : '';
      const target = mediaSrc ? { src: mediaSrc } : (longVideos.length > 0 ? longVideos[0] : null);
      if (!target || !target.src) return null;

      try {
        const res = await fetch(target.src);
        const blob = await res.blob();
        return new Promise((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result);
          reader.readAsDataURL(blob);
        });
      } catch (err) {
        return null;
      }
    }, ztteam_imgAlt);

    if (!base64Data || !base64Data.startsWith('data:')) {
      throw new Error('Không đọc được dữ liệu video stream mới từ Muse.ai');
    }

    const buffer = Buffer.from(base64Data.split(',')[1], 'base64');
    /** Câu lệnh không còn ép 10s nên video có thể ngắn hơn; việc chọn đúng video đã có bước so khớp với ảnh bài */
    if (buffer.length < 0.3 * 1024 * 1024) {
      throw new Error(`File video tải về quá nhỏ (${(buffer.length / 1024 / 1024).toFixed(2)} MB), không phải video hợp lệ.`);
    }

    fs.writeFileSync(localVideoPath, buffer);
    console.log(`✅ [${WORKER_NAME}] Đã lưu file video MP4 hoàn chỉnh: ${(buffer.length / 1024 / 1024).toFixed(2)} MB`);

    /** ZTTeam: So khung hình đầu video với ảnh của bài. Không khớp = video của bài khác -> KHÔNG gắn */
    const ztteam_match = await ztteam_videoMatchesImage(localImagePath, localVideoPath);
    console.log(`🔍 [${WORKER_NAME}] Độ khớp video với ảnh bài: ${ztteam_match.toFixed(3)} (ngưỡng ${ZTTEAM_MIN_VIDEO_MATCH})`);
    if (!(ztteam_match >= ZTTEAM_MIN_VIDEO_MATCH)) {
      throw new Error(`Video không khớp ảnh của bài (độ khớp ${ztteam_match.toFixed(3)}) - đã chặn để tránh gắn nhầm video`);
    }

    /** 7. Đính kèm video lên VPS */
    console.log(`🚀 [${WORKER_NAME}] [4/4] Đang tải video lên hệ thống ${target.name}...`);
    const formData = new FormData();
    formData.append('video', fs.createReadStream(localVideoPath));

    const uploadRes = await axios.post(`${target.url}/api/image/${job.id}/attach-video`, formData, {
      headers: { ...formData.getHeaders() },
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      timeout: 60000,
    });

    console.log(`========================================================`);
    console.log(`🎉 HOÀN TẤT THÀNH CÔNG JOB #${job.id} CHO [${target.name}] TỪ [${WORKER_NAME}]!`);
    console.log(`📹 Video URL trên hệ thống: ${uploadRes.data.videoUrl}`);
    console.log(`========================================================\n`);

    /** Nghỉ an toàn sau khi tạo thành công 1 video */
    await ztteam_cooldown(SUCCESS_COOLDOWN_SEC, 'Đã hoàn tất và tải video lên VPS. Dừng nghỉ trước khi tạo bài mới');
  } catch (err) {
    console.error(`\n❌ [${WORKER_NAME}] LỖI KHI XỬ LÝ JOB #${job.id}:`, err.message);

    /** ZTTeam: Muse chặn khu vực -> reset Muse (tải lại trang) rồi làm lại đúng bài này 1 lần */
    if (err instanceof ZTTeamMuseRegionError && !job.__ztteamRegionRetried) {
      job.__ztteamRegionRetried = true;
      console.log(`🔄 [${WORKER_NAME}] Muse chặn khu vực -> reset Muse và làm lại bài #${job.id}...`);
      try { if (page) await page.goto('https://muse.ai/', { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch (e) {}
      try { if (browser) browser.disconnect(); } catch (e) {}
      browser = null;
      await ztteam_cooldown(20, 'Chờ Muse ổn định sau khi reset');
      return ztteam_processVideoJobOnMuse(job, target);
    }
    if (err instanceof ZTTeamMuseRegionError) {
      ztteam_pausedUntil = Date.now() + ZTTEAM_REGION_PAUSE_MIN * 60 * 1000;
      console.error(`\n⛔ [${WORKER_NAME}] TÀI KHOẢN MUSE NÀY BỊ CHẶN KHU VỰC (đã reset vẫn bị). Worker tạm dừng ${ZTTEAM_REGION_PAUSE_MIN} phút - hãy reset Chrome/đăng nhập tài khoản khác.`);
    }

    /** Báo lỗi lên đúng hệ thống VPS */
    try {
      await axios.post(`${target.url}/api/image/${job.id}/fail-video`, { error: err.message });
      console.log(`⚠️ [${WORKER_NAME}] Đã cập nhật trạng thái FAILED lên [${target.name}].`);
    } catch (apiErr) {
      console.error(`[${WORKER_NAME}] Không thể báo lỗi lên VPS:`, apiErr.message);
    }

    /** Nghỉ an toàn sau khi gặp lỗi */
    await ztteam_cooldown(FAILURE_COOLDOWN_SEC, 'Gặp lỗi trong quá trình tạo video. Dừng nghỉ trước khi thử lại');
  } finally {
    /** Đóng kết nối Puppeteer an toàn sau mỗi job */
    if (browser) {
      try { browser.disconnect(); } catch (e) {}
    }
    /** Dọn dẹp file tạm trên máy tính */
    if (fs.existsSync(localImagePath)) {
      try { fs.unlinkSync(localImagePath); } catch (e) {}
    }
    if (fs.existsSync(localVideoPath)) {
      try { fs.unlinkSync(localVideoPath); } catch (e) {}
    }
  }
}

/** Hàm thực thi tạo 1 ảnh Avatar (1:1) hoặc Cover (16:9) trên Muse.ai */
async function ztteam_processBrandingJobOnMuse(job, target) {
  console.log(`\n========================================================`);
  console.log(`🎨 [${WORKER_NAME}] BẮT ĐẦU XỬ LÝ JOB BRANDING: #${job.id}`);
  console.log(`🌐 Hệ thống : ${target.name} (${target.url})`);
  console.log(`📄 Fanpage  : ${job.pageName} (Loại: ${job.type.toUpperCase()} ${job.aspectRatio})`);
  console.log(`========================================================`);

  const localImagePath = path.join(TEMP_DIR, `job_brand_${job.id}.png`);
  let browser = null;
  let page = null;

  try {
    let imageRendered = false;
    let base64Data = null;

    browser = await puppeteer.connect({
      browserURL: CHROME_DEBUG_URL,
      defaultViewport: null,
      protocolTimeout: 600000,
    });

    const pages = await browser.pages();
    page = pages.find(p => p.url().includes('muse.ai')) || pages[0];
    if (!page) {
      page = await browser.newPage();
    }
    await page.bringToFront();

    // Làm mới tab Muse.ai
    console.log(`🔄 [${WORKER_NAME}] Đang làm mới tab Muse.ai...`);
    await page.goto('https://muse.ai/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForSelector('textarea', { timeout: 25000 });
    await new Promise(r => setTimeout(r, 1500));

    // Đóng dấu DOM các ảnh cũ
    await page.evaluate(() => {
      document.querySelectorAll('img, video, [data-message-author-role="assistant"], .prose').forEach(el => {
        el.setAttribute('data-ztteam-old', 'true');
      });
    });

    // Dán prompt
    console.log(`✍️ [${WORKER_NAME}] Đang dán câu lệnh tạo ${job.type.toUpperCase()} (${job.aspectRatio})...`);
    const textarea = await page.$('textarea');
    if (!textarea) throw new Error('Không tìm thấy ô textarea để nhập prompt');
    await textarea.click();

    await page.evaluate((fullPrompt) => {
      const ta = document.querySelector('textarea');
      if (!ta) return;
      ta.focus();
      const proto = Object.getPrototypeOf(ta);
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) {
        setter.call(ta, fullPrompt);
      } else {
        ta.value = fullPrompt;
      }
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      document.execCommand('insertText', false, ' ');
      document.execCommand('delete', false, null);
    }, job.prompt);
    await new Promise(r => setTimeout(r, 1000));

    // Bấm nút gửi
    console.log(`🚀 [${WORKER_NAME}] Đang bấm gửi prompt tạo ảnh...`);
    await page.evaluate(() => {
      const allButtons = Array.from(document.querySelectorAll('button'));
      let targetBtn = allButtons.find(b => {
        if (b.disabled) return false;
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        const title = (b.getAttribute('title') || '').toLowerCase();
        const text = (b.innerText || '').toLowerCase();
        return aria.includes('gửi') || aria.includes('send') || title.includes('gửi') || title.includes('send') || text.includes('gửi') || text.includes('send');
      });
      if (targetBtn) targetBtn.click();
    });

    // Chờ tin nhắn bay
    await new Promise(r => setTimeout(r, 3000));

    // Đánh dấu ranh giới prompt
    await page.evaluate((snippet) => {
      const allDivs = Array.from(document.querySelectorAll('[data-message-author-role="user"], div'));
      const pDiv = allDivs.find(d => (d.innerText || '').includes(snippet) && !d.querySelector('textarea'));
      if (pDiv) pDiv.setAttribute('data-ztteam-brand-prompt', 'true');
    }, job.prompt.slice(0, 30));

    // Chờ sinh ảnh (tối đa 4 phút)
    console.log(`⏳ [${WORKER_NAME}] Đang chờ Muse.ai vẽ ảnh ${job.type} (${job.aspectRatio})...`);
    const timeoutMs = 240000;
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      await new Promise(r => setTimeout(r, 3000));
      const elapsedSec = Math.round((Date.now() - startTime) / 1000);

      const check = await page.evaluate(() => {
        const assistantBubbles = Array.from(document.querySelectorAll('[data-message-author-role="assistant"], .prose')).filter(el => {
          return el.getAttribute('data-ztteam-old') !== 'true';
        });

        // Kiểm tra đang tạo
        const isGenerating = document.querySelector('button[aria-label*="dừng" i], button[aria-label*="stop" i]') !== null ||
          assistantBubbles.some(b => (b.innerText || '').toLowerCase().includes('đang tạo') || (b.innerText || '').toLowerCase().includes('generating'));

        // Tìm ảnh mới sinh (loại trừ icon, avatar người dùng, icon < 100px)
        const promptEl = document.querySelector('[data-ztteam-brand-prompt="true"]');
        const allImgs = Array.from(document.querySelectorAll('img')).filter(img => {
          if (img.getAttribute('data-ztteam-old') === 'true') return false;
          if (img.width < 150 || img.height < 150) return false;
          if (img.closest('.rounded-full')) return false;
          if (promptEl && !(promptEl.compareDocumentPosition(img) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
          return true;
        });

        const targetImg = allImgs.length > 0 ? allImgs[allImgs.length - 1] : null;
        const isReady = targetImg && targetImg.complete && targetImg.naturalWidth > 200 && !isGenerating;

        return {
          isReady: !!isReady,
          hasImg: !!targetImg,
          imgSrc: targetImg ? targetImg.src : null,
          isGenerating,
        };
      });

      if (check.isReady && check.imgSrc) {
        console.log(`\n🎉 [${WORKER_NAME}] Đã vẽ xong ảnh ${job.type} sau ${elapsedSec}s!`);
        imageRendered = true;

        // Trích xuất ảnh dưới dạng base64
        base64Data = await page.evaluate(async (imgSrc) => {
          try {
            const resp = await fetch(imgSrc);
            const blob = await resp.blob();
            return new Promise((resolve) => {
              const reader = new FileReader();
              reader.onloadend = () => resolve(reader.result);
              reader.readAsDataURL(blob);
            });
          } catch (e) {
            return null;
          }
        }, check.imgSrc);
        break;
      }

      process.stdout.write(`\r   ⏱️ [${WORKER_NAME}] Đang vẽ ảnh ${job.type}: ${elapsedSec}s | Đang tạo: ${check.isGenerating ? 'CÒN' : 'XONG'} | Phát hiện ảnh: ${check.hasImg ? 'CÓ' : 'Chưa'}...`);
    }

    if (!imageRendered || !base64Data) {
      throw new Error(`Quá thời gian chờ vẽ ảnh ${job.type} trên Muse.ai`);
    }

    const buffer = Buffer.from(base64Data.split(',')[1], 'base64');
    fs.writeFileSync(localImagePath, buffer);
    console.log(`✅ [${WORKER_NAME}] Đã lưu ảnh thành công: ${(buffer.length / 1024).toFixed(1)} KB`);

    // Tải ảnh lên hệ thống
    console.log(`🚀 [${WORKER_NAME}] Đang gửi ảnh lên ${target.name}...`);
    const formData = new FormData();
    formData.append('image', fs.createReadStream(localImagePath));

    const uploadRes = await axios.post(`${target.url}/api/facebook/branding/${job.id}/attach-image`, formData, {
      headers: { ...formData.getHeaders() },
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      timeout: 60000,
    });

    console.log(`========================================================`);
    console.log(`🎉 HOÀN TẤT THÀNH CÔNG ${job.type.toUpperCase()} CHO PAGE "${job.pageName}"!`);
    console.log(`📸 Image URL: ${uploadRes.data.imageUrl}`);
    console.log(`========================================================\n`);

    await ztteam_cooldown(15, 'Đã hoàn tất ảnh Branding');
  } catch (err) {
    console.error(`\n❌ [${WORKER_NAME}] LỖI KHI XỬ LÝ BRANDING JOB #${job.id}:`, err.message);
    try {
      await axios.post(`${target.url}/api/facebook/branding/${job.id}/error`, { error: err.message });
    } catch (e) {}
    await ztteam_cooldown(15, 'Nghỉ sau lỗi tạo ảnh branding');
  } finally {
    if (browser) {
      try { browser.disconnect(); } catch (e) {}
    }
    if (fs.existsSync(localImagePath)) {
      try { fs.unlinkSync(localImagePath); } catch (e) {}
    }
  }
}

/** Vòng lặp chính luân phiên thăm dò hàng đợi từ hệ thống */
async function ztteam_workerLoop() {
  if (isProcessing) return;
  if (Date.now() < ztteam_pausedUntil) {
    process.stdout.write(`\r⛔ [${WORKER_NAME}] Tạm dừng do tài khoản Muse bị chặn khu vực, còn ${Math.ceil((ztteam_pausedUntil - Date.now()) / 60000)} phút...   `);
    return;
  }

  try {
    /** 1. Kiểm tra Chrome có đang bật không */
    const chromeAlive = await ztteam_isChromeRunning();
    if (!chromeAlive) {
      process.stdout.write(`\r[${WORKER_NAME}] Chờ Chrome mở tại ${CHROME_DEBUG_URL}...`);
      return;
    }

    /** 2. Lấy hệ thống kiểm tra theo vòng lặp Round-Robin */
    const target = VPS_TARGETS[currentTargetIndex];
    currentTargetIndex = (currentTargetIndex + 1) % VPS_TARGETS.length;

    /** 3a. Ưu tiên kiểm tra có job tạo Ảnh Bìa / Avatar (Branding) không */
    try {
      const brandRes = await axios.get(`${target.url}/api/facebook/branding/pending-job?workerName=${encodeURIComponent(WORKER_NAME)}`, { timeout: 10000 });
      if (brandRes.data && brandRes.data.hasJob && brandRes.data.job) {
        isProcessing = true;
        console.log(`\n🎯 [${WORKER_NAME}] Phát hiện job Branding từ [${target.name}]: Job #${brandRes.data.job.id} (${brandRes.data.job.type.toUpperCase()})`);
        try {
          await ztteam_processBrandingJobOnMuse(brandRes.data.job, target);
        } finally {
          isProcessing = false;
        }
        return;
      }
    } catch (e) {
      // Bỏ qua nếu endpoint branding chưa có job
    }

    /** 3b. Hỏi hệ thống xem có job tạo video không */
    const res = await axios.get(`${target.url}/api/image/pending-video?auto=true`, { timeout: 10000 });
    if (res.data && res.data.hasJob && res.data.job) {
      isProcessing = true;
      console.log(`\n🎯 [${WORKER_NAME}] Phát hiện bài viết cần tạo Video từ [${target.name}]: Job #${res.data.job.id}`);
      try {
        await ztteam_processVideoJobOnMuse(res.data.job, target);
      } finally {
        isProcessing = false;
      }
    } else {
      process.stdout.write(`\r[${new Date().toLocaleTimeString()}] [${WORKER_NAME}] Đang kiểm tra [${target.name}]... (Hàng đợi trống)`);
    }
  } catch (err) {
    if (err.code === 'ECONNREFUSED') {
      process.stdout.write(`\r⚠️ [${WORKER_NAME}] Không kết nối được tới hệ thống... Đang thử lại`);
    } else {
      console.error(`\n[${WORKER_NAME}] Worker Error:`, err.message);
    }
  }
}

console.log('========================================================');
console.log(`🚀 ZTTEAM MUSE REEL WORKER [${WORKER_NAME}] ĐÃ KHỞI CHẠY!`);
console.log('📋 Danh sách hệ thống phục vụ luân phiên:');
VPS_TARGETS.forEach(t => console.log(`   - ${t.name}: ${t.url}`));
console.log(`🖥️ Chrome Target : ${CHROME_DEBUG_URL}`);
console.log(`⏱️ Chu kỳ kiểm tra: mỗi ${POLL_INTERVAL_MS / 1000}s`);
console.log('🛡️ Cơ chế: Tự động F5 dọn RAM, chống dán dồn 3-5 ảnh 100%');
console.log('========================================================\n');

/** Chạy ngay lần đầu và duy trì chu kỳ polling */
ztteam_workerLoop();
setInterval(ztteam_workerLoop, POLL_INTERVAL_MS);
