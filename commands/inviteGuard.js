'use strict';

const { EmbedBuilder } = require('discord.js');
const { sendCommandLog, sendLog } = require('../utils/permissions');
const {
    extractInviteCode,
    getInviteGuardConfig,
    addAllowedInvite,
    removeAllowedInvite,
    setInviteGuardEnabled,
} = require('../utils/inviteGuard');

/**
 * /invite-guard add | remove | list | off
 */
async function handleInviteGuardCommand(interaction, db) {
    if (interaction.commandName !== 'invite-guard') return false;

    if (!interaction.guild) {
        await interaction.editReply('❌ このコマンドはサーバー内でのみ使用できます。');
        return true;
    }

    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guild.id;

    try {
        if (sub === 'add') {
            const input = interaction.options.getString('invite', true);
            const rawCode = extractInviteCode(input);

            if (!rawCode || !/^[a-zA-Z0-9-]+$/.test(rawCode)) {
                await interaction.editReply('❌ 有効な招待URLまたは招待コードを指定してください。');
                return true;
            }

            // このサーバーに実際に存在する有効な招待リンクか検証
            const invites = await interaction.guild.invites.fetch();
            if (!invites.has(rawCode)) {
                await interaction.editReply(
                    `❌ 招待コード \`${rawCode}\` はこのサーバーの有効な招待リンク一覧に見つかりませんでした。\n` +
                    `※ 先にこのサーバーで無期限の招待リンクを発行してから、そのURLを指定してください。`
                );
                return true;
            }

            const code = await addAllowedInvite(db, guildId, interaction.guild.name, rawCode);

            await interaction.editReply(
                `✅ 招待コード \`${code}\` を許可リストに追加し、招待リンク制限を有効にしました。\n` +
                `※ 今後、許可リストにない招待リンクが作成されると自動で削除し、発行者のDMに正規リンクを案内します。`
            );

            Promise.resolve(sendLog(interaction.guild, new EmbedBuilder()
                .setTitle('🛡️ 招待リンク制限 許可コード追加')
                .addFields(
                    { name: '実行者', value: `${interaction.user}`, inline: true },
                    { name: '許可コード', value: `\`${code}\``, inline: true },
                )
                .setColor(0x2ECC71)
                .setTimestamp(), db)).catch(() => {});

        } else if (sub === 'remove') {
            const input = interaction.options.getString('invite', true);
            const { code, removed } = await removeAllowedInvite(db, guildId, input);

            await interaction.editReply(
                removed
                    ? `🗑️ 招待コード \`${code}\` を許可リストから削除しました。`
                    : `⚠️ 招待コード \`${code}\` は許可リストに登録されていません。`
            );

        } else if (sub === 'off') {
            await setInviteGuardEnabled(db, guildId, interaction.guild.name, false);
            await interaction.editReply('🔓 招待リンク制限を無効化しました（登録済みの許可リストは保持されています）。');

        } else if (sub === 'list') {
            const config = await getInviteGuardConfig(db, guildId);
            const listText = config.allowedCodes.length > 0
                ? config.allowedCodes.map(c => `・\`${c}\` (https://discord.gg/${c})`).join('\n')
                : 'なし（有効化されている場合、**すべての新規招待リンク**が削除されます）';

            const embed = new EmbedBuilder()
                .setTitle('🛡️ 招待リンク制限 ステータス')
                .addFields(
                    { name: '状態', value: config.enabled ? '🟢 有効（制限中）' : '⚪ 無効', inline: true },
                    { name: '許可された招待リンク', value: listText, inline: false }
                )
                .setColor(config.enabled ? 0x2ECC71 : 0x95A5A6);

            await interaction.editReply({ embeds: [embed] });
        }
    } catch (err) {
        console.error('[invite-guard]', err);
        await interaction.editReply('❌ 処理中にエラーが発生しました。').catch(() => {});
        return true;
    }

    Promise.resolve(sendCommandLog(interaction, `invite-guard ${sub}`, db)).catch(() => {});
    return true;
}

module.exports = { handleInviteGuardCommand };
