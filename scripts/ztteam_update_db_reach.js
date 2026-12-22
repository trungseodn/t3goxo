/**
 * ZTTeam: Script cập nhật cấu hình chống bóp tương tác & chuẩn hóa Caption Reels
 * 
 * Mục tiêu:
 * 1. Chuyển đổi toàn bộ Fanpage link_mode = 'instant' sang 'view_threshold' (500 views, fallback 6h).
 *    -> Giúp Reels phân phối tự nhiên ban đầu không bị Meta quét link out ngay giây đầu tiên.
 * 2. Chuẩn hóa Caption cho toàn bộ bài chưa đăng (is_posted = false) trong ztteam_images:
 *    - Xóa '...Full story in the comments' / '👉 Read full story in the comments 👇' (chống bẫy Clickbait).
 *    - Xóa các câu quảng cáo App / rác crawl.
 *    - Xóa lặp tiêu đề 2 lần.
 *    - Thêm 6-8 Hashtag theo chủ đề (True Crime, Inspiring, Politics, Breaking News...) để AI Meta xếp hạng chủ đề.
 * 
 * ĐẢM BẢO AN TOÀN 100%:
 * - Không xóa bản ghi nào (0 deletions).
 * - Không sửa bài đã đăng (is_posted = true).
 * - Chạy trong Transaction an toàn.
 */

const { Pool } = require('pg');

function getNewsHashtags(title = '', content = '') {
  const text = `${title} ${content}`.toLowerCase();
  const tags = new Set(['#news', '#breakingnews', '#usnews', '#reelsfb', '#viral']);

  if (
    text.includes('police') || text.includes('court') || text.includes('investigation') ||
    text.includes('arrest') || text.includes('crime') || text.includes('murder') ||
    text.includes('officer') || text.includes('suspect') || text.includes('sheriff') ||
    text.includes('jail') || text.includes('charged') || text.includes('trial')
  ) {
    tags.add('#truecrime');
    tags.add('#justice');
    tags.add('#crimestories');
  } else if (
    text.includes('baby') || text.includes('child') || text.includes('family') ||
    text.includes('dog') || text.includes('rescue') || text.includes('miracle') ||
    text.includes('hero') || text.includes('heart') || text.includes('save')
  ) {
    tags.add('#inspiring');
    tags.add('#heartwarming');
    tags.add('#truestory');
  } else if (
    text.includes('trump') || text.includes('biden') || text.includes('senate') ||
    text.includes('election') || text.includes('white house') || text.includes('congress') ||
    text.includes('president')
  ) {
    tags.add('#politics');
    tags.add('#uspolitics');
    tags.add('#breaking');
  } else {
    tags.add('#worldnews');
    tags.add('#trending');
    tags.add('#story');
  }

  return Array.from(tags).join(' ');
}

function cleanAndOptimizeCaption(title, rawCaption, content) {
  let text = (rawCaption || '').trim();

  // 1. Loại bỏ các đoạn CTA clickbait cuối bài
  text = text.replace(/\.\.\.\s*Full story in the comments/gi, '');
  text = text.replace(/Full story in the comments/gi, '');
  text = text.replace(/👉\s*Read full story in the comments\s*👇/gi, '');
  text = text.replace(/Full story[:\s].*$/gim, '');
  text = text.replace(/Read more[:\s].*$/gim, '');

  // 2. Loại bỏ câu quảng cáo ứng dụng nếu có
  text = text.replace(/STOP LOOKING.*?Download FREE for Android and iOS/gi, '');
  text = text.replace(/Download FREE for Android and iOS/gi, '');

  // 3. Tách các dòng và làm sạch
  let lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);

  // Nếu dòng đầu là tiêu đề lặp lại
  const normTitle = (title || '').trim().toLowerCase();
  if (lines.length > 0 && lines[0].toLowerCase() === normTitle) {
    lines.shift();
  }
  // Nếu dòng kế tiếp vẫn là tiêu đề lặp lại (do lúc crawl có dòng lặp)
  if (lines.length > 0 && lines[0].toLowerCase() === normTitle) {
    lines.shift();
  }

  // 4. Lấy phần thân bài viết (3-5 câu đầu để giữ tính tò mò)
  let body = lines.join('\n\n').trim();

  // Nếu body quá ngắn hoặc rỗng, dùng trích đoạn content gốc
  if (body.length < 30 && content) {
    const cleanContent = content.replace(/<[^>]+>/g, '').trim();
    const sentences = cleanContent.split(/(?<=[.?!])\s+/);
    body = sentences.slice(0, 3).join(' ').trim();
  }

  // 5. Tạo hashtags chuẩn chủ đề
  const hashtags = getNewsHashtags(title, body || content || '');

  // 6. Ghép thành Caption hoàn chỉnh chuẩn News Publisher
  const finalTitle = (title || '').trim();
  if (body) {
    return `${finalTitle}\n\n${body}\n\n${hashtags}`;
  } else {
    return `${finalTitle}\n\n${hashtags}`;
  }
}

async function run() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://root:rootpassword@postgres:5432/ztreel?schema=public'
  });

  const client = await pool.connect();

  try {
    console.log('================================================================');
    console.log('[ZTTEAM] BẮT ĐẦU CẬP NHẬT FANPAGE & TỐI ƯU CAPTION HÀNG ĐỢI');
    console.log('================================================================');

    await client.query('BEGIN');

    // --- PHẦN 1: CẬP NHẬT FANPAGE LINK_MODE SANG VIEW_THRESHOLD ---
    console.log('\n[BƯỚC 1] Cập nhật Link Mode cho Fanpages...');
    const pageBeforeRes = await client.query(`
      SELECT link_mode, count(*)::int as cnt 
      FROM ztteam_pages 
      GROUP BY link_mode
    `);
    console.log('Phân bố link_mode hiện tại:');
    pageBeforeRes.rows.forEach(r => console.log(`  - ${r.link_mode || 'NULL'}: ${r.cnt} pages`));

    const updatePagesRes = await client.query(`
      UPDATE ztteam_pages 
      SET link_mode = 'view_threshold',
          link_view_threshold = 500,
          link_fallback_after_hours = 6,
          link_target_placement = 'comment'
      WHERE link_mode = 'instant' OR link_mode IS NULL
    `);
    console.log(`-> Đã chuyển ${updatePagesRes.rowCount} Fanpage sang view_threshold (500 views, fallback 6h, comment).`);

    const pageAfterRes = await client.query(`
      SELECT link_mode, count(*)::int as cnt 
      FROM ztteam_pages 
      GROUP BY link_mode
    `);
    console.log('Phân bố link_mode sau cập nhật:');
    pageAfterRes.rows.forEach(r => console.log(`  - ${r.link_mode || 'NULL'}: ${r.cnt} pages`));

    // --- PHẦN 2: TỐI ƯU CAPTION CHO TẤT CẢ BÀI CHƯA ĐĂNG (is_posted = false) ---
    console.log('\n[BƯỚC 2] Cập nhật Caption tối ưu chuẩn News & Hashtags cho video chưa đăng...');
    
    // Safety check
    const totalRes = await client.query('SELECT count(*)::int as cnt FROM ztteam_images');
    const postedRes = await client.query('SELECT count(*)::int as cnt FROM ztteam_images WHERE is_posted = true');
    console.log(`- Tổng bài ztteam_images: ${totalRes.rows[0].cnt}`);
    console.log(`- Bài đã đăng (is_posted = true, KHÔNG CHẠM VÀO): ${postedRes.rows[0].cnt}`);

    const unpostedItemsRes = await client.query(`
      SELECT id, wp_post_title, ai_script, ai_caption 
      FROM ztteam_images 
      WHERE is_posted = false
      ORDER BY id ASC
    `);
    const unpostedItems = unpostedItemsRes.rows;
    console.log(`- Số bài chờ tối ưu caption (is_posted = false): ${unpostedItems.length}`);

    let updatedCount = 0;
    for (const item of unpostedItems) {
      const optimizedCaption = cleanAndOptimizeCaption(item.wp_post_title, item.ai_caption, item.ai_script);
      await client.query(`
        UPDATE ztteam_images 
        SET ai_caption = $1 
        WHERE id = $2 AND is_posted = false
      `, [optimizedCaption, item.id]);
      updatedCount++;
    }

    console.log(`-> Đã cập nhật thành công ${updatedCount} caption với bộ Hashtag chuẩn AI Facebook & loại bỏ Clickbait CTA.`);

    await client.query('COMMIT');
    console.log('\n[THÀNH CÔNG] Toàn bộ dữ liệu đã được cập nhật an toàn 100%!');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\n[LỖI] Đã rollback giao dịch:', err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
