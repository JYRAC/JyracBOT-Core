'use strict';

const {
    EmbedBuilder,
    ActionRowBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    StringSelectMenuBuilder,
    MessageFlags,
} = require('discord.js');
const { sendCommandLog } = require('../utils/permissions');

/**
 * メッセージング系コマンドを処理する
 * /notice /broadcast /request /help
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {import('firebase-admin').firestore.Firestore} db
 * @param {Map<string, string>} broadcastRoleMap
 * @returns {Promise<boolean>}
 */
async function handleMessagingCommand(interaction, db, broadcastRoleMap) {
    const { commandName, options } = interaction;

    // ── /notice / /broadcast ──────────────────────────────────
    if (commandName === 'notice' || commandName === 'broadcast') {
        if (options.getString('password') !== process.env.BROADCAST_PASSWORD) {
            await interaction.reply({ content: '❌ パスワードが一致しません。', flags: MessageFlags.Ephemeral });
            return true;
        }

        if (commandName === 'broadcast') {
            broadcastRoleMap.set(interaction.user.id, options.getRole('target-role').id);

            const modal = new ModalBuilder()
                .setCustomId('broadcast_modal')
                .setTitle('ロール宛て一斉DM');

            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('dm_speaker')
                        .setLabel('発言者')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('dm_text')
                        .setLabel('送信するメッセージ内容')
                        .setStyle(TextInputStyle.Paragraph)
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('dm_url')
                        .setLabel('URL（任意）')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(false)
                )
            );

            await interaction.showModal(modal);
            sendCommandLog(interaction, commandName, db);
            return true;
        }

        // /notice
        const modal = new ModalBuilder()
            .setCustomId('notice_modal')
            .setTitle('お知らせ一斉DM');

        modal.addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('dm_text')
                    .setLabel('送信するメッセージ内容')
                    .setStyle(TextInputStyle.Paragraph)
                    .setRequired(true)
            )
        );

        await interaction.showModal(modal);
        sendCommandLog(interaction, commandName, db);
        return true;
    }

    // ── /request ──────────────────────────────────────────────
    if (commandName === 'request') {
        const modal = new ModalBuilder()
            .setCustomId('req_modal')
            .setTitle('新規コマンド作成依頼');

        modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('r_name').setLabel('あなたのお名前').setStyle(TextInputStyle.Short).setRequired(true)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('r_cmd').setLabel('希望するコマンド名 (例: /test)').setStyle(TextInputStyle.Short).setRequired(true)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('r_desc').setLabel('詳しい機能・説明').setStyle(TextInputStyle.Paragraph).setRequired(true))
        );

        await interaction.showModal(modal);
        sendCommandLog(interaction, commandName, db);
        return true;
    }

    // ── /help ─────────────────────────────────────────────────
    if (commandName === 'help') {
        // セレクトメニューは1つにつき25件までのため、2つに分けて全コマンドを載せる
        const select1 = new StringSelectMenuBuilder()
            .setCustomId('help_select')
            .setPlaceholder('① 認証・管理系のコマンド')
            .addOptions([
                { label: '/verify (認証・単一ロール)',         value: 'h_verify' },
                { label: '/unverify (ロール解除パネル)',       value: 'h_unverify' },
                { label: '/verifies (認証・最大15ロール)',     value: 'h_verifies' },
                { label: '/ticket (サポート)',                 value: 'h_ticket' },
                { label: '/change-name (名前変更パネル)',      value: 'h_changename' },
                { label: '/entry-message (入室時DM)',          value: 'h_entrymessage' },
                { label: '/log (管理ログ)',                    value: 'h_log' },
                { label: '/give-role (ロール付与)',            value: 'h_giverole' },
                { label: '/remove-role (ロール剥奪)',          value: 'h_removerole' },
                { label: '/role-confirmation (ロール確認)',    value: 'h_role' },
                { label: '/delete (メッセージ一括削除)',       value: 'h_delete' },
                { label: '/export (チャンネルエクスポート)',   value: 'h_export' },
            ]);

        const select2 = new StringSelectMenuBuilder()
            .setCustomId('help_select_2')
            .setPlaceholder('② お知らせ・通知・その他のコマンド')
            .addOptions([
                { label: '/schedule (日程調整)',               value: 'h_schedule' },
                { label: '/notice (全メンバーへお知らせ)',     value: 'h_notice' },
                { label: '/broadcast (ロール一斉DM)',          value: 'h_broadcast' },
                { label: '/request (コマンド作成依頼)',        value: 'h_request' },
                { label: '/help (このヘルプ)',                 value: 'h_help' },
                { label: '/grant-access (使用許可を付与)',     value: 'h_grant' },
                { label: '/revoke-access (使用許可を解除)',    value: 'h_revoke' },
                { label: '/list-access (許可ユーザー一覧)',    value: 'h_listaccess' },
            ]);

        await interaction.reply({
            content: '📜 **コマンドヘルプ**\n詳細を確認したい機能を選択してください。（① と ② のメニューに全コマンドが入っています）',
            components: [
                new ActionRowBuilder().addComponents(select1),
                new ActionRowBuilder().addComponents(select2),
            ],
            flags: MessageFlags.Ephemeral
        });
        sendCommandLog(interaction, commandName, db);
        return true;
    }

    return false;
}

module.exports = { handleMessagingCommand };
