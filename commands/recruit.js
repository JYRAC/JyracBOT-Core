'use strict';

const {
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
    EmbedBuilder,
    PermissionsBitField,
    MessageFlags,
} = require('discord.js');
const { sendCommandLog, sendLog } = require('../utils/permissions');
const {
    createRecruitSession,
    getRecruitSession,
    updateRecruitSession,
    buildRecruitPayload,
} = require('../utils/recruit');

/**
 * /recruit コマンド実行時（モーダルを表示）
 */
async function handleRecruitCommand(interaction) {
    if (interaction.commandName !== 'recruit') return false;

    if (!interaction.guild) {
        await interaction.reply({ content: '❌ このコマンドはサーバー内でのみ使用できます。', flags: MessageFlags.Ephemeral });
        return true;
    }

    const modal = new ModalBuilder()
        .setCustomId('recruit_modal')
        .setTitle('📣 イベント・参加者募集の作成');

    const titleInput = new TextInputBuilder()
        .setCustomId('rec_title')
        .setLabel('イベント・募集タイトル（必須）')
        .setPlaceholder('例: 第3回 防災訓練ミーティング / 雑談ゲーム会')
        .setStyle(TextInputStyle.Short)
        .setMaxLength(80)
        .setRequired(true);

    const dateInput = new TextInputBuilder()
        .setCustomId('rec_date')
        .setLabel('開催日時（必須）')
        .setPlaceholder('例: 11月20日(金) 21:00〜')
        .setStyle(TextInputStyle.Short)
        .setMaxLength(50)
        .setRequired(true);

    const limitInput = new TextInputBuilder()
        .setCustomId('rec_limit')
        .setLabel('募集人数（半角数字・空欄で人数無制限）')
        .setPlaceholder('例: 8')
        .setStyle(TextInputStyle.Short)
        .setMaxLength(3)
        .setRequired(false);

    const descInput = new TextInputBuilder()
        .setCustomId('rec_desc')
        .setLabel('詳細・持ち物・集合場所など（任意）')
        .setPlaceholder('集合VCや注意事項などを自由に入力してください')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(1000)
        .setRequired(false);

    modal.addComponents(
        new ActionRowBuilder().addComponents(titleInput),
        new ActionRowBuilder().addComponents(dateInput),
        new ActionRowBuilder().addComponents(limitInput),
        new ActionRowBuilder().addComponents(descInput)
    );

    await interaction.showModal(modal);
    return true;
}

/**
 * モーダル送信時（募集パネルをチャンネルに投稿）
 */
async function handleRecruitModal(interaction, db) {
    const title = interaction.fields.getTextInputValue('rec_title').trim();
    const dateTime = interaction.fields.getTextInputValue('rec_date').trim();
    const limitRaw = interaction.fields.getTextInputValue('rec_limit').trim();
    const description = interaction.fields.getTextInputValue('rec_desc').trim();

    let maxSlots = null;
    if (limitRaw !== '') {
        const parsed = parseInt(limitRaw, 10);
        if (isNaN(parsed) || parsed < 1 || parsed > 100) {
            await interaction.editReply('❌ 募集人数は `1` 〜 `100` の半角数字（または空欄）で入力してください。');
            return;
        }
        maxSlots = parsed;
    }

    const initialData = {
        guildId: interaction.guild.id,
        channelId: interaction.channel.id,
        hostId: interaction.user.id,
        title,
        dateTime,
        maxSlots,
        description,
        participants: [],
        waitlist: [],
        closed: false,
    };

    const payload = buildRecruitPayload(initialData);
    const postedMsg = await interaction.channel.send(payload);

    await createRecruitSession(db, postedMsg.id, initialData);
    await interaction.editReply('✅ イベント募集パネルを作成しました！');

    Promise.resolve(sendCommandLog(interaction, 'recruit', db)).catch(() => {});
    Promise.resolve(sendLog(interaction.guild, new EmbedBuilder()
        .setTitle('📣 イベント募集作成')
        .addFields(
            { name: '主催者', value: `${interaction.user}`, inline: true },
            { name: 'タイトル', value: title, inline: true },
            { name: '開催日時', value: dateTime, inline: true },
        )
        .setColor(0x2ECC71)
        .setTimestamp(), db)).catch(() => {});
}

/**
 * 募集パネルのボタン操作処理
 */
async function handleRecruitButton(interaction, db) {
    const { customId, message, user } = interaction;
    const session = await getRecruitSession(db, message.id);

    if (!session) {
        await interaction.reply({ content: '❌ この募集データが見つかりません。', flags: MessageFlags.Ephemeral });
        return true;
    }

    const isHost = user.id === session.hostId;
    const isAdmin = interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator);

    // 1. 参加する / キャンセル
    if (customId === 'rec_join') {
        if (session.closed) {
            await interaction.reply({ content: '🔒 この募集はすでに締め切られています。', flags: MessageFlags.Ephemeral });
            return true;
        }

        const participants = [...(session.participants || [])];
        const waitlist = [...(session.waitlist || [])];
        const hasLimit = typeof session.maxSlots === 'number' && session.maxSlots > 0;

        let replyText = '';

        if (participants.includes(user.id)) {
            // 参加キャンセル
            const idx = participants.indexOf(user.id);
            participants.splice(idx, 1);
            replyText = '↩️ 参加をキャンセルしました。';

            // 補欠がいる場合は先頭を繰り上げ
            if (waitlist.length > 0) {
                const promotedId = waitlist.shift();
                participants.push(promotedId);
                interaction.client.users.fetch(promotedId)
                    .then(u => u.send(`🎉 **${session.title}**（${session.dateTime}）に空きが出たため、補欠から参加枠へ繰り上がりました！`))
                    .catch(() => {});
            }
        } else if (waitlist.includes(user.id)) {
            // 補欠キャンセル
            const idx = waitlist.indexOf(user.id);
            waitlist.splice(idx, 1);
            replyText = '↩️ 補欠（キャンセル待ち）を取り消しました。';
        } else {
            // 新規参加 or 補欠登録
            if (hasLimit && participants.length >= session.maxSlots) {
                waitlist.push(user.id);
                replyText = `⏳ 定員に達しているため、**補欠（${waitlist.length}番目）**として登録しました。空きが出ると自動で繰り上がります。`;
            } else {
                participants.push(user.id);
                replyText = '✅ 参加登録しました！';
            }
        }

        const updated = { ...session, participants, waitlist };
        await updateRecruitSession(db, message.id, { participants, waitlist });
        await interaction.update(buildRecruitPayload(updated));
        await interaction.followUp({ content: replyText, flags: MessageFlags.Ephemeral });
        return true;
    }

    // 2. 参加者へ一斉DMリマインド（主催者または管理者のみ）
    if (customId === 'rec_remind') {
        if (!isHost && !isAdmin) {
            await interaction.reply({ content: '❌ このボタンは募集の主催者（または管理者）のみ操作できます。', flags: MessageFlags.Ephemeral });
            return true;
        }

        const targets = session.participants || [];
        if (targets.length === 0) {
            await interaction.reply({ content: '⚠️ 現在参加者がいないため送信しませんでした。', flags: MessageFlags.Ephemeral });
            return true;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const dmEmbed = new EmbedBuilder()
            .setTitle(`🔔 イベントリマインド：${session.title}`)
            .setDescription(
                `参加登録しているイベントのお知らせです。\n` +
                `[募集メッセージへ移動](${message.url})`
            )
            .addFields(
                { name: '🗓️ 開催日時', value: session.dateTime || '未定', inline: true },
                { name: '👑 主催者', value: `<@${session.hostId}>`, inline: true },
            )
            .setColor(0x3498DB)
            .setTimestamp();

        let sent = 0;
        for (const uid of targets) {
            try {
                const u = await interaction.client.users.fetch(uid);
                await u.send({ embeds: [dmEmbed] });
                sent++;
            } catch { /* DM拒否時はスキップ */ }
        }

        await interaction.editReply(`✅ 参加者 ${targets.length} 名中 **${sent} 名** にDMリマインドを送信しました。`);
        return true;
    }

    // 3. 締め切る / 再開（主催者または管理者のみ）
    if (customId === 'rec_toggle') {
        if (!isHost && !isAdmin) {
            await interaction.reply({ content: '❌ このボタンは募集の主催者（または管理者）のみ操作できます。', flags: MessageFlags.Ephemeral });
            return true;
        }

        const nextClosed = !session.closed;
        const updated = { ...session, closed: nextClosed };
        await updateRecruitSession(db, message.id, { closed: nextClosed });
        await interaction.update(buildRecruitPayload(updated));
        await interaction.followUp({
            content: nextClosed ? '🔒 募集を締め切りました。' : '🟢 募集を再開しました。',
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }

    return false;
}

module.exports = {
    handleRecruitCommand,
    handleRecruitModal,
    handleRecruitButton,
};
