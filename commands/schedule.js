'use strict';

const {
    ModalBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
} = require('discord.js');
const { sendCommandLog } = require('../utils/permissions');
const {
    MAX_CANDIDATES,
    PAGE_SIZE,
    MARKS,
    parseCandidates,
    pageCount,
    createSchedule,
    getSchedule,
    setSchedulePage,
    setScheduleAnswer,
    closeSchedule,
    buildScheduleEmbed,
    buildPersonalEmbed,
} = require('../utils/schedule');

/**
 * 公開パネルのコンポーネント（プルダウン + ページ送り/締め切りボタン）
 */
function buildPanelComponents(messageId, data) {
    if (data.closed) return [];

    const total = pageCount(data.candidates.length);
    const page = Math.min(data.page ?? 0, total - 1);
    const start = page * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, data.candidates.length);

    const options = [];
    for (let i = start; i < end; i++) {
        options.push({ label: `${i + 1}. ${data.candidates[i]}`.slice(0, 100), value: String(i) });
    }

    const select = new StringSelectMenuBuilder()
        .setCustomId(`sch_sel_${messageId}`)
        .setPlaceholder('回答する日程を選んでください')
        .addOptions(options);

    const buttons = [];
    if (total > 1) {
        buttons.push(
            new ButtonBuilder().setCustomId(`sch_pg_${messageId}_${page - 1}`).setLabel('◀ 前へ').setStyle(ButtonStyle.Primary).setDisabled(page <= 0),
            new ButtonBuilder().setCustomId(`sch_noop_${messageId}`).setLabel(`${page + 1} / ${total}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
            new ButtonBuilder().setCustomId(`sch_pg_${messageId}_${page + 1}`).setLabel('次へ ▶').setStyle(ButtonStyle.Primary).setDisabled(page >= total - 1),
        );
    }
    buttons.push(new ButtonBuilder().setCustomId(`sch_close_${messageId}`).setLabel('🔒 締め切る（作成者のみ）').setStyle(ButtonStyle.Secondary));

    return [
        new ActionRowBuilder().addComponents(select),
        new ActionRowBuilder().addComponents(...buttons),
    ];
}

/**
 * 本人用（ephemeral）の回答パネルのコンポーネント（⭕🔺❌ + 前後の日程移動）
 */
function buildPersonalComponents(messageId, data, index, userId) {
    const mine = data.responses?.[userId]?.answers?.[index] ?? null;
    const style = (key, base) => (mine === key ? base : ButtonStyle.Secondary);
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`sch_ans_o_${messageId}_${index}`).setLabel('⭕ 参加').setStyle(style('o', ButtonStyle.Success)),
            new ButtonBuilder().setCustomId(`sch_ans_s_${messageId}_${index}`).setLabel('🔺 未定').setStyle(style('s', ButtonStyle.Primary)),
            new ButtonBuilder().setCustomId(`sch_ans_x_${messageId}_${index}`).setLabel('❌ 不可').setStyle(style('x', ButtonStyle.Danger)),
        ),
        new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`sch_nav_${messageId}_${index - 1}`).setLabel('◀ 前の日程').setStyle(ButtonStyle.Secondary).setDisabled(index <= 0),
            new ButtonBuilder().setCustomId(`sch_nav_${messageId}_${index + 1}`).setLabel('次の日程 ▶').setStyle(ButtonStyle.Secondary).setDisabled(index >= data.candidates.length - 1),
        ),
    ];
}

/** 公開パネルを最新状態に更新する（失敗しても無視） */
async function refreshPublicPanel(interaction, messageId, data) {
    try {
        const channel = await interaction.client.channels.fetch(data.channelId);
        const msg = await channel.messages.fetch(messageId);
        await msg.edit({ embeds: [buildScheduleEmbed(data)], components: buildPanelComponents(messageId, data) });
    } catch (e) {
        console.error('[schedule] パネル更新失敗:', e.message);
    }
}

/**
 * /schedule コマンドを処理する（日程調整パネルを作るモーダルを表示する）
 */
async function handleScheduleCommand(interaction) {
    if (interaction.commandName !== 'schedule') return false;

    const modal = new ModalBuilder()
        .setCustomId('schedule_modal')
        .setTitle('日程調整パネル作成');

    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('sch_title')
                .setLabel('調整の件名')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('例: 8月の飲み会の日程')
                .setRequired(true)
                .setMaxLength(100)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('sch_candidates')
                .setLabel(`候補日（1行に1件、最大${MAX_CANDIDATES}件）`)
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('8/10(土) 19:00\n8/11(日) 20:00\n8/12(月) 21:00')
                .setRequired(true)
                .setMaxLength(4000)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('sch_deadline')
                .setLabel('回答締切（任意）')
                .setStyle(TextInputStyle.Short)
                .setRequired(false)
                .setMaxLength(100)
        )
    );

    await interaction.showModal(modal);
    return true;
}

/**
 * schedule_modal の送信内容を処理し、公開パネルを作成する
 */
async function handleScheduleModal(interaction, db) {
    if (interaction.customId !== 'schedule_modal') return false;

    const title = interaction.fields.getTextInputValue('sch_title');
    const deadline = interaction.fields.getTextInputValue('sch_deadline')?.trim() || null;
    const candidates = parseCandidates(interaction.fields.getTextInputValue('sch_candidates'));

    if (candidates.length === 0) {
        await interaction.editReply('❌ 候補日を1件以上入力してください。');
        return true;
    }

    const data = {
        guildId: interaction.guild.id,
        channelId: interaction.channel.id,
        creatorId: interaction.user.id,
        title,
        deadline,
        candidates,
        responses: {},
        closed: false,
        page: 0,
    };

    const sentMessage = await interaction.channel.send({ embeds: [buildScheduleEmbed(data)] });
    await createSchedule(db, sentMessage.id, data);
    await sentMessage.edit({ components: buildPanelComponents(sentMessage.id, data) });

    await interaction.editReply(
        `✅ 日程調整パネルを作成しました（${candidates.length}日程 / ${pageCount(candidates.length)}ページ）: ${sentMessage.url}`
    );
    sendCommandLog(interaction, 'schedule', db);
    return true;
}

/**
 * プルダウンで日程が選ばれたとき、本人にだけ見える回答パネルを表示する
 */
async function handleScheduleSelect(interaction, db) {
    if (!interaction.customId.startsWith('sch_sel_')) return false;

    const messageId = interaction.customId.replace('sch_sel_', '');
    const data = await getSchedule(db, messageId);
    if (!data) {
        await interaction.reply({ content: '❌ このパネルの情報が見つかりませんでした。', flags: MessageFlags.Ephemeral });
        return true;
    }
    if (data.closed) {
        await interaction.reply({ content: '🔒 この日程調整は締め切られています。', flags: MessageFlags.Ephemeral });
        return true;
    }

    const index = parseInt(interaction.values[0], 10);
    if (!(index >= 0 && index < data.candidates.length)) {
        await interaction.reply({ content: '❌ 日程が見つかりませんでした。', flags: MessageFlags.Ephemeral });
        return true;
    }

    // 公開メッセージ側のプルダウンの選択状態をリセットするため、パネルを再描画する
    await interaction.update({ embeds: [buildScheduleEmbed(data)], components: buildPanelComponents(messageId, data) });
    await interaction.followUp({
        embeds: [buildPersonalEmbed(data, index, interaction.user.id)],
        components: buildPersonalComponents(messageId, data, index, interaction.user.id),
        flags: MessageFlags.Ephemeral,
    });
    return true;
}

/**
 * パネルのボタン（ページ送り / 締め切り / 回答 / 日程移動）を処理する
 */
async function handleScheduleButton(interaction, db) {
    const { customId } = interaction;
    if (!customId.startsWith('sch_')) return false;

    const notFound = () => interaction.reply({ content: '❌ このパネルの情報が見つかりませんでした。', flags: MessageFlags.Ephemeral });

    // ページ送り（公開パネル）
    let m = customId.match(/^sch_pg_(\d+)_(\d+)$/);
    if (m) {
        const [, messageId, pageStr] = m;
        const data = await getSchedule(db, messageId);
        if (!data) { await notFound(); return true; }
        data.page = Math.max(0, Math.min(parseInt(pageStr, 10), pageCount(data.candidates.length) - 1));
        await setSchedulePage(db, messageId, data.page);
        await interaction.update({ embeds: [buildScheduleEmbed(data)], components: buildPanelComponents(messageId, data) });
        return true;
    }

    // 締め切る
    m = customId.match(/^sch_close_(\d+)$/);
    if (m) {
        const messageId = m[1];
        const data = await getSchedule(db, messageId);
        if (!data) { await notFound(); return true; }
        if (interaction.user.id !== data.creatorId) {
            await interaction.reply({ content: '❌ この日程調整を締め切れるのは作成者のみです。', flags: MessageFlags.Ephemeral });
            return true;
        }
        await closeSchedule(db, messageId);
        data.closed = true;
        await interaction.update({ embeds: [buildScheduleEmbed(data)], components: [] });
        return true;
    }

    // 本人用パネルでの日程移動
    m = customId.match(/^sch_nav_(\d+)_(\d+)$/);
    if (m) {
        const [, messageId, idxStr] = m;
        const data = await getSchedule(db, messageId);
        if (!data) { await notFound(); return true; }
        const index = Math.max(0, Math.min(parseInt(idxStr, 10), data.candidates.length - 1));
        await interaction.update({
            embeds: [buildPersonalEmbed(data, index, interaction.user.id)],
            components: buildPersonalComponents(messageId, data, index, interaction.user.id),
        });
        return true;
    }

    // 回答（⭕/🔺/❌）
    m = customId.match(/^sch_ans_(o|s|x)_(\d+)_(\d+)$/);
    if (m) {
        const [, markKey, messageId, idxStr] = m;
        const index = parseInt(idxStr, 10);
        const data = await getSchedule(db, messageId);
        if (!data) { await notFound(); return true; }
        if (data.closed) {
            await interaction.update({ content: '🔒 この日程調整は締め切られています。', embeds: [], components: [] });
            return true;
        }
        if (!(index >= 0 && index < data.candidates.length)) { await notFound(); return true; }

        await setScheduleAnswer(db, messageId, interaction.user.id, interaction.user.username, index, markKey);
        const updated = await getSchedule(db, messageId);

        await interaction.update({
            content: `✅ 「${data.candidates[index]}」を ${MARKS[markKey]} で記録しました。`,
            embeds: [buildPersonalEmbed(updated, index, interaction.user.id)],
            components: buildPersonalComponents(messageId, updated, index, interaction.user.id),
        });
        await refreshPublicPanel(interaction, messageId, updated);
        return true;
    }

    // ページ番号表示ボタンなど（無効化済み）
    return customId.startsWith('sch_noop_');
}

module.exports = { handleScheduleCommand, handleScheduleModal, handleScheduleSelect, handleScheduleButton };
