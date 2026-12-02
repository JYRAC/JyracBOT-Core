'use strict';

const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    PermissionsBitField,
    MessageFlags,
} = require('discord.js');
const { sendLog, checkBotPermissionsOrReply } = require('../utils/permissions');
const { getTicketCategory } = require('../utils/ticketCategory');
const { getTicketPanel } = require('../utils/ticketPanel');
const { buildFormPrefillUrl } = require('../utils/formTicket');
const { handleEntryMessageModal } = require('../commands/entryMessage');
const { handleChangeNameButton, handleChangeNameModal } = require('../commands/changeName');
const { handleScheduleModal, handleScheduleButton, handleScheduleSelect } = require('../commands/schedule');
const { handleRecruitModal, handleRecruitButton } = require('../commands/recruit');
const { handleCardReportModal, handleCardReportButton, handleCardFixModal } = require('../commands/cardReport');
const { handleVcAutoButton, handleVcAutoModal, handleVcAutoUserSelect } = require('../commands/vcAuto');
const { handleJinroButton, handleJinroUserSelect, handleJinroStringSelect, handleJinroVoteReaction } = require('../commands/jinro');
const { handleWelcomeModal } = require('../commands/welcome');

/**
 * テキストベースの進捗バーを生成する
 */
function buildProgressBar(current, total, length = 20) {
    const ratio = total > 0 ? Math.min(current / total, 1) : 0;
    const filled = Math.round(length * ratio);
    const bar = '█'.repeat(filled) + '░'.repeat(length - filled);
    const percent = Math.round(ratio * 100);
    return `[${bar}] ${percent}% (${current}/${total})`;
}

/**
 * チケットチャンネルを作成し、パネル埋め込み＋閉じるボタンを送信する【共通コア処理】
 * interaction に依存しないため、スラッシュコマンド/ボタン経由だけでなく、
 * Googleフォーム連携（Webhook検知）など interaction が存在しない経路からも呼び出せる。
 *
 * @param {import('discord.js').Guild} guild チケットを作成する対象サーバー
 * @param {import('firebase-admin').firestore.Firestore} db
 * @param {{
 *   ticketUserId: string,
 *   adminRoleId: string,
 *   panelDesc: string,
 *   parentId?: string|null,
 *   extraFields?: {name: string, value: string}[],
 *   sourceLabel?: string
 * }} opts
 * @returns {Promise<import('discord.js').TextChannel|null>} 作成したチャンネル（失敗時は null）
 */
async function createTicketChannelCore(guild, db, opts) {
    const {
        ticketUserId,
        adminRoleId,
        panelDesc,
        parentId = null,
        extraFields = [],
        sourceLabel = 'チケット作成ボタン',
    } = opts;

    // Bot権限チェック（interaction が無いため editReply ではなくログ出力のみ）
    const botMember = guild.members.me;
    if (!botMember || !botMember.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
        console.error(`[ticket] ManageChannels権限が不足しているためチケットを作成できません (guild: ${guild.id})`);
        return null;
    }

    // 省メモリ対応: 全メンバーをキャッシュせず、対象ユーザー1人だけをピンポイントで取得する。
    // 未参加（取得失敗）の場合もエラーで落とさず、チャンネル閲覧権限の付与だけをスキップして続行する。
    let targetMember = null;
    try {
        targetMember = await guild.members.fetch(ticketUserId);
    } catch {
        targetMember = null;
        console.warn(`[ticket] ユーザー ${ticketUserId} はサーバー ${guild.id} に参加していないため、閲覧権限の付与をスキップします。`);
    }

    try {
        const channel = await guild.channels.create({
            name: `🎫｜${targetMember ? targetMember.user.username : ticketUserId}`,
            type: ChannelType.GuildText,
            parent: parentId ?? undefined,
            permissionOverwrites: [
                { id: guild.id, deny: [PermissionsBitField.Flags.ViewChannel] },
                ...(targetMember ? [{ id: ticketUserId, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages] }] : []),
                { id: adminRoleId, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages] },
            ],
        });

        const ticketEmbed = new EmbedBuilder()
            .setTitle('Ticket')
            .addFields(
                {
                    name: '発行者',
                    value: targetMember
                        ? `<@${ticketUserId}>`
                        : `<@${ticketUserId}>（⚠️このサーバーに未参加のため閲覧権限は付与されていません）`,
                },
                { name: 'メッセージ', value: panelDesc },
                ...extraFields,
            )
            .setColor(0x9B59B6)
            .setTimestamp();

        await channel.send({
            content: `<@&${adminRoleId}>`,
            embeds: [ticketEmbed],
            components: [
                new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('t_close').setLabel('チケットを閉じる').setStyle(ButtonStyle.Danger)
                )
            ]
        });

        Promise.resolve(sendLog(guild, new EmbedBuilder()
            .setTitle('🎫 チケット作成ログ')
            .addFields(
                { name: '使用者',       value: `<@${ticketUserId}>`, inline: true },
                { name: '使用コマンド', value: sourceLabel,          inline: true },
                { name: '日時',         value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
                { name: 'チャンネル',   value: `${channel}`,          inline: false }
            )
            .setColor(0x3498DB)
            .setTimestamp(),
            db
        )).catch(() => {});

        return channel;
    } catch (e) {
        console.error('[ticket] チャンネル作成エラー:', e);
        return null;
    }
}

/**
 * スラッシュコマンド/ボタン経由（interaction あり）のチケット作成ラッパー。
 * 従来どおり editReply で結果を返す。
 */
async function createTicketChannel(interaction, db, opts) {
    const { adminRoleId, panelDesc, parentId } = opts;

    if (await checkBotPermissionsOrReply(interaction, [
        PermissionsBitField.Flags.ManageChannels,
    ])) return;

    const channel = await createTicketChannelCore(interaction.guild, db, {
        ticketUserId: interaction.user.id,
        adminRoleId,
        panelDesc,
        parentId,
        sourceLabel: 'チケット作成ボタン',
    });

    if (channel) {
        await interaction.editReply({ content: `✅ チケットを作成しました: ${channel}` });
    } else {
        await interaction.editReply({ content: '❌ チャンネルの作成に失敗しました。' }).catch(() => {});
    }
}

// ─── ボタン操作 ────────────────────────────────────────────────

async function handleButton(interaction, db, ticketMessages, jinroSessions, jinroVoteMessages) {
    const { customId } = interaction;

    // 防災人狼GMパネルのボタン
    if (customId.startsWith('jinro_')) {
        if (await handleJinroButton(interaction, jinroSessions, db, jinroVoteMessages)) return;
    }

    // 名前変更ボタン
    if (customId.startsWith('cn_') && !customId.startsWith('cn_modal_')) {
        if (await handleChangeNameButton(interaction, db)) return;
    }

    // 日程調整パネルのボタン
    if (customId.startsWith('sch_')) {
        if (await handleScheduleButton(interaction, db)) return;
    }

    // イベント募集パネルのボタン
    if (customId.startsWith('rec_')) {
        if (await handleRecruitButton(interaction, db)) return;
    }

    // 名刺取次報告のボタン
    if (customId.startsWith('cr_')) {
        if (await handleCardReportButton(interaction, db)) return;
    }

    // VC自動作成の設定パネル
    if (customId.startsWith('vca_')) {
        if (await handleVcAutoButton(interaction, db)) return;
    }

    // 認証ボタン
    if (customId.startsWith('v_role_')) {
        const roleId = customId.split('_')[2];

        if (await checkBotPermissionsOrReply(interaction, [
            PermissionsBitField.Flags.ManageRoles,
        ])) return;

        await interaction.reply({ content: '認証を処理しています...', flags: MessageFlags.Ephemeral });
        try {
            await interaction.member.roles.add(roleId);
            await interaction.editReply({ content: '✅ 認証が完了しました！ロールを付与しました。' });

            Promise.resolve(sendLog(interaction.guild, new EmbedBuilder()
                .setTitle('🔐 認証ログ')
                .addFields(
                    { name: '使用者',       value: `${interaction.user}`, inline: true },
                    { name: '使用コマンド', value: '認証ボタン',         inline: true },
                    { name: '日時',         value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
                    { name: '取得ロール',   value: `<@&${roleId}>`,       inline: false }
                )
                .setColor(0x2ECC71)
                .setTimestamp(),
                db
            )).catch(() => {});
        } catch {
            await interaction.editReply({ content: '❌ ロールの付与に失敗しました。Botのロール順位を確認してください。' }).catch(() => {});
        }
        return;
    }

    // ロール解除ボタン
    if (customId.startsWith('uv_role_')) {
        const roleId = customId.split('_')[2];

        if (await checkBotPermissionsOrReply(interaction, [
            PermissionsBitField.Flags.ManageRoles,
        ])) return;

        await interaction.reply({ content: '解除を処理しています...', flags: MessageFlags.Ephemeral });
        try {
            await interaction.member.roles.remove(roleId);
            await interaction.editReply({ content: '✅ ロールを解除しました。' });

            Promise.resolve(sendLog(interaction.guild, new EmbedBuilder()
                .setTitle('🔓 解除ログ')
                .addFields(
                    { name: '使用者',       value: `${interaction.user}`, inline: true },
                    { name: '使用コマンド', value: '解除ボタン',         inline: true },
                    { name: '日時',         value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
                    { name: '解除ロール',   value: `<@&${roleId}>`,       inline: false }
                )
                .setColor(0xE74C3C)
                .setTimestamp(),
                db
            )).catch(() => {});
        } catch {
            await interaction.editReply({ content: '❌ ロールの解除に失敗しました。Botのロール順位を確認してください。' }).catch(() => {});
        }
        return;
    }

    // 一括削除確認
    if (customId.startsWith('bulk_yes_')) {
        const amount = parseInt(customId.split('_')[2]);
        const chName = interaction.channel.name;

        if (await checkBotPermissionsOrReply(interaction, [
            PermissionsBitField.Flags.ManageMessages,
        ])) return;

        await interaction.update({ content: 'メッセージを削除しています...', components: [] });
        try {
            if (amount === 1) {
                const recent = await interaction.channel.messages.fetch({ limit: 1 });
                const target = recent.first();
                if (target) await target.delete();
            } else {
                await interaction.channel.bulkDelete(amount, true);
            }
            Promise.resolve(sendLog(interaction.guild, new EmbedBuilder()
                .setTitle('🗑️ メッセージ削除ログ')
                .addFields(
                    { name: '使用者',       value: `${interaction.user}`, inline: true },
                    { name: '使用コマンド', value: '/delete',            inline: true },
                    { name: '日時',         value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
                    { name: 'チャンネル',   value: `**#${chName}**`,      inline: true },
                    { name: '削除件数',     value: `${amount}件`,         inline: true }
                )
                .setColor(0xE74C3C)
                .setTimestamp(),
                db
            )).catch(() => {});
        } catch (e) {
            console.error(e);
            if (e.code === 50013) {
                await interaction.followUp({
                    content: '❌ メッセージを削除できませんでした。\nBotのロールに **「メッセージの管理」** 権限が付与されているか確認してください。',
                    flags: MessageFlags.Ephemeral
                }).catch(() => {});
            } else {
                await interaction.followUp({
                    content: '❌ メッセージの削除中にエラーが発生しました。',
                    flags: MessageFlags.Ephemeral
                }).catch(() => {});
            }
        }
        return;
    }

    // フォーム案内パネルの「フォームを開く」ボタン（/form）
    if (customId === 'form_open') {
        const url = buildFormPrefillUrl(interaction.user.id, interaction.guild?.name ?? '');
        await interaction.reply({
            content:
                `こちらのリンクからフォームを開いてください。\n` +
                `あなたのDiscordユーザーIDが自動入力された状態で開きます。\n${url}`,
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    // チケット作成ボタン
    if (customId.startsWith('tkt_') && !customId.startsWith('tkt_cat_')) {
        const parts       = customId.split('_');
        const adminRoleId = parts[1];
        const key         = parts.slice(2).join('_');

        await interaction.reply({ content: 'チケットチャンネルを作成しています...', flags: MessageFlags.Ephemeral });

        let customDesc = ticketMessages.get(key);
        if (customDesc === undefined) {
            const panel = await getTicketPanel(db, key);
            customDesc = panel?.panelDesc ?? null;
        }
        const panelDesc = customDesc != null ? customDesc : '発行ありがとうございます。担当者が来るのを今しばらくお待ちください。';

        await createTicketChannel(interaction, db, { adminRoleId, panelDesc });
        return;
    }

    // チケットを閉じる
    if (customId === 't_close') {
        await interaction.reply({ content: 'チケットを2秒後に削除します...', flags: MessageFlags.Ephemeral });
        Promise.resolve(sendLog(interaction.guild, new EmbedBuilder()
            .setTitle('🔒 チケット終了ログ')
            .addFields(
                { name: '使用者',       value: `${interaction.user}`,                  inline: true },
                { name: '使用コマンド', value: 'チケットを閉じるボタン',              inline: true },
                { name: '日時',         value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
                { name: 'チャンネル',   value: `**#${interaction.channel.name}**`, inline: false }
            )
            .setColor(0x607D8B)
            .setTimestamp(),
            db
        )).catch(() => {});
        setTimeout(() => { interaction.channel.delete().catch(() => {}); }, 2000);
        return;
    }

    // キャンセル
    if (customId === 'bulk_no') {
        await interaction.update({ content: '操作をキャンセルしました。', components: [] });
        return;
    }
}

// ─── モーダル送信 ──────────────────────────────────────────────

async function handleModal(interaction, client, db, broadcastRoleMap, cardAttachmentMap) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (interaction.customId.startsWith('welcome_modal_')) {
        await handleWelcomeModal(interaction, db);
        return;
    }

    if (interaction.customId.startsWith('vca_modal_')) {
        await handleVcAutoModal(interaction, db);
        return;
    }

    if (interaction.customId === 'card_report_modal') {
        await handleCardReportModal(interaction, client, db, cardAttachmentMap);
        return;
    }

    if (interaction.customId.startsWith('card_fix_modal_')) {
        await handleCardFixModal(interaction, db);
        return;
    }

    if (interaction.customId === 'entry_message_modal') {
        await handleEntryMessageModal(interaction, db);
        return;
    }

    if (interaction.customId.startsWith('cn_modal_')) {
        await handleChangeNameModal(interaction, db);
        return;
    }

    if (interaction.customId === 'schedule_modal') {
        await handleScheduleModal(interaction, db);
        return;
    }

    if (interaction.customId === 'recruit_modal') {
        await handleRecruitModal(interaction, db);
        return;
    }

    if (interaction.customId === 'req_modal') {
        const embed = new EmbedBuilder()
            .setTitle('📩 新規コマンド作成依頼')
            .addFields(
                { name: '依頼者',       value: interaction.fields.getTextInputValue('r_name') },
                { name: '希望コマンド', value: interaction.fields.getTextInputValue('r_cmd') },
                { name: '機能詳細',     value: interaction.fields.getTextInputValue('r_desc') }
            )
            .setColor(0xFFA500);
        try {
            const adminUser = await client.users.fetch(process.env.ADMIN_USER_ID);
            await adminUser.send({ embeds: [embed] });
            await interaction.editReply('✅ 開発者宛てに依頼を送信しました！');
        } catch {
            await interaction.editReply('❌ 送信に失敗しました。環境変数を確認してください。');
        }
        return;
    }

    if (interaction.customId === 'notice_modal') {
        const textContent = interaction.fields.getTextInputValue('dm_text');

        if (!interaction.guild) {
            await interaction.editReply('❌ このコマンドはサーバー内で実行してください。');
            return;
        }

        const members = (await interaction.guild.members.fetch()).filter(m => !m.user.bot);
        const total = members.size;
        let count = 0;
        let processed = 0;
        let lastUpdate = 0;

        for (const [, m] of members) {
            try {
                await m.send(`📢 **重要なお知らせ**\n\n${textContent}`);
                count++;
            } catch {}
            processed++;

            const now = Date.now();
            if (now - lastUpdate > 1500 || processed === total) {
                lastUpdate = now;
                await interaction.editReply(
                    `📤 送信中... ${buildProgressBar(processed, total)}\n成功: ${count} 件`
                ).catch(() => {});
            }
            await new Promise(r => setTimeout(r, 800));
        }

        const doneMsg = `✅ サーバー内の ${count} 名にお知らせを送信しました。`;
        await interaction.editReply(doneMsg).catch(async () => {
            await interaction.user.send(`【${interaction.guild.name}】${doneMsg}`).catch(() => {});
        });
        return;
    }

    if (interaction.customId === 'broadcast_modal') {
        const roleId = broadcastRoleMap.get(interaction.user.id);
        if (!roleId) {
            await interaction.editReply('❌ セッションが切れました。もう一度コマンドからやり直してください。');
            return;
        }
        broadcastRoleMap.delete(interaction.user.id);

        const speaker     = interaction.fields.getTextInputValue('dm_speaker');
        const textContent = interaction.fields.getTextInputValue('dm_text');
        const url         = interaction.fields.getTextInputValue('dm_url').trim();

        const dmEmbed = new EmbedBuilder()
            .setTitle('📢 お知らせ')
            .addFields(
                { name: '発言者', value: speaker },
                { name: '内容',   value: textContent }
            )
            .setColor(0xE67E22)
            .setTimestamp();

        if (url) dmEmbed.addFields({ name: 'URL', value: url });

        const members = (await interaction.guild.members.fetch())
            .filter(m => m.roles.cache.has(roleId) && !m.user.bot);
        const total = members.size;
        let count = 0;
        let processed = 0;
        let lastUpdate = 0;

        for (const [, m] of members) {
            try {
                await m.send({ embeds: [dmEmbed] });
                count++;
            } catch {}
            processed++;

            const now = Date.now();
            if (now - lastUpdate > 1500 || processed === total) {
                lastUpdate = now;
                await interaction.editReply(
                    `📤 送信中... ${buildProgressBar(processed, total)}\n成功: ${count} 件`
                ).catch(() => {});
            }
            await new Promise(r => setTimeout(r, 800));
        }

        const doneMsg = `✅ 指定ロールのメンバー ${count} 名にDMを送信しました。`;
        await interaction.editReply(doneMsg).catch(async () => {
            await interaction.user.send(`【${interaction.guild.name}】${doneMsg}`).catch(() => {});
        });
        return;
    }
}

// ─── ユーザー選択メニュー (UserSelectMenu) ──────────────────────────

async function handleUserSelect(interaction, jinroSessions, db) {
    // 防災人狼: プレイヤー選択・共同GM選択
    if (
        interaction.customId.startsWith('jinro_select_') ||
        interaction.customId.startsWith('jinro_subgm_select_')
    ) {
        if (await handleJinroUserSelect(interaction, jinroSessions, db)) return;
    }

    // VC自動作成: 参加許可・追放
    if (interaction.customId.startsWith('vca_')) {
        if (await handleVcAutoUserSelect(interaction, db)) return;
    }
}

// ─── 文字列セレクトメニュー (StringSelectMenu) ──────────────────────────

async function handleSelectMenu(interaction, db, jinroSessions) {
    // 防災人狼: 夜行動・処刑対象・役職選択
    if (
        interaction.customId.startsWith('jinro_nightsel_') ||
        interaction.customId.startsWith('jinro_executesel_') ||
        interaction.customId.startsWith('jinro_setrole_')
    ) {
        if (await handleJinroStringSelect(interaction, jinroSessions, db)) return;
    }

    // 日程調整パネルのプルダウン
    if (interaction.customId.startsWith('sch_sel_')) {
        await handleScheduleSelect(interaction, db);
        return;
    }

    // チケットのカテゴリー選択
    if (interaction.customId.startsWith('tkt_cat_')) {
        const parts         = interaction.customId.split('_');
        const defaultRoleId = parts[2];
        const key           = parts.slice(3).join('_');
        const categoryName  = interaction.values[0];

        await interaction.reply({ content: 'チケットチャンネルを作成しています...', flags: MessageFlags.Ephemeral });

        const category = await getTicketCategory(db, interaction.guild.id, categoryName);
        const panel = await getTicketPanel(db, key);
        const fallbackDesc = panel?.panelDesc ?? null;

        await createTicketChannel(interaction, db, {
            adminRoleId: category?.adminRoleId ?? defaultRoleId,
            panelDesc: category?.panelDesc ?? fallbackDesc ?? '発行ありがとうございます。担当者が来るのを今しばらくお待ちください。',
            parentId: category?.parentId ?? null,
        });
        return;
    }

    if (!interaction.customId.startsWith('help_select')) return;

    const value = interaction.values[0];
    const helpTexts = {
        h_verify:       '**/verify**\nロール管理権限が必要です。パネル＋ボタン形式の認証パネルを設置します。ボタンを押すと指定したロールが付与されます。',
        h_verifies:     '**/verifies**\nロール管理権限が必要です。最大15ロール対応のリアクション式認証パネルを設置します。`role-1`〜`role-15` の順に固定の絵文字（1️⃣2️⃣…🇪）と同期し、リアクションを押すと対応ロールが付与されます。',
        h_ticket:       '**/ticket**\nチャンネル管理権限が必要です。\n・`panel`: チケットパネルを設置します。\n・`category-add` / `category-remove` / `category-list`: チケット作成時に選べるカテゴリー（対応ロールや作成先カテゴリーを個別に設定可）を管理します。カテゴリーが1件以上登録されている状態でパネルを設置すると、チケット作成時にセレクトメニューでカテゴリーを選べるようになります。',
        h_changename:   '**/change-name**\nニックネームの管理権限が必要です。名前変更パネルを設置します。ボタンを押すとモーダルが表示され、入力した名前が押した本人のニックネームに自動で変更されます。',
        h_schedule:     '**/schedule**\n「調整さん」風の日程調整パネルを作成します（最大100日程・10日程ごとにページ分割）。プルダウンで日程を選ぶと自分にだけ見える回答パネルが開き、⭕🔺❌で回答できます。作成者は🔒ボタンで締め切れます。',
        h_recruit:      '**/recruit**\nイベント・ゲーム・作業の参加者募集パネルを作成します。募集人数を設定すると定員で自動的に補欠（キャンセル待ち）受付に切り替わり、キャンセル時は自動繰り上げされます。主催者はボタン1つで参加者全員へDM通知や締め切り操作が可能です。',
        h_entrymessage: '**/entry-message**\nモーダルで入力した内容を、以降このサーバーに参加した新規メンバーへ自動でDM送信します。',
        h_log:          '**/log**\n管理者権限が必要です。認証や一括削除のアクションが行われた際に送信されるログチャンネルの指定・解除を行います。',
        h_role:         '**/role-confirmation**\nモデレーター権限が必要です。対象のユーザーが現在持っている全ロールの一覧を表示します。',
        h_export:       '**/export**\nメッセージ管理権限が必要です。指定したチャンネルのメッセージを.txtファイルにエクスポートします。\nオプション: `channel` `limit(1〜10000)` `before` `after`',
        h_inviteguard:  '**/invite-guard**\nコマンド使用許可が必要です。登録された特定の招待リンク以外が発行されると即座に自動無効化（削除）し、発行者のDMへ許可済みの正規招待リンクを送信します。\n・`add invite`: 許可する招待URL（または招待コード）を追加して制限を有効化\n・`remove invite`: 許可リストから削除\n・`list`: 現在の制限状態・許可リンク一覧を表示\n・`off`: 自動無効化を停止',
        h_unverify:     '**/unverify**\nコマンド使用許可が必要です。Botに「ロールの管理」「メッセージを送信」権限が必要です。ボタンを押すと指定したロールが**剥奪**される解除パネルを設置します。\n`role`: 剥奪するロール（必須）\n`title` / `description`: パネルのタイトル・説明文（任意）',
        h_giverole:     '**/give-role**\nコマンド使用許可が必要です。指定したユーザーにロールを付与します。\n`target`: 対象ユーザー / `role`: 付与するロール\n※ Botのロールより上位のロールは付与できません。',
        h_removerole:   '**/remove-role**\nコマンド使用許可が必要です。指定したユーザーからロールを剥奪します。\n`target`: 対象ユーザー / `role`: 剥奪するロール\n※ Botのロールより上位のロールは剥奪できません。',
        h_delete:       '**/delete**\nコマンド使用許可が必要です。Botに「メッセージの管理」権限が必要です。\n`amount`: 削除する件数（1〜100）\n実行すると確認ボタンが表示され、承認するとメッセージを一括削除します。',
        h_notice:       '**/notice**\nコマンド使用許可が必要です（管理者専用）。コマンドを実行したサーバーの**全メンバー**にお知らせをDM送信します。\n`password`: 認証パスワード → 続けて表示されるモーダルで本文を入力します。',
        h_broadcast:    '**/broadcast**\nコマンド使用許可が必要です（管理者専用）。指定したロールの所持者に一斉DMを送信します。\n`target-role`: 送信対象のロール / `password`: 認証パスワード → 続けて表示されるモーダルで本文を入力します。',
        h_request:      '**/request**\n誰でも使えます。新しいコマンドの作成依頼を送ります。モーダルに「お名前」「希望するコマンド名」「詳しい機能・説明」を入力すると、Botの管理者に届きます。',
        h_help:         '**/help**\n誰でも使えます。コマンドの一覧を表示し、①②のメニューから選ぶと各コマンドの詳細を確認できます。',
        h_grant:        '**/grant-access**\nBotオーナー専用です。`target` で指定したユーザーに、全コマンド（公開コマンド以外）の使用を許可します。',
        h_revoke:       '**/revoke-access**\nBotオーナー専用です。`target` で指定したユーザーのコマンド使用許可を解除します。',
        h_listaccess:   '**/list-access**\nBotオーナー専用です。コマンド使用を許可しているユーザーの一覧を表示します。',
    };

    const helpText = helpTexts[value] ?? '詳細情報が見つかりません。';
    await interaction.update({ content: `📜 **ヘルプ詳細**\n\n${helpText}`, components: interaction.message.components });
}

module.exports = { 
    handleButton, 
    handleModal, 
    handleSelectMenu, 
    handleUserSelect, 
    handleJinroUserSelect, 
    handleJinroVoteReaction,
    createTicketChannelCore,
};
