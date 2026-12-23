import { Injectable, Logger, HttpException, HttpStatus, Inject, forwardRef } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFetcherService } from './fetcher.service';
import { ZTTeamWordpressService } from '../wordpress/wordpress.service';
import { ZTTeamStoryTestService } from '../story-test/story-test.service';
import { ZTTeamHookVideoService } from '../media/hook-video.service';
import { ZTTeamAIService } from '../ai/ai.service';
import { ztteam_getImagesPath, ztteam_getStorageRoot } from '../common/ztteam_storage.util';
import { ZTTEAM_DUPLICATE_DAYS, ztteam_captionBody, ztteam_expandStoryCluster, ztteam_findSimilarStories, ztteam_hotStoryDecision, ztteam_isDedupeSite, ztteam_findNameDuplicates, ztteam_claimStory, ztteam_releaseStory, ZTTEAM_HOT_STORY_MAX_COPIES } from './duplicate-story';
import { ztteam_loadPageTiers, ztteam_tierOf, ztteam_tierQuota } from '../render/page-tier';
import { ZTTEAM_MAX_POSTS_PER_PAGE_PER_DAY } from '../render/publisher-schedule';
import { ztteam_loadSmartProfile, ztteam_scoreForPage } from '../render/smart-select';
import { ztteam_getNewsComment, ztteam_getNewsHashtags, ztteam_trimCaptionTeaser, ZTTEAM_NEWS_CAPTION_CTA } from '../common/ztteam_news_comment.util';
import { ztteam_isNewsSite } from '../common/ztteam_site_type.util';

@Injectable()
export class ZTTeamCrawlerService {
  private readonly logger = new Logger(ZTTeamCrawlerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fetcherService: ZTTeamFetcherService,
    private readonly wordpressService: ZTTeamWordpressService,
    private readonly hookVideoService: ZTTeamHookVideoService,
    private readonly aiService: ZTTeamAIService,
    @Inject(forwardRef(() => ZTTeamStoryTestService))
    private readonly storyTestService: ZTTeamStoryTestService,
  ) {}

  /**
   * Complete automated story processing pipeline:
   * 1. Crawl clean story content via Smart Proxy (bypasses Cloudflare / geo-block)
   * 2. Extracts high-quality original featured image from source article
   * 3. Post full story + 2K image (as Featured Image) to WordPress target site
   * 4. Prepare Fanpage post resource:
   *    - Attached image: Original source image
   *    - Content: TITLE VIẾT HOA + Part 1 / Hook kịch tính
   *    - First comment: Link đọc full câu chuyện trên website đích (tuỳ chọn)
   */
  async ztteam_crawlAndPublishStory(params: Parameters<ZTTeamCrawlerService['ztteam_doCrawlAndPublishStory']>[0]) {
    try {
      return await this.ztteam_doCrawlAndPublishStory(params);
    } catch (err) {
      /** Bài không đăng được -> trả chỗ để website khác có thể nhận câu chuyện này */
      ztteam_releaseStory(`${params.sourceUrl}|${params.targetSiteId}`);
      throw err;
    }
  }

  private async ztteam_doCrawlAndPublishStory(params: {
    sourceId?: string;
    sourceUrl: string;
    targetSiteId: string;
    pageId?: string;
    addLinkToComment?: boolean;
    sourceCategory?: string;
    existingImageUrl?: string;
    forceRecreate?: boolean;
    keepContentImages?: boolean;
  }): Promise<{
    success: boolean;
    title: string;
    wpPostId: number;
    wpPostUrl: string;
    image2kUrl: string;
    fanpageCaption: string;
    firstComment?: string;
    pageId?: string;
    imageId?: string;
  }> {
    const {
      sourceUrl,
      targetSiteId,
      pageId,
      addLinkToComment = true,
      sourceCategory,
      existingImageUrl,
      forceRecreate = false,
      keepContentImages = true,
    } = params;

    this.logger.log(`Starting Crawl -> 2K AI Image -> WordPress -> Fanpage pipeline for: ${sourceUrl}`);

    /** 0. PRE-FLIGHT CHECK: Xác thực quyền WordPress trước khi gọi AI tạo ảnh tốn phí */
    await this.wordpressService.ztteam_verifySite(targetSiteId);

    /** 1. Fetch & clean story from source URL */
    const storyData = await this.fetcherService.ztteam_fetchUrlData(sourceUrl);
    if (!storyData || !storyData.title || !storyData.content) {
      throw new HttpException('Không thể lấy nội dung câu chuyện từ link nguồn', HttpStatus.BAD_REQUEST);
    }

    const cleanContent = this.fetcherService.ztteam_cleanStoryContent(storyData.content);
    const storyTitle = storyData.title.trim();

    /** ZTTeam Gatekeeper: Kiểm duyệt chất lượng tiêu đề và nội dung */
    const validation = this.fetcherService.ztteam_validateStoryArticle(storyTitle, cleanContent);
    if (!validation.isValid) {
      throw new HttpException(`Nội dung không đạt tiêu chuẩn bài viết (${validation.reason})`, HttpStatus.BAD_REQUEST);
    }

    /** ZTTeam: Kiểm duyệt giới hạn 5 ngày đối với website tin tức (imsb.info, mv.imsb.info) */
    const targetSiteObj = await this.prisma.ztteam_target_sites.findUnique({
      where: { id: targetSiteId },
      select: { wp_url: true }
    });
    const isNewsSite = ztteam_isNewsSite(targetSiteObj?.wp_url);

    /** Page đã có bản khác của câu chuyện nóng này: bản mới phải sang page khác */
    let hotStoryExcludedPageIds = new Set<string>();

    /** Chống trùng trước khi gọi AI. Chỉ áp dụng cho nguồn cào tự động, bài người dùng tự nhập link thì giữ nguyên. */
    if (params.sourceId && !forceRecreate && ztteam_isDedupeSite(targetSiteObj?.wp_url)) {
      /** So với bài của MỌI website chống trùng (imsb.info, mv.imsb.info...): cùng 1 chuyện cào vào 2 website
       *  từng bị giao cho 2 page khác nhau (15/12/2026: "Lillie Colvin" lên 10 page) */
      const dedupeRecent = await this.prisma.ztteam_images.findMany({
        where: {
          wp_post_url: { not: null },
          created_at: { gte: new Date(Date.now() - ZTTEAM_DUPLICATE_DAYS * 24 * 60 * 60 * 1000) },
        },
        select: { wp_post_title: true, ai_caption: true, page_id: true, wp_post_id: true, wp_post_url: true, current_views: true, created_at: true },
      });
      const recent = dedupeRecent.filter(post => ztteam_isDedupeSite(post.wp_post_url));
      const recentStories = recent.map(post => ({ ...post, title: post.wp_post_title, body: ztteam_captionBody(post.ai_caption) }));
      const newStory = { title: storyTitle, body: ztteam_trimCaptionTeaser(cleanContent) };
      const matches = ztteam_findSimilarStories(newStory, recentStories);

      /** Cùng nhân vật với bài đã có (bản viết lại đổi tiêu đề nhiều nên so chữ bỏ sót) */
      const byName = matches.length ? [] : ztteam_findNameDuplicates(newStory, recentStories);
      if (byName.length && ZTTEAM_HOT_STORY_MAX_COPIES <= 1) {
        throw new HttpException(
          `[BỎ QUA - BÀI TRÙNG] Cùng nhân vật "${byName[0].name}" với bài đã đăng "${byName[0].match.title}"`,
          HttpStatus.CONFLICT,
        );
      }

      /** Bài đang được website khác cào cùng lúc */
      const claim = ztteam_claimStory(`${sourceUrl}|${targetSiteId}`, newStory);
      if (!claim.ok) {
        throw new HttpException(`[BỎ QUA - BÀI TRÙNG] Đang được cào ở website khác (${claim.reason}): "${claim.title}"`, HttpStatus.CONFLICT);
      }
      if (matches.length) {
        /** Đếm bản sao trên cả cụm bản viết lại, không chỉ các bản giống trực tiếp với bài mới */
        const hot = ztteam_hotStoryDecision(ztteam_expandStoryCluster(matches, recentStories), new Date());
        if (!hot.allow) {
          throw new HttpException(
            `[BỎ QUA - BÀI TRÙNG] Giống ${(matches[0].score * 100).toFixed(0)}% bài đã đăng "${matches[0].match.title}"`,
            HttpStatus.CONFLICT,
          );
        }
        hotStoryExcludedPageIds = hot.excludePageIds;
        this.logger.log(`[Chuyện Nóng] Nhận thêm bản mới của "${matches[0].match.title}" (đang ${hot.hotViews} view), tránh ${hot.excludePageIds.size} page đã có`);
      }
    }

    if (isNewsSite) {
      if (storyData.publishedDate) {
        const postAgeMs = Date.now() - new Date(storyData.publishedDate).getTime();
        const postAgeDays = postAgeMs / (1000 * 60 * 60 * 24);
        if (postAgeDays > 5) {
          this.logger.warn(`[NEWS GATEKEEPER] Bỏ qua bài viết cũ hơn 5 ngày (${postAgeDays.toFixed(1)} ngày từ ${new Date(storyData.publishedDate).toISOString()}): ${sourceUrl}`);
          throw new HttpException(`Bài viết quá cũ (> 5 ngày) đối với website tin tức`, HttpStatus.BAD_REQUEST);
        }
      }

      /** ZTTeam Gatekeeper: Lọc bỏ bài viết không phải News đối với website tin tức (như mv.imsb.info, imsb.info) */
      const newsCheck = await this.aiService.ztteam_classifyIsNews(storyTitle, cleanContent, sourceUrl);
      if (!newsCheck.isNews) {
        this.logger.warn(`[NEWS GATEKEEPER] Bỏ qua bài viết không phải News (${newsCheck.reason}): ${sourceUrl} - "${storyTitle}"`);
        throw new HttpException(`[BỎ QUA - KHÔNG PHẢI NEWS] ${newsCheck.reason}`, HttpStatus.BAD_REQUEST);
      }
      this.logger.log(`[NEWS GATEKEEPER] Xác nhận bài viết hợp lệ là News: "${storyTitle}" (${newsCheck.reason})`);
    }

    /** ZTTeam: Kiểm duyệt thể loại - Lọc bỏ bài tin tức không phải Story khi cào về website Story (như an.imsb.info) */
    let shouldFilterNonStory = !isNewsSite; // Mặc định mọi website câu chuyện (an.imsb.info) đều bật lọc Story
    if (params.sourceId) {
      try {
        const srcRec = await this.prisma.ztteam_crawl_sources.findUnique({
          where: { id: params.sourceId },
          select: { extract_rules_json: true }
        });
        if (srcRec?.extract_rules_json) {
          const r = JSON.parse(srcRec.extract_rules_json);
          if (r.onlyStory !== undefined) {
            shouldFilterNonStory = Boolean(r.onlyStory);
          }
        }
      } catch (e) {}
    }

    if (shouldFilterNonStory) {
      const storyCheck = await this.aiService.ztteam_classifyIsStory(storyTitle, cleanContent, sourceUrl);
      if (!storyCheck.isStory) {
        this.logger.warn(`[STORY GATEKEEPER] Bỏ qua bài viết không phải Story (${storyCheck.reason}): ${sourceUrl} - "${storyTitle}"`);
        throw new HttpException(`[BỎ QUA - KHÔNG PHẢI STORY] ${storyCheck.reason}`, HttpStatus.BAD_REQUEST);
      }
      this.logger.log(`[STORY GATEKEEPER] Xác nhận bài viết hợp lệ là Story: "${storyTitle}" (${storyCheck.reason})`);
    }

    /** 1.1 Tải và lưu trữ ảnh gốc từ website nguồn vào ổ cứng VPS làm bản dự phòng an toàn */
    let sourceBackupImageUrl: string | null = null;
    let sourceBackupLocalPath: string | null = null;
    const rawCandidateImage = storyData.image || (storyData.images && storyData.images.length > 0 ? storyData.images[0] : null);

    if (rawCandidateImage) {
      try {
        const savedSource = await this.fetcherService.ztteam_downloadAndSaveSourceImage(rawCandidateImage, storyTitle);
        sourceBackupImageUrl = savedSource.storageUrl;
        sourceBackupLocalPath = savedSource.localPath;
      } catch (backupErr: any) {
        this.logger.warn(`Không thể tải ảnh gốc dự phòng (${rawCandidateImage}): ${backupErr.message}`);
      }
    }

    /** 2. Xử lý ảnh đại diện bài viết: Sử dụng ảnh gốc chất lượng cao từ bài viết nguồn */
    let image2kUrl = existingImageUrl || '';
    let imageLocalPath = '';
    let currentTemplateId = 'source_original';

    if (!image2kUrl) {
      if (sourceBackupImageUrl && sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
        image2kUrl = sourceBackupImageUrl;
        imageLocalPath = sourceBackupLocalPath;
        currentTemplateId = 'source_original';
        this.logger.log(`Sử dụng ảnh gốc bài viết nguồn: ${image2kUrl}`);
      } else {
        throw new Error('[KHÔNG ĐỦ ĐIỀU KIỆN] Bài viết không có ảnh gốc hợp lệ từ nguồn');
      }
    } else {
      this.logger.log(`Reusing existing image: ${image2kUrl}`);
      if (image2kUrl.startsWith('/storage/')) {
        imageLocalPath = path.join(ztteam_getStorageRoot(), image2kUrl.replace('/storage/', ''));
      }
    }

    /** 3. Post to WordPress Target Site with 2K image as Featured Media */
    const contentForWp = (keepContentImages && storyData.cleanHtmlWithImages)
      ? storyData.cleanHtmlWithImages
      : cleanContent;

    const wpResult = await this.wordpressService.ztteam_createPost(targetSiteId, {
      title: storyTitle,
      content: contentForWp,
      excerpt: cleanContent.substring(0, 200) + '...',
      categories: sourceCategory ? [Number(sourceCategory)] : undefined,
      imageUrl: image2kUrl,
    });

    this.logger.log(`Posted to WordPress: ID=${wpResult.id}, URL=${wpResult.url}`);

    /** 4. Prepare Fanpage Resource: TITLE VIẾT HOA + Part 1 Hook + Part 2 cho comment */
    const titleUppercase = storyTitle.toUpperCase();
    const { part1, part2 } = this.fetcherService.ztteam_extractStoryParts(cleanContent, 900, 700);

    /** 5. Determine Target Fanpage (Exclusive 1 Post per Fanpage across same Source & Category) */
    const targetPages: any[] = [];

    /** ZTTeam: Kiểm tra xem Website WordPress đích có đang bật Chế độ Đăng Thủ Công không */
    const targetSiteConfig = await this.prisma.ztteam_target_sites.findUnique({
      where: { id: targetSiteId },
      select: { is_manual: true }
    });

    if (targetSiteConfig?.is_manual) {
      this.logger.log(`Target Site #${targetSiteId} được cấu hình [CHẾ ĐỘ ĐĂNG THỦ CÔNG]. Chuyển thẳng bài viết vào Kho Đăng Thủ Công độc lập.`);
    } else if (pageId) {
      const p = await this.prisma.ztteam_pages.findUnique({ where: { id: pageId } });
      if (p) targetPages.push(p);
    } else {
      /** Find candidate active pages sharing this target site & category */
      let candidatePages: any[] = [];

      if (sourceCategory) {
        /** Specific Category Source: Match pages configured for this category OR pages accepting all categories */
        const linkedSources = await this.prisma.ztteam_page_sources.findMany({
          where: {
            target_site_id: targetSiteId,
            is_active: true,
            OR: [
              { target_category_id: null },
              { target_category_id: '' },
              { target_category_id: String(sourceCategory) }
            ],
          },
          include: { page: true },
        });
        for (const ls of linkedSources) {
          if (ls.page && ls.page.is_active && !candidatePages.some(tp => tp.id === ls.page.id)) {
            candidatePages.push(ls.page);
          }
        }
      } else {
        /** General Source (sourceCategory is empty/undefined):
         * All active pages linked to this target site can receive articles!
         */
        const linkedSources = await this.prisma.ztteam_page_sources.findMany({
          where: {
            target_site_id: targetSiteId,
            is_active: true,
          },
          include: { page: true },
        });
        for (const ls of linkedSources) {
          if (ls.page && ls.page.is_active && !candidatePages.some(tp => tp.id === ls.page.id)) {
            candidatePages.push(ls.page);
          }
        }
      }

      /** Check which pages have ALREADY posted or queued this WP post */
      const existingAssignments = await this.prisma.ztteam_images.findMany({
        where: { wp_post_id: wpResult.id.toString() },
        select: { page_id: true }
      });
      const usedPageIds = new Set(existingAssignments.map(a => a.page_id));

      const existingHistory = await this.prisma.ztteam_image_history.findMany({
        where: { wp_post_id: wpResult.id.toString() },
        select: { page_id: true }
      });
      existingHistory.forEach(h => usedPageIds.add(h.page_id));

      /** Filter candidate pages that haven't received this post yet */
      const eligiblePages = candidatePages.filter(p => !usedPageIds.has(p.id) && !hotStoryExcludedPageIds.has(p.id));

      if (eligiblePages.length > 0) {
        /** Strict Round-Robin: Pick the page that received a post least recently (oldest or null created_at) */
        let chosenPage = eligiblePages[0];
        if (eligiblePages.length > 1) {
          const pageLastAssigned = await Promise.all(
            eligiblePages.map(async (p) => {
              const lastImage = await this.prisma.ztteam_images.findFirst({
                where: { page_id: p.id },
                orderBy: { created_at: 'desc' },
                select: { created_at: true }
              });
              return {
                page: p,
                lastTime: lastImage?.created_at ? new Date(lastImage.created_at).getTime() : 0,
              };
            })
          );
          /**
           * Chia bài theo nhu cầu: page nhóm A (đang được đề xuất) cần 2 bài/ngày, B 1 bài, C nửa bài.
           * Page có ít bài chờ nhất so với nhu cầu được nhận trước; hòa thì page lâu chưa nhận bài đứng trước.
           */
          let needs = new Map<string, number>();
          try {
            const tiers = await ztteam_loadPageTiers(this.prisma);
            const waiting = await this.prisma.ztteam_images.groupBy({
              by: ['page_id'],
              where: { page_id: { in: eligiblePages.map(p => p.id) }, is_posted: false, status: { not: 'FAILED' } },
              _count: { _all: true },
            });
            const waitingByPage = new Map(waiting.map(w => [w.page_id as string, w._count._all]));
            needs = new Map(eligiblePages.map(p => [
              p.id,
              (waitingByPage.get(p.id) || 0) / ztteam_tierQuota(ztteam_tierOf(tiers, p.id), ZTTEAM_MAX_POSTS_PER_PAGE_PER_DAY, p.id).dailyShare,
            ]));
          } catch (tierErr: any) {
            this.logger.warn(`[Page Tier] Bỏ qua chia theo nhóm, dùng round-robin: ${tierErr.message}`);
          }
          pageLastAssigned.sort((a, b) => ((needs.get(a.page.id) ?? 0) - (needs.get(b.page.id) ?? 0)) || (a.lastTime - b.lastTime));
          chosenPage = pageLastAssigned[0].page;

          /** Smart Routing: ưu tiên page đang có bài được đề xuất cùng chủ đề, nếu page đó còn dưới 3 bài chờ */
          try {
            const profile = await ztteam_loadSmartProfile(this.prisma);
            const matches = eligiblePages
              .map(p => ({ page: p, score: ztteam_scoreForPage(profile, p.id, storyTitle, cleanContent) }))
              .filter(match => match.score > 0)
              .sort((a, b) => b.score - a.score);
            for (const match of matches) {
              const waiting = await this.prisma.ztteam_images.count({ where: { page_id: match.page.id, is_posted: false } });
              if (waiting >= 3) continue;
              chosenPage = match.page;
              this.logger.log(`[Smart Routing] Story #${wpResult.id} giống bài đang được đề xuất của "${match.page.name}" (${match.score.toFixed(2)})`);
              break;
            }
          } catch (smartErr: any) {
            this.logger.warn(`[Smart Routing] Bỏ qua, dùng round-robin: ${smartErr.message}`);
          }
        }
        targetPages.push(chosenPage);
        this.logger.log(`[Round-Robin] Assigned story #${wpResult.id} exclusively to Page: ${chosenPage.name} (${chosenPage.id})`);
      } else if (candidatePages.length === 0) {
        /**
         * ZTTeam: Nguồn cào này không có Fanpage nào liên kết active.
         * Tuyệt đối KHÔNG fallback tự ý gán vào Fanpage khác.
         * Để targetPages rỗng ([]) để hệ thống chuyển sang lưu vào Kho Đăng Thủ Công độc lập (page_id: null).
         */
        this.logger.log(`Nguồn cào (Target site #${targetSiteId}) không có Fanpage nào liên kết active. Tự động chuyển bài viết sang Kho Đăng Thủ Công.`);
      } else {
        this.logger.log(`Story #${wpResult.id} has already been assigned to all matching Fanpages. Skipping duplicate assignment.`);
      }
    }

    let createdImageId: string | undefined = undefined;

    for (const targetPage of targetPages) {
      /** Prepare Caption & First Comment based on News Publisher standard */
      let cleanPart1 = (part1 || '').trim();
      const normTitle = storyTitle.trim().toLowerCase();
      if (cleanPart1.toLowerCase().startsWith(normTitle)) {
        cleanPart1 = cleanPart1.substring(normTitle.length).replace(/^[\s:—–-]+/, '').trim();
      }
      cleanPart1 = ztteam_trimCaptionTeaser(cleanPart1);
      const hashtags = ztteam_getNewsHashtags(storyTitle, cleanContent);
      let fanpageCaption = `${titleUppercase}\n\n${cleanPart1}\n\n${hashtags}`;
      if (targetPage.add_link_to_caption) {
        fanpageCaption += `\n\nFull story: ${wpResult.url}`;
      }

      const firstCommentText = ztteam_getNewsComment(wpResult.url);

      let imgRecord = await this.prisma.ztteam_images.findFirst({
        where: {
          page_id: targetPage.id,
          wp_post_id: wpResult.id.toString(),
        },
      });

      const shouldAutoQueueVideo = targetPage.post_format === 'reel' || targetPage.post_format === 'mixed';
      const targetVideoEngine = (targetPage as any).video_engine || 'hook_image';

      if (imgRecord) {
        imgRecord = await this.prisma.ztteam_images.update({
          where: { id: imgRecord.id },
          data: {
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: shouldAutoQueueVideo ? 'PENDING' : 'NONE',
            video_engine: targetVideoEngine,
            created_at: new Date(), /** Update timestamp to reflect exact recent crawl/render time */
            updated_at: new Date(),
          },
        });
      } else {
        imgRecord = await this.prisma.ztteam_images.create({
          data: {
            page_id: targetPage.id,
            wp_post_id: wpResult.id.toString(),
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED', /** Ready for publisher.cron to post to Facebook! */
            video_status: shouldAutoQueueVideo ? 'PENDING' : 'NONE',
            video_engine: targetVideoEngine,
          },
        });
      }
      if (!createdImageId) createdImageId = imgRecord.id;

      /** Copy image to standard storage folder so publisher.cron and manual publish can find it */
      try {
        const targetDir = ztteam_getImagesPath(imgRecord.id);
        fs.mkdirSync(targetDir, { recursive: true });
        if (imageLocalPath && fs.existsSync(imageLocalPath)) {
          fs.copyFileSync(imageLocalPath, path.join(targetDir, 'output.png'));

          await this.prisma.ztteam_images.update({
            where: { id: imgRecord.id },
            data: {
              image_url: `/storage/images/${imgRecord.id}/output.png`,
            },
          });
        }

        /** Lưu bản sao ảnh gốc trực tiếp vào thư mục bài viết để sẵn sàng chuyển đổi */
        if (sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
          fs.copyFileSync(sourceBackupLocalPath, path.join(targetDir, 'source_original.png'));
        }
      } catch (copyErr: any) {
        this.logger.warn(`Failed to copy image to standard folder: ${copyErr.message}`);
      }

      this.logger.log(`Created Fanpage ready-to-post image item: ${imgRecord.id} for Page ${targetPage.id} (${targetPage.name})`);

      /** ZTTeam: Nếu Fanpage cấu hình đăng Reel hoặc Mixed và chọn engine hook_image (mặc định), tự động render Video Hook sắc nét */
      if (shouldAutoQueueVideo) {
        const engine = (targetPage as any).video_engine || 'hook_image';
        if (engine === 'hook_image' || engine === 'text_story') {
          this.logger.log(`[Auto Video] Tự động render video ${engine} 10s cho bài viết ${imgRecord.id} (Page: ${targetPage.name})`);
          this.hookVideoService.ztteam_renderHookVideo(imgRecord.id).catch(err => {
            this.logger.error(`[Auto Video Error] ${err.message}`);
          });
        }
      }
    }

    /** ZTTeam: Trường hợp KHÔNG CÓ Fanpage nào hoạt động -> Lưu bài viết vào Kho Đăng Thủ Công độc lập (page_id = null) */
    if (targetPages.length === 0) {
      let cleanPart1 = (part1 || '').trim();
      const normTitle = storyTitle.trim().toLowerCase();
      if (cleanPart1.toLowerCase().startsWith(normTitle)) {
        cleanPart1 = cleanPart1.substring(normTitle.length).replace(/^[\s:—–-]+/, '').trim();
      }
      cleanPart1 = ztteam_trimCaptionTeaser(cleanPart1);
      const hashtags = ztteam_getNewsHashtags(storyTitle, cleanContent);
      const fanpageCaption = `${titleUppercase}\n\n${cleanPart1}\n\n${hashtags}`;
      const firstCommentText = ztteam_getNewsComment(wpResult.url);

      let imgRecord = await this.prisma.ztteam_images.findFirst({
        where: {
          page_id: null,
          wp_post_id: wpResult.id.toString(),
        },
      });

      if (imgRecord) {
        imgRecord = await this.prisma.ztteam_images.update({
          where: { id: imgRecord.id },
          data: {
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: imgRecord.video_url ? 'COMPLETED' : 'PENDING',
            created_at: new Date(),
            updated_at: new Date(),
          },
        });
      } else {
        imgRecord = await this.prisma.ztteam_images.create({
          data: {
            page_id: null,
            wp_post_id: wpResult.id.toString(),
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: 'PENDING',
            is_posted: false,
          },
        });
      }
      if (!createdImageId) createdImageId = imgRecord.id;

      /** Copy image to standard storage folder */
      try {
        const targetDir = ztteam_getImagesPath(imgRecord.id);
        fs.mkdirSync(targetDir, { recursive: true });
        if (imageLocalPath && fs.existsSync(imageLocalPath)) {
          fs.copyFileSync(imageLocalPath, path.join(targetDir, 'output.png'));
          await this.prisma.ztteam_images.update({
            where: { id: imgRecord.id },
            data: {
              image_url: `/storage/images/${imgRecord.id}/output.png`,
            },
          });
        }
        if (sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
          fs.copyFileSync(sourceBackupLocalPath, path.join(targetDir, 'source_original.png'));
        }
      } catch (copyErr: any) {
        this.logger.warn(`Failed to copy image to standard folder: ${copyErr.message}`);
      }

      this.logger.log(`[Manual Studio] Created standalone manual post: ${imgRecord.id} (wp_post_id: ${wpResult.id}) with page_id = null`);

      /** Tự động tạo Video Hook 10s cho bài viết Kho Thủ Công */
      this.hookVideoService.ztteam_renderHookVideo(imgRecord.id).catch(err => {
        this.logger.error(`[Manual Store Hook Video Error] ${err.message}`);
      });
    }

    /** 6. Record to crawl history for Dashboard & UI tracking */
    try {
      let source: any = null;
      if (params.sourceId) {
        source = await this.prisma.ztteam_crawl_sources.findUnique({
          where: { id: params.sourceId },
        });
      }
      if (!source) {
        source = await this.prisma.ztteam_crawl_sources.findFirst({
          where: { target_site_id: targetSiteId },
        });
      }
      if (!source) {
        source = await this.prisma.ztteam_crawl_sources.create({
          data: {
            target_site_id: targetSiteId,
            source_url: sourceUrl,
            source_category: sourceCategory || 'manual',
            frequency_cron: '0 * * * *',
            enabled: false,
            extract_rules_json: JSON.stringify({ manual: true }),
          },
        });
      }

      await this.prisma.ztteam_crawl_history.upsert({
        where: {
          source_id_url: {
            source_id: source.id,
            url: sourceUrl,
          },
        },
        update: {
          title: storyTitle,
          status: 'SUCCESS',
        },
        create: {
          source_id: source.id,
          url: sourceUrl,
          title: storyTitle,
          status: 'SUCCESS',
        },
      });
    } catch (histErr: any) {
      this.logger.warn(`Failed to save crawl history: ${histErr.message}`);
    }

    const primaryPage = targetPages[0];
    const primaryCaption = `${titleUppercase}\n\n${part1}\n\n...FULL STORY IN THE COMMENT 👇👇👇` + (primaryPage?.add_link_to_caption ? `\n\n👉 Read full story here: ${wpResult.url}` : '');
    const primaryComment = part2 ? `${part2}\n\n👉 FULL STORY HERE 👇👇👇\n${wpResult.url}` : `👉 FULL STORY HERE 👇👇👇\n${wpResult.url}`;

    return {
      success: true,
      title: storyTitle,
      wpPostId: wpResult.id,
      wpPostUrl: wpResult.url,
      image2kUrl,
      fanpageCaption: primaryCaption,
      firstComment: primaryComment,
      pageId: primaryPage?.id,
      imageId: createdImageId,
    };
  }

  async ztteam_createSource(siteId: string, data: { sourceUrl: string; sourceCategory: string; frequencyCron: string; addLinkToComment?: boolean; batchSize?: number; keepContentImages?: boolean; maxPages?: number; onlyStory?: boolean }) {
    try {
      const extractRules = {
        addLinkToComment: data.addLinkToComment !== undefined ? data.addLinkToComment : true,
        batchSize: data.batchSize ? Math.max(1, Math.min(10, Number(data.batchSize))) : 1,
        keepContentImages: data.keepContentImages !== undefined ? Boolean(data.keepContentImages) : true,
        maxPages: data.maxPages ? Math.max(1, Math.min(500, Number(data.maxPages))) : 50,
        onlyStory: data.onlyStory !== undefined ? Boolean(data.onlyStory) : undefined,
      };
      return await this.prisma.ztteam_crawl_sources.create({
        data: {
          target_site_id: siteId,
          source_url: data.sourceUrl,
          source_category: data.sourceCategory,
          extract_rules_json: JSON.stringify(extractRules),
          frequency_cron: data.frequencyCron,
          enabled: true
        }
      });
    } catch (error: any) {
      this.logger.error('Failed to create crawl source', error);
      throw new HttpException('Failed to create crawl source', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  async ztteam_updateSource(sourceId: string, data: { sourceUrl: string; sourceCategory: string; frequencyCron: string; addLinkToComment?: boolean; batchSize?: number; keepContentImages?: boolean; maxPages?: number; onlyStory?: boolean }) {
    const existing = await this.prisma.ztteam_crawl_sources.findUnique({ where: { id: sourceId } });
    let extractRules: any = {};
    try {
      extractRules = JSON.parse(existing?.extract_rules_json || '{}');
    } catch (e) {}

    /** Always clear out legacy targetPageId to ensure dynamic multi-page distribution */
    delete extractRules.targetPageId;

    if (data.addLinkToComment !== undefined) {
      extractRules.addLinkToComment = data.addLinkToComment;
    }
    if (data.batchSize !== undefined) {
      extractRules.batchSize = Math.max(1, Math.min(10, Number(data.batchSize)));
    }
    if (data.keepContentImages !== undefined) {
      extractRules.keepContentImages = Boolean(data.keepContentImages);
    }
    if (data.maxPages !== undefined) {
      extractRules.maxPages = Math.max(1, Math.min(500, Number(data.maxPages)));
    }
    if (data.onlyStory !== undefined) {
      extractRules.onlyStory = Boolean(data.onlyStory);
    }

    return this.prisma.ztteam_crawl_sources.update({
      where: { id: sourceId },
      data: {
        source_url: data.sourceUrl,
        source_category: data.sourceCategory,
        frequency_cron: data.frequencyCron,
        extract_rules_json: JSON.stringify(extractRules),
      }
    });
  }

  async ztteam_getSources(siteId: string) {
    const sources = await this.prisma.ztteam_crawl_sources.findMany({
      where: { target_site_id: siteId },
      orderBy: { created_at: 'desc' },
      include: {
        history: {
          orderBy: { created_at: 'desc' },
          take: 1
        }
      }
    });

    return sources.map((source: any) => {
      const lastCrawl = source.history && source.history.length > 0 ? source.history[0].created_at : null;
      let nextCrawl = null;
      
      if (source.enabled) {
        let intervalMs = 1 * 60 * 60 * 1000;
        switch (source.frequency_cron) {
          case '0 */5 * * * *': intervalMs = 5 * 60 * 1000; break;
          case '0 */15 * * * *': intervalMs = 15 * 60 * 1000; break;
          case '0 */30 * * * *': intervalMs = 30 * 60 * 1000; break;
          case '0 */1 * * *': intervalMs = 1 * 60 * 60 * 1000; break;
          case '0 */2 * * *': intervalMs = 2 * 60 * 60 * 1000; break;
          case '0 */3 * * *': intervalMs = 3 * 60 * 60 * 1000; break;
          case '0 */6 * * *': intervalMs = 6 * 60 * 60 * 1000; break;
          case '0 */12 * * *': intervalMs = 12 * 60 * 60 * 1000; break;
          case '0 0 * * *': intervalMs = 24 * 60 * 60 * 1000; break;
        }
        
        if (lastCrawl) {
          nextCrawl = new Date(new Date(lastCrawl).getTime() + intervalMs);
        } else {
          nextCrawl = new Date();
        }
      }

      const { history, ...rest } = source;
      return {
        ...rest,
        last_crawled_at: lastCrawl,
        next_crawl_at: nextCrawl
      };
    });
  }

  async ztteam_deleteSource(sourceId: string) {
    return this.prisma.ztteam_crawl_sources.delete({
      where: { id: sourceId }
    });
  }

  async ztteam_toggleSource(sourceId: string, enabled: boolean) {
    return this.prisma.ztteam_crawl_sources.update({
      where: { id: sourceId },
      data: { enabled }
    });
  }

  async ztteam_getHistory(sourceId: string, limit = 50) {
    return this.prisma.ztteam_crawl_history.findMany({
      where: { 
        source_id: sourceId,
        url: { not: 'SYNC_CHECK' }
      },
      orderBy: { created_at: 'desc' },
      take: limit
    });
  }

  async ztteam_deleteHistory(sourceId: string) {
    await this.prisma.ztteam_crawl_history.deleteMany({
      where: { source_id: sourceId }
    });
    return { success: true };
  }
}
