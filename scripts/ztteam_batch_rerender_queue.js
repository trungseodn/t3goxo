/**
 * ZTTeam: Worker Render Hàng Loạt Video Hook 18s cho toàn bộ Hàng Đợi Chưa Đăng
 * 
 * Tính năng:
 * - Tự động quét 1,708 bài chưa đăng (is_posted = false) trong ztteam_images.
 * - Concurrency: 2 luồng render song song (tối ưu CPU 4 core, tránh nghẽn).
 * - Render video 18s chuẩn điện ảnh mới:
 *   + 18 giây optical motion (Ken Burns Zoom 7%).
 *   + Fade-in 0.4s, fade-out 2s.
 *   + Âm lượng chuẩn hóa 0.85.
 *   + Puppeteer font pre-cache siêu tốc.
 * - Lưu tiến độ vào file JSON để có thể dừng/chạy lại không sợ bị trùng hay mất dấu.
 * - Tự động retry hoặc ghi nhận lỗi mà không làm dừng hàng đợi.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const PROGRESS_FILE = path.join(__dirname, '../rerender_progress.json');
const CONCURRENCY = 2; // 2 luồng render song song để tối ưu tốc độ và an toàn CPU

function loadProgress() {
  if (fs.existsSync(PROGRESS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
    } catch (e) {
      console.warn('[Progress] Lỗi đọc file tiến độ cũ, khởi tạo mới:', e.message);
    }
  }
  return { completedIds: {}, successCount: 0, failCount: 0, startedAt: new Date().toISOString() };
}

function saveProgress(progress) {
  try {
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 2), 'utf8');
  } catch (e) {
    console.warn('[Progress] Lỗi ghi tiến độ:', e.message);
  }
}

function callHookRender(imageId) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const req = http.request({
      hostname: 'localhost',
      port: 3000,
      path: `/api/media/hook-render/${imageId}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 180000, // 3 phút timeout cho mỗi render
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ success: true, duration: durationSec, data });
        } else {
          resolve({ success: false, duration: durationSec, error: `Status ${res.statusCode}: ${data.substring(0, 100)}` });
        }
      });
    });

    req.on('error', (err) => {
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
      resolve({ success: false, duration: durationSec, error: err.message });
    });

    req.write('{}');
    req.end();
  });
}

async function main() {
  console.log('================================================================');
  console.log('[ZTTEAM] BẮT ĐẦU WORKER BATCH RE-RENDER TOÀN BỘ VIDEO HÀNG ĐỢI (18S)');
  console.log('================================================================');

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://root:rootpassword@postgres:5432/ztreel?schema=public'
  });

  const client = await pool.connect();
  let items = [];

  try {
    const res = await client.query(`
      SELECT id, wp_post_title, created_at 
      FROM ztteam_images 
      WHERE is_posted = false 
      ORDER BY id ASC
    `);
    items = res.rows;
    console.log(`[Queue] Tổng số video cần render lại trong hàng đợi: ${items.length}`);
  } catch (err) {
    console.error('[Error] Lỗi truy vấn cơ sở dữ liệu:', err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }

  const progress = loadProgress();
  const queueToProcess = items.filter(item => !progress.completedIds[item.id]);

  console.log(`[Progress] Đã hoàn thành trước đó: ${Object.keys(progress.completedIds).length}`);
  console.log(`[Progress] Còn lại cần xử lý: ${queueToProcess.length}`);
  console.log(`[Config] Concurrency: ${CONCURRENCY} luồng song song\n`);

  if (queueToProcess.length === 0) {
    console.log('[Done] Toàn bộ video trong hàng đợi đã được render!');
    return;
  }

  let index = 0;
  let activeWorkers = 0;
  const total = queueToProcess.length;
  const overallStartTime = Date.now();

  return new Promise((resolveAll) => {
    function dispatchNext() {
      if (index >= total && activeWorkers === 0) {
        const totalElapsedMin = ((Date.now() - overallStartTime) / 60000).toFixed(1);
        console.log('\n================================================================');
        console.log(`[HOÀN TẤT] Đã render xong ${total} video trong ${totalElapsedMin} phút!`);
        console.log(`Thành công: ${progress.successCount} | Lỗi: ${progress.failCount}`);
        console.log('================================================================');
        resolveAll();
        return;
      }

      while (activeWorkers < CONCURRENCY && index < total) {
        const currentItem = queueToProcess[index];
        const currentIndex = index + 1;
        index++;
        activeWorkers++;

        (async () => {
          const titlePreview = (currentItem.wp_post_title || 'No Title').substring(0, 45);
          console.log(`[${currentIndex}/${total}] ⏳ Bắt đầu render ID ${currentItem.id} - "${titlePreview}"...`);

          const result = await callHookRender(currentItem.id);

          if (result.success) {
            progress.successCount++;
            progress.completedIds[currentItem.id] = { status: 'SUCCESS', at: new Date().toISOString() };
            console.log(`[${currentIndex}/${total}] ✅ XONG ID ${currentItem.id} (${result.duration}s)`);
          } else {
            progress.failCount++;
            progress.completedIds[currentItem.id] = { status: 'FAIL', error: result.error, at: new Date().toISOString() };
            console.log(`[${currentIndex}/${total}] ❌ THẤT BẠI ID ${currentItem.id} (${result.duration}s): ${result.error}`);
          }

          // Lưu tiến độ định kỳ mỗi 5 video
          if (currentIndex % 5 === 0 || currentIndex === total) {
            saveProgress(progress);
            const elapsedMs = Date.now() - overallStartTime;
            const avgMsPerItem = elapsedMs / currentIndex;
            const remainingItems = total - currentIndex;
            const etaMin = ((avgMsPerItem * remainingItems) / 60000).toFixed(1);
            const percent = ((currentIndex / total) * 100).toFixed(1);
            console.log(`--- [TIẾN ĐỘ: ${currentIndex}/${total} (${percent}%)] Thành công: ${progress.successCount}, Lỗi: ${progress.failCount} | ETA còn lại: ~${etaMin} phút ---`);
          }

          activeWorkers--;
          dispatchNext();
        })();
      }
    }

    dispatchNext();
  });
}

main().catch(err => {
  console.error('[Fatal Error]', err);
  process.exit(1);
});
