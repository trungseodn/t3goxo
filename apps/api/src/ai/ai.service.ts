import { Injectable, Logger } from '@nestjs/common';
import OpenAI from 'openai';
import { GoogleGenerativeAI } from '@google/generative-ai';

import { PrismaService } from '../prisma/prisma.service';

/**
 * ZTTeamAIService — Provider adapter for AI text generation.
 * Currently supports OpenAI GPT. Expandable to Claude/Gemini via env config.
 */
@Injectable()
export class ZTTeamAIService {
  private readonly logger = new Logger('ZTTeamAIService');

  constructor(private readonly prisma: PrismaService) { }

  private async getSettings() {
    const records = await this.prisma.ztteam_settings.findMany({
      where: {
        key: {
          in: [
            'active_ai_provider',
            'openai_api_key',
            'deepseek_api_key',
            'gemini_api_key',
          ]
        }
      }
    });
    const settings: Record<string, string> = {};
    records.forEach(r => settings[r.key] = r.value);

    return {
      activeProvider: settings['active_ai_provider'] || 'openai',
      openaiKey: settings['openai_api_key'] || process.env.OPENAI_API_KEY,
      deepseekKey: settings['deepseek_api_key'] || process.env.DEEPSEEK_API_KEY,
      geminiKey: settings['gemini_api_key'] || process.env.GEMINI_API_KEY,
    };
  }

  /**
   * ZTTeam: Gọi Gemini API với cơ chế tự động thử lại và Fallback model chống lỗi 503 High Demand
   */
  private async ztteam_callGeminiWithFallback(
    geminiKey: string,
    prompt: string,
    options?: { jsonMode?: boolean; temperature?: number; maxTokens?: number }
  ): Promise<string> {
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(geminiKey);

    const modelsToTry = ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.1-flash-lite'];
    let lastError: any = null;

    for (const modelName of modelsToTry) {
      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          generationConfig: {
            temperature: options?.temperature ?? 0.75,
            maxOutputTokens: options?.maxTokens,
            ...(options?.jsonMode ? { responseMimeType: 'application/json' } : {})
          }
        });
        const result = await model.generateContent(prompt);
        return result.response.text();
      } catch (err: any) {
        lastError = err;
        this.logger.warn(`Gemini model ${modelName} gặp lỗi (${err.message}), đang thử model dự phòng...`);
        /** Nghỉ 1 giây trước khi thử model tiếp theo */
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    throw lastError;
  }

  /**
   * Generate a simple short caption for YouTube videos
   */
  async ztteam_generateShortCaption(promptText: string): Promise<string> {
    const settings = await this.getSettings();
    if (!settings.openaiKey && !settings.deepseekKey && !settings.geminiKey) {
      this.logger.warn('No API keys found, returning default caption');
      return 'Awesome short video!';
    }
    try {
      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        const text = await this.ztteam_callGeminiWithFallback(settings.geminiKey, promptText, { temperature: 0.8 });
        return (text || '').trim();
      } else {
        const OpenAI = require('openai').default;
        const isDeepseek = settings.activeProvider === 'deepseek' && settings.deepseekKey;
        const rawKey = isDeepseek ? settings.deepseekKey : settings.openaiKey;
        const apiKey = (rawKey || '').trim();
        const baseURL = isDeepseek ? 'https://api.deepseek.com' : undefined;
        const modelName = isDeepseek ? 'deepseek-chat' : 'gpt-4o-mini';

        if (!apiKey) throw new Error(`Missing API Key for ${settings.activeProvider}`);

        const openai = new OpenAI({ apiKey, baseURL });
        const response = await openai.chat.completions.create({
          model: modelName,
          messages: [
            { role: 'user', content: promptText }
          ],
          max_tokens: 300,
          temperature: 0.8,
        });

        return response.choices[0]?.message?.content?.trim() || 'Awesome short video!';
      }
    } catch (e: any) {
      this.logger.error(`Error generating short caption: ${e.message}`);
      return 'Awesome short video!';
    }
  }

  /**
   * Generate a short reel script (~15 seconds) from a WordPress post.
   * @param postContent - The article text content
   * @param tone - Writing tone (professional, humorous, dramatic, etc.)
   * @param maxWords - Target word count for the script
   * @returns The generated script text
   */
  async ztteam_generateScript(
    postContent: string,
    tone: string = 'professional',
    maxWords: number = 60,
    customPrompt?: string | null,
  ): Promise<{ caption: string; hook: string; sub_voice: string }> {
    this.logger.log(`Generating reel script (tone: ${tone}, maxWords: ${maxWords})`);

    const settings = await this.getSettings();
    if (!settings.openaiKey && !settings.deepseekKey && !settings.geminiKey) {
      this.logger.warn('No API keys found, returning mock script');
      const mockScript = await this.ztteam_getMockScript(postContent);
      return { caption: 'Mock Caption', hook: 'Mock Hook', sub_voice: mockScript };
    }

    const defaultSystemPrompt = `Bạn là chuyên gia viết kịch bản video ngắn (Reel) cho mạng xã hội.
Viết kịch bản giọng đọc cho video ~15 giây dựa trên bài viết người dùng cung cấp.

QUY TẮC TUYỆT ĐỐI CẦN TUÂN THỦ:
- CHỈ VIẾT ĐÚNG ${maxWords} TỪ HOẶC ÍT HƠN. KHÔNG ĐƯỢC VƯỢT QUÁ SỐ TỪ NÀY.
- Giọng văn: ${tone}
- Ngôn ngữ: Tự động viết bằng đúng ngôn ngữ của bài viết gốc (Nếu bài viết bằng tiếng Anh thì viết kịch bản bằng tiếng Anh, nếu bài viết bằng tiếng Việt thì viết kịch bản bằng tiếng Việt).
- Phải có hook mạnh ở câu đầu (gây tò mò)
- Kết thúc bằng CTA ngắn gọn
- KHÔNG dùng emoji, hashtag, hay kí tự đặc biệt trong kịch bản giọng đọc`;

    const systemPrompt = customPrompt ? customPrompt : defaultSystemPrompt;
    const promptWithRules = `${systemPrompt}

BẮT BUỘC TRẢ VỀ DẠNG KẾT QUẢ ĐÚNG THEO ĐỊNH DẠNG JSON SAU (KHÔNG KÈM THEO BẤT KỲ VĂN BẢN NGOÀI NÀO):
{
  "caption": "Trạng thái bài đăng mạng xã hội (kèm hashtag nếu phù hợp)",
  "hook": "Tiêu đề ngắn gây chú ý hiển thị trên video",
  "sub_voice": "Kịch bản đọc voiceover hoàn chỉnh"
}`;

    const userContent = `Generate Reel content from the following article:\n\n${postContent.substring(0, 2000)}`;

    try {
      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        const text = await this.ztteam_callGeminiWithFallback(
          settings.geminiKey,
          `${promptWithRules}\n\n${userContent}`,
          { jsonMode: true, temperature: 0.8, maxTokens: Math.max(2000, Math.round(maxWords * 8)) }
        );
        const jsonResult = this.ztteam_safeParseJson(text);
        return {
          caption: jsonResult.caption || '',
          hook: jsonResult.hook || '',
          sub_voice: jsonResult.sub_voice || ''
        };
      } else {
        /** Fallback or explicit choice for OpenAI / Deepseek */
        const isDeepseek = settings.activeProvider === 'deepseek' && settings.deepseekKey;
        const rawKey = isDeepseek ? settings.deepseekKey : settings.openaiKey;
        const apiKey = (rawKey || '').trim();
        const baseURL = isDeepseek ? 'https://api.deepseek.com' : undefined;
        const modelName = isDeepseek ? 'deepseek-chat' : 'gpt-4o-mini';

        if (!apiKey) throw new Error(`Missing API Key for ${settings.activeProvider}`);

        const openai = new OpenAI({ apiKey, baseURL });
        const response = await openai.chat.completions.create({
          model: modelName,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: promptWithRules },
            { role: 'user', content: userContent },
          ],
          max_tokens: Math.max(2000, Math.round(maxWords * 8)),
          temperature: 0.8,
        });

        const resultString = response.choices[0]?.message?.content?.trim() || '{}';
        const result = this.ztteam_safeParseJson(resultString);

        this.logger.log(`Script generated: Hook="${result.hook}"`);
        return {
          caption: result.caption || '',
          hook: result.hook || '',
          sub_voice: result.sub_voice || ''
        };
      }
    } catch (error: any) {
      this.logger.error(`AI script generation failed: ${error.message}`);
      throw new Error('Lỗi tạo kịch bản AI: ' + error.message);
    }
  }

  /**
   * Safe JSON Parser & Repair Helper
   * Cleans markdown blocks, repairs unclosed quotes/braces, and extracts fields via Regex fallback if JSON is truncated
   */
  private ztteam_safeParseJson(rawText: string): any {
    if (!rawText || !rawText.trim()) return {};

    /** 1. Strip markdown code fences if present */
    let cleanText = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();

    /** 2. Attempt standard JSON.parse */
    try {
      return JSON.parse(cleanText);
    } catch (e1) {
      this.logger.warn(`Initial JSON parse failed: ${(e1 as Error).message}. Attempting repair...`);
    }

    /** 3. Attempt to repair truncated JSON (append closing quote and brace if cut off) */
    const repairAttempts = [
      cleanText + '"}' ,
      cleanText + '}' ,
      cleanText + '"}]' ,
      cleanText + '}]' ,
    ];

    for (const attempt of repairAttempts) {
      try {
        return JSON.parse(attempt);
      } catch (e2) {
        /** continue trying */
      }
    }

    /** 4. Regex fallback extraction for caption, hook, sub_voice, comment */
    this.logger.warn('JSON repair failed. Using regex extraction fallback...');
    const result: Record<string, string> = {};

    const captionMatch = cleanText.match(/"caption"\s*:\s*"((?:[^"\\]|\\.)*)"?/s);
    if (captionMatch && captionMatch[1]) {
      result.caption = captionMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n');
    }

    const hookMatch = cleanText.match(/"hook"\s*:\s*"((?:[^"\\]|\\.)*)"?/s);
    if (hookMatch && hookMatch[1]) {
      result.hook = hookMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n');
    }

    const voiceMatch = cleanText.match(/"sub_voice"\s*:\s*"((?:[^"\\]|\\.)*)"?/s);
    if (voiceMatch && voiceMatch[1]) {
      result.sub_voice = voiceMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n');
    }

    const commentMatch = cleanText.match(/"comment"\s*:\s*"((?:[^"\\]|\\.)*)"?/s);
    if (commentMatch && commentMatch[1]) {
      result.comment = commentMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n');
    }

    return result;
  }

  /**
   * Generate an AI caption and first comment for an image post based on a WordPress article.
   */
  async ztteam_generateImageContent(
    postContent: string,
    tone: string = 'professional',
    customPrompt?: string | null,
  ): Promise<{ caption: string; comment: string }> {
    this.logger.log(`Generating image content (tone: ${tone})`);

    const settings = await this.getSettings();
    if (!settings.openaiKey && !settings.deepseekKey && !settings.geminiKey) {
      this.logger.warn('No API keys found, returning mock image content');
      return { caption: 'Mock Caption', comment: 'Mock Comment' };
    }

    const defaultSystemPrompt = `Bạn là chuyên gia viết bài đăng (Post) kèm hình ảnh cho Fanpage mạng xã hội.
Viết một nội dung bài đăng thật thu hút dựa trên bài viết người dùng cung cấp.

QUY TẮC TUYỆT ĐỐI CẦN TUÂN THỦ:
- Giọng văn: ${tone}
- Ngôn ngữ: Tự động viết bằng đúng ngôn ngữ của bài viết gốc (Nếu bài viết bằng tiếng Anh thì viết kịch bản bằng tiếng Anh, nếu bài viết bằng tiếng Việt thì viết kịch bản bằng tiếng Việt).
- Viết 1 tiêu đề (caption) hấp dẫn, ngắn gọn, súc tích, chia đoạn rõ ràng.
- Viết 1 bình luận (comment) để ghim dưới bài viết nhằm kêu gọi tương tác (call to action).
- CÓ THỂ dùng emoji phù hợp.`;

    const systemPrompt = customPrompt ? customPrompt : defaultSystemPrompt;
    const promptWithRules = `${systemPrompt}

BẮT BUỘC TRẢ VỀ DẠNG KẾT QUẢ ĐÚNG THEO ĐỊNH DẠNG JSON SAU (KHÔNG KÈM THEO BẤT KỲ VĂN BẢN NGOÀI NÀO):
{
  "caption": "Nội dung bài đăng kèm ảnh",
  "comment": "Bình luận kêu gọi tương tác để ghim dưới bài viết"
}`;

    const userContent = `Generate Facebook image post content from the following article:\n\n${postContent.substring(0, 2000)}`;

    try {
      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        const text = await this.ztteam_callGeminiWithFallback(
          settings.geminiKey,
          `${promptWithRules}\n\n${userContent}`,
          { jsonMode: true, temperature: 0.8, maxTokens: 2000 }
        );
        const jsonResult = this.ztteam_safeParseJson(text);
        return {
          caption: jsonResult.caption || '',
          comment: jsonResult.comment || ''
        };
      } else {
        const isDeepseek = settings.activeProvider === 'deepseek' && settings.deepseekKey;
        const rawKey = isDeepseek ? settings.deepseekKey : settings.openaiKey;
        const apiKey = (rawKey || '').trim();
        const baseURL = isDeepseek ? 'https://api.deepseek.com' : undefined;
        const modelName = isDeepseek ? 'deepseek-chat' : 'gpt-4o-mini';

        if (!apiKey) throw new Error(`Missing API Key for ${settings.activeProvider}`);

        const openai = new OpenAI({ apiKey, baseURL });
        const response = await openai.chat.completions.create({
          model: modelName,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: promptWithRules },
            { role: 'user', content: userContent },
          ],
          max_tokens: 2000,
          temperature: 0.8,
        });

        const resultString = response.choices[0]?.message?.content?.trim() || '{}';
        const result = this.ztteam_safeParseJson(resultString);

        return {
          caption: result.caption || '',
          comment: result.comment || ''
        };
      }
    } catch (error: any) {
      this.logger.error(`AI image content generation failed: ${error.message}`);
      throw new Error('Lỗi tạo content AI: ' + error.message);
    }
  }

  /**
   * ZTTeam: Kiểm định chất lượng thể loại bài viết - Story vs Tin tức / Báo cáo / Hướng dẫn
   * Tự động bỏ qua bài tin tức thông thường khi cào dữ liệu cho các website câu chuyện (như an.imsb.info).
   */
  async ztteam_classifyIsStory(
    title: string,
    content: string,
    url?: string
  ): Promise<{ isStory: boolean; reason: string }> {
    const titleClean = (title || '').trim();
    const titleLower = titleClean.toLowerCase();
    const urlLower = (url || '').toLowerCase();

    // 1. Stage 1: Fast Rule-Based Regex Filter (0ms)
    // Bắt các trường hợp điển hình 100% không phải story: Thu hồi sản phẩm, cảnh báo FDA, luật pháp, kiện tụng, bí quyết/hướng dẫn
    const nonStoryPatterns: Array<{ regex: RegExp; desc: string }> = [
      { regex: /\brecall(?:s|ed)?\b/i, desc: 'Tin tức thu hồi sản phẩm (Recall)' },
      { regex: /\b(?:salmonella|listeria|e\.?\s*coli|avian\s*flu|bird\s*flu|rabies\s*outbreak)\b/i, desc: 'Cảnh báo y tế / bùng phát dịch bệnh' },
      { regex: /\b(?:fda|usda|cdc)\s+(?:warns?|warning|alert|announces?|advises?)\b/i, desc: 'Cảnh báo chính thức từ cơ quan FDA/USDA/CDC' },
      { regex: /\b(?:lawsuit|sues|sued|court\s+rules|judge\s+orders?)\b/i, desc: 'Tin tức kiện tụng / pháp đình' },
      { regex: /\b(?:arrested|arrests?|police\s+investigat\w*|sheriff|felony|misdemeanor|charged\s+with)\b/i, desc: 'Bản tin an ninh / bắt giữ tội phạm' },
      { regex: /\b(?:passes\s+bill|legislation|signed\s+into\s+law|ordinance\s+passed|senate\s+votes?)\b/i, desc: 'Tin tức chính sách / điều luật mới' },
      { regex: /\b(?:how\s+to\s+(?:train|clean|prevent|stop|care|choose|spot|identify|treat))\b/i, desc: 'Bài viết cẩm nang hướng dẫn (How-to guide)' },
      { regex: /\b(?:best\s+(?:dog|cat|pet)\s+food|top\s+\d+\s+(?:tips|ways|products|reasons|breeds))\b/i, desc: 'Bài viết danh sách / review sản phẩm (Listicle)' },
      { regex: /\b(?:foods?\s+your\s+(?:dog|cat)\s+should\s+never\s+eat|symptoms\s+of\s+\w+\s+in\s+pets)\b/i, desc: 'Cẩm nang dinh dưỡng / thú y tổng quát' },
      { regex: /\b(?:study\s+(?:finds|shows|reveals|suggests)|researchers?\s+(?:find|discover)|survey\s+reveals?)\b/i, desc: 'Báo cáo khảo sát / nghiên cứu khoa học' },
      { regex: /\b(?:quarterly\s+results|q[1-4]\s+earnings|stocks?\s+rise|market\s+share|price\s+increase)\b/i, desc: 'Bản tin tài chính / thị trường' },
    ];

    for (const item of nonStoryPatterns) {
      if (item.regex.test(titleLower) || item.regex.test(urlLower)) {
        this.logger.log(`[STORY FILTER] Loại trừ bài không phải story theo mẫu quy tắc "${item.desc}": "${titleClean}"`);
        return { isStory: false, reason: item.desc };
      }
    }

    // 2. Stage 2: AI Classification via Gemini / OpenAI / DeepSeek
    const settings = await this.getSettings();
    if (!settings.openaiKey && !settings.deepseekKey && !settings.geminiKey) {
      this.logger.log(`[STORY FILTER] Không có API key AI, thông qua sau khi vượt qua Stage 1: "${titleClean}"`);
      return { isStory: true, reason: 'Passed Stage 1 heuristic check' };
    }

    const systemPrompt = `You are an editorial gatekeeper for a viral emotional story magazine (like The Dodo, Love Meow, Heroic Dog Stories, Human Interest Stories).
Your job is to determine whether the submitted article is a genuine narrative STORY or a standard NEWS/INFORMATIONAL article.

CLASSIFICATION RULES:
- TRUE STORY (isStory: true):
  * Focuses on a specific character, animal, hero, rescuer, or family narrative.
  * Contains an emotional or dramatic story arc (rescue, abandonment, miraculous recovery, reunion, unexpected friendship, selfless adoption, loyalty).
  * Narrated chronologically with personal focus ("When Sarah first saw him in the rain...", "Barnaby was shivering in the cold...").

- NOT A STORY (isStory: false):
  * Factual news, breaking news, press releases, reports on crimes/police/arrests.
  * Food or product recalls, FDA/CDC health alerts, contamination notices.
  * Laws, bills, local ordinances, government policies, politics.
  * Informational tips, listicles ("Top 10..."), veterinarian advice, training guides, how-to articles.
  * Financial reports, corporate earnings, industry statistics.
  * Generic pet facts or trivia without an individual character arc.

Return JSON strictly:
{
  "isStory": boolean,
  "reason": "short explanation under 15 words"
}`;

    const snippet = content.substring(0, 1500).replace(/\s+/g, ' ').trim();
    const userPrompt = `Title: ${titleClean}\nURL: ${url || 'N/A'}\nContent snippet:\n${snippet}`;

    try {
      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        const text = await this.ztteam_callGeminiWithFallback(
          settings.geminiKey,
          `${systemPrompt}\n\n${userPrompt}`,
          { jsonMode: true, temperature: 0.1, maxTokens: 250 }
        );
        const jsonResult = this.ztteam_safeParseJson(text);
        const isStory = jsonResult.isStory !== false;
        return {
          isStory,
          reason: jsonResult.reason || (isStory ? 'Story narrative confirmed' : 'Non-story detected')
        };
      } else {
        const OpenAI = require('openai').default;
        const isDeepseek = settings.activeProvider === 'deepseek' && settings.deepseekKey;
        const rawKey = isDeepseek ? settings.deepseekKey : settings.openaiKey;
        const apiKey = (rawKey || '').trim();
        const baseURL = isDeepseek ? 'https://api.deepseek.com' : undefined;
        const modelName = isDeepseek ? 'deepseek-chat' : 'gpt-4o-mini';

        if (!apiKey) {
          return { isStory: true, reason: 'No AI key available for fallback' };
        }

        const openai = new OpenAI({ apiKey, baseURL });
        const response = await openai.chat.completions.create({
          model: modelName,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          max_tokens: 250,
          temperature: 0.1,
        });

        const resultString = response.choices[0]?.message?.content?.trim() || '{}';
        const jsonResult = this.ztteam_safeParseJson(resultString);
        const isStory = jsonResult.isStory !== false;
        return {
          isStory,
          reason: jsonResult.reason || (isStory ? 'Story narrative confirmed' : 'Non-story detected')
        };
      }
    } catch (aiErr: any) {
      this.logger.warn(`AI story classification error (${aiErr.message}), defaulting to true to avoid halting crawler.`);
      return { isStory: true, reason: 'AI classification fallback pass' };
    }
  }

  /**
   * ZTTeam: Kiểm định thể loại bài viết dành riêng cho Website Tin Tức (imsb.info, mv.imsb.info).
   * Phân loại chính xác:
   * - NEWS (isNews: true): Tin tức an ninh, pháp đình, án mạng, truy bắt, tai nạn, cứu hộ, thảm họa, bão lũ.
   * - NOT_NEWS (isNews: false): Câu chuyện động vật, show thực tế/Amanda Owen/nhà nông, nghị lực bệnh tật/ung thư/ghép tạng, drama võ sĩ/mạng xã hội, va chạm thể thao.
   */
  async ztteam_classifyIsNews(
    title: string,
    content?: string,
    url?: string
  ): Promise<{ isNews: boolean; reason: string }> {
    const titleClean = (title || '').trim();
    const titleLower = titleClean.toLowerCase();
    const urlLower = (url || '').toLowerCase();

    // 1. Stage 1: Fast Rule-Based Regex Filter (0ms)
    const definiteNotNewsPatterns: Array<{ regex: RegExp; desc: string }> = [
      { regex: /\b(?:amanda\s+owen|farmhouse|anty\s+john|yorkshire\s+farm|tinder\s+profile|dream\s+farmhouse)\b/i, desc: 'Show thực tế / Nhà nông / Đời tư Amanda Owen' },
      { regex: /\b(?:shire\s+horse|sea\s+turtles?|herkules.*horse|beloved.*horse|farmer\s+rob.*horse)\b/i, desc: 'Tưởng niệm / Câu chuyện động vật' },
      { regex: /\b(?:lung\s+transplant|florrie\s+bark|marcel\s+johnson|cancer\s+battle.*tiktok|tiktok\s+dad.*cancer)\b/i, desc: 'Câu chuyện nghị lực / Bệnh tật cá nhân' },
      { regex: /\b(?:saba\s+lazishvili|merab\s+dvalishvili.*followers|instagram\s+followers?\s+after|wrestler.*viral\s+sensation)\b/i, desc: 'Drama võ sĩ MMA / Hiện tượng mạng' },
      { regex: /\b(?:jesús\s+owono|jesús\s+de\s+miguel|on-field\s+collision|quitting\s+football|motocross\s+prodigy)\b/i, desc: 'Va chạm thể thao sân cỏ / Nghỉ thi đấu' },
      { regex: /\b(?:izzy\s+neale.*jockey|jockey.*race\s+fall|apprentice\s+jockey)\b/i, desc: 'Tai nạn đua ngựa thể thao' },
      { regex: /\b(?:humanoid\s+robot|wild\s+singalong|rock\s+legends\s+turn\s+southwest)\b/i, desc: 'Quảng bá công nghệ / Giải trí quirky' },
      { regex: /\.hl$/i, desc: 'Bài viết chứa đuôi .hl lỗi' },
      // Truyện hư cấu nhiều kỳ (gymroomathome/longvo, 12/2026): "THE LAST ROTOR BEFORE THE FIRELINE", "Part 3 — ..."
      { regex: /^the (?:last|door|lift|plane|railcar|fireplace)\b[^:]*$/i, desc: 'Truyện hư cấu nhiều kỳ' },
      { regex: /(?:^|[\s-])part\s+\d+\s*[—–-]/i, desc: 'Truyện hư cấu nhiều kỳ (Part N)' },
      // Bài cảm động / hành trình cá nhân không có sự kiện tin tức
      { regex: /\b(?:limb differences?|unstoppable spirit|journey (?:from|of|with)|turned (?:survival|a temporary)|finding joy|a mother[’']s (?:hope|message|joyful))\b/i, desc: 'Câu chuyện cảm động / hành trình cá nhân' },
      // Bản tin phát sóng tổng hợp, ví dụ "12/9: CBS Evening News"
      { regex: /^\d{1,2}\/\d{1,2}:\s/, desc: 'Bản tin phát sóng tổng hợp' },
    ];

    for (const item of definiteNotNewsPatterns) {
      if (item.regex.test(titleLower) || item.regex.test(urlLower)) {
        this.logger.log(`[NEWS FILTER] Loại trừ bài không phải News theo quy tắc "${item.desc}": "${titleClean}"`);
        return { isNews: false, reason: item.desc };
      }
    }

    // 2. Stage 2: AI Classification via DeepSeek / Gemini / OpenAI
    const settings = await this.getSettings();
    if (!settings.openaiKey && !settings.deepseekKey && !settings.geminiKey) {
      return { isNews: true, reason: 'Passed Stage 1 heuristic check (No AI key)' };
    }

    const systemPrompt = `You are a strict editorial gatekeeper for a US True Crime and Breaking News network.
Classify whether the article is genuine NEWS or NOT_NEWS.

CRITERIA:
- NEWS (isNews: true):
  * True crime, homicide, murders, assault, shootings, robbery, police investigations, arrests, trials, courtroom sentencing, prison/execution, death penalty.
  * Accidents & disasters: Plane, helicopter, jet, car, boat, train crashes; structural collapses, explosion, fires.
  * Emergency search & rescue operations, missing person searches, fraud/scam rings busted.
  * Weather & natural disasters: Fatal/devastating storms, landslides, floods, earthquakes, severe weather alerts affecting large areas.
  * Serious public safety incidents, official inquest findings, health/product recalls, major legal/government/policy rulings.
  * Notable sudden deaths, obituaries of well-known public figures/icons, or major US breaking national/local news of broad public interest.

- NOT_NEWS (isNews: false):
  * Animal / pet stories: Horse memorials, baby sea turtles, puppy/kitten rescue, animal tributes.
  * Reality TV & celebrity lifestyle/renovations: Amanda Owen, Yorkshire Farm, farmhouse renovations, dating apps, marriage/divorce.
  * Personal medical struggles / heartwarming recoveries without crime/disaster context: Lung transplants, Florrie Bark, TikTok cancer battles.
  * Sports gossip, on-field sports collisions/injuries, athlete retirement drama: Soccer collisions, jockey race falls, goalkeeper quitting.
  * Influencer / MMA drama & viral social media fame: Saba Lazishvili, wrestler viral sensation, follower counts.
  * Technology PR, promotions, humanoid robots, or humorous quirky stories.
  * Fictional moral stories / drama (e.g. "My son refused to pay for my funeral...").
  * Serialized or literary fiction: titles like "THE LAST ROTOR BEFORE THE FIRELINE", "THE DOOR THAT LEFT HER AMONG THE DEAD", "Part 3 — The Secret...". If the text reads like a narrative without a real dated event, named location and official source (police, court, officials), it is NOT_NEWS.
  * Inspirational profiles and personal journeys without a crime/disaster event: living with limb differences or disabilities, beauty pageant wins, self-love, parenting journeys.
  * TV programme listings / broadcast round-ups (e.g. "12/9: CBS Evening News").
  * Affiliate content ending in .hl.

Return JSON strictly:
{
  "isNews": boolean,
  "reason": "brief reason under 8 words"
}`;

    const snippet = (content || '').substring(0, 1000).replace(/\s+/g, ' ').trim();
    const userPrompt = `Title: ${titleClean}\nURL: ${url || 'N/A'}${snippet ? `\nSnippet: ${snippet}` : ''}`;

    try {
      if (settings.activeProvider === 'deepseek' && settings.deepseekKey) {
        const OpenAI = require('openai').default;
        const deepseek = new OpenAI({ apiKey: settings.deepseekKey, baseURL: 'https://api.deepseek.com' });
        const res = await deepseek.chat.completions.create({
          model: 'deepseek-chat',
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          temperature: 0.1,
          max_tokens: 150
        });
        const json = this.ztteam_safeParseJson(res.choices[0]?.message?.content || '{}');
        const isNews = json.isNews !== false;
        return { isNews, reason: json.reason || (isNews ? 'Confirmed News' : 'Non-news rejected') };
      } else if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        const text = await this.ztteam_callGeminiWithFallback(
          settings.geminiKey,
          `${systemPrompt}\n\n${userPrompt}`,
          { jsonMode: true, temperature: 0.1, maxTokens: 150 }
        );
        const json = this.ztteam_safeParseJson(text);
        const isNews = json.isNews !== false;
        return { isNews, reason: json.reason || (isNews ? 'Confirmed News' : 'Non-news rejected') };
      } else {
        const OpenAI = require('openai').default;
        const openai = new OpenAI({ apiKey: settings.openaiKey });
        const res = await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          temperature: 0.1,
          max_tokens: 150
        });
        const json = this.ztteam_safeParseJson(res.choices[0]?.message?.content || '{}');
        const isNews = json.isNews !== false;
        return { isNews, reason: json.reason || (isNews ? 'Confirmed News' : 'Non-news rejected') };
      }
    } catch (err: any) {
      this.logger.warn(`AI news classification error (${err.message}), fallback to true`);
      return { isNews: true, reason: 'AI classification fallback pass' };
    }
  }

  /**
   * Generate subtitles with precise timing synchronization.
   * Uses smart chunking (breaks on punctuation like commas and periods)
   * and calculates sentence durations using speech pause weights to match natural TTS audio timing.
   * @param script - Full text script
   * @param audioDuration - Total audio duration in seconds
   * @returns Array of subtitle entries with start, end, and text
   */
  ztteam_generateSubtitles(
    script: string,
    audioDuration: number,
  ): Array<{ start: number; end: number; text: string }> {
    /** Clean text and split into words */
    const cleanedScript = script.replace(/[\n\r]+/g, ' ').replace(/\s+/g, ' ').trim();
    const words = cleanedScript.split(' ').filter(w => w.length > 0);
    
    if (words.length === 0 || audioDuration <= 0) return [];

    const sentences: string[] = [];
    let currentChunk: string[] = [];

    for (const word of words) {
      currentChunk.push(word);
      /** Break chunk if:
       * 1. Reaches 6 words max (ideal for readable short video subtitles)
       * 2. Ends with comma/semicolon/colon when chunk has >= 3 words
       * 3. Ends with period/question/exclamation mark
       */
      const isSentenceEnd = /[.!?。]$/.test(word);
      const isClauseEnd = /[,;:，；:]$/.test(word) && currentChunk.length >= 3;
      const isMaxWords = currentChunk.length >= 6;

      if (isSentenceEnd || isClauseEnd || isMaxWords) {
        sentences.push(currentChunk.join(' '));
        currentChunk = [];
      }
    }
    if (currentChunk.length > 0) {
      sentences.push(currentChunk.join(' '));
    }

    if (sentences.length === 0) return [];

    /** 
     * Calculate speech weight for each sentence chunk:
     * - Base weight: 0.28s per word
     * - Character weight: 0.04s per character
     * - Comma/Clause pause weight: +0.35s
     * - Sentence end pause weight: +0.55s
     */
    const weights = sentences.map(text => {
      const wordCount = text.split(/\s+/).length;
      const charCount = text.length;
      const hasPause = /[,;:，；:]$/.test(text);
      const hasStop = /[.!?。]$/.test(text);

      let weight = (wordCount * 0.28) + (charCount * 0.04);
      if (hasPause) weight += 0.35;
      if (hasStop) weight += 0.55;

      return Math.max(0.6, weight);
    });

    const totalWeight = weights.reduce((sum, w) => sum + w, 0);

    let currentTime = 0;
    
    return sentences.map((text, i) => {
      const sentenceDuration = (weights[i] / totalWeight) * audioDuration;
      
      const start = Math.round(currentTime * 100) / 100;
      const end = Math.round((currentTime + sentenceDuration) * 100) / 100;
      
      currentTime = end;
      
      return { start, end, text: text.trim() };
    });
  }

  /**
   * Generate an ASS subtitle file content from subtitle data.
   * ASS format is used because FFmpeg renders it beautifully with custom fonts/colors.
   */
  ztteam_generateASSContent(
    subtitles: Array<{ start: number; end: number; text: string }>,
    videoY: number = 0,
    videoHeight: number = 1920,
    hookText?: string,
    subtitlesY?: number
  ): string {
    const formatTime = (seconds: number): string => {
      const h = Math.floor(seconds / 3600);
      const m = Math.floor((seconds % 3600) / 60);
      const s = Math.floor(seconds % 60);
      const cs = Math.round((seconds % 1) * 100);
      return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
    };

    /** Position subtitle based on subtitlesY or inside the video frame */
    const bottomOfVideo = videoY + videoHeight;
    /** For Alignment=8 (Top Center), MarginV is from the top! */
    const marginV = subtitlesY !== undefined ? subtitlesY : (bottomOfVideo + 40);
    const topMarginV = Math.max(120, videoY + 120);

    let ass = `[Script Info]
Title: ZTReel Subtitles
ScriptType: v4.00+
WrapStyle: 1
PlayResX: 1080
PlayResY: 1920

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Montserrat Black,60,&H0000FFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,0,2,8,40,40,${marginV},1
Style: Hook,Montserrat Black,70,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,0,3,8,40,40,${topMarginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

    if (hookText && subtitles.length > 0) {
      /** Show hook text for the first 5 seconds or until video ends */
      const hookEnd = formatTime(Math.min(5, subtitles[subtitles.length - 1].end));
      ass += `Dialogue: 1,0:00:00.00,${hookEnd},Hook,,0,0,0,,{\\b1\\c&H00FFFF&\\3c&H000000&}${hookText}\n`;
    }

    for (const sub of subtitles) {
      const durationSec = sub.end - sub.start;
      const words = sub.text.split(' ').filter(w => w.trim().length > 0);
      if (words.length === 0) continue;

      /** Fake karaoke effect: split duration equally among words */
      const wordDurationCs = Math.round((durationSec * 100) / words.length);
      const karaokeText = words.map(w => `{\\k${wordDurationCs}}${w}`).join(' ');

      ass += `Dialogue: 0,${formatTime(sub.start)},${formatTime(sub.end)},Default,,0,0,0,,${karaokeText}\n`;
    }

    return ass;
  }

  /** Mock script for development without API key */
  private ztteam_getMockScript(postContent: string): string {
    const firstSentence = postContent.split(/[.!?]/)[0]?.trim() || 'Tin tức nóng hổi';
    return `Bạn có biết? ${firstSentence}. Đây là thông tin bạn không nên bỏ lỡ. Theo dõi ngay để cập nhật thêm!`;
  }

  /**
   * Transcribe an audio file using OpenAI Whisper (Speech to Text)
   * @param audioPath - Path to the local MP3/WAV file
   * @returns The transcribed text
   */
  async ztteam_transcribeAudio(audioPath: string): Promise<string> {
    const settings = await this.getSettings();
    if (!settings.openaiKey) {
      throw new Error('Bạn chưa cấu hình OpenAI API Key để dùng Whisper.');
    }

    this.logger.log(`Transcribing audio: ${audioPath}`);
    const fs = require('fs');

    try {
      const OpenAI = require('openai').default;
      const openai = new OpenAI({ apiKey: settings.openaiKey.trim() });

      const transcription = await openai.audio.transcriptions.create({
        file: fs.createReadStream(audioPath),
        model: 'whisper-1',
        language: 'vi',
        prompt: 'Đây là một video TikTok tiếng Việt. Nếu có đoạn nhạc không lời hoặc im lặng, hãy bỏ qua và không ghi gì cả.',
        temperature: 0,
      });

      let text = transcription.text.trim();

      /** Basic filter for common Whisper hallucinations on silence/music */
      const hallucinations = ['Biên lơn thắng cô hồn', 'cảm ơn các bạn', 'đăng ký kênh', 'hẹn gặp lại', 'chúc các bạn', 'Amara.org'];
      for (const h of hallucinations) {
        if (text.toLowerCase().includes(h.toLowerCase()) && text.length < 50) {
          text = '';
        }
      }

      return text;
    } catch (error: any) {
      this.logger.error(`Error transcribing audio: ${error.message}`);
      throw new Error('Lỗi chuyển đổi giọng nói thành văn bản: ' + error.message);
    }
  }

  /**
   * Rewrite an original script (e.g. from TikTok) into a new, unique script for a Reel.
   * @param originalText - The transcribed text from original video
   * @param customPrompt - Optional custom instructions
   * @returns The generated script object
   */
  async ztteam_rewriteTikTokScript(
    originalText: string,
    customPrompt?: string | null,
  ): Promise<{ caption: string; hook: string; sub_voice: string }> {
    this.logger.log(`Rewriting TikTok script`);

    const settings = await this.getSettings();
    if (!settings.openaiKey && !settings.deepseekKey && !settings.geminiKey) {
      throw new Error('Chưa cấu hình API Key (OpenAI/Gemini/Deepseek) để viết lại kịch bản.');
    }

    const defaultSystemPrompt = `Bạn là chuyên gia Reup nội dung Video ngắn (Reel/TikTok) chuyên nghiệp.
Dưới đây là nội dung bóc băng từ một video TikTok của người khác. Nhiệm vụ của bạn là VIẾT LẠI (Rephrase) kịch bản này để làm một video mới.

QUY TẮC TUYỆT ĐỐI CẦN TUÂN THỦ:
- BÁM SÁT NỘI DUNG GỐC: Bạn PHẢI giữ nguyên ý nghĩa cốt lõi của bản gốc.
- NGẮN GỌN & GIẬT GÂN: Kịch bản mới phải mang hơi hướng kịch tính, giật gân, gây sốc nhẹ hoặc tò mò tột độ. Viết thật ngắn gọn, súc tích (khoảng 80 - 120 từ).
- CHỈ THAY ĐỔI CÂU TỪ: Hãy diễn đạt lại bằng từ đồng nghĩa, tuyệt đối không trùng lặp từ ngữ với bản gốc (để lách bản quyền).
- Hook (Câu đầu tiên) phải cực kỳ giật gân và thu hút.
- BẮT BUỘC Ở CUỐI VIDEO: Bạn phải thêm chính xác câu này vào cuối kịch bản: "Liên hệ với chúng tôi qua Zalo 0919901493 hoặc gọi trực tiếp để được hỗ trợ nhanh hơn".
- KHÔNG dùng emoji, hashtag, hay kí tự đặc biệt trong kịch bản giọng đọc (sub_voice).`;

    const systemPrompt = customPrompt ? customPrompt : defaultSystemPrompt;
    const promptWithRules = `${systemPrompt}

IMPORTANT: YOU MUST ALWAYS RETURN THE RESULT IN VIETNAMESE.
YOU MUST RETURN EXACTLY ONE JSON OBJECT WITH THE FOLLOWING STRUCTURE:
{
  "caption": "A catchy social media caption (with hashtags)",
  "hook": "A short, engaging text hook to display on the video",
  "sub_voice": "The spoken script for the voiceover. BẮT BUỘC PHẢI KẾT THÚC BẰNG CÂU LIÊN HỆ ZALO 0919901493."
}`;

    const userContent = `Original Script:\n\n${originalText.substring(0, 3000)}`;

    try {
      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        const text = await this.ztteam_callGeminiWithFallback(
          settings.geminiKey,
          `${promptWithRules}\n\n${userContent}`,
          { jsonMode: true, temperature: 0.8, maxTokens: 500 }
        );
        const jsonResult = JSON.parse(text || '{}');
        return {
          caption: jsonResult.caption || '',
          hook: jsonResult.hook || '',
          sub_voice: jsonResult.sub_voice || ''
        };
      } else {
        const OpenAI = require('openai').default;
        const isDeepseek = settings.activeProvider === 'deepseek' && settings.deepseekKey;
        const rawKey = isDeepseek ? settings.deepseekKey : settings.openaiKey;
        const apiKey = (rawKey || '').trim();
        const baseURL = isDeepseek ? 'https://api.deepseek.com' : undefined;
        const modelName = isDeepseek ? 'deepseek-chat' : 'gpt-4o-mini';

        const openai = new OpenAI({ apiKey, baseURL });
        const response = await openai.chat.completions.create({
          model: modelName,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: promptWithRules },
            { role: 'user', content: userContent },
          ],
          max_tokens: 500,
          temperature: 0.8,
        });

        const resultString = response.choices[0]?.message?.content?.trim() || '{}';
        const result = JSON.parse(resultString);

        return {
          caption: result.caption || '',
          hook: result.hook || '',
          sub_voice: result.sub_voice || ''
        };
      }
    } catch (error: any) {
      this.logger.error(`AI rewrite failed: ${error.message}`);
      throw new Error('Lỗi khi AI viết lại kịch bản: ' + error.message);
    }
  }

  /**
   * ZTTeam: Viết lại kịch bản câu chuyện cho Muse.ai khi bị từ chối
   * Dựa chính xác vào thông báo từ chối của Muse để khắc phục vi phạm,
   * bám sát nội dung gốc nhất có thể, nhưng chuyển sang phong cách điện ảnh an toàn 100%.
   */
  async ztteam_rewriteSafeStoryForMuse(originalContent: string, museFeedback: string): Promise<string> {
    const settings = await this.getSettings();
    if (!settings.openaiKey && !settings.geminiKey) {
      throw new Error('Chưa cấu hình API Key AI (OpenAI hoặc Gemini).');
    }

    const systemPrompt = `You are an elite Hollywood script doctor and video prompt specialist for Muse.ai.
A video generation request on Muse.ai was STRICTLY REJECTED with this message from Muse's safety filter:
"${museFeedback}"

Your mission is to rewrite the story into an engaging, dramatic 15-second cinematic teaser (3-4 sentences in English) that is 100% COMPLIANT with Muse's policy.

CRITICAL RULES:
1. ADAPT MUSE'S SUGGESTION:
   - Carefully read Muse's feedback: "${museFeedback}". If Muse suggested a safe alternative direction (e.g. starting a new life, emotional departure, uncovering a secret without mentioning divorce or papers), YOU MUST FULLY EMBRACE AND FOLLOW THAT DIRECTION.
2. ABSOLUTELY FORBIDDEN WORDS (DO NOT USE ANY OF THESE WORDS OR VARIATIONS):
   - NO: "backup", "backup husband", "backup spouse", "divorce", "divorced", "divorcing", "affair", "cheating", "ex", "ex-husband", "ex-wife", "mistress", "wife", "husband"
   - NO: "signed a document", "sign a document", "agreement", "papers", "contract", "lawsuit", "sue", "court", "defamation"
   - NO: "blood", "kill", "murder", "gun", "weapon", "crime", "dead", "corpse", "violence"
3. HOW TO CONVERT THE CONFLICT SAFELY:
   - Keep the main character's name (e.g. Matthew), the dramatic tension, the departure/flight to Australia, the clever plan, and the unexpected twist.
   - Frame the conflict as a dramatic personal parting of ways, a betrayal of trust, or a new beginning after heartbreak — NEVER mention marriage dissolution, backup husbands, or signing papers.
4. FORMAT: Output ONLY the 3-4 sentence English story ready for video generation narration. No quotes, no intro, no explanation.`;

    try {
      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        const text = await this.ztteam_callGeminiWithFallback(
          settings.geminiKey,
          `${systemPrompt}\n\nORIGINAL STORY:\n"""\n${originalContent}\n"""`,
          { temperature: 0.7, maxTokens: 350 }
        );
        return (text || '').trim();
      } else {
        const OpenAI = require('openai').default;
        const apiKey = (settings.openaiKey || '').trim();
        const openai = new OpenAI({ apiKey });

        const response = await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `ORIGINAL STORY:\n"""\n${originalContent}\n"""` },
          ],
          max_tokens: 350,
          temperature: 0.7,
        });

        return response.choices[0]?.message?.content?.trim() || originalContent;
      }
    } catch (e: any) {
      this.logger.error(`Error rewriting safe story for Muse: ${e.message}`);
      throw new Error(`Lỗi khi AI viết lại kịch bản an toàn: ${e.message}`);
    }
  }

  /**
   * ZTTeam: Tạo kịch bản Hook 3 đoạn cho Video Reel từ bài viết gốc
   * Bám sát 100% cốt truyện thực tế của bài viết, cực kỳ kịch tính, lôi cuốn
   * Tự động highlight từ khóa cảm xúc bằng thẻ <span class="hl">...</span>
   */
  async ztteam_generateReelHookStory(
    title: string,
    content: string,
  ): Promise<{ hookHtml: string; plainText: string; paragraphs: string[] }> {
    const cleanTitle = (title || '').replace(/<[^>]*>?/gm, '').trim();
    const cleanContent = (content || '').replace(/<[^>]*>?/gm, '').replace(/\s+/g, ' ').trim();

    const systemPrompt = `You are a master viral Facebook Reel copywriter.
Based strictly on the provided real story:
Title: "${cleanTitle}"
Story Details:
"${cleanContent.substring(0, 3000)}"

Task:
Write a viral, high-suspense 3-paragraph Hook in ENGLISH for a 10-second Facebook Reel.

CRITICAL REQUIREMENTS:
1. TRUTHFUL TO ORIGINAL STORY: Every fact must be based strictly on the provided story details. Do NOT make up fake, irrelevant names or events.
2. EXACTLY 3 DISTINCT PARAGRAPHS:
   - Paragraph 1: An electrifying, curiosity-inducing opening hook based on the core event.
   - Paragraph 2: The climax, shocking twist, or intense confrontation from the story.
   - Paragraph 3: A compelling cliffhanger question or tease that makes the viewer desperate to read the full story in the comments.
3. KEYWORD HIGHLIGHTS: In each paragraph, wrap 1 to 2 key phrases in <span class="hl">...</span> (e.g. <span class="hl">DNA test</span>, <span class="hl">secret room</span>).
4. TOTAL LENGTH: Keep between 65 to 85 words total across all 3 paragraphs. (Do NOT exceed 95 words so text fits elegantly on screen).
5. FORMAT OUTPUT: Return strictly 3 paragraphs separated by double line breaks. No titles, no numbering (like 1., 2.), no quotes, no markdown headers.`;

    try {
      const settings = await this.getSettings();
      let rawResponse = '';

      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        rawResponse = await this.ztteam_callGeminiWithFallback(
          settings.geminiKey,
          systemPrompt,
          { temperature: 0.75, maxTokens: 300 }
        );
      } else {
        const OpenAI = require('openai').default;
        const isDeepseek = settings.activeProvider === 'deepseek' && settings.deepseekKey;
        const rawKey = isDeepseek ? settings.deepseekKey : settings.openaiKey;
        const apiKey = (rawKey || '').trim();
        const baseURL = isDeepseek ? 'https://api.deepseek.com' : undefined;
        const modelName = isDeepseek ? 'deepseek-chat' : 'gpt-4o-mini';

        if (apiKey) {
          const openai = new OpenAI({ apiKey, baseURL });
          const response = await openai.chat.completions.create({
            model: modelName,
            messages: [
              { role: 'user', content: systemPrompt },
            ],
            max_tokens: 300,
            temperature: 0.75,
          });
          rawResponse = response.choices[0]?.message?.content || '';
        }
      }

      if (rawResponse && rawResponse.trim().length > 30) {
        /** Tách đoạn văn ưu tiên theo ngắt dòng kép, sau đó đến ngắt dòng đơn */
        let paragraphs = rawResponse
          .trim()
          .split(/\n\s*\n/)
          .map(p => p.trim())
          .filter(p => p.length > 0);

        /** Nếu không có ngắt dòng kép, thử tách theo ngắt dòng đơn */
        if (paragraphs.length < 2) {
          const singleLineSplits = rawResponse
            .trim()
            .split(/\n+/)
            .map(p => p.trim())
            .filter(p => p.length > 15);
          if (singleLineSplits.length >= 2) {
            paragraphs = singleLineSplits;
          }
        }

        /** Nếu vẫn chỉ có 1 đoạn văn nhưng nội dung dày dặn (> 80 ký tự), tự động chia theo câu hoặc giữ nguyên 1 đoạn hoàn chỉnh */
        if (paragraphs.length === 1 && paragraphs[0].length >= 30) {
          const sentences = paragraphs[0].match(/[^.!?]+[.!?]+(\s|$)/g);
          if (sentences && sentences.length >= 2) {
            const mid = Math.ceil(sentences.length / 2);
            paragraphs = [
              sentences.slice(0, mid).join('').trim(),
              sentences.slice(mid).join('').trim()
            ].filter(p => p.length > 0);
          }
        }

        if (paragraphs.length >= 1) {
          const finalParagraphs = paragraphs.slice(0, 3);
          const hookHtml = finalParagraphs.map(p => `<p>${p}</p>`).join('\n');
          const plainText = finalParagraphs.join('\n\n').replace(/<[^>]*>?/gm, '');
          return { hookHtml, plainText, paragraphs: finalParagraphs };
        }
      }

      throw new Error(`AI không thể tạo kịch bản hook đạt chuẩn chất lượng (Kết quả trả về rỗng hoặc quá ngắn dưới 30 ký tự).`);
    } catch (err: any) {
      this.logger.error(`AI hook generation failed: ${err.message}`);
      throw new Error(`Lỗi AI tạo Hook kịch tính: ${err.message}`);
    }
  }

  /**
   * ZTTeam: Định dạng nội dung câu chuyện cho Text Story Reel (9:16 Frosted Glass)
   * - Bao gồm 1 câu Hook mở đầu kịch tính trong ngoặc kép (Quote)
   * - Tiếp theo là 5-6 đoạn văn dày dặn (~250 - 280 từ) bám sát 100% cốt truyện gốc
   * - Tự động bọc từ khóa cao trào bằng <span class="hl">...</span>
   * - Lấp kín card 1575px, để trống đúng ~10% ở đáy màn hình
   */
  async ztteam_generateTextStoryCardContent(
    title: string,
    content: string,
  ): Promise<{ hookQuote: string; paragraphs: string[]; plainText: string }> {
    const cleanTitle = (title || '').replace(/<[^>]*>?/gm, '').trim();
    const cleanContent = (content || '').replace(/<[^>]*>?/gm, '').replace(/\s+/g, ' ').trim();

    const systemPrompt = `You are a master viral Facebook Story copywriter specializing in high-suspense Text Story Reels.
Based strictly on the provided real story:
Title: "${cleanTitle}"
Story Details:
"${cleanContent.substring(0, 4500)}"

Task:
Format and condense this real story into a dense, electrifying viral Text Story for a 9:16 vertical card.

CRITICAL REQUIREMENTS:
1. TRUTHFUL TO ORIGINAL: Every character, quote, and detail must come strictly from the provided story.
2. FIRST LINE: A dramatic, quote-based opening hook line (1 short sentence in quotation marks, e.g. "Get in the back, Lena. Paige needs your seat.")
3. STORY BODY: Exactly 5 or 6 paragraphs.
4. TOTAL LENGTH: Total word count across the body MUST be between 250 and 280 words so it fills the screen card completely without leaving empty space.
5. HIGHLIGHTS: In each paragraph, wrap 1 or 2 dramatic phrases or key quotes in <span class="hl">...</span>.
6. SUSPENSE CLIFFHANGER: End on an intense high-stakes moment or revelation that compels the viewer to read the rest in the comments.
7. FORMAT: Return the opening hook quote on line 1, followed by a blank line, followed by the 5-6 paragraphs separated by blank lines. No numbering, no markdown headers.`;

    try {
      const settings = await this.getSettings();
      let rawResponse = '';

      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        rawResponse = await this.ztteam_callGeminiWithFallback(
          settings.geminiKey,
          systemPrompt,
          { temperature: 0.75, maxTokens: 600 }
        );
      } else {
        const OpenAI = require('openai').default;
        const isDeepseek = settings.activeProvider === 'deepseek' && settings.deepseekKey;
        const rawKey = isDeepseek ? settings.deepseekKey : settings.openaiKey;
        const apiKey = (rawKey || '').trim();
        const baseURL = isDeepseek ? 'https://api.deepseek.com' : undefined;
        const modelName = isDeepseek ? 'deepseek-chat' : 'gpt-4o-mini';

        if (apiKey) {
          const openai = new OpenAI({ apiKey, baseURL });
          const response = await openai.chat.completions.create({
            model: modelName,
            messages: [
              { role: 'user', content: systemPrompt },
            ],
            max_tokens: 600,
            temperature: 0.75,
          });
          rawResponse = response.choices[0]?.message?.content || '';
        }
      }

      if (rawResponse && rawResponse.trim().length > 100) {
        const chunks = rawResponse
          .trim()
          .split(/\n\s*\n/)
          .map(p => p.trim())
          .filter(p => p.length > 0);

        if (chunks.length >= 4) {
          const hookQuote = chunks[0].replace(/^["'“”]+|["'“”]+$/g, '').trim();
          const paragraphs = chunks.slice(1);
          const plainText = paragraphs.join('\n\n').replace(/<[^>]*>?/gm, '');
          return {
            hookQuote: `“${hookQuote}”`,
            paragraphs,
            plainText,
          };
        }
      }
    } catch (err: any) {
      this.logger.warn(`AI text story generation warning: ${err.message}. Chuyển sang trích xuất trực tiếp.`);
    }

    /** ZTTeam: Fallback thông minh nếu AI lỗi hoặc không có API key - tự động trích xuất 260 từ từ nội dung gốc */
    return this.ztteam_fallbackTextStoryExtract(cleanTitle, cleanContent);
  }

  /**
   * ZTTeam: Thuật toán fallback trích xuất 250 - 280 từ trực tiếp từ bài viết gốc
   */
  private ztteam_fallbackTextStoryExtract(
    title: string,
    content: string,
  ): { hookQuote: string; paragraphs: string[]; plainText: string } {
    const hookQuote = title.length > 5 ? `“${title}”` : '“A Story You Need To Hear...”';
    const rawWords = content.split(/\s+/).filter(w => w.length > 0);
    const targetWords = rawWords.slice(0, 270);

    /** Chia 270 từ thành 5-6 đoạn */
    const paragraphCount = 5;
    const chunkSize = Math.ceil(targetWords.length / paragraphCount);
    const paragraphs: string[] = [];

    for (let i = 0; i < targetWords.length; i += chunkSize) {
      let pText = targetWords.slice(i, i + chunkSize).join(' ');
      /** Tự động bôi vàng từ khóa bằng regex trên một số từ/cụm từ cảm xúc */
      pText = pText.replace(/\b(husband|wife|marriage|hospital|police|secret|truth|money|million|house|car|lawyer|divorce|pain|tears|betrayal|revenge|company)\b/gi, (m) => `<span class="hl">${m}</span>`);
      paragraphs.push(pText);
    }

    const plainText = paragraphs.join('\n\n').replace(/<[^>]*>?/gm, '');
    return { hookQuote, paragraphs, plainText };
  }

  /**
   * ZTTeam: Sáng tạo prompt chuẩn cho Avatar (1:1) và Cover (16:9) bám sát chủ đề Story/News và chèn tên Page vào cả 2 ảnh
   */
  async ztteam_generateBrandingPrompts(params: {
    pageName: string;
    category?: string | null;
    siteUrl?: string | null;
    tags?: string[];
    recentTitles?: string[];
  }): Promise<{ avatarPrompt: string; coverPrompt: string; topic: string }> {
    const { pageName } = params;
    const titlesText = (params.recentTitles || []).join(' ').toLowerCase();
    const site = (params.siteUrl || '').toLowerCase();
    const pName = (pageName || '').toLowerCase();

    let topicDesc = 'compelling emotional storytelling, heartwarming human moments and life lessons';
    let visualStyle = 'cinematic warm lighting, emotional depth, rich storytelling atmosphere, 8k resolution, photorealistic';
    let topicName = 'Emotional Stories';

    if (
      site.includes('imsb.info') || site.includes('mv.imsb.info') ||
      titlesText.includes('police') || titlesText.includes('crime') || titlesText.includes('arrest') ||
      titlesText.includes('killed') || titlesText.includes('dies') || titlesText.includes('crash') ||
      pName.includes('news') || pName.includes('wire') || pName.includes('hub') || pName.includes('chronicle')
    ) {
      topicDesc = 'breaking news, investigative journalism, legal cases, and major world events';
      visualStyle = 'modern newsroom broadcast aesthetic, dramatic blue and titanium lighting, high-tech journalism studio, sharp contrast, 8k resolution, photorealistic';
      topicName = 'Breaking News & Crime';
    } else if (
      site.includes('an.imsb.info') || titlesText.includes('dog') || titlesText.includes('cat') ||
      titlesText.includes('rescue') || titlesText.includes('puppy') || titlesText.includes('kitten') ||
      titlesText.includes('horse') || pName.includes('pet') || pName.includes('paws') || pName.includes('animal')
    ) {
      topicDesc = 'heartwarming animal rescue, loyal pets, heroic wildlife encounters, and unconditional love';
      visualStyle = 'golden hour sunlight, deeply emotional animal portraiture, touching warmth, 8k resolution, photorealistic masterpiece';
      topicName = 'Animal Rescue & Pets';
    } else if (titlesText.includes('car') || titlesText.includes('racing') || titlesText.includes('supercar') || site.includes('car')) {
      topicDesc = 'automotive excellence, supercars, precision engineering, and road culture';
      visualStyle = 'sleek automotive studio lighting, carbon fiber accents, dynamic motion reflection, 8k resolution, photorealistic';
      topicName = 'Automotive & Cars';
    }

    const avatarPrompt = `Create an elite 1:1 square avatar profile picture for Facebook page "${pageName}". The theme is ${topicDesc}. Feature a bold iconic central emblem or character artwork representing this niche. Prominently and stylishly incorporate the exact brand name "${pageName}" in clean modern typography, ${visualStyle}.`;

    const coverPrompt = `Create a breathtaking cinematic 16:9 wide cover banner for Facebook page "${pageName}". The theme is ${topicDesc}. Wide panoramic composition with rich environmental storytelling. Elegantly integrate the exact page title "${pageName}" in bold, cinematic typography across the banner, ${visualStyle}.`;

    return {
      avatarPrompt,
      coverPrompt,
      topic: topicName,
    };
  }

  /**
   * ZTTeam: Tác vụ độc lập sinh Page Bio & About Description 100% tiếng Anh chuẩn bản ngữ theo chủ đề
   */
  async ztteam_generatePageDescription(params: {
    pageName: string;
    category?: string | null;
    siteUrl?: string | null;
    tags?: string[];
    recentTitles?: string[];
  }): Promise<{ bio: string; description: string; topic: string }> {
    const settings = await this.getSettings();
    const { pageName, category, siteUrl, tags, recentTitles } = params;

    const combinedContext = [
      `Page Name: ${pageName}`,
      category ? `Category: ${category}` : '',
      tags?.length ? `Tags: ${tags.join(', ')}` : '',
      siteUrl ? `Connected Website: ${siteUrl}` : '',
      recentTitles?.length ? `Recent Topics/Articles: ${recentTitles.slice(0, 5).join(' | ')}` : ''
    ].filter(Boolean).join('\n');

    const promptText = `You are an elite US social media strategist and brand copywriter.
Write an authentic, highly engaging Facebook Page "Bio" and "About/Description" in 100% Native American English for the following Facebook page:

${combinedContext}

REQUIREMENTS:
1. "bio": A short, catchy punchline under 100 characters (max 15 words) suitable for the Facebook mobile Bio section.
2. "description": 2-3 engaging, professional sentences (150 - 250 characters total) describing what viewers will find on this page, emphasizing trustworthiness and community.
3. 100% English only. Tone must perfectly fit the niche (e.g. serious/authoritative for breaking news, warm/inspiring for rescue stories).
4. Output STRICT JSON format only:
{
  "topic": "<brief 2-3 words niche name, e.g. Breaking News & Crime / Animal Rescue Stories>",
  "bio": "<bio text under 100 chars>",
  "description": "<about text 150-250 chars>"
}`;

    try {
      let rawJson = '';
      if (settings.activeProvider === 'gemini' && settings.geminiKey) {
        rawJson = await this.ztteam_callGeminiWithFallback(settings.geminiKey, promptText, {
          temperature: 0.7,
          jsonMode: true,
        });
      } else {
        const OpenAI = require('openai').default;
        const isDeepseek = settings.activeProvider === 'deepseek' && settings.deepseekKey;
        const rawKey = isDeepseek ? settings.deepseekKey : settings.openaiKey;
        const apiKey = (rawKey || '').trim();
        const baseURL = isDeepseek ? 'https://api.deepseek.com' : undefined;
        const modelName = isDeepseek ? 'deepseek-chat' : 'gpt-4o-mini';

        if (!apiKey) throw new Error(`Missing API Key for AI provider`);

        const openai = new OpenAI({ apiKey, baseURL });
        const response = await openai.chat.completions.create({
          model: modelName,
          messages: [{ role: 'user', content: promptText }],
          response_format: { type: 'json_object' },
          max_tokens: 300,
          temperature: 0.7,
        });
        rawJson = response.choices[0]?.message?.content?.trim() || '{}';
      }

      const parsed = JSON.parse(rawJson);
      return {
        topic: parsed.topic || 'Stories & Community',
        bio: (parsed.bio || `Welcome to ${pageName}. Inspiring stories and daily updates.`).slice(0, 100),
        description: (parsed.description || `${pageName} brings you the most compelling stories and community updates from around the world. Follow us to never miss an update!`).slice(0, 300),
      };
    } catch (err: any) {
      this.logger.error(`Error generating page description for ${pageName}: ${err.message}`);
      return {
        topic: 'Stories & Community',
        bio: `Real stories, daily moments, and inspiring updates. Welcome to ${pageName}!`.slice(0, 100),
        description: `Welcome to ${pageName}! We share compelling stories, daily updates, and memorable moments from across the world. Follow our page and join our growing community!`.slice(0, 255),
      };
    }
  }

  /**
   * ZTTeam: Vẽ ảnh chất lượng cao bằng OpenAI DALL-E 3 (Hỗ trợ tỉ lệ vuông 1:1 và ngang 16:9)
   */
  async ztteam_renderImageWithDallE(prompt: string, aspectRatio: '1:1' | '16:9' = '1:1'): Promise<{
    imageUrl: string;
    localPath: string;
  }> {
    const settings = await this.getSettings();
    const apiKey = (settings.openaiKey || process.env.OPENAI_API_KEY || '').trim();
    if (!apiKey) {
      throw new Error('Chưa cấu hình OPENAI_API_KEY trong hệ thống');
    }

    const OpenAI = require('openai').default;
    const openai = new OpenAI({ apiKey });

    /** Tự động chọn model hình ảnh phù hợp với tài khoản */
    let selectedModel = 'gpt-image-1';
    try {
      const list = await openai.models.list();
      const modelIds: string[] = list.data.map((m: any) => m.id);
      const candidates = ['gpt-image-1', 'gpt-image-1-mini', 'gpt-image-2', 'dall-e-3', 'dall-e-2'];
      const found = candidates.find(c => modelIds.includes(c));
      if (found) {
        selectedModel = found;
      }
    } catch (e: any) {
      this.logger.warn(`Không thể lấy danh sách models OpenAI, dùng mặc định: ${selectedModel}`);
    }

    /** Size mapping: DALL-E dùng 1024x1024 / 1792x1024, GPT-Image dùng 1024x1024 / 1536x1024 */
    let size = '1024x1024';
    if (aspectRatio === '16:9') {
      size = selectedModel.startsWith('dall-e') ? '1792x1024' : '1536x1024';
    }

    this.logger.log(`Calling OpenAI Image API (model: ${selectedModel}, size: ${size}) with prompt: ${prompt.substring(0, 80)}...`);

    const response = await openai.images.generate({
      model: selectedModel,
      prompt: prompt,
      n: 1,
      size: size,
    });

    const item = response.data?.[0];
    if (!item) {
      throw new Error('OpenAI không trả về kết quả hình ảnh');
    }

    /** Tải ảnh về lưu trữ cục bộ trong storage/branding */
    const fs = require('fs');
    const path = require('path');
    const { ztteam_getStorageRoot } = require('../common/ztteam_storage.util');
    const brandingDir = path.join(ztteam_getStorageRoot(), 'branding');
    fs.mkdirSync(brandingDir, { recursive: true });

    const filename = `dalle_${Date.now()}_${Math.random().toString(36).substring(7)}.png`;
    const localPath = path.join(brandingDir, filename);

    if (item.b64_json) {
      const buffer = Buffer.from(item.b64_json, 'base64');
      fs.writeFileSync(localPath, buffer);
    } else if (item.url) {
      const imgRes = await fetch(item.url);
      if (!imgRes.ok) {
        throw new Error(`Không thể tải ảnh từ OpenAI DALL-E 3: ${imgRes.statusText}`);
      }
      const arrayBuffer = await imgRes.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      fs.writeFileSync(localPath, buffer);
    } else {
      throw new Error('OpenAI không trả về url hoặc b64_json');
    }

    const publicUrl = `/storage/branding/${filename}`;
    return {
      imageUrl: publicUrl,
      localPath,
    };
  }
}
