'use strict';

const fs = require('fs');
const path = require('path');
const {
    EmbedBuilder,
    AttachmentBuilder,
    PermissionFlagsBits,
    ChannelType,
    GuildPremiumTier,
} = require('discord.js');
const {
    fetchAllMessages,
    formatMessagesToText,
    formatCategoryToText,
    splitTextByByteSize,
} = require('../utils/export');
const { sendLog, sendCommandLog } = require('../utils/permissions');

/**
 * サーバーのブーストレベルに応じた1メッセージあたりの安全サイズ上限（バイト）を返す
 * @param {import('discord.js').Guild|null} guild
 * @returns {number}
 */
function getSafeUploadLimitBytes(guild) {
    if (guild?.premiumTier === GuildPremiumTier.Tier3) return 95 * 1024 * 1024;
    if (guild?.premiumTier === GuildPremiumTier.Tier2) return 48 * 1024 * 1024;
    return Math.floor(9.5 * 1024 * 1024); // 無料サーバー（10MB上限）向けに余裕を持たせる
}

/**
 * テキストをサイズに応じて自動分割し、一時ファイル生成〜Discord送信〜ローカル削除までを一括処理する
 */
async function sendExportedText(interaction, { text, baseName, summaryMessage, tmpDir }) {
    const maxBytes = getSafeUploadLimitBytes(interaction.guild);
    const chunks = splitTextByByteSize(text, maxBytes);
    const timestamp = Date.now();
    const createdPaths = [];

    try {
        const attachments = chunks.map((chunk, idx) => {
            const filename = chunks.length === 1
                ? `${baseName}_${timestamp}.txt`
                : `${baseName}_${timestamp}_part${idx + 1}.txt`;
            const filepath = path.join(tmpDir, filename);
            fs.writeFileSync(filepath, chunk, 'utf-8');
            createdPaths.push(filepath);
            return new AttachmentBuilder(filepath, { name: filename });
        });

        const splitNote = chunks.length > 1
            ? `\n📄 ファイルサイズ上限のため **${chunks.length} ファイル**に自動分割しました。`
            : '';

        // Discordの1メッセージあたり最大10ファイル制限に対応
        const firstBatch = attachments.slice(0, 10);
        await interaction.editReply({
            content: `${summaryMessage}${splitNote}`,
            files: firstBatch,
        });

        // 11ファイル以上になった場合は followUp で残りを送信
        for (let i = 10; i < attachments.length; i += 10) {
            const batch = attachments.slice(i, i + 10);
            const endIdx = Math.min(i + 10, attachments.length);
            await interaction.followUp({
                content: `📎 分割ファイル続き (${i + 1}〜${endIdx} / ${attachments.length})`,
                files: batch,
                flags: 64,
            });
        }

        return chunks.length;
    } finally {
        for (const p of createdPaths) {
            if (fs.existsSync(p)) {
                fs.unlinkSync(p);
            }
        }
    }
}

/**
 * /export コマンドを処理する
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {import('firebase-admin').firestore.Firestore} db
 * @returns {Promise<boolean>}
 */
async function handleExportCommand(interaction, db) {
    if (interaction.commandName !== 'export') return false;

    const { options } = interaction;
    const targetCategory = options.getChannel('category');
    const targetChannel  = options.getChannel('channel') || interaction.channel;
    const limit  = options.getInteger('limit') ?? null;
    const before = options.getString('before') || undefined;
    const after  = options.getString('after')  || undefined;

    const tmpDir = '/tmp/discord-export';
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

    // ─── カテゴリー指定時の処理 ──────────────────────────────
    if (targetCategory) {
        if (targetCategory.type !== ChannelType.GuildCategory) {
            await interaction.editReply('❌ `category` にはカテゴリーチャンネルを指定してください。');
            return true;
        }

        const textChannels = [...targetCategory.children.cache.values()]
            .filter((ch) => ch.isTextBased() && !ch.isVoiceBased())
            .sort((a, b) => a.position - b.position);

        if (textChannels.length === 0) {
            await interaction.editReply('⚠️ 指定されたカテゴリー内にテキストチャンネルがありません。');
            return true;
        }

        const limitLabel = limit !== null ? `各チャンネル最大 ${limit} 件` : '全件';
        await interaction.editReply(
            `⏳ カテゴリー **${targetCategory.name}**（全 ${textChannels.length} チャンネル）のメッセージを取得中... (${limitLabel})`
        );

        try {
            const channelEntries = [];
            const skippedChannels = [];

            for (let i = 0; i < textChannels.length; i++) {
                const ch = textChannels[i];
                const perms = ch.permissionsFor(interaction.guild.members.me);

                if (!perms || !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
                    skippedChannels.push(`#${ch.name}`);
                    continue;
                }

                await interaction.editReply(
                    `⏳ 取得中 (${i + 1}/${textChannels.length}): **#${ch.name}** ...`
                ).catch(() => {});

                const messages = await fetchAllMessages(ch, { limit, before, after });
                channelEntries.push({ channel: ch, messages });
            }

            if (channelEntries.length === 0) {
                await interaction.editReply('❌ 読み取り権限のあるテキストチャンネルがありませんでした。');
                return true;
            }

            const totalCount = channelEntries.reduce((sum, e) => sum + e.messages.length, 0);
            if (totalCount === 0) {
                await interaction.editReply('⚠️ 取得できるメッセージがありませんでした。');
                return true;
            }

            const text = formatCategoryToText(channelEntries, targetCategory, interaction.guild);
            const safeCatName = targetCategory.name.replace(/[\\/:*?"<>|]/g, '_');
            const skipNote = skippedChannels.length > 0
                ? `\n⚠️ 権限不足のためスキップ: ${skippedChannels.join(', ')}`
                : '';

            const fileCount = await sendExportedText(interaction, {
                text,
                baseName: `export_category_${safeCatName}`,
                summaryMessage: `✅ カテゴリー **${targetCategory.name}**（${channelEntries.length} チャンネル）から合計 **${totalCount} 件**のメッセージをエクスポートしました。${skipNote}`,
                tmpDir,
            });

            const logEmbed = new EmbedBuilder()
                .setTitle('📤 カテゴリーエクスポートログ')
                .addFields(
                    { name: '使用者',       value: `${interaction.user}`,                    inline: true },
                    { name: '使用コマンド', value: '/export (category)',                   inline: true },
                    { name: '日時',         value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
                    { name: 'カテゴリー',   value: `**${targetCategory.name}**`,           inline: true },
                    { name: '取得件数',     value: `${totalCount} 件 (${channelEntries.length} ch / ${fileCount} ファイル)`, inline: true }
                )
                .setColor(0x1ABC9C)
                .setTimestamp();
            sendLog(interaction.guild, logEmbed, db);

        } catch (err) {
            console.error('カテゴリーエクスポートエラー:', err);
            await interaction.editReply(`❌ エラーが発生しました: \`${err.message}\``);
        }

        sendCommandLog(interaction, 'export', db);
        return true;
    }

    // ─── 単一チャンネル指定時の処理 ──────────────────────────
    if (!targetChannel.isTextBased()) {
        await interaction.editReply('❌ テキストチャンネルのみエクスポート可能です。');
        return true;
    }

    const perms = targetChannel.permissionsFor(interaction.guild.members.me);
    if (!perms.has(PermissionFlagsBits.ReadMessageHistory)) {
        await interaction.editReply('❌ Botにメッセージ履歴の読み取り権限がありません。');
        return true;
    }

    try {
        const limitLabel = limit !== null ? `最大 ${limit} 件` : '全件';
        await interaction.editReply(`⏳ **#${targetChannel.name}** のメッセージを取得中... (${limitLabel})`);

        const messages = await fetchAllMessages(targetChannel, { limit, before, after });

        if (messages.length === 0) {
            await interaction.editReply('⚠️ 取得できるメッセージがありませんでした。');
            return true;
        }

        const text = formatMessagesToText(messages, targetChannel, interaction.guild);
        const safeChName = targetChannel.name.replace(/[\\/:*?"<>|]/g, '_');

        const fileCount = await sendExportedText(interaction, {
            text,
            baseName: `export_${safeChName}`,
            summaryMessage: `✅ **#${targetChannel.name}** から **${messages.length} 件**のメッセージをエクスポートしました。`,
            tmpDir,
        });

        const logEmbed = new EmbedBuilder()
            .setTitle('📤 エクスポートログ')
            .addFields(
                { name: '使用者',     value: `${interaction.user}`,                    inline: true },
                { name: '使用コマンド', value: '/export',                              inline: true },
                { name: '日時',       value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
                { name: 'チャンネル', value: `${targetChannel}`,                       inline: true },
                { name: '取得件数',   value: `${messages.length} 件 (${fileCount} ファイル)`, inline: true }
            )
            .setColor(0x1ABC9C)
            .setTimestamp();
        sendLog(interaction.guild, logEmbed, db);

    } catch (err) {
        console.error('エクスポートエラー:', err);
        await interaction.editReply(`❌ エラーが発生しました: \`${err.message}\``);
    }

    sendCommandLog(interaction, 'export', db);
    return true;
}

module.exports = { handleExportCommand };
