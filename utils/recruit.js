'use strict';

const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
} = require('discord.js');

const COLLECTION = 'event_recruits';

/**
 * 募集データをFirestoreに保存
 */
async function createRecruitSession(db, messageId, data) {
    await db.collection(COLLECTION).doc(messageId).set({
        ...data,
        participants: [], // 参加者ID配列
        waitlist: [],     // 補欠（キャンセル待ち）ID配列
        closed: false,
        createdAt: Date.now(),
    });
}

/**
 * 募集データを取得
 */
async function getRecruitSession(db, messageId) {
    const doc = await db.collection(COLLECTION).doc(messageId).get();
    if (!doc.exists) return null;
    return { id: doc.id, ...doc.data() };
}

/**
 * 募集データを更新
 */
async function updateRecruitSession(db, messageId, partial) {
    await db.collection(COLLECTION).doc(messageId).set(partial, { merge: true });
}

/**
 * 募集パネルの Embed と Button を構築
 */
function buildRecruitPayload(session) {
    const {
        hostId,
        title,
        dateTime,
        maxSlots,
        description,
        participants = [],
        waitlist = [],
        closed = false,
    } = session;

    const hasLimit = typeof maxSlots === 'number' && maxSlots > 0;
    const isFull = hasLimit && participants.length >= maxSlots;

    // ステータス判定
    let statusText = '🟢 募集中';
    let color = 0x2ECC71;
    if (closed) {
        statusText = '🔒 募集終了';
        color = 0x95A5A6;
    } else if (isFull) {
        statusText = '🈵 満員（キャンセル待ち受付中）';
        color = 0xE67E22;
    }

    const countLabel = hasLimit
        ? `${participants.length} / ${maxSlots} 名`
        : `${participants.length} 名（定員なし）`;

    const participantList = participants.length > 0
        ? participants.map((uid, idx) => `${idx + 1}. <@${uid}>`).join('\n')
        : 'まだ参加者はいません';

    const embed = new EmbedBuilder()
        .setTitle(`📣 ${title}`)
        .setDescription(description || '参加希望の方は下のボタンから登録してください！')
        .addFields(
            { name: '🗓️ 開催日時', value: dateTime || '未定', inline: true },
            { name: '👑 主催者', value: `<@${hostId}>`, inline: true },
            { name: '📊 ステータス', value: `${statusText}（${countLabel}）`, inline: false },
            { name: '👥 参加者一覧', value: participantList, inline: false }
        )
        .setColor(color)
        .setTimestamp();

    if (waitlist.length > 0) {
        const waitText = waitlist.map((uid, idx) => `${idx + 1}. <@${uid}>`).join('\n');
        embed.addFields({ name: '⏳ 補欠（キャンセル待ち）', value: waitText, inline: false });
    }

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('rec_join')
            .setLabel(isFull && !closed ? '補欠登録 / 取消' : '参加する / 取消')
            .setStyle(ButtonStyle.Success)
            .setDisabled(closed),
        new ButtonBuilder()
            .setCustomId('rec_remind')
            .setLabel('参加者へ通知')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId('rec_toggle')
            .setLabel(closed ? '募集再開' : '締め切る')
            .setStyle(closed ? ButtonStyle.Secondary : ButtonStyle.Danger)
    );

    return { embeds: [embed], components: [row] };
}

module.exports = {
    createRecruitSession,
    getRecruitSession,
    updateRecruitSession,
    buildRecruitPayload,
};
