/**
 * ZTTeam: Chuyển bài chờ đăng cùng chủ đề sang page đang có bài được đề xuất, rồi đưa vào hàng render lại.
 * Chạy trong container API. Mặc định chỉ xem trước; thêm --apply để ghi thật.
 */
const fs = require('fs');
const { Client } = require('/usr/src/app/node_modules/pg');
const m = require('/usr/src/app/apps/api/dist/src/render/smart-select.js');
const APPLY = process.argv.includes('--apply');
const MAX_PER_PAGE = 2;
const NEAR_DUPLICATE = 0.8;

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const rows = async (sql, args) => (await db.query(sql, args)).rows;
  try {
    const posted = await rows("SELECT page_id, wp_post_title, ai_caption, current_views FROM ztteam_images WHERE is_posted AND posted_at > now() - interval '7 days'");
    const queue = await rows("SELECT id, page_id, wp_post_id, wp_post_title, ai_caption FROM ztteam_images WHERE NOT is_posted AND video_status = 'COMPLETED' AND post_retry_count = 0 AND page_id IS NOT NULL ORDER BY created_at DESC");
    const pages = new Map((await rows("SELECT p.id, p.name, p.add_link_to_caption, (p.is_active AND p.auto_publish_enabled AND p.video_engine = 'hook_image' AND p.token_status NOT IN ('expired','checkpoint_required','invalid') AND a.status = 'active') ok FROM ztteam_pages p JOIN ztteam_fb_accounts a ON a.id = p.fb_account_id")).map(p => [p.id, p]));
    const sites = new Map();
    for (const s of await rows('SELECT page_id, target_site_id FROM ztteam_page_sources WHERE is_active')) {
      sites.set(s.page_id, (sites.get(s.page_id) || new Set()).add(s.target_site_id));
    }
    const had = new Set((await rows('SELECT page_id, wp_post_id FROM ztteam_images UNION SELECT page_id, wp_post_id FROM ztteam_image_history')).map(x => `${x.page_id}|${x.wp_post_id}`));

    const profile = m.ztteam_buildSmartProfile(posted);
    const vec = x => m.ztteam_vectorize(x.wp_post_title, x.ai_caption, profile);
    const left = new Map();
    for (const q of queue) left.set(q.page_id, (left.get(q.page_id) || 0) + 1);
    const best = id => Math.max(...posted.filter(x => x.page_id === id).map(x => x.current_views));
    const targets = [...profile.winners.keys()].filter(id => pages.get(id)?.ok).sort((a, b) => best(b) - best(a));
    const used = new Set();
    const moves = [];
    const taken = new Map(targets.map(id => [id, posted.filter(x => x.page_id === id).map(vec)]));

    for (let round = 0; round < MAX_PER_PAGE; round++) {
      for (const target of targets) {
        const pick = queue
          .filter(q => q.page_id !== target && !used.has(q.id) && left.get(q.page_id) > 1
            && !had.has(`${target}|${q.wp_post_id}`)
            && pages.get(q.page_id)?.add_link_to_caption === pages.get(target).add_link_to_caption
            && [...(sites.get(target) || [])].some(s => sites.get(q.page_id)?.has(s))
            && m.ztteam_scoreForPage(profile, q.page_id, q.wp_post_title, q.ai_caption) === 0)
          .map(q => ({ q, score: m.ztteam_scoreForPage(profile, target, q.wp_post_title, q.ai_caption), v: vec(q) }))
          .filter(x => x.score > 0 && !taken.get(target).some(t => m.ztteam_cosine(t, x.v) >= NEAR_DUPLICATE))
          .sort((a, b) => b.score - a.score)[0];
        if (!pick) continue;
        used.add(pick.q.id);
        had.add(`${target}|${pick.q.wp_post_id}`);
        taken.get(target).push(pick.v);
        left.set(pick.q.page_id, left.get(pick.q.page_id) - 1);
        moves.push({ id: pick.q.id, from: pick.q.page_id, to: target, score: pick.score, title: pick.q.wp_post_title });
      }
    }
    for (const x of moves) console.log(`${x.score.toFixed(2)} | ${pages.get(x.to).name} <- ${pages.get(x.from).name} | ${x.title.slice(0, 80)}`);
    console.log(`${moves.length} bài, ${new Set(moves.map(x => x.to)).size} page nhận`);
    if (!APPLY) return;

    fs.writeFileSync('/tmp/ztteam_moves.json', JSON.stringify(moves, null, 1));
    await db.query('BEGIN');
    let moved = 0;
    for (const x of moves) {
      const r = await db.query(
        "UPDATE ztteam_images SET page_id = $1, video_url = NULL, video_status = 'PENDING', error_log = NULL, updated_at = now() WHERE id = $2 AND page_id = $3 AND NOT is_posted AND video_status = 'COMPLETED'",
        [x.to, x.id, x.from]);
      moved += r.rowCount;
    }
    await db.query('COMMIT');
    console.log(`Đã chuyển ${moved}/${moves.length} bài`);
  } finally {
    await db.end();
  }
})().catch(err => { console.error(err); process.exit(1); });
