'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

/**
 * /form コマンド処理
 * 「フォームを開く」ボタン付きの公開案内パネルを設置する。
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @returns {Promise<boolean>}
 */
async function handleFormCommand(interaction) {
    if (interaction.commandName !== 'form') return false;

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('form_open')
            .setLabel('フォームを開く')
            .setEmoji('📝')
            .setStyle(ButtonStyle.Primary)
    );

    await interaction.reply({
        content: '情報部への依頼はこちらからお願いします。',
        components: [row],
        // 公開メッセージ（誰からも見える）
    });

    return true;
}

module.exports = { handleFormCommand };
