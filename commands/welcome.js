'use strict';

const {
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
    MessageFlags,
    PermissionsBitField,
} = require('discord.js');
const {
    setWelcomeChannelRule,
    removeWelcomeChannelRule,
    getWelcomeChannelRule,
} = require('../utils/welcomeChannel');

async function handleWelcomeCommand(interaction, db) {
    if (interaction.commandName !== 'welcome') return false;

    if (!interaction.guild) {
        await interaction.reply({ content: '❌ このコマンドはサーバー内で実行してください。', flags: MessageFlags.Ephemeral });
        return true;
    }

    const sub = interaction.options.getSubcommand();

    if (sub === 'set') {
        const channel = interaction.options.getChannel('channel', true);

        const me = interaction.guild.members.me;
        const perms = channel.permissionsFor(me);
        if (!perms?.has(PermissionsBitField.Flags.SendMessages) || !perms?.has(PermissionsBitField.Flags.EmbedLinks)) {
            await interaction.reply({
                content: `❌ ${channel} にメッセージを送信する権限（メッセージの送信・埋め込みリンク）がありません。`,
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }

        const existing = await getWelcomeChannelRule(db, interaction.guild.id);

        const modal = new ModalBuilder()
            .setCustomId(`welcome_modal_${channel.id}`)
            .setTitle('ウェルカム案内メッセージの設定');

        const titleInput = new TextInputBuilder()
            .setCustomId('welcome_title')
            .setLabel('タイトル（任意・{user} {server} 可）')
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setMaxLength(100)
            .setValue(existing?.title ?? '🎉 ようこそ！');

        const messageInput = new TextInputBuilder()
            .setCustomId('welcome_message')
            .setLabel('案内文（{user}でメンション・URL/リンク可）')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setMaxLength(2000)
            .setPlaceholder('例: {user} さん、{server} へようこそ！ルールやURLも記載できます')
            .setValue(existing?.message ?? '');

        modal.addComponents(
            new ActionRowBuilder().addComponents(titleInput),
            new ActionRowBuilder().addComponents(messageInput)
        );

        await interaction.showModal(modal);
        return true;
    }

    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    if (sub === 'off') {
        await removeWelcomeChannelRule(db, interaction.guild.id);
        await interaction.editReply('✅ ウェルカムチャンネル通知を解除しました。');
        return true;
    }

    if (sub === 'status') {
        const rule = await getWelcomeChannelRule(db, interaction.guild.id);
        if (!rule) {
            await interaction.editReply('ℹ️ 現在、ウェルカムチャンネル通知は設定されていません（`/welcome set` で設定できます）。');
            return true;
        }

        await interaction.editReply(
            `📋 **ウェルカム通知設定（${interaction.guild.name}）**\n` +
            `・送信先: <#${rule.channelId}>\n` +
            `・タイトル: ${rule.title}\n` +
            `・本文:\n${rule.message}`
        );
        return true;
    }

    return false;
}

async function handleWelcomeModal(interaction, db) {
    if (!interaction.customId.startsWith('welcome_modal_')) return false;

    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    if (!interaction.guild) {
        await interaction.editReply('❌ サーバー内で実行してください。');
        return true;
    }

    const channelId = interaction.customId.replace('welcome_modal_', '');
    const title = interaction.fields.getTextInputValue('welcome_title')?.trim() || '🎉 ようこそ！';
    const message = interaction.fields.getTextInputValue('welcome_message')?.trim();

    if (!message) {
        await interaction.editReply('❌ 案内文を入力してください。');
        return true;
    }

    await setWelcomeChannelRule(db, interaction.guild.id, {
        channelId,
        title,
        message,
    });

    await interaction.editReply(
        `✅ ウェルカム案内を保存しました。\n` +
        `・送信先: <#${channelId}>\n` +
        `・タイトル: **${title}**\n` +
        `・使える変数: \`{user}\`（メンション）/ \`{username}\`（ユーザー名）/ \`{server}\`（サーバー名）\n` +
        `・リンクは \`https://...\` または \`[表示名](https://...)\` 形式で記述できます。`
    );
    return true;
}

module.exports = {
    handleWelcomeCommand,
    handleWelcomeModal,
};
