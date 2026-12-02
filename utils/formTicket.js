'use strict';

/**
 * Googleフォーム連携（GAS + Discord Webhook）によるチケット自動作成機能の設定・処理。
 *
 * 全体フロー:
 *   1. /form で案内パネル（公開メッセージ＋「フォームを開く」ボタン）を設置（commands/form.js）
 *   2. ボタン押下時、押した人のDiscordユーザーIDを埋め込んだ事前入力URLを ephemeral で案内（interactions/handlers.js）
 *   3. 完成済みGoogleフォームの送信時トリガー（GAS）が、チケット希望が「はい」の回答のみ
 *      連携用チャンネルのWebhookへJSON文字列をPOST送信する
 *   4. 本Botが messageCreate で該当チャンネル・該当WebhookIDからの投稿のみを検知し、
 *      共通処理 createTicketChannelCore（interactions/handlers.js）を呼び出してチケットを作成する
 *
 * 低負荷設計:
 *   - 通常メッセージは index.js の messageCreate 冒頭で channelId / webhookId の単純比較のみ行い、
 *     一致しない場合は何もコストをかけずに他の処理へ進む（Web サーバーや Google API は一切呼ばない）
 */

// ─── ① 設定が必要な定数 ─────────────────────────────────────────
// 環境変数を優先し、未設定の場合は下記のデフォルト値（README参照）を使う。

/** 完成済みGoogleフォームのベースURL（viewform） */
const FORM_BASE_URL = process.env.FORM_BASE_URL
    || 'https://docs.google.com/forms/d/e/xxxxx/viewform';

/**
 * 事前入力パラメータ名（「DiscordユーザーID」の質問に対応する entry.xxxxxxxxx）。
 * フォームの「事前入力リンクを取得」機能で確認し、正しい entry.ID に置き換えること。
 */
const FORM_ENTRY_DISCORD_ID = process.env.FORM_ENTRY_DISCORD_ID || 'entry.xxxxxxxxx';

/**
 * （任意）サーバー名を事前入力したい場合の entry.ID。
 * 使わない場合は空文字のままでよい（事前入力されないだけで動作に影響しない）。
 */
const FORM_ENTRY_SERVER_NAME = process.env.FORM_ENTRY_SERVER_NAME || '';

/** システム連携用チャンネルID（GASからのWebhook投稿を監視する唯一のチャンネル） */
const FORM_TICKET_CHANNEL_ID = process.env.FORM_TICKET_CHANNEL_ID || '1572835763786227743';

/**
 * システム連携用WebhookのID。
 * Webhook URL `https://discord.com/api/webhooks/<WEBHOOK_ID>/<WEBHOOK_TOKEN>` の
 * `<WEBHOOK_ID>` 部分（数字のみ）を設定する。
 */
const FORM_TICKET_WEBHOOK_ID = process.env.FORM_TICKET_WEBHOOK_ID || '1572835856702767256';

/**
 * フォームの「対象サーバー」回答（文字列） → 実際のDiscordサーバー情報 のマッピング。
 * GAS側で複数選択（NSF PROJECTs / JYRAC 両方選択）時は "JYRAC" 1つにまとめて送信する想定。
 *
 * guildId: チケットを作成する対象サーバーのGuild ID
 * adminRoleId: チケットチャンネルに招待する対応ロールのID（情報部ロールなど）
 */
const SERVER_GUILD_MAP = {
    'NSF PROJECTs': {
        guildId: process.env.FORM_GUILD_ID_NSF || 'YOUR_NSF_PROJECTS_GUILD_ID',
        adminRoleId: process.env.FORM_ADMIN_ROLE_ID_NSF || 'YOUR_NSF_PROJECTS_IT_ROLE_ID',
    },
    'JYRAC': {
        guildId: process.env.FORM_GUILD_ID_JYRAC || 'YOUR_JYRAC_GUILD_ID',
        adminRoleId: process.env.FORM_ADMIN_ROLE_ID_JYRAC || 'YOUR_JYRAC_IT_ROLE_ID',
    },
};

/** チケットチャンネルに転記したい追加回答のラベル文字列をJSONキー名に変換する際の見出し */
const EXTRA_FIELD_LABEL = {
    detail: '依頼内容の詳細',
};

// ─── ② 事前入力URLの生成 ────────────────────────────────────────

/**
 * 「フォームを開く」ボタン押下時に案内する、事前入力済みGoogleフォームURLを生成する。
 * @param {string} discordUserId ボタンを押した本人のDiscordユーザーID
 * @param {string} [guildName] 実行したサーバー名（任意・事前入力したい場合のみ使用）
 * @returns {string}
 */
function buildFormPrefillUrl(discordUserId, guildName) {
    const params = new URLSearchParams();
    params.set(FORM_ENTRY_DISCORD_ID, discordUserId);
    if (FORM_ENTRY_SERVER_NAME && guildName) {
        params.set(FORM_ENTRY_SERVER_NAME, guildName);
    }
    const separator = FORM_BASE_URL.includes('?') ? '&' : '?';
    return `${FORM_BASE_URL}${separator}usp=pp_url&${params.toString()}`;
}

// ─── ③ Webhook投稿（GAS → Discord）の検知・チケット作成 ──────────

/**
 * index.js の messageCreate で「連携用チャンネル × 連携用Webhook」と判定された
 * メッセージ（＝GASが送信したJSON）だけを処理する。
 * 判定自体（channelId / webhookId の比較）は index.js 側で先に行うため、
 * ここでは呼び出された時点ですでに対象メッセージであることが前提。
 *
 * @param {import('discord.js').Message} message
 * @param {import('discord.js').Client} client
 * @param {import('firebase-admin').firestore.Firestore} db
 * @param {{ createTicketChannelCore: Function }} deps 循環require回避のため呼び出し元から注入
 */
async function handleFormTicketWebhookMessage(message, client, db, { createTicketChannelCore }) {
    let payload;
    try {
        payload = JSON.parse(message.content);
    } catch (e) {
        console.error('[form-ticket] JSON解析に失敗しました:', e.message, '/ content:', message.content?.slice(0, 200));
        return;
    }

    const { userId, server, ticketWanted, ...rest } = payload || {};

    if (!userId || !server) {
        console.error('[form-ticket] userId または server が含まれていません:', payload);
        return;
    }

    // GAS側で既に「チケット希望=はい」のみ送信する想定だが、念のため二重チェックする。
    // ticketWanted を送らない場合はチェックをスキップする。
    if (ticketWanted !== undefined && ticketWanted !== true && ticketWanted !== 'true' && ticketWanted !== 'はい') {
        return;
    }

    const mapping = SERVER_GUILD_MAP[server];
    if (!mapping || !mapping.guildId || mapping.guildId.startsWith('YOUR_')) {
        console.error(`[form-ticket] サーバー名 "${server}" に対応するGuild設定が見つかりません。SERVER_GUILD_MAP を確認してください。`);
        return;
    }

    let guild;
    try {
        guild = await client.guilds.fetch(mapping.guildId);
    } catch (e) {
        console.error(`[form-ticket] Guild (${mapping.guildId}) の取得に失敗しました:`, e.message);
        return;
    }

    // チケット内に転記する追加の回答内容（依頼内容の詳細など）をEmbedフィールドへ変換
    const extraFields = Object.entries(rest)
        .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
        .slice(0, 20) // Embedフィールド上限（25）を超えないよう安全マージンを確保
        .map(([key, value]) => ({
            name: EXTRA_FIELD_LABEL[key] || key,
            value: String(value).slice(0, 1000),
        }));

    await createTicketChannelCore(guild, db, {
        ticketUserId: String(userId),
        adminRoleId: mapping.adminRoleId,
        panelDesc: 'フォームからのご依頼を受け付けました。担当者が来るのを今しばらくお待ちください。',
        extraFields,
        sourceLabel: 'Googleフォーム自動連携',
    });
}

module.exports = {
    buildFormPrefillUrl,
    handleFormTicketWebhookMessage,
    SERVER_GUILD_MAP,
    FORM_TICKET_CHANNEL_ID,
    FORM_TICKET_WEBHOOK_ID,
    FORM_BASE_URL,
    FORM_ENTRY_DISCORD_ID,
    FORM_ENTRY_SERVER_NAME,
};
