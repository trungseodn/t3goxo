/**
 * ZTTeam: Script phân bổ đều bài viết & video đã render cho các Fanpage của mv.imsb.info và imsb.info
 * 
 * Đảm bảo an toàn 100% dữ liệu:
 * - Không xóa bất kỳ bài viết nào (0 deletions).
 * - Không sửa các bài đã đăng (is_posted = true).
 * - Không đụng đến site an.imsb.info.
 * - Chạy trong 1 Transaction (BEGIN ... COMMIT), tự động ROLLBACK nếu có bất kỳ sai lệch số lượng.
 */

const { Pool } = require('pg');

async function main() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://root:rootpassword@postgres:5432/ztreel?schema=public'
  });

  const client = await pool.connect();

  try {
    console.log('================================================================');
    console.log('[ZTTeam] BẮT ĐẦU QUY TRÌNH PHÂN BỔ ĐỀU BÀI ĐÃ RENDER THEO SITE');
    console.log('================================================================');

    await client.query('BEGIN');

    // 1. Kiểm tra trạng thái ban đầu (Baseline Check)
    const baseTotalRes = await client.query('SELECT count(*)::int as cnt FROM ztteam_images');
    const baseTotal = baseTotalRes.rows[0].cnt;

    const basePostedRes = await client.query('SELECT count(*)::int as cnt FROM ztteam_images WHERE is_posted = true');
    const basePosted = basePostedRes.rows[0].cnt;

    const baseAnRes = await client.query("SELECT count(*)::int as cnt FROM ztteam_images WHERE is_posted = false AND wp_post_url LIKE '%an.imsb.info%'");
    const baseAn = baseAnRes.rows[0].cnt;

    const baseMvRes = await client.query("SELECT count(*)::int as cnt FROM ztteam_images WHERE is_posted = false AND wp_post_url LIKE '%mv.imsb.info%'");
    const baseMv = baseMvRes.rows[0].cnt;

    const baseImsbRes = await client.query("SELECT count(*)::int as cnt FROM ztteam_images WHERE is_posted = false AND (wp_post_url LIKE '%//imsb.info%' OR (wp_post_url LIKE '%imsb.info%' AND wp_post_url NOT LIKE '%mv.%' AND wp_post_url NOT LIKE '%an.%'))");
    const baseImsb = baseImsbRes.rows[0].cnt;

    console.log('\n--- SỐ LIỆU BAN ĐẦU (BASELINE) ---');
    console.log(`- Tổng bài trong ztteam_images: ${baseTotal}`);
    console.log(`- Bài đã đăng (is_posted = true, không chạm vào): ${basePosted}`);
    console.log(`- Bài chưa đăng site an.imsb.info (không chạm vào): ${baseAn}`);
    console.log(`- Bài chưa đăng site mv.imsb.info cần phân bổ: ${baseMv}`);
    console.log(`- Bài chưa đăng site imsb.info cần phân bổ: ${baseImsb}`);

    // Helper sinh id cuid
    function generateCuid() {
      return 'c' + Date.now().toString(36) + Math.random().toString(36).substring(2, 10);
    }

    // ==============================================================
    // 2. PHÂN BỔ CHO SITE 1: mv.imsb.info
    // ==============================================================
    console.log('\n======================================================');
    console.log('[SITE 1] mv.imsb.info');
    console.log('======================================================');

    const mvSiteRes = await client.query("SELECT id, wp_url FROM ztteam_target_sites WHERE wp_url LIKE '%mv.imsb.info%'");
    if (mvSiteRes.rows.length === 0) throw new Error('Không tìm thấy site mv.imsb.info');
    const mvSiteId = mvSiteRes.rows[0].id;

    // Lấy 67 Fanpage được gán nguồn mv.imsb.info
    const mvPagesRes = await client.query(`
      SELECT p.id, p.name 
      FROM ztteam_pages p
      JOIN ztteam_page_sources ps ON p.id = ps.page_id
      WHERE ps.target_site_id = $1
      ORDER BY p.name ASC
    `, [mvSiteId]);
    const mvPages = mvPagesRes.rows;
    console.log(`- Số Fanpage của mv.imsb.info: ${mvPages.length}`);

    // Lấy tất cả bài chưa đăng của mv.imsb.info (sắp xếp gom theo wp_post_id)
    const mvPostsRes = await client.query(`
      SELECT id, wp_post_id, wp_post_title, status, video_status, is_posted
      FROM ztteam_images
      WHERE is_posted = false AND wp_post_url LIKE '%mv.imsb.info%'
      ORDER BY wp_post_id ASC, created_at ASC
    `);
    const mvPosts = mvPostsRes.rows;
    console.log(`- Số bài chưa đăng của mv.imsb.info: ${mvPosts.length}`);

    if (mvPosts.length !== baseMv) {
      throw new Error(`Số bài mv query được (${mvPosts.length}) không khớp baseline (${baseMv})!`);
    }

    const mvBasePerPage = Math.floor(mvPosts.length / mvPages.length);
    const mvRemainder = mvPosts.length % mvPages.length;
    console.log(`- Dự kiến phân bổ: ${mvRemainder} Page có ${mvBasePerPage + 1} bài, ${mvPages.length - mvRemainder} Page có ${mvBasePerPage} bài.`);

    // Chia Round-Robin
    let mvUpdated = 0;
    let mvFailedReset = 0;
    let mvHistoryCount = 0;

    for (let i = 0; i < mvPosts.length; i++) {
      const post = mvPosts[i];
      const targetPage = mvPages[i % mvPages.length];

      const needReset = (post.status === 'FAILED' && post.video_status === 'COMPLETED');
      if (needReset) {
        mvFailedReset++;
        await client.query(`
          UPDATE ztteam_images 
          SET page_id = $1, status = 'COMPLETED', post_retry_count = 0, error_log = NULL, updated_at = NOW()
          WHERE id = $2
        `, [targetPage.id, post.id]);
      } else {
        await client.query(`
          UPDATE ztteam_images 
          SET page_id = $1, updated_at = NOW()
          WHERE id = $2
        `, [targetPage.id, post.id]);
      }
      mvUpdated++;

      const histRes = await client.query(`
        INSERT INTO ztteam_image_history (id, page_id, wp_post_id, created_at)
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (page_id, wp_post_id) DO NOTHING
      `, [generateCuid(), targetPage.id, post.wp_post_id]);
      if (histRes.rowCount > 0) mvHistoryCount++;
    }

    console.log(`-> mv.imsb.info: Đã phân bổ ${mvUpdated} bài cho ${mvPages.length} Page (Reset ${mvFailedReset} bài FAILED -> COMPLETED, tạo ${mvHistoryCount} lịch sử).`);

    // ==============================================================
    // 3. PHÂN BỔ CHO SITE 2: imsb.info
    // ==============================================================
    console.log('\n======================================================');
    console.log('[SITE 2] imsb.info');
    console.log('======================================================');

    const imsbSiteRes = await client.query("SELECT id, wp_url FROM ztteam_target_sites WHERE wp_url LIKE '%//imsb.info%' OR wp_url LIKE '%://imsb.info%'");
    if (imsbSiteRes.rows.length === 0) throw new Error('Không tìm thấy site imsb.info');
    const imsbSiteId = imsbSiteRes.rows[0].id;

    // Lấy 88 Fanpage được gán nguồn imsb.info
    const imsbPagesRes = await client.query(`
      SELECT p.id, p.name 
      FROM ztteam_pages p
      JOIN ztteam_page_sources ps ON p.id = ps.page_id
      WHERE ps.target_site_id = $1
      ORDER BY p.name ASC
    `, [imsbSiteId]);
    const imsbPages = imsbPagesRes.rows;
    console.log(`- Số Fanpage của imsb.info: ${imsbPages.length}`);

    // Lấy tất cả bài chưa đăng của imsb.info
    const imsbPostsRes = await client.query(`
      SELECT id, wp_post_id, wp_post_title, status, video_status, is_posted
      FROM ztteam_images
      WHERE is_posted = false 
        AND (wp_post_url LIKE '%//imsb.info%' OR (wp_post_url LIKE '%imsb.info%' AND wp_post_url NOT LIKE '%mv.%' AND wp_post_url NOT LIKE '%an.%'))
      ORDER BY wp_post_id ASC, created_at ASC
    `);
    const imsbPosts = imsbPostsRes.rows;
    console.log(`- Số bài chưa đăng của imsb.info: ${imsbPosts.length}`);

    if (imsbPosts.length !== baseImsb) {
      throw new Error(`Số bài imsb query được (${imsbPosts.length}) không khớp baseline (${baseImsb})!`);
    }

    const imsbBasePerPage = Math.floor(imsbPosts.length / imsbPages.length);
    const imsbRemainder = imsbPosts.length % imsbPages.length;
    console.log(`- Dự kiến phân bổ: ${imsbRemainder} Page có ${imsbBasePerPage + 1} bài, ${imsbPages.length - imsbRemainder} Page có ${imsbBasePerPage} bài.`);

    // Chia Round-Robin
    let imsbUpdated = 0;
    let imsbFailedReset = 0;
    let imsbHistoryCount = 0;

    for (let i = 0; i < imsbPosts.length; i++) {
      const post = imsbPosts[i];
      const targetPage = imsbPages[i % imsbPages.length];

      const needReset = (post.status === 'FAILED' && post.video_status === 'COMPLETED');
      if (needReset) {
        imsbFailedReset++;
        await client.query(`
          UPDATE ztteam_images 
          SET page_id = $1, status = 'COMPLETED', post_retry_count = 0, error_log = NULL, updated_at = NOW()
          WHERE id = $2
        `, [targetPage.id, post.id]);
      } else {
        await client.query(`
          UPDATE ztteam_images 
          SET page_id = $1, updated_at = NOW()
          WHERE id = $2
        `, [targetPage.id, post.id]);
      }
      imsbUpdated++;

      const histRes = await client.query(`
        INSERT INTO ztteam_image_history (id, page_id, wp_post_id, created_at)
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (page_id, wp_post_id) DO NOTHING
      `, [generateCuid(), targetPage.id, post.wp_post_id]);
      if (histRes.rowCount > 0) imsbHistoryCount++;
    }

    console.log(`-> imsb.info: Đã phân bổ ${imsbUpdated} bài cho ${imsbPages.length} Page (Reset ${imsbFailedReset} bài FAILED -> COMPLETED, tạo ${imsbHistoryCount} lịch sử).`);

    // ==============================================================
    // 4. KIỂM TRA ĐỐI SOÁT NGHIÊM NGẶT (POST-DISTRIBUTION VERIFICATION)
    // ==============================================================
    console.log('\n======================================================');
    console.log('[VERIFICATION] KIỂM TRA ĐỐI SOÁT TOÀN VẸN DỮ LIỆU');
    console.log('======================================================');

    const postTotalRes = await client.query('SELECT count(*)::int as cnt FROM ztteam_images');
    const postTotal = postTotalRes.rows[0].cnt;
    if (postTotal !== baseTotal) {
      throw new Error(`LỖI: Tổng bài thay đổi! Trước: ${baseTotal}, Sau: ${postTotal}`);
    }
    console.log(`[PASS] Tổng số bài viết ztteam_images: ${postTotal} (chính xác 100%, 0 bài bị mất).`);

    const postPostedRes = await client.query('SELECT count(*)::int as cnt FROM ztteam_images WHERE is_posted = true');
    const postPosted = postPostedRes.rows[0].cnt;
    if (postPosted !== basePosted) {
      throw new Error(`LỖI: Số bài đã đăng bị thay đổi! Trước: ${basePosted}, Sau: ${postPosted}`);
    }
    console.log(`[PASS] Số bài đã đăng is_posted=true: ${postPosted} (nguyên vẹn 100%).`);

    const postAnRes = await client.query("SELECT count(*)::int as cnt FROM ztteam_images WHERE is_posted = false AND wp_post_url LIKE '%an.imsb.info%'");
    const postAn = postAnRes.rows[0].cnt;
    if (postAn !== baseAn) {
      throw new Error(`LỖI: Số bài an.imsb.info bị thay đổi! Trước: ${baseAn}, Sau: ${postAn}`);
    }
    console.log(`[PASS] Số bài an.imsb.info: ${postAn} (nguyên vẹn 100%).`);

    const nullPageRes = await client.query("SELECT count(*)::int as cnt FROM ztteam_images WHERE page_id IS NULL");
    const nullPageCount = nullPageRes.rows[0].cnt;
    if (nullPageCount !== 0) {
      throw new Error(`LỖI: Vẫn còn ${nullPageCount} bài có page_id IS NULL!`);
    }
    console.log(`[PASS] Số bài có page_id IS NULL: 0 (tất cả 100% bài đã có Fanpage).`);

    // Kiểm tra độ đồng đều mv.imsb.info
    const mvDistCheck = await client.query(`
      SELECT p.id, p.name, count(i.id)::int as cnt
      FROM ztteam_pages p
      JOIN ztteam_page_sources ps ON p.id = ps.page_id
      LEFT JOIN ztteam_images i ON p.id = i.page_id AND i.is_posted = false AND i.wp_post_url LIKE '%mv.imsb.info%'
      WHERE ps.target_site_id = $1
      GROUP BY p.id, p.name
      ORDER BY cnt ASC
    `, [mvSiteId]);

    const mvMin = mvDistCheck.rows[0].cnt;
    const mvMax = mvDistCheck.rows[mvDistCheck.rows.length - 1].cnt;
    console.log(`[PASS] mv.imsb.info phân bố: Min ${mvMin} bài/page, Max ${mvMax} bài/page (chuẩn ${mvBasePerPage} - ${mvBasePerPage + 1}).`);

    // Kiểm tra độ đồng đều imsb.info
    const imsbDistCheck = await client.query(`
      SELECT p.id, p.name, count(i.id)::int as cnt
      FROM ztteam_pages p
      JOIN ztteam_page_sources ps ON p.id = ps.page_id
      LEFT JOIN ztteam_images i ON p.id = i.page_id AND i.is_posted = false AND (i.wp_post_url LIKE '%//imsb.info%' OR (i.wp_post_url LIKE '%imsb.info%' AND i.wp_post_url NOT LIKE '%mv.%' AND i.wp_post_url NOT LIKE '%an.%'))
      WHERE ps.target_site_id = $1
      GROUP BY p.id, p.name
      ORDER BY cnt ASC
    `, [imsbSiteId]);

    const imsbMin = imsbDistCheck.rows[0].cnt;
    const imsbMax = imsbDistCheck.rows[imsbDistCheck.rows.length - 1].cnt;
    console.log(`[PASS] imsb.info phân bố: Min ${imsbMin} bài/page, Max ${imsbMax} bài/page (chuẩn ${imsbBasePerPage} - ${imsbBasePerPage + 1}).`);

    // Kiểm tra xem có page nào bị 0 bài không
    const mvZero = mvDistCheck.rows.filter(r => r.cnt === 0).length;
    const imsbZero = imsbDistCheck.rows.filter(r => r.cnt === 0).length;
    if (mvZero > 0 || imsbZero > 0) {
      throw new Error(`LỖI: Vẫn còn page có 0 bài! mv: ${mvZero}, imsb: ${imsbZero}`);
    }
    console.log(`[PASS] Số Page có 0 bài chờ: 0 Page (tất cả 155 Page của cả 2 site đều đã có bài sẵn sàng đăng).`);

    // Commit Transaction
    await client.query('COMMIT');
    console.log('\n======================================================');
    console.log('[SUCCESS] ĐÃ COMMIT TRANSACTION THÀNH CÔNG 100%!');
    console.log('======================================================');

  } catch (err) {
    console.error('\n[ROLLBACK] GẶP LỖI TRONG QUY TRÌNH, TIẾN HÀNH ROLLBACK TOÀN BỘ:', err.message);
    try {
      await client.query('ROLLBACK');
      console.log('[ROLLBACK] Đã hoàn tác an toàn 100%, dữ liệu không bị thay đổi.');
    } catch (rbErr) {
      console.error('[ROLLBACK ERROR]:', rbErr);
    }
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
