'use strict';

// /ip-allow: 特定のサーバーで、特定のロールを持つ人に、ゲートを 12 時間通れるようにするリンクを渡す。
//
// 環境変数（Render。秘密ではない）:
//   GATE_GUILD_ID   使えるサーバーの ID
//   GATE_ROLE_ID    必要なロールの ID
//   GATE_ALLOW_URL  gate-allow Worker の URL（例 https://gate-allow.jyrac.stki.org）
// どれかが空なら、何もしない（「設定されていません」と返す）。
//
// Bot は、リンクに署名して返すだけ。IP の登録は、本人がリンクを開いた端末から、Worker が行う。
// Bot は、外から受ける口も、DB の資格情報も持たない。

const { MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const { sendLog } = require('../utils/permissions');
const { createGateAllowLink, GRANT_TTL_SEC } = require('../utils/gateAllow');

const COOLDOWN_MS = 30 * 1000;
const lastIssued = new Map(); // userId → 発行した時刻（ms）

async function handleIpAllowCommand(interaction, db) {
    if (interaction.commandName !== 'ip-allow') return false;

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guildId = process.env.GATE_GUILD_ID;
    const roleId = process.env.GATE_ROLE_ID;
    const baseUrl = process.env.GATE_ALLOW_URL;
    if (!guildId || !roleId || !baseUrl) {
        await interaction.editReply('❌ このコマンドは設定されていません（情報部にお知らせください）。');
        return true;
    }

    if (!interaction.inGuild() || interaction.guildId !== guildId || !interaction.guild) {
        await interaction.editReply('❌ このコマンドは、このサーバーでは使えません。');
        return true;
    }

    // ロールは、キャッシュではなく、毎回 Discord から最新を取る（外された直後に使えないように）
    let member;
    try {
        member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    } catch (e) {
        console.error('[ip-allow] メンバー情報の取得に失敗:', e.message);
        await interaction.editReply('❌ メンバー情報を確認できませんでした。少し待ってから、もう一度お試しください。');
        return true;
    }
    if (!member.roles.cache.has(roleId)) {
        await interaction.editReply('❌ このコマンドを使う権限がありません。');
        return true;
    }

    const now = Date.now();
    const last = lastIssued.get(interaction.user.id) ?? 0;
    if (now - last < COOLDOWN_MS) {
        const wait = Math.ceil((COOLDOWN_MS - (now - last)) / 1000);
        await interaction.editReply(`⏳ ${wait} 秒ほど待ってから、もう一度お試しください。`);
        return true;
    }

    let link;
    try {
        link = await createGateAllowLink({ userId: interaction.user.id, guildId, baseUrl });
    } catch (e) {
        console.error('[ip-allow] リンクの作成に失敗:', e.message);
        await interaction.editReply('❌ リンクを作れませんでした。少し待ってから、もう一度お試しください。');
        return true;
    }
    lastIssued.set(interaction.user.id, now);

    const hours = Math.round(GRANT_TTL_SEC / 3600);
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('このネットワークを許可する').setURL(link.url),
    );
    await interaction.editReply({
        content:
            `🌐 **許可したい端末**で、下のボタンからページを開き、「許可する」を押してください。\n` +
            `・リンクの期限: <t:${link.exp}:R>（1 回だけ使えます）\n` +
            `・許可される期間: ${hours} 時間（IPv4 は /32、IPv6 は /64）\n` +
            `・リンクは、ほかの人に渡さないでください。`,
        components: [row],
    });

    const embed = new EmbedBuilder()
        .setTitle('🌐 ゲート許可リンクの発行')
        .addFields(
            { name: '使用者', value: `${interaction.user}`, inline: true },
            { name: 'リンクの期限', value: `<t:${link.exp}:T>`, inline: true },
        )
        .setColor(0x009AA6)
        .setTimestamp();
    await sendLog(interaction.guild, embed, db);
    return true;
}

module.exports = { handleIpAllowCommand };
