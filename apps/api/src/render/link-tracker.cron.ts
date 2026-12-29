import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFacebookService } from '../facebook/facebook.service';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import {
  ZTTEAM_DEFAULT_CAPTION_LINK_THRESHOLD,
  ztteam_nextCaptionLinkInjectedType,
  ztteam_shouldInjectViralCaptionLink,
} from './viral-caption-link';

/**
 * ZTTeam: Cron Worker theo dõi lượt xem Video Reel/Bài viết và tự động kích hoạt gắn link điều hướng.
 * - Giai đoạn 1 (mỗi 5 phút, bài trong 48h): Gắn link theo cấu hình Page (comment/caption/both) khi đạt link_view_threshold hoặc fallback giờ.
 * - Giai đoạn 2 (mỗi 15 phút hoặc khi có bài pending, video trong 14 ngày): Cứ video đạt mốc >= 10k view (caption_link_view_threshold) tự động gắn thêm link vào Caption.
 */
@Injectable()
export class ZTTeamLinkViewTrackerCron {
  private readonly logger = new Logger(ZTTeamLinkViewTrackerCron.name);
  private isRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly facebookService: ZTTeamFacebookService,
    private readonly httpService: HttpService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async ztteam_handleCron() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      return;
    }

    if (this.isRunning) {
      this.logger.warn('[LinkTracker] Tiến trình theo dõi lượt xem đang chạy, bỏ qua nhịp này');
      return;
    }

    this.isRunning = true;

    try {
      /** 1. Lọc tất cả Fanpage đang hoạt động để cập nhật lượt xem */
      const pages = await this.prisma.ztteam_pages.findMany({
        where: {
          is_active: true,
        },
        include: { fb_account: true },
      });

      if (pages.length === 0) {
        return;
      }

      /** Mỗi 15 phút quét toàn bộ Page để cập nhật view (cho bộ chọn bài thông minh & gắn link caption khi video vượt 10k view) */
      const refreshAllPages = new Date().getMinutes() % 15 < 5;
      const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      const fortyEightHoursAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);

      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        if (!page.page_token_encrypted || !page.fb_page_id) {
          continue;
        }

        /** 2. Tìm tất cả Reel và Ảnh đã xuất bản chưa gắn link trong vòng 48h */
        const [pendingReels, pendingImages] = await Promise.all([
          this.prisma.ztteam_reels.findMany({
            where: {
              page_id: page.id,
              is_posted: true,
              link_injected: false,
              fb_post_id: { not: null },
              posted_at: { gte: fortyEightHoursAgo },
              wp_post_url: { not: null },
            },
          }),
          this.prisma.ztteam_images.findMany({
            where: {
              page_id: page.id,
              is_posted: true,
              link_injected: false,
              fb_post_id: { not: null },
              posted_at: { gte: fortyEightHoursAgo },
              wp_post_url: { not: null },
            },
          }),
        ]);

        const totalPending = pendingReels.length + pendingImages.length;
        if (totalPending === 0 && !refreshAllPages) {
          continue;
        }

        const threshold = page.link_view_threshold || 1000;
        const fallbackHours = page.link_fallback_after_hours !== undefined ? page.link_fallback_after_hours : 12;
        const targetPlacement = (page.link_target_placement as any) || 'comment';
        const captionThreshold =
          (page as any).caption_link_view_threshold !== undefined && (page as any).caption_link_view_threshold !== null
            ? Number((page as any).caption_link_view_threshold)
            : ZTTEAM_DEFAULT_CAPTION_LINK_THRESHOLD;

        this.logger.log(
          `[LinkTracker] Đang kiểm tra lượt xem cho ${totalPending} bài chờ trên Page "${page.name}" (Ngưỡng link: ${threshold} views | Ngưỡng caption video: ${captionThreshold} views)...`
        );

        /** 3. Truy vấn danh sách video views hàng loạt từ Facebook Graph API (1 request batch) */
        const videoViewsMap: Record<string, number> = {};
        try {
          const vidRes = await firstValueFrom(
            this.httpService.get(
              `https://graph.facebook.com/v21.0/${page.fb_page_id}/videos`,
              {
                params: {
                  fields: 'id,views,video_insights.metric(blue_reels_play_count){values}',
                  limit: 50,
                  access_token: page.page_token_encrypted,
                },
              }
            )
          );

          const videos = vidRes.data?.data || [];
          for (const v of videos) {
            const vViews = Number(v.views) || 0;
            const bluePlays = v.video_insights?.data?.[0]?.values?.[0]?.value || 0;
            const maxViews = Math.max(vViews, Number(bluePlays) || 0);
            if (v.id) {
              videoViewsMap[v.id] = maxViews;
            }
          }
        } catch (vidErr: any) {
          this.logger.warn(`[LinkTracker] Lỗi lấy batch video views cho Page ${page.name}: ${vidErr.response?.data?.error?.message || vidErr.message}`);
        }

        const resolveViews = (postId: string): number => {
          let v = videoViewsMap[postId] || 0;
          if (v === 0 && postId.includes('_')) {
            const shortId = postId.split('_')[1];
            v = videoViewsMap[shortId] || 0;
          }
          return v;
        };

        /** 4. GIAI ĐOẠN 1: Xử lý các bài Reel chưa gắn link */
        for (const reel of pendingReels) {
          const postId = reel.fb_post_id!;
          const views = Math.max(resolveViews(postId), reel.current_views || 0);

          const hoursSincePosted = reel.posted_at
            ? (Date.now() - new Date(reel.posted_at).getTime()) / (1000 * 60 * 60)
            : 0;

          const isViewReached = views >= threshold;
          const isFallbackReached = fallbackHours > 0 && hoursSincePosted >= fallbackHours;

          if ((isViewReached || isFallbackReached) && page.link_mode === 'view_threshold') {
            this.logger.log(
              `[LinkTracker] 🎯 KÍCH HOẠT GẮN LINK cho Reel "${reel.wp_post_title}" (ID: ${postId}) trên Page "${page.name}": Views = ${views}/${threshold}, Giờ đăng = ${hoursSincePosted.toFixed(1)}h (Fallback: ${isFallbackReached})`
            );

            const result = await this.facebookService.ztteam_injectLinkToPost({
              page,
              postId,
              wpPostUrl: reel.wp_post_url!,
              placement: targetPlacement,
              currentCaption: reel.ai_caption || reel.wp_post_title,
              isVideo: true,
              utmSource: 'reel_viral',
            });

            await this.prisma.ztteam_reels.update({
              where: { id: reel.id },
              data: {
                link_injected: result.success,
                link_injected_at: result.success ? new Date() : null,
                link_injected_type: result.success ? targetPlacement : null,
                current_views: views,
                last_view_checked_at: new Date(),
              },
            });
          } else {
            /** Cập nhật lượt xem gần nhất */
            await this.prisma.ztteam_reels.update({
              where: { id: reel.id },
              data: {
                current_views: views,
                last_view_checked_at: new Date(),
              },
            });
          }
        }

        /** 5. GIAI ĐOẠN 1: Xử lý các bài Ảnh / Video trong ztteam_images chưa gắn link */
        for (const img of pendingImages) {
          const postId = img.fb_post_id!;
          const views = Math.max(resolveViews(postId), img.current_views || 0);

          const hoursSincePosted = img.posted_at
            ? (Date.now() - new Date(img.posted_at).getTime()) / (1000 * 60 * 60)
            : 0;

          const isViewReached = views >= threshold;
          const isFallbackReached = fallbackHours > 0 && hoursSincePosted >= fallbackHours;

          if ((isViewReached || isFallbackReached) && page.link_mode === 'view_threshold') {
            this.logger.log(
              `[LinkTracker] 🎯 KÍCH HOẠT GẮN LINK cho bài "${img.wp_post_title}" (ID: ${postId}) trên Page "${page.name}": Views = ${views}/${threshold}, Giờ đăng = ${hoursSincePosted.toFixed(1)}h (Fallback: ${isFallbackReached})`
            );

            const result = await this.facebookService.ztteam_injectLinkToPost({
              page,
              postId,
              wpPostUrl: img.wp_post_url!,
              placement: targetPlacement,
              currentCaption: img.ai_caption || img.wp_post_title,
              isVideo: !!img.video_url,
              utmSource: 'image_viral',
            });

            await this.prisma.ztteam_images.update({
              where: { id: img.id },
              data: {
                link_injected: result.success,
                link_injected_at: result.success ? new Date() : null,
                link_injected_type: result.success ? targetPlacement : null,
                current_views: views,
                last_view_checked_at: new Date(),
              },
            });
          } else {
            await this.prisma.ztteam_images.update({
              where: { id: img.id },
              data: {
                current_views: views,
                last_view_checked_at: new Date(),
              },
            });
          }
        }

        /**
         * 6. GIAI ĐOẠN 2 (VIRAL CAPTION >= 10K VIEW) + CẬP NHẬT LƯỢT XEM CHO TẤT CẢ VIDEO TRONG 14 NGÀY
         * Bài đã gắn link comment vẫn được theo dõi view; cứ video nào đạt >= captionThreshold (mặc định 10,000 view)
         * mà chưa gắn link vào caption thì tự động chỉnh sửa Caption gắn thêm link bài viết.
         */
        const [recentImages, recentReels] = await Promise.all([
          this.prisma.ztteam_images.findMany({
            where: {
              page_id: page.id,
              is_posted: true,
              fb_post_id: { not: null },
              posted_at: { gte: fourteenDaysAgo },
            },
            select: {
              id: true,
              fb_post_id: true,
              video_url: true,
              wp_post_url: true,
              wp_post_title: true,
              ai_caption: true,
              current_views: true,
              link_injected: true,
              link_injected_at: true,
              link_injected_type: true,
            },
          }),
          this.prisma.ztteam_reels.findMany({
            where: {
              page_id: page.id,
              is_posted: true,
              fb_post_id: { not: null },
              posted_at: { gte: fourteenDaysAgo },
            },
            select: {
              id: true,
              fb_post_id: true,
              wp_post_url: true,
              wp_post_title: true,
              ai_caption: true,
              current_views: true,
              link_injected: true,
              link_injected_at: true,
              link_injected_type: true,
            },
          }),
        ]);

        for (const post of recentImages) {
          const postId = post.fb_post_id!;
          const fetchedViews = resolveViews(postId);
          const effectiveViews = Math.max(fetchedViews, post.current_views || 0);

          const shouldInjectCaption = ztteam_shouldInjectViralCaptionLink({
            views: effectiveViews,
            threshold: captionThreshold,
            isVideo: !!post.video_url,
            wpPostUrl: post.wp_post_url,
            linkMode: page.link_mode,
            linkInjectedType: post.link_injected_type,
          });

          if (shouldInjectCaption) {
            this.logger.log(
              `[LinkTracker] 🔥 VIDEO >= ${captionThreshold.toLocaleString('en-US')} VIEWS -> GẮN LINK CAPTION cho "${post.wp_post_title}" (ID: ${postId}) trên Page "${page.name}": Views = ${effectiveViews}`
            );

            const result = await this.facebookService.ztteam_injectLinkToPost({
              page,
              postId,
              wpPostUrl: post.wp_post_url!,
              placement: 'caption',
              currentCaption: post.ai_caption || post.wp_post_title,
              isVideo: true,
              utmSource: 'video_10k_caption',
            });

            const nextType = ztteam_nextCaptionLinkInjectedType(
              post.link_injected_type,
              result.captionSuccess,
              !!result.permanentCaptionFailure,
            );

            await this.prisma.ztteam_images.update({
              where: { id: post.id },
              data: {
                link_injected: result.captionSuccess ? true : post.link_injected,
                link_injected_at: result.captionSuccess ? new Date() : post.link_injected_at,
                link_injected_type: nextType,
                current_views: effectiveViews,
                last_view_checked_at: new Date(),
              },
            });
          } else if (fetchedViews > (post.current_views || 0)) {
            await this.prisma.ztteam_images.update({
              where: { id: post.id },
              data: {
                current_views: fetchedViews,
                last_view_checked_at: new Date(),
              },
            });
          }
        }

        for (const reel of recentReels) {
          const postId = reel.fb_post_id!;
          const fetchedViews = resolveViews(postId);
          const effectiveViews = Math.max(fetchedViews, reel.current_views || 0);

          const shouldInjectCaption = ztteam_shouldInjectViralCaptionLink({
            views: effectiveViews,
            threshold: captionThreshold,
            isVideo: true,
            wpPostUrl: reel.wp_post_url,
            linkMode: page.link_mode,
            linkInjectedType: reel.link_injected_type,
          });

          if (shouldInjectCaption) {
            this.logger.log(
              `[LinkTracker] 🔥 REEL >= ${captionThreshold.toLocaleString('en-US')} VIEWS -> GẮN LINK CAPTION cho "${reel.wp_post_title}" (ID: ${postId}) trên Page "${page.name}": Views = ${effectiveViews}`
            );

            const result = await this.facebookService.ztteam_injectLinkToPost({
              page,
              postId,
              wpPostUrl: reel.wp_post_url!,
              placement: 'caption',
              currentCaption: reel.ai_caption || reel.wp_post_title,
              isVideo: true,
              utmSource: 'video_10k_caption',
            });

            const nextType = ztteam_nextCaptionLinkInjectedType(
              reel.link_injected_type,
              result.captionSuccess,
              !!result.permanentCaptionFailure,
            );

            await this.prisma.ztteam_reels.update({
              where: { id: reel.id },
              data: {
                link_injected: result.captionSuccess ? true : reel.link_injected,
                link_injected_at: result.captionSuccess ? new Date() : reel.link_injected_at,
                link_injected_type: nextType,
                current_views: effectiveViews,
                last_view_checked_at: new Date(),
              },
            });
          } else if (fetchedViews > (reel.current_views || 0)) {
            await this.prisma.ztteam_reels.update({
              where: { id: reel.id },
              data: {
                current_views: fetchedViews,
                last_view_checked_at: new Date(),
              },
            });
          }
        }

        /** Giãn cách an toàn 500ms giữa các Fanpage */
        if (i < pages.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    } catch (err: any) {
      this.logger.error(`[LinkTracker] Lỗi tiến trình theo dõi lượt xem: ${err.message}`, err.stack);
    } finally {
      this.isRunning = false;
    }
  }
}
