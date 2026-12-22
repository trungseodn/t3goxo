import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFacebookService } from '../facebook/facebook.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as fs from 'fs';
import * as path from 'path';
import { ztteam_getReelsPath, ztteam_getImagesPath, ztteam_getStorageRoot } from '../common/ztteam_storage.util';
import { TelegramService, ztteam_extractErrorMessage } from '../telegram/telegram.service';
import { ztteam_getNewsComment } from '../common/ztteam_news_comment.util';
import { ztteam_canBoostNow, ztteam_loadSmartProfile, ztteam_rankBySimilarity, ZTTeamSmartProfile } from './smart-select';
import { ztteam_getDueFixedPublishSlot, ZTTEAM_MAX_POSTS_PER_PAGE_PER_DAY } from './publisher-schedule';
import { ZTTeamPageTier, ztteam_loadPageTiers, ztteam_slotsForTier, ztteam_tierOf, ztteam_tierQuota } from './page-tier';

/**
 * ZTTeam: Kho Mồi Kích Hoạt Đa Dạng (Dynamic Viral Hook Comments)
 * Luân phiên và ngẫu nhiên các mẫu câu kích thích tò mò và kêu gọi để lại comment
 * Giúp tối ưu tương tác tự nhiên và tuyệt đối chống Facebook quét trùng lặp spam.
 */
export function ztteam_getRandomHookComment(seed?: string): string {
  const HOOK_TEMPLATES = [
    `...I know you're all very curious about what happens next, so if you want to read on, leave "YES" in the comments below! 👇`,
    `...Want to know the full truth of what happened next? Drop a "YES" or "NEXT" below! 👇🔥`,
    `...The next part will leave you completely speechless! Leave "YES" in the comments if you want me to share it right away! 👇✨`,
    `...Curious about the unexpected twist? Comment "YES" down below to continue reading! 👇👀`,
    `...If you're eager to see how this story ends, let me know by leaving a "YES" in the comments! 👇❤️`,
    `...Things took a crazy turn right after this! Drop "YES" below and I'll post the continuation! 👇💬`,
    `...Can you guess what happened next? Leave "YES" in the comments if you want the next part! 👇👇`,
    `...The ending completely shocked everyone! Comment "YES" or "MORE" below if you want the full story! 👇⚡`,
    `...Are you ready for the shocking revelation? Leave "YES" down below to find out! 👇😲`,
    `...You won't believe what they discovered next! Comment "YES" below and I'll send you the rest! 👇🙏`,
    `...Want to know how this ends? Drop a quick "YES" below and I'll unlock Part 2 for you! 👇💫`,
    `...I was blown away when I read the ending! Leave "YES" below if you want the conclusion! 👇📖`
  ];

  if (seed) {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
      hash = (hash << 5) - hash + seed.charCodeAt(i);
      hash |= 0;
    }
    const index = Math.abs(hash) % HOOK_TEMPLATES.length;
    return HOOK_TEMPLATES[index];
  }

  const randomIndex = Math.floor(Math.random() * HOOK_TEMPLATES.length);
  return HOOK_TEMPLATES[randomIndex];
}

@Injectable()
export class ZTTeamPublisherCron {
  private readonly logger = new Logger(ZTTeamPublisherCron.name);
  private isRunning = false;
  /** ZTTeam: Lưu vết thời điểm xuất bản gần nhất trên toàn hệ thống (mọi Page) để chống Burst API */
  private ztteam_lastGlobalPublishTimestamp = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly facebookService: ZTTeamFacebookService,
    private readonly eventEmitter: EventEmitter2,
    private readonly telegramService: TelegramService,
  ) { }

  @Cron(CronExpression.EVERY_MINUTE)
  async ztteam_handleCron() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      return;
    }

    if (this.isRunning) {
      this.logger.warn('Publisher cron is already running, skipping this tick');
      return;
    }
    this.isRunning = true;

    try {
      /** 0. Quy trinh delayed comment 2 buoc da duoc bo, thay the bang instant comment ngay khi dang bai */
      // await this.ztteam_handleDelayedComments();

      /** 1. Tìm các Reel đã render xong đang chờ đăng (xếp theo thời gian tạo cũ nhất trước) */
      const pendingReels = await this.prisma.ztteam_reels.findMany({
        where: {
          status: 'COMPLETED',
          is_posted: false,
          source_type: { not: 'TIKTOK_CLONE' },
          page: {
            is_active: true,
            auto_publish_enabled: true,
            token_status: { notIn: ['expired', 'checkpoint_required', 'invalid'] },
            fb_account: { status: 'active' }
          }
        },
        include: { page: { include: { fb_account: true } } },
        orderBy: { created_at: 'asc' },
      });

      /** 2. Tìm các Ảnh đã tạo xong đang chờ đăng (xếp theo thời gian tạo cũ nhất trước) */
      const pendingImages = await this.prisma.ztteam_images.findMany({
        where: {
          OR: [
            { status: 'COMPLETED' },
            { video_status: 'COMPLETED' },
          ],
          /** Bài đã thất bại hẳn (hết lượt thử) không được chọn lại, kể cả khi video đã render xong */
          NOT: { status: 'FAILED', post_retry_count: { gte: 3 } },
          is_posted: false,
          page: {
            is_active: true,
            auto_publish_enabled: true,
            token_status: { notIn: ['expired', 'checkpoint_required', 'invalid'] },
            fb_account: { status: 'active' }
          }
        },
        include: { page: { include: { fb_account: true } } },
        orderBy: { created_at: 'asc' },
      });

      if (pendingReels.length === 0 && pendingImages.length === 0) {
        return;
      }

      /** 3. Tập hợp danh sách các Page có bài chờ đăng */
      const pagesMap = new Map<string, any>();
      for (const reel of pendingReels) {
        if (reel.page && !pagesMap.has(reel.page_id)) {
          pagesMap.set(reel.page_id, reel.page);
        }
      }
      for (const img of pendingImages) {
        if (img.page && img.page_id && !pagesMap.has(img.page_id)) {
          pagesMap.set(img.page_id, img.page);
        }
      }

      const now = new Date();

      let smartProfile: ZTTeamSmartProfile | null = null;
      try {
        smartProfile = await ztteam_loadSmartProfile(this.prisma);
      } catch (smartErr: any) {
        this.logger.warn(`[Smart Select] Không nạp được dữ liệu bài đề xuất, đăng theo thứ tự thường: ${smartErr.message}`);
      }

      let pageTiers: Map<string, ZTTeamPageTier> | null = null;
      try {
        pageTiers = await ztteam_loadPageTiers(this.prisma);
      } catch (tierErr: any) {
        this.logger.warn(`[Page Tier] Không nạp được nhóm page, mọi page đăng như nhóm B: ${tierErr.message}`);
      }

      /** 4. Duyệt các Page để lọc ra danh sách bài viết ứng viên đủ điều kiện xuất bản */
      const eligibleCandidates: Array<{
        page: any;
        selectedItem: { type: 'reel_legacy' | 'image_reel' | 'image_only'; data: any };
        isFixedScheduleActive: boolean;
        activeSlotTimeMs: number;
        slotDiffMinutes: number;
        diffMinutesFromLastPost: number;
        itemCreatedAt: number;
      }> = [];

      for (const [pageId, page] of pagesMap.entries()) {
        const { auto_publish_enabled, schedule_mode, schedule_fixed_times, schedule_immediate_gap_minutes, post_format } = page;

        /** Nếu Page đang tắt tự động đăng bài hoặc bị vô hiệu hóa thì bỏ qua */
        if (auto_publish_enabled === false || page.is_active === false) {
          continue;
        }

        if (page.token_status && ['expired', 'checkpoint_required', 'invalid'].includes(page.token_status)) {
          continue;
        }

        if (page.fb_account && page.fb_account.status !== 'active') {
          continue;
        }

        if (page.token_status === 'rate_limited') {
          const rateLimitCooldownMs = 60 * 60 * 1000;
          const pageCheckedAt = page.last_checked ? new Date(page.last_checked).getTime() : 0;
          if (now.getTime() - pageCheckedAt < rateLimitCooldownMs) {
            this.logger.log(`Page ${page.name}: Đang trong thời gian cooldown bảo vệ do Facebook Rate Limit (60m). Bỏ qua nhịp này.`);
            continue;
          }
        }

        /** Lấy bài đăng thành công gần nhất của Page này để tính khoảng cách thời gian */
        const lastPostedReel = await this.prisma.ztteam_reels.findFirst({
          where: {
            page_id: pageId,
            is_posted: true,
            posted_at: { not: null },
          },
          orderBy: { posted_at: 'desc' }
        });
        const lastPostedImage = await this.prisma.ztteam_images.findFirst({
          where: {
            page_id: pageId,
            is_posted: true,
            posted_at: { not: null },
          },
          orderBy: { posted_at: 'desc' }
        });

        let lastPostTime: Date | null = null;
        let lastPostType: 'reel' | 'image' | null = null;

        if (lastPostedReel?.posted_at) {
          lastPostTime = new Date(lastPostedReel.posted_at);
          lastPostType = 'reel';
        }
        if (lastPostedImage?.posted_at) {
          const imageTime = new Date(lastPostedImage.posted_at);
          if (!lastPostTime || imageTime > lastPostTime) {
            lastPostTime = imageTime;
            lastPostType = 'image';
          }
        }

        const diffMinutesFromLastPost = lastPostTime ? Math.floor((now.getTime() - lastPostTime.getTime()) / 60000) : Infinity;

        /** Kiểm tra xem gần đây (trong 10 phút) có bài nào bị FAILED hoặc đang retry hay không để tạm hoãn an toàn */
        const recentFailedReel = await this.prisma.ztteam_reels.findFirst({
          where: {
            page_id: pageId,
            OR: [
              { status: 'FAILED' },
              { post_retry_count: { gt: 0 } }
            ],
            updated_at: { gte: new Date(now.getTime() - 10 * 60 * 1000) }
          }
        });
        const recentFailedImage = await this.prisma.ztteam_images.findFirst({
          where: {
            page_id: pageId,
            OR: [
              { status: 'FAILED', video_status: { not: 'COMPLETED' } },
              { post_retry_count: { gt: 0 } }
            ],
            updated_at: { gte: new Date(now.getTime() - 10 * 60 * 1000) }
          }
        });
        if (recentFailedReel || recentFailedImage) {
          this.logger.log(`Page ${page.name}: Có bài đăng thất bại hoặc đang retry trong 10 phút qua. Tạm hoãn nhịp này để bảo vệ Page.`);
          continue;
        }

        /**
         * ZTTeam: Giới hạn cứng số bài/page trong 24h gần nhất. Dữ liệu 11/2026 cho thấy khi tăng
         * từ ~2 lên 3-4 bài/page/ngày, trung vị view giảm ~10 lần (Facebook chia nhỏ phân phối).
         */
        /** Nhịp đăng theo nhóm hiệu quả của page (A: 2 bài/ngày, nửa nhóm A thử 3 bài/ngày; B: 1 bài/ngày; C: 1 bài/2 ngày) */
        const pageTier = ztteam_tierOf(pageTiers, pageId);
        const tierQuota = ztteam_tierQuota(pageTier, ZTTEAM_MAX_POSTS_PER_PAGE_PER_DAY, pageId);
        const dayAgo = new Date(now.getTime() - tierQuota.windowHours * 60 * 60 * 1000);
        const [reelsLast24h, imagesLast24h] = await Promise.all([
          this.prisma.ztteam_reels.count({ where: { page_id: pageId, is_posted: true, posted_at: { gte: dayAgo } } }),
          this.prisma.ztteam_images.count({ where: { page_id: pageId, is_posted: true, posted_at: { gte: dayAgo } } }),
        ]);
        const recentPostCount = reelsLast24h + imagesLast24h;
        /** Bài cùng chủ đề với bài đang được đề xuất được phép vượt giới hạn đúng 1 bài để đăng sớm */
        if (recentPostCount > tierQuota.maxPosts) {
          continue;
        }

        let shouldPublish = false;
        let isFixedScheduleActive = false;
        let activeSlotTimeMs = 0;
        let slotDiffMinutes = 0;

        if (schedule_mode === 'fixed') {
          const scheduleTimes = ztteam_slotsForTier(pageTier, Array.isArray(schedule_fixed_times) ? schedule_fixed_times : [], pageId);
          const dueSlotMs = ztteam_getDueFixedPublishSlot(scheduleTimes, now, lastPostTime);
          if (dueSlotMs !== null) {
            shouldPublish = true;
            isFixedScheduleActive = true;
            activeSlotTimeMs = dueSlotMs;
            slotDiffMinutes = Math.floor((now.getTime() - dueSlotMs) / 60000);
          }
        } else {
          /** immediate / gap mode */
          const gapMinutes = schedule_immediate_gap_minutes || 60;
          if (!lastPostTime || diffMinutesFromLastPost >= gapMinutes) {
            shouldPublish = true;
          } else {
            this.logger.log(`Page ${page.name}: Waiting for gap (${diffMinutesFromLastPost}/${gapMinutes}m).`);
          }
        }

        if (recentPostCount >= tierQuota.maxPosts) {
          shouldPublish = false;
        }
        const isSmartBoost = !shouldPublish
          && !!smartProfile?.winners.has(pageId)
          && ztteam_canBoostNow(now, diffMinutesFromLastPost);
        if (!shouldPublish && !isSmartBoost) {
          continue;
        }
        if (isSmartBoost) {
          isFixedScheduleActive = false;
        }

        /** 5. Phân loại bài đăng Video Reel và Ảnh cho Page này */
        const pageReelsOld = pendingReels.filter(r => r.page_id === pageId);
        
        /** ZTTeam: Chỉ công nhận video Reel khi file MP4 thực sự tồn tại trên máy chủ */
        const pageImagesWithVideo = pendingImages.filter(i => {
          if (i.page_id !== pageId || !i.video_url) return false;
          let absoluteVideoPath = '';
          if (i.video_url.startsWith('/storage/')) {
            absoluteVideoPath = path.join(ztteam_getStorageRoot(), i.video_url.replace(/^\/storage\//, ''));
          } else {
            absoluteVideoPath = path.join(ztteam_getStorageRoot(), i.video_url.replace(/^[/\\]+/, ''));
          }
          const exists = fs.existsSync(absoluteVideoPath);
          if (!exists) {
            this.prisma.ztteam_images.update({
              where: { id: i.id },
              data: { video_status: 'PENDING', video_url: null, error_log: 'Tự động đưa về hàng chờ: File video MP4 không tồn tại' }
            }).catch(() => {});
          }
          return exists;
        });

        const pageImagesOnly = pendingImages.filter(i => i.page_id === pageId && (!i.video_url || !pageImagesWithVideo.some(v => v.id === i.id)));

        /** Tập hợp tất cả các ứng viên Reel */
        const rankedReels = ztteam_rankBySimilarity([
          ...pageReelsOld.map(r => ({ type: 'reel_legacy' as const, data: r })),
          ...pageImagesWithVideo.map(i => ({ type: 'image_reel' as const, data: i })),
        ], smartProfile, pageId);
        const allAvailableReels = rankedReels.items;

        /** Tập hợp tất cả các ứng viên Ảnh */
        const rankedImages = ztteam_rankBySimilarity(
          pageImagesOnly.map(i => ({ type: 'image_only' as const, data: i })), smartProfile, pageId,
        );
        const allAvailableImages = rankedImages.items;

        let selectedItem: { type: 'reel_legacy' | 'image_reel' | 'image_only'; data: any } | null = null;

        if (post_format === 'reel') {
          /** Cấu hình: Định dạng Reel bắt buộc đăng Reel/Video, tuyệt đối không tự ý đăng ảnh thay thế */
          if (allAvailableReels.length > 0) {
            selectedItem = allAvailableReels[0];
          } else {
            this.logger.log(`Page ${page.name}: Cấu hình định dạng Reel nhưng chưa có video nào hoàn tất trên máy chủ -> Đang chờ render video để xuất bản chuẩn Reel.`);
          }
        } else if (post_format === 'image') {
          /** Cấu hình: Nếu chọn ảnh thì chắc chắn phải đăng ảnh */
          if (allAvailableImages.length > 0) {
            selectedItem = allAvailableImages[0];
          } else if (pageImagesWithVideo.length > 0) {
            selectedItem = { type: 'image_only', data: pageImagesWithVideo[0] };
          }
        } else {
          /** Cấu hình mixed: Đăng xen kẽ Ảnh và Reel */
          if (lastPostType === 'reel') {
            if (allAvailableImages.length > 0) {
              selectedItem = allAvailableImages[0];
            } else if (allAvailableReels.length > 0) {
              selectedItem = allAvailableReels[0];
            }
          } else {
            if (allAvailableReels.length > 0) {
              selectedItem = allAvailableReels[0];
            } else if (allAvailableImages.length > 0) {
              selectedItem = allAvailableImages[0];
            }
          }
        }

        if (selectedItem && smartProfile) {
          const score = ztteam_rankBySimilarity([selectedItem], smartProfile, pageId).topScore;
          if (isSmartBoost && score === 0) {
            continue;
          }
          if (score > 0) {
            this.logger.log(`[Smart Select] Page ${page.name}: chọn "${selectedItem.data.wp_post_title}" vì giống bài đang được đề xuất (${score.toFixed(2)})${isSmartBoost ? ' - ĐĂNG SỚM' : ''}`);
          }
        }

        if (selectedItem) {
          const itemDate = selectedItem.data.created_at || selectedItem.data.updated_at || now;
          eligibleCandidates.push({
            page,
            selectedItem,
            isFixedScheduleActive,
            activeSlotTimeMs,
            slotDiffMinutes,
            diffMinutesFromLastPost,
            itemCreatedAt: new Date(itemDate).getTime(),
          });
        } else {
          this.logger.log(`Page ${page.name}: Không có bài viết đáp ứng điều kiện theo cấu hình "${post_format}" -> Bỏ qua, không gọi API đăng Facebook.`);
        }
      }

      if (eligibleCandidates.length === 0) {
        return;
      }

      /**
       * ZTTeam: Thuật toán điều phối hàng đợi thông minh (Smart Priority Dispatcher):
       * 1. ƯU TIÊN TUYỆT ĐỐI cho Fanpage có lịch hẹn giờ cố định (Fixed Schedule) đến giờ đăng:
       *    - Fanpage có slot giờ sớm hơn (đến giờ trước hoặc đang chờ) được xuất bản trước.
       *    - Nếu cùng slot giờ (ví dụ 2 page cùng set 20:00), ưu tiên Page lâu chưa đăng hơn.
       * 2. Các Fanpage chạy chế độ giãn cách (immediate / gap mode) sẽ được điều phối sau khi các lịch hẹn giờ đã được đáp ứng.
       */
      eligibleCandidates.sort((a, b) => {
        // Tier 1: Fixed Schedule vs Immediate/Gap
        if (a.isFixedScheduleActive && !b.isFixedScheduleActive) return -1;
        if (!a.isFixedScheduleActive && b.isFixedScheduleActive) return 1;

        // Cả 2 đều là Fixed Schedule:
        if (a.isFixedScheduleActive && b.isFixedScheduleActive) {
          if (a.activeSlotTimeMs !== b.activeSlotTimeMs) {
            return a.activeSlotTimeMs - b.activeSlotTimeMs;
          }
          return b.diffMinutesFromLastPost - a.diffMinutesFromLastPost;
        }

        // Cả 2 đều là Immediate / Gap:
        if (b.diffMinutesFromLastPost !== a.diffMinutesFromLastPost) {
          return b.diffMinutesFromLastPost - a.diffMinutesFromLastPost;
        }
        return a.itemCreatedAt - b.itemCreatedAt;
      });

      this.logger.log(`[ZTTeam Global Dispatcher] Có ${eligibleCandidates.length} bài sẵn sàng xuất bản. Đang điều phối xử lý hàng đợi...`);

      /**
       * ZTTeam: Điều phối xuất bản tối đa 3 Page mỗi chu kỳ 1 phút (giãn cách an toàn 10s giữa các Page)
       * Giúp các Fanpage đến giờ đăng không bị ùn tắc trễ giờ mà vẫn an toàn tuyệt đối với Meta API.
       */
      const BATCH_LIMIT = 3;
      const batch = eligibleCandidates.slice(0, BATCH_LIMIT);

      for (let i = 0; i < batch.length; i++) {
        const target = batch[i];
        const { selectedItem, page } = target;

        /** Giãn cách an toàn toàn cục trước mỗi lần gọi Facebook API (10s) */
        const elapsedSinceLastGlobal = Date.now() - this.ztteam_lastGlobalPublishTimestamp;
        const MIN_GLOBAL_GAP_MS = 10000;
        if (this.ztteam_lastGlobalPublishTimestamp > 0 && elapsedSinceLastGlobal < MIN_GLOBAL_GAP_MS) {
          const waitMs = MIN_GLOBAL_GAP_MS - elapsedSinceLastGlobal;
          this.logger.log(`[ZTTeam Global Dispatcher] Giãn cách bảo vệ Meta: Chờ thêm ${Math.round(waitMs / 1000)}s trước khi gọi Facebook API...`);
          await new Promise(resolve => setTimeout(resolve, waitMs));
        }

        const modeStr = target.isFixedScheduleActive ? `Lịch hẹn giờ (${target.slotDiffMinutes}m trễ)` : 'Giãn cách (Immediate)';
        this.logger.log(`[ZTTeam Global Dispatcher] Đang xuất bản (${i + 1}/${batch.length}) cho Page: ${page.name} [${modeStr}] (Đã chờ: ${target.diffMinutesFromLastPost === Infinity ? 'Mới/Vô cực' : target.diffMinutesFromLastPost + 'm'})`);

        if (selectedItem.type === 'reel_legacy') {
          await this.ztteam_publishReel(selectedItem.data, page);
        } else if (selectedItem.type === 'image_only') {
          await this.ztteam_publishImage(selectedItem.data, page, true);
        } else {
          await this.ztteam_publishImage(selectedItem.data, page, false);
        }

        this.ztteam_lastGlobalPublishTimestamp = Date.now();
      }
    } catch (error: any) {
      this.logger.error(`Unified publisher cron error: ${error.message}`);
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Đăng video Reel lên Facebook Page
   */
  private async ztteam_publishReel(reel: any, page: any) {
    this.logger.log(`Auto-publishing reel ${reel.id} to page ${page.name}...`);

    try {
      const videoPath = ztteam_getReelsPath(reel.id, 'output.mp4');

      if (!fs.existsSync(videoPath)) {
        throw new Error('File video không tồn tại trên server');
      }

      let description = reel.ai_caption || reel.wp_post_title || '';

      /** Xóa tracking link cũ nếu có */
      if (description.includes('utm_source=reel')) {
        const parts = description.split(/(👉|🔥|📌|👇|🔗|Read more:)/);
        if (parts.length > 1) {
          description = parts[0].trim();
        } else {
          description = description.split(/\n\n.*utm_source=reel/)[0].trim();
        }
      }

      const slugify = (text: string) => {
        if (!text) return '';
        return text.toString().toLowerCase()
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/\s+/g, '-').replace(/[^\w\-]+/g, '').replace(/\-\-+/g, '-').trim();
      };

      const utmMedium = slugify(page?.fb_account?.name || 'account');
      const utmCampaign = slugify(page?.name || 'page');
      const trackingLink = reel.wp_post_url ? `${reel.wp_post_url}${reel.wp_post_url.includes('?') ? '&' : '?'}utm_source=reel&utm_medium=${utmMedium}&utm_campaign=${utmCampaign}` : '';

      const shouldAttachLinkNow = (page as any).link_mode !== 'view_threshold' && (page as any).link_mode !== 'disabled';

      if (shouldAttachLinkNow && page.add_link_to_caption && reel.wp_post_url) {
        const prefixes = [
          '👉 Discover more here:',
          '🔥 Read the full story:',
          '📌 Check out the details:',
          '👇 Full article link:',
          '🔗 Learn more at:'
        ];
        const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
        description = `${prefix} ${trackingLink}\n\n${description}`;
      }

      const response = await this.facebookService.ztteam_publishReel(
        page.fb_page_id,
        videoPath,
        description
      );

      let linkInjected = false;
      /** ZTTeam: Ngay khi dang video Reel thanh cong, gan link vao comment luon neu link_mode khong phai view_threshold */
      if (shouldAttachLinkNow && response.id && (reel.wp_post_url || trackingLink)) {
        try {
          const commentText = ztteam_getNewsComment(trackingLink || reel.wp_post_url);
          if (commentText) {
            await this.facebookService.ztteam_publishComment(
              page.fb_page_id,
              response.id,
              commentText
            );
            linkInjected = true;
          }
        } catch (e: any) {
          this.logger.error(`Failed to post comment for reel ${reel.id}: ${e.message}`);
        }
      }

      await this.prisma.ztteam_reels.update({
        where: { id: reel.id },
        data: {
          status: 'POSTED',
          is_posted: true,
          posted_at: new Date(),
          fb_post_id: response.id,
          post_retry_count: 0,
          link_injected: linkInjected,
          link_injected_at: linkInjected ? new Date() : null,
          link_injected_type: linkInjected ? 'comment' : null,
        }
      });

      this.eventEmitter.emit('reel.updated', { id: reel.id, status: 'POSTED', fb_post_id: response.id });
      this.logger.log(`Reel ${reel.id} successfully auto-published to page ${page.name}`);
    } catch (error: any) {
      const extractedError = ztteam_extractErrorMessage(error);
      const isIdentityCheckpoint =
        extractedError.includes('4854002') ||
        extractedError.includes('xác nhận danh tính') ||
        extractedError.includes('confirm your identity');

      const isAppDeletedOrTokenExpired =
        extractedError.includes('Code 190') ||
        extractedError.includes('Application has been deleted') ||
        extractedError.includes('Session has expired') ||
        extractedError.includes('Error validating access token');

      const isPermissionDenied =
        extractedError.includes('(#200)') ||
        extractedError.includes('Subject does not have permission');

      const isRateLimited =
        extractedError.includes('1390008') ||
        extractedError.includes('We limit how often you can post') ||
        extractedError.includes('Code 368');

      let currentRetries = (reel.post_retry_count || 0) + 1;
      this.logger.error(`Failed to auto-publish reel ${reel.id} (Attempt ${currentRetries}/3): ${extractedError}`);

      let ownerEmail = 'N/A';
      if (page?.fb_account?.owner_user_id) {
        const u = await this.prisma.ztteam_users.findUnique({ where: { id: page.fb_account.owner_user_id }, select: { email: true } });
        if (u) ownerEmail = u.email;
      }

      if (isIdentityCheckpoint) {
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { auto_publish_enabled: false, token_status: 'checkpoint_required' }
        }).catch(() => {});
        await this.prisma.ztteam_reels.update({
          where: { id: reel.id },
          data: {
            status: 'FAILED',
            post_retry_count: 3,
            error_log: `[CIRCUIT BREAKER] Facebook yêu cầu xác minh danh tính (Code 368 / Subcode 4854002): ${extractedError}`,
          }
        });
        this.logger.warn(`[CIRCUIT BREAKER] Page ${page.name} kích hoạt bảo vệ do Facebook yêu cầu xác nhận danh tính. Tạm ngưng auto-publish.`);
        const checkpointAlert =
          `🚨 <b>[CẢNH BÁO: FANPAGE CẦN XÁC MINH DANH TÍNH]</b>\n\n` +
          `🚩 <b>Fanpage:</b> <b>${page.name}</b> (ID: <code>${page.fb_page_id || page.id}</code>)\n` +
          `👤 <b>Nick/BM:</b> ${page.fb_account?.name || page.fb_account?.business_name || 'Admin'}\n` +
          `📄 <b>Bài viết:</b> ${reel.wp_post_title || 'Video Reel'}\n` +
          `❌ <b>Lỗi Facebook:</b> Yêu cầu Quản trị viên mở điện thoại xác minh danh tính (Code 368 / Subcode 4854002)\n` +
          `🛡️ <b>Hành động hệ thống:</b> ĐÃ TỰ ĐỘNG TẠM DỪNG ĐĂNG BÀI trên Page này để bảo vệ BM và các Page khác.\n\n` +
          `👉 <b>HƯỚNG DẪN MỞ KHÓA NGAY:</b>\n` +
          `1. Mở ứng dụng Facebook trên điện thoại của Admin\n` +
          `2. Chuyển sang Trang <b>${page.name}</b>\n` +
          `3. Đăng thử 1 bài viết bất kỳ và làm theo thông báo xác nhận danh tính của Facebook trên điện thoại\n` +
          `4. Sau khi đăng được, vào Cài đặt Page trên web và bật lại nút tự động đăng.`;
        this.telegramService.ztteam_sendMessage(checkpointAlert).catch(() => {});
        return;
      }

      if (isAppDeletedOrTokenExpired) {
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { auto_publish_enabled: false, token_status: 'expired' }
        }).catch(() => {});
        await this.prisma.ztteam_reels.update({
          where: { id: reel.id },
          data: {
            status: 'FAILED',
            post_retry_count: 3,
            error_log: `[TOKEN EXPIRED / APP DELETED] ${extractedError}`,
          }
        });
        this.logger.warn(`[CIRCUIT BREAKER] Page ${page.name} token hết hạn hoặc Facebook App bị xóa. Tạm ngưng auto-publish.`);
        const expiredAlert =
          `🚨 <b>[CẢNH BÁO: FANPAGE HẾT HẠN TOKEN / APP BỊ XÓA]</b>\n\n` +
          `🚩 <b>Fanpage:</b> <b>${page.name}</b> (ID: <code>${page.fb_page_id || page.id}</code>)\n` +
          `👤 <b>Nick/BM:</b> ${page.fb_account?.name || page.fb_account?.business_name || 'Admin'}\n` +
          `❌ <b>Lỗi Facebook:</b> Token hết hạn hoặc App kết nối đã bị xóa (Code 190)\n` +
          `🛡️ <b>Hành động hệ thống:</b> Đã tự động tạm dừng đăng bài trên Page này. Vui lòng kết nối lại token mới.`;
        this.telegramService.ztteam_sendMessage(expiredAlert).catch(() => {});
        return;
      }

      if (isPermissionDenied) {
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { auto_publish_enabled: false, token_status: 'invalid' }
        }).catch(() => {});
        await this.prisma.ztteam_reels.update({
          where: { id: reel.id },
          data: {
            status: 'FAILED',
            post_retry_count: 3,
            error_log: `[PERMISSION DENIED] ${extractedError}`,
          }
        });
        this.logger.warn(`[CIRCUIT BREAKER] Page ${page.name} thiếu quyền đăng bài Facebook (#200). Tạm ngưng auto-publish.`);
        const permissionAlert =
          `🚨 <b>[CẢNH BÁO: FANPAGE THIẾU QUYỀN ĐĂNG BÀI]</b>\n\n` +
          `🚩 <b>Fanpage:</b> <b>${page.name}</b> (ID: <code>${page.fb_page_id || page.id}</code>)\n` +
          `👤 <b>Nick/BM:</b> ${page.fb_account?.name || page.fb_account?.business_name || 'Admin'}\n` +
          `❌ <b>Lỗi Facebook:</b> Token tài khoản không có quyền đăng Reel/Video lên Page này (Code 200)\n` +
          `🛡️ <b>Hành động hệ thống:</b> Đã tự động tạm dừng đăng bài. Vui lòng kiểm tra quyền quản trị của BM trên Fanpage.`;
        this.telegramService.ztteam_sendMessage(permissionAlert).catch(() => {});
        return;
      }

      if (isRateLimited) {
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { token_status: 'rate_limited', last_checked: new Date() }
        }).catch(() => {});
        await this.prisma.ztteam_reels.update({
          where: { id: reel.id },
          data: {
            post_retry_count: 1,
            error_log: `[FACEBOOK RATE LIMIT - SUBCODE 1390008] Tạm dừng 60 phút để bảo vệ Fanpage: ${extractedError}`,
          }
        });
        this.logger.warn(`[CIRCUIT BREAKER] Page ${page.name} bị Facebook Rate Limit (1390008). Cooldown 60 phút.`);
        const rateLimitAlert =
          `⚠️ <b>[CẢNH BÁO: FANPAGE BỊ FACEBOOK GIỚI HẠN TẦN SUẤT ĐĂNG BÀI]</b>\n\n` +
          `🚩 <b>Fanpage:</b> <b>${page.name}</b> (ID: <code>${page.fb_page_id || page.id}</code>)\n` +
          `👤 <b>Nick/BM:</b> ${page.fb_account?.name || page.fb_account?.business_name || 'Admin'}\n` +
          `❌ <b>Lỗi Facebook:</b> Giới hạn tần suất đăng bài chống spam (Code 368 / Subcode 1390008)\n` +
          `🛡️ <b>Hành động hệ thống:</b> ĐÃ TỰ ĐỘNG COOLDOWN 60 PHÚT trên Page này để tránh bị khóa tính năng, sau 60 phút hệ thống sẽ tự động thử lại an toàn.`;
        this.telegramService.ztteam_sendMessage(rateLimitAlert).catch(() => {});
        return;
      }

      if (currentRetries < 3) {
        await this.prisma.ztteam_reels.update({
          where: { id: reel.id },
          data: {
            post_retry_count: currentRetries,
            error_log: `Lần thử ${currentRetries}/3 thất bại: ${extractedError}`,
          }
        });
        this.logger.log(`Reel ${reel.id} kept in COMPLETED status for next time slot retry (Attempt ${currentRetries}/3)`);
      } else {
        await this.prisma.ztteam_reels.update({
          where: { id: reel.id },
          data: {
            status: 'FAILED',
            post_retry_count: currentRetries,
            error_log: `Lỗi đăng bài sau 3 lần thử: ${extractedError}`,
          }
        });

        const alertMsg = this.telegramService.ztteam_formatAlert({
          systemName: 'Xuất Bản Fanpage (Đăng Video Reel)',
          fanpageName: page.name || 'Không rõ',
          postTitle: reel.wp_post_title || 'Video Reel',
          step: 'Đăng tải video Reel lên Facebook qua Graph API',
          rawError: extractedError,
          nextAction: 'Đã thử lại 3 lần thất bại. Vui lòng kiểm tra lại token Fanpage hoặc quyền đăng bài.',
          memberEmail: ownerEmail,
        });
        this.telegramService.ztteam_sendMessage(alertMsg).catch(() => {});
      }
    }
  }

  /**
   * Đăng bài ảnh lên Facebook Page
   */
  private async ztteam_publishImage(image: any, page: any, forceImageOnly = false) {
    this.logger.log(`Auto-publishing image ${image.id} to page ${page.name} (forceImageOnly: ${forceImageOnly})...`);

    try {
      let absoluteImagePath = ztteam_getImagesPath(image.id, 'output.png');

      /** Fallback to image.image_url if output.png is not in standard dir */
      if (!fs.existsSync(absoluteImagePath) && image.image_url) {
        let fallback: string;
        if (image.image_url.startsWith('/storage') || image.image_url.startsWith('storage')) {
          fallback = path.join(ztteam_getStorageRoot(), image.image_url.replace(/^\/?storage[/\\]?/, ''));
        } else if (fs.existsSync(image.image_url)) {
          fallback = image.image_url;
        } else {
          fallback = path.join(ztteam_getStorageRoot(), image.image_url.replace(/^[/\\]+/, ''));
        }
        if (fs.existsSync(fallback)) {
          absoluteImagePath = fallback;
        }
      }

      if (!fs.existsSync(absoluteImagePath)) {
        this.logger.warn(`File ảnh không tồn tại trên server: ${absoluteImagePath}`);
        await this.prisma.ztteam_images.update({
          where: { id: image.id },
          data: {
            status: 'FAILED',
            error_log: 'File ảnh không tồn tại trên máy chủ (được tạo từ môi trường khác hoặc đã bị xóa)',
          }
        });
        return;
      }

      let caption = image.ai_caption || image.wp_post_title || '';

      const slugify = (text: string) => {
        if (!text) return '';
        return text.toString().toLowerCase()
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/\s+/g, '-').replace(/[^\w\-]+/g, '').replace(/\-\-+/g, '-').trim();
      };

      const utmMedium = slugify(page?.fb_account?.name || 'account');
      const utmCampaign = slugify(page?.name || 'page');
      const trackingLink = image.wp_post_url ? `${image.wp_post_url}${image.wp_post_url.includes('?') ? '&' : '?'}utm_source=image&utm_medium=${utmMedium}&utm_campaign=${utmCampaign}` : '';

      const shouldAttachLinkNow = (page as any).link_mode !== 'view_threshold' && (page as any).link_mode !== 'disabled';

      if (shouldAttachLinkNow && page.add_link_to_caption && image.wp_post_url) {
        const prefixes = [
          '👉 Discover more here:',
          '🔥 Read the full story:',
          '📌 Check out the details:',
          '👇 Full article link:',
          '🔗 Learn more at:'
        ];
        const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
        caption = `${prefix} ${trackingLink}\n\n${caption}`;
      }

      let fbPostId: string;
      /** ZTTeam: Nếu bài viết đã tạo Video Reel và không bắt buộc chỉ đăng ảnh, ưu tiên xuất bản Reel/Video lên Facebook */
      if (image.video_url && !forceImageOnly) {
        let absoluteVideoPath = '';
        if (image.video_url.startsWith('/storage/')) {
          absoluteVideoPath = path.join(ztteam_getStorageRoot(), image.video_url.replace(/^\/storage\//, ''));
        } else {
          absoluteVideoPath = path.join(ztteam_getStorageRoot(), image.video_url.replace(/^[/\\]+/, ''));
        }

        if (fs.existsSync(absoluteVideoPath)) {
          const response = await this.facebookService.ztteam_publishReel(
            page.fb_page_id,
            absoluteVideoPath,
            caption
          );
          fbPostId = response.id;
        } else {
          /** Nếu Fanpage cấu hình đăng Reel, tuyệt đối không đăng ảnh thay thế khi file video bị thiếu */
          if (page.post_format === 'reel') {
            this.logger.warn(`File video ${image.video_url} không tồn tại trên server cho page Reel ${page.name}. Tự động đưa về PENDING để render lại.`);
            await this.prisma.ztteam_images.update({
              where: { id: image.id },
              data: { video_status: 'PENDING', video_url: null, error_log: 'Tự động đưa về hàng chờ: File video MP4 không tồn tại' },
            }).catch(() => {});
            return;
          }
          fbPostId = await this.facebookService.ztteam_publishPhoto(
            page.fb_page_id,
            absoluteImagePath,
            caption
          );
        }
      } else {
        fbPostId = await this.facebookService.ztteam_publishPhoto(
          page.fb_page_id,
          absoluteImagePath,
          caption
        );
      }

      /** ZTTeam: Ngay khi dang thanh cong, gan link vao comment luon neu link_mode khong phai view_threshold */
      let hookCommentId: string | null = null;
      let linkInjected = false;
      if (shouldAttachLinkNow && fbPostId && (image.wp_post_url || image.ai_first_comment)) {
        try {
          const newsComment = ztteam_getNewsComment(image.wp_post_url, image.ai_first_comment);
          if (newsComment) {
            const commentRes = await this.facebookService.ztteam_publishComment(
              page.fb_page_id,
              fbPostId,
              newsComment
            );
            hookCommentId = typeof commentRes === 'object' && commentRes?.id
              ? String(commentRes.id)
              : (typeof commentRes === 'string' ? commentRes : null);
            linkInjected = true;
            this.logger.log(`[Instant News Comment] Successfully posted comment for post ${fbPostId} (Comment ID: ${hookCommentId})`);
          }
        } catch (cmtErr: any) {
          this.logger.error(`[Instant News Comment] Failed to post comment for post ${fbPostId}: ${cmtErr.message}`);
        }
      }

      await this.prisma.ztteam_images.update({
        where: { id: image.id },
        data: {
          is_posted: true,
          posted_at: new Date(),
          fb_post_id: fbPostId,
          status: 'POSTED',
          comment_step: hookCommentId ? 2 : 0,
          hook_comment_id: hookCommentId,
          hook_comment_at: hookCommentId ? new Date() : null,
          link_injected: linkInjected,
          link_injected_at: linkInjected ? new Date() : null,
          link_injected_type: linkInjected ? 'comment' : null,
          post_retry_count: 0,
        }
      });

      this.logger.log(`Successfully published image ${image.id} to page ${page.name}, Post ID: ${fbPostId}${hookCommentId ? ' (Instant Comment posted)' : ''}`);
      this.eventEmitter.emit('image.posted', { imageId: image.id, pageId: page.id });
    } catch (error: any) {
      const extractedError = ztteam_extractErrorMessage(error);
      const isIdentityCheckpoint =
        extractedError.includes('4854002') ||
        extractedError.includes('xác nhận danh tính') ||
        extractedError.includes('confirm your identity');

      const isAppDeletedOrTokenExpired =
        extractedError.includes('Code 190') ||
        extractedError.includes('Application has been deleted') ||
        extractedError.includes('Session has expired') ||
        extractedError.includes('Error validating access token');

      const isPermissionDenied =
        extractedError.includes('(#200)') ||
        extractedError.includes('Subject does not have permission');

      const isRateLimited =
        extractedError.includes('1390008') ||
        extractedError.includes('We limit how often you can post') ||
        extractedError.includes('Code 368');

      let currentRetries = (image.post_retry_count || 0) + 1;
      this.logger.error(`Failed to auto-publish image ${image.id} (Attempt ${currentRetries}/3): ${extractedError}`);

      /**
       * Facebook chặn link trong bài vì vi phạm Tiêu chuẩn cộng đồng (Code 368 / Subcode 1404102).
       * Đây là lỗi của riêng bài này, không phải rate limit: bỏ bài, không cooldown page.
       * Trước đây nhánh rate limit đặt lại số lần thử về 1 nên bài này bị thử lại mãi và chặn cả page.
       */
      if (extractedError.includes('1404102') || extractedError.includes('goes against our Community Standards')) {
        await this.prisma.ztteam_images.update({
          where: { id: image.id },
          data: {
            status: 'FAILED',
            post_retry_count: 3,
            error_log: `[LINK BỊ FACEBOOK CHẶN] Bài bị bỏ qua để page tiếp tục đăng bài khác: ${extractedError}`,
          }
        });
        this.logger.warn(`[CONTENT BLOCKED] Page ${page.name}: Facebook chặn link trong bài ${image.id}, bỏ bài này và tiếp tục với bài khác.`);
        return;
      }

      let ownerEmail = 'N/A';
      if (page?.fb_account?.owner_user_id) {
        const u = await this.prisma.ztteam_users.findUnique({ where: { id: page.fb_account.owner_user_id }, select: { email: true } });
        if (u) ownerEmail = u.email;
      }

      if (isIdentityCheckpoint) {
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { auto_publish_enabled: false, token_status: 'checkpoint_required' }
        }).catch(() => {});
        await this.prisma.ztteam_images.update({
          where: { id: image.id },
          data: {
            status: 'FAILED',
            post_retry_count: 3,
            error_log: `[CIRCUIT BREAKER] Facebook yêu cầu Quản trị viên mở điện thoại xác minh danh tính (Subcode 4854002): ${extractedError}`,
          }
        });
        this.logger.warn(`[CIRCUIT BREAKER] Page ${page.name} kích hoạt bảo vệ do Facebook yêu cầu xác nhận danh tính. Tạm ngưng auto-publish.`);
        const checkpointAlert =
          `🚨 <b>[CẢNH BÁO: FANPAGE CẦN XÁC MINH DANH TÍNH]</b>\n\n` +
          `🚩 <b>Fanpage:</b> <b>${page.name}</b> (ID: <code>${page.fb_page_id || page.id}</code>)\n` +
          `👤 <b>Nick/BM:</b> ${page.fb_account?.name || page.fb_account?.business_name || 'Admin'}\n` +
          `📄 <b>Bài viết:</b> ${image.wp_post_title || 'Bài viết ảnh'}\n` +
          `❌ <b>Lỗi Facebook:</b> Yêu cầu Quản trị viên mở điện thoại xác minh danh tính (Code 368 / Subcode 4854002)\n` +
          `🛡️ <b>Hành động hệ thống:</b> ĐÃ TỰ ĐỘNG TẠM DỪNG ĐĂNG BÀI trên Page này để bảo vệ BM và các Page khác.\n\n` +
          `👉 <b>HƯỚNG DẪN MỞ KHÓA NGAY:</b>\n` +
          `1. Mở ứng dụng Facebook trên điện thoại của Admin\n` +
          `2. Chuyển sang Trang <b>${page.name}</b>\n` +
          `3. Đăng thử 1 bài viết bất kỳ và làm theo thông báo xác nhận danh tính của Facebook trên điện thoại\n` +
          `4. Sau khi đăng được, vào Cài đặt Page trên web và bật lại nút tự động đăng.`;
        this.telegramService.ztteam_sendMessage(checkpointAlert).catch(() => {});
        return;
      }

      if (isAppDeletedOrTokenExpired) {
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { auto_publish_enabled: false, token_status: 'expired' }
        }).catch(() => {});
        await this.prisma.ztteam_images.update({
          where: { id: image.id },
          data: {
            status: 'FAILED',
            post_retry_count: 3,
            error_log: `[TOKEN EXPIRED / APP DELETED] ${extractedError}`,
          }
        });
        this.logger.warn(`[CIRCUIT BREAKER] Page ${page.name} token hết hạn hoặc Facebook App bị xóa. Tạm ngưng auto-publish.`);
        const expiredAlert =
          `🚨 <b>[CẢNH BÁO: FANPAGE HẾT HẠN TOKEN / APP BỊ XÓA]</b>\n\n` +
          `🚩 <b>Fanpage:</b> <b>${page.name}</b> (ID: <code>${page.fb_page_id || page.id}</code>)\n` +
          `👤 <b>Nick/BM:</b> ${page.fb_account?.name || page.fb_account?.business_name || 'Admin'}\n` +
          `❌ <b>Lỗi Facebook:</b> Token hết hạn hoặc App kết nối đã bị xóa (Code 190)\n` +
          `🛡️ <b>Hành động hệ thống:</b> Đã tự động tạm dừng đăng bài trên Page này. Vui lòng kết nối lại token mới.`;
        this.telegramService.ztteam_sendMessage(expiredAlert).catch(() => {});
        return;
      }

      if (isPermissionDenied) {
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { auto_publish_enabled: false, token_status: 'invalid' }
        }).catch(() => {});
        await this.prisma.ztteam_images.update({
          where: { id: image.id },
          data: {
            status: 'FAILED',
            post_retry_count: 3,
            error_log: `[PERMISSION DENIED] ${extractedError}`,
          }
        });
        this.logger.warn(`[CIRCUIT BREAKER] Page ${page.name} thiếu quyền đăng bài Facebook (#200). Tạm ngưng auto-publish.`);
        const permissionAlert =
          `🚨 <b>[CẢNH BÁO: FANPAGE THIẾU QUYỀN ĐĂNG BÀI]</b>\n\n` +
          `🚩 <b>Fanpage:</b> <b>${page.name}</b> (ID: <code>${page.fb_page_id || page.id}</code>)\n` +
          `👤 <b>Nick/BM:</b> ${page.fb_account?.name || page.fb_account?.business_name || 'Admin'}\n` +
          `❌ <b>Lỗi Facebook:</b> Token tài khoản không có quyền đăng bài lên Page này (Code 200)\n` +
          `🛡️ <b>Hành động hệ thống:</b> Đã tự động tạm dừng đăng bài. Vui lòng kiểm tra quyền quản trị của BM trên Fanpage.`;
        this.telegramService.ztteam_sendMessage(permissionAlert).catch(() => {});
        return;
      }

      if (isRateLimited) {
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { token_status: 'rate_limited', last_checked: new Date() }
        }).catch(() => {});
        await this.prisma.ztteam_images.update({
          where: { id: image.id },
          data: {
            post_retry_count: 1,
            error_log: `[FACEBOOK RATE LIMIT - SUBCODE 1390008] Tạm dừng 60 phút để bảo vệ Fanpage: ${extractedError}`,
          }
        });
        this.logger.warn(`[CIRCUIT BREAKER] Page ${page.name} bị Facebook Rate Limit (1390008). Cooldown 60 phút.`);
        const rateLimitAlert =
          `⚠️ <b>[CẢNH BÁO: FANPAGE BỊ FACEBOOK GIỚI HẠN TẦN SUẤT ĐĂNG BÀI]</b>\n\n` +
          `🚩 <b>Fanpage:</b> <b>${page.name}</b> (ID: <code>${page.fb_page_id || page.id}</code>)\n` +
          `👤 <b>Nick/BM:</b> ${page.fb_account?.name || page.fb_account?.business_name || 'Admin'}\n` +
          `❌ <b>Lỗi Facebook:</b> Giới hạn tần suất đăng bài chống spam (Code 368 / Subcode 1390008)\n` +
          `🛡️ <b>Hành động hệ thống:</b> ĐÃ TỰ ĐỘNG COOLDOWN 60 PHÚT trên Page này để tránh bị khóa tính năng, sau 60 phút hệ thống sẽ tự động thử lại an toàn.`;
        this.telegramService.ztteam_sendMessage(rateLimitAlert).catch(() => {});
        return;
      }

      if (currentRetries < 3) {
        await this.prisma.ztteam_images.update({
          where: { id: image.id },
          data: {
            post_retry_count: currentRetries,
            error_log: `Lần thử ${currentRetries}/3 thất bại: ${extractedError}`
          }
        });
        this.logger.log(`Image ${image.id} kept in COMPLETED status for next time slot retry (Attempt ${currentRetries}/3)`);
      } else {
        await this.prisma.ztteam_images.update({
          where: { id: image.id },
          data: {
            status: 'FAILED',
            post_retry_count: currentRetries,
            error_log: `Lỗi đăng ảnh sau 3 lần thử: ${extractedError}`
          }
        });

        const alertMsg = this.telegramService.ztteam_formatAlert({
          systemName: 'Xuất Bản Fanpage (Đăng Ảnh 2K)',
          fanpageName: page.name || 'Không rõ',
          postTitle: image.wp_post_title || 'Bài viết ảnh',
          step: 'Đăng tải ảnh 2K và nội dung Caption lên Fanpage Facebook',
          rawError: extractedError,
          nextAction: 'Đã thử lại 3 lần thất bại. Vui lòng kiểm tra lại token Fanpage hoặc kết nối mạng.',
          memberEmail: ownerEmail,
        });
        this.telegramService.ztteam_sendMessage(alertMsg).catch(() => {});
      }
    }
  }

  /**
   * Helper slugify chuỗi văn bản cho tracking link
   */
  private ztteam_slugify(text: string): string {
    if (!text) return '';
    return text.toString().toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, '-').replace(/[^\w\-]+/g, '').replace(/\-\-+/g, '-').trim();
  }

  /**
   * Xử lý quy trình comment tự động 2 bước sau khi đăng bài:
   * Bước 1: Sau 60 phút từ posted_at -> Đăng bình luận mồi:
   * "...I know you're all very curious about what happens next, so if you want to read on, leave "YES" in the comments below! 👇"
   * Bước 2: Tương tác thông minh (Smart Engagement):
   * - Trong vòng 2 tiếng (120 phút): Quét mỗi 2 phút, nếu có bất kỳ độc giả thật nào comment -> Reply ngay Part 2 + link cho họ (gửi chuông thông báo).
   * - Nếu sau 2 tiếng vẫn 0 có ai comment: Kích hoạt Fallback tự động reply vào comment mồi của Page để đảm bảo luôn có link bài viết.
   */
  async ztteam_handleDelayedComments() {
    /** ZTTeam: Quy trinh delayed comment 2 buoc da duoc tat hoan toan. Thay the bang Instant Comment ngay khi xuat ban. */
    return;
  }

  async ztteam_handleDelayedComments_deprecated() {
    try {
      const now = new Date();

      /** Bước 1: Quét các bài viết đăng sau 60 phút nhưng chưa đăng comment mồi (comment_step = 0) */
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
      const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const step0Images = await this.prisma.ztteam_images.findMany({
        where: {
          is_posted: true,
          fb_post_id: { not: null },
          comment_step: 0,
          posted_at: { gte: oneDayAgo, lte: oneHourAgo }
        },
        include: {
          page: {
            include: { fb_account: true }
          }
        },
        take: 10
      });

      for (const img of step0Images) {
        if (!img.page?.fb_page_id || !img.fb_post_id) continue;

        /** Kiểm tra giãn cách thời gian an toàn nếu đã từng thử thất bại trước đó */
        if (img.post_retry_count > 0) {
          const elapsedMs = now.getTime() - new Date(img.updated_at).getTime();
          /** Lần 1 thất bại -> Chờ ít nhất 5 phút mới thử lần 2. Lần 2 thất bại -> Chờ ít nhất 10 phút mới thử lần 3. */
          const requiredWaitMs = img.post_retry_count === 1 ? 5 * 60 * 1000 : 10 * 60 * 1000;
          if (elapsedMs < requiredWaitMs) {
            const remainingMins = Math.ceil((requiredWaitMs - elapsedMs) / 60000);
            this.logger.log(`[Auto-Comment Step 1] Delay backoff active for image ${img.id} (Attempt ${img.post_retry_count}/3). Waiting ${remainingMins}m before next attempt...`);
            continue;
          }
        }

        try {
          const hookText = ztteam_getRandomHookComment(img.id);
          const res = await this.facebookService.ztteam_publishComment(
            img.page.fb_page_id,
            img.fb_post_id,
            hookText
          );

          const hookCommentId = typeof res === 'object' && res?.id ? String(res.id) : (typeof res === 'string' ? res : null);

          await this.prisma.ztteam_images.update({
            where: { id: img.id },
            data: {
              comment_step: 1,
              hook_comment_id: hookCommentId,
              hook_comment_at: new Date(),
              post_retry_count: 0, /** Reset lại về 0 khi thành công */
            }
          });

          this.logger.log(`[Auto-Comment Step 1] Posted YES hook comment for image ${img.id} (Post ${img.fb_post_id}, Comment ID: ${hookCommentId})`);
        } catch (err: any) {
          const extractedError = ztteam_extractErrorMessage(err);
          const currentRetries = (img.post_retry_count || 0) + 1;
          this.logger.error(`[Auto-Comment Step 1] Failed for image ${img.id} (Attempt ${currentRetries}/3): ${extractedError}`);

          if (currentRetries < 3) {
            /** Tự động giãn cách thời gian để thử lại ở chu kỳ tiếp theo, CHƯA báo Telegram */
            await this.prisma.ztteam_images.update({
              where: { id: img.id },
              data: {
                post_retry_count: currentRetries,
                error_log: `Lần thử ${currentRetries}/3 thất bại: ${extractedError}`,
              }
            }).catch(() => { });
            this.logger.log(`[Auto-Comment Step 1] Image ${img.id} scheduled for safe backoff retry ${currentRetries + 1}/3 after ${currentRetries === 1 ? '5' : '10'} minutes.`);
          } else {
            /** Sau 3 lần thử thất bại: Đánh dấu comment_step = 2 để kết thúc và báo Telegram */
            await this.prisma.ztteam_images.update({
              where: { id: img.id },
              data: {
                comment_step: 2,
                post_retry_count: currentRetries,
                error_log: `Lỗi comment mồi sau 3 lần thử (giãn cách an toàn 5-10 phút): ${extractedError}`,
              }
            }).catch(() => { });

            /** ZTTeam: Bắn thông báo cảnh báo lỗi bình luận Step 1 về Telegram */
            let ownerEmail = 'N/A';
            if (img.page?.fb_account?.owner_user_id) {
              const u = await this.prisma.ztteam_users.findUnique({ where: { id: img.page.fb_account.owner_user_id }, select: { email: true } });
              if (u) ownerEmail = u.email;
            }

            const alertMsg = this.telegramService.ztteam_formatAlert({
              systemName: 'Tự Động Bình Luận (Auto-Comment)',
              fanpageName: img.page?.name || 'Không rõ',
              postTitle: img.wp_post_title || 'Bài viết ảnh 2K',
              step: 'Bước 1: Đăng bình luận mồi (YES Hook Comment) dưới bài viết',
              rawError: extractedError,
              nextAction: 'Đã thử lại 3 lần (giãn cách an toàn 5-10 phút) đều thất bại. Hệ thống kết thúc quy trình để bảo vệ Fanpage.',
              memberEmail: ownerEmail,
            });
            this.telegramService.ztteam_sendMessage(alertMsg).catch(() => {});
          }
        }
      }

      /** Bước 2: Quét các bài viết đang ở comment_step = 1 (Đã đăng comment mồi, chờ độc giả tương tác hoặc fallback sau 5 tiếng) */
      const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
      const step1Images = await this.prisma.ztteam_images.findMany({
        where: {
          is_posted: true,
          comment_step: 1,
          hook_comment_id: { not: null },
          hook_comment_at: { gte: threeDaysAgo }
        },
        include: {
          page: {
            include: { fb_account: true }
          }
        },
        take: 10
      });

      for (const img of step1Images) {
        if (!img.page?.fb_page_id || !img.hook_comment_id || !img.hook_comment_at) continue;

        /** Kiểm tra giãn cách thời gian an toàn nếu từng thử thất bại ở Step 2 */
        if (img.post_retry_count > 0) {
          const elapsedMs = now.getTime() - new Date(img.updated_at).getTime();
          const requiredWaitMs = img.post_retry_count === 1 ? 5 * 60 * 1000 : 10 * 60 * 1000;
          if (elapsedMs < requiredWaitMs) {
            continue;
          }
        }

        try {
          const hookAgeMs = now.getTime() - new Date(img.hook_comment_at).getTime();
          const hookAgeMinutes = Math.floor(hookAgeMs / (60 * 1000));
          const isExpired5Hours = hookAgeMinutes >= 300; /** Đủ 5 tiếng (300 phút) */

          /** Chuẩn bị nội dung reply Part 2 + link bài viết */
          let replyContent = img.ai_first_comment;
          if (!replyContent || replyContent === 'NO_LINK') {
            const utmMedium = this.ztteam_slugify(img.page?.fb_account?.name || 'account');
            const utmCampaign = this.ztteam_slugify(img.page?.name || 'page');
            const trackingLink = img.wp_post_url
              ? `${img.wp_post_url}${img.wp_post_url.includes('?') ? '&' : '?'}utm_source=image&utm_medium=${utmMedium}&utm_campaign=${utmCampaign}`
              : '';
            replyContent = `👉 FULL STORY HERE 👇👇👇\n${trackingLink}`;
          }

          if (isExpired5Hours) {
            /** KỊCH BẢN 1: Đã hết 5 tiếng mà không có ai comment -> Kích hoạt Fallback tự động reply vào chính comment mồi */
            await this.facebookService.ztteam_publishComment(
              img.page.fb_page_id,
              img.hook_comment_id,
              replyContent
            );

            await this.prisma.ztteam_images.update({
              where: { id: img.id },
              data: {
                comment_step: 2,
                post_retry_count: 0,
              }
            });

            this.logger.log(`[Auto-Comment Step 2 - Fallback 5h] Replied Part 2 & Link for image ${img.id} to hook comment ${img.hook_comment_id} after ${hookAgeMinutes}m`);
            continue;
          }

          /** KỊCH BẢN 2: Trong vòng 5 tiếng -> Quét mỗi 2 phút một lần để tìm tương tác từ độc giả thật */
          if (hookAgeMinutes % 2 !== 0) {
            /** Chưa đến chu kỳ 2 phút -> Bỏ qua tick này để tiết kiệm API */
            continue;
          }

          /** Gọi Graph API lấy bình luận bài viết (Field expansion kèm reply lồng nhau) */
          const comments = await this.facebookService.ztteam_getComments(
            img.page.fb_page_id,
            img.fb_post_id || img.hook_comment_id
          );

          /** Tìm bình luận từ độc giả thật (không phải do chính Fanpage tự comment) */
          let targetCommentId: string | null = null;
          let realCommenterName = '';

          for (const comment of comments) {
            /** Kiểm tra xem comment cấp 1 có phải của độc giả thật không */
            if (comment.from?.id && comment.from.id !== img.page.fb_page_id && comment.id !== img.hook_comment_id) {
              targetCommentId = comment.id;
              realCommenterName = comment.from?.name || '';
              break;
            }

            /** Kiểm tra các sub-comments (replies) lồng bên trong comment */
            if (comment.comments?.data && Array.isArray(comment.comments.data)) {
              for (const subComment of comment.comments.data) {
                if (subComment.from?.id && subComment.from.id !== img.page.fb_page_id) {
                  targetCommentId = subComment.id;
                  realCommenterName = subComment.from?.name || '';
                  break;
                }
              }
            }

            if (targetCommentId) break;
          }

          /** Nếu tìm thấy độc giả thật bình luận -> Reply ngay cho độc giả đó! */
          if (targetCommentId) {
            await this.facebookService.ztteam_publishComment(
              img.page.fb_page_id,
              targetCommentId,
              replyContent
            );

            await this.prisma.ztteam_images.update({
              where: { id: img.id },
              data: {
                comment_step: 2,
                post_retry_count: 0,
              }
            });

            this.logger.log(`[Auto-Comment Step 2 - Smart Engagement] Found real user (${realCommenterName}) on image ${img.id}! Replied Part 2 to comment ${targetCommentId}`);
          }
        } catch (err: any) {
          const extractedError = ztteam_extractErrorMessage(err);
          const currentRetries = (img.post_retry_count || 0) + 1;
          this.logger.error(`[Auto-Comment Step 2] Failed for image ${img.id} (Attempt ${currentRetries}/3): ${extractedError}`);

          if (currentRetries < 3) {
            await this.prisma.ztteam_images.update({
              where: { id: img.id },
              data: {
                post_retry_count: currentRetries,
                error_log: `Lần thử Step 2 ${currentRetries}/3 thất bại: ${extractedError}`,
              }
            }).catch(() => { });
            this.logger.log(`[Auto-Comment Step 2] Image ${img.id} scheduled for safe backoff retry ${currentRetries + 1}/3 after ${currentRetries === 1 ? '5' : '10'} minutes.`);
          } else {
            /** Sau 3 lần thử thất bại mới kết thúc và báo Telegram */
            await this.prisma.ztteam_images.update({
              where: { id: img.id },
              data: {
                comment_step: 2,
                post_retry_count: currentRetries,
                error_log: `Lỗi reply Part 2 sau 3 lần thử (giãn cách 5-10 phút): ${extractedError}`,
              }
            }).catch(() => { });

            let ownerEmail = 'N/A';
            if (img.page?.fb_account?.owner_user_id) {
              const u = await this.prisma.ztteam_users.findUnique({ where: { id: img.page.fb_account.owner_user_id }, select: { email: true } });
              if (u) ownerEmail = u.email;
            }

            const alertMsg = this.telegramService.ztteam_formatAlert({
              systemName: 'Tự Động Bình Luận (Auto-Comment)',
              fanpageName: img.page?.name || 'Không rõ',
              postTitle: img.wp_post_title || 'Bài viết ảnh 2K',
              step: 'Bước 2: Trả lời bình luận độc giả (kèm Link bài viết Part 2)',
              rawError: extractedError,
              nextAction: 'Đã thử lại 3 lần (giãn cách an toàn 5-10 phút) đều thất bại. Hệ thống đã kết thúc quy trình.',
              memberEmail: ownerEmail,
            });
            this.telegramService.ztteam_sendMessage(alertMsg).catch(() => {});
          }
        }
      }
    } catch (error: any) {
      this.logger.error(`Error in ztteam_handleDelayedComments: ${error.message}`);
    }
  }
}
