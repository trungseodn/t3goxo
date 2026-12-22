/**
 * ZTTeam: Re-render các video có branding sai page
 * 
 * Chỉ render các item có video_status = 'PENDING' (đã bị reset bởi fix sai branding)
 * Không dùng progress file - chỉ query từ DB lấy PENDING items
 */

const http = require('http');
const { Pool } = require('pg');

const CONCURRENCY = 2;

function callHookRender(imageId) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const req = http.request({
      hostname: 'localhost',
      port: 3000,
      path: `/api/media/hook-render/${imageId}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      timeout: 180000, // 3 phút
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ success: true, duration: durationSec });
        } else {
          resolve({ success: false, error: `HTTP ${res.statusCode}: ${data.substring(0, 100)}`, duration: durationSec });
        }
      });
    });
    req.on('error', (err) => {
      const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
      resolve({ success: false, error: err.message, duration: durationSec });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ success: false, error: 'TIMEOUT 3 phút', duration: '180.0' });
    });
    req.end();
  });
}

async function main() {
  console.log('================================================================');
  console.log('[ZTTEAM] RE-RENDER VIDEO SAI BRANDING - CHỈ PENDING ITEMS');
  console.log('================================================================');

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://root:rootpassword@postgres:5432/ztreel?schema=public'
  });

  const client = await pool.connect();
  let items = [];

  try {
    const res = await client.query(`
      SELECT id, wp_post_title, page_id, created_at 
      FROM ztteam_images 
      WHERE is_posted = false 
        AND video_status = 'PENDING'
        AND video_url IS NULL
      ORDER BY id ASC
    `);
    items = res.rows;
    console.log(`[Queue] Tổng số video PENDING cần re-render: ${items.length}`);
  } finally {
    client.release();
    await pool.end();
  }

  if (items.length === 0) {
    console.log('[Done] Không có video nào cần re-render!');
    return;
  }

  let successCount = 0;
  let failCount = 0;
  let index = 0;
  let activeWorkers = 0;
  const total = items.length;
  const overallStartTime = Date.now();

  return new Promise((resolveAll) => {
    function dispatchNext() {
      if (index >= total && activeWorkers === 0) {
        const totalElapsedMin = ((Date.now() - overallStartTime) / 60000).toFixed(1);
        console.log('\n================================================================');
        console.log(`[HOÀN THÀNH] Tổng: ${total} | Thành công: ${successCount} | Lỗi: ${failCount}`);
        console.log(`[Thời gian] ${totalElapsedMin} phút`);
        console.log('================================================================');
        resolveAll();
        return;
      }

      while (activeWorkers < CONCURRENCY && index < total) {
        activeWorkers++;
        const currentItem = items[index];
        const currentIndex = ++index;

        (async () => {
          const result = await callHookRender(currentItem.id);
          if (result.success) {
            successCount++;
            console.log(`[${currentIndex}/${total}] ✅ XONG ID ${currentItem.id} (${result.duration}s) - ${currentItem.wp_post_title?.substring(0, 40) || ''}`);
          } else {
            failCount++;
            console.log(`[${currentIndex}/${total}] ❌ THẤT BẠI ID ${currentItem.id} (${result.duration}s): ${result.error}`);
          }

          if (currentIndex % 10 === 0 || currentIndex === total) {
            const elapsedMs = Date.now() - overallStartTime;
            const avgMsPerItem = elapsedMs / currentIndex;
            const remainingItems = total - currentIndex;
            const etaMin = ((avgMsPerItem * remainingItems) / 60000).toFixed(1);
            const percent = ((currentIndex / total) * 100).toFixed(1);
            console.log(`--- [TIẾN ĐỘ: ${currentIndex}/${total} (${percent}%)] ✅ ${successCount} | ❌ ${failCount} | ETA: ~${etaMin} phút ---`);
          }

          activeWorkers--;
          dispatchNext();
        })();
      }
    }

    dispatchNext();
  });
}

main().catch(console.error);
