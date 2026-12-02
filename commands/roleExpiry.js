'use strict';

const { MessageFlags } = require('discord.js');
const {
    setRoleExpiryRule,
    removeRoleExpiryRule,
    getRoleExpiryRule,
    processGuildRoleExpiry,
} = require('../utils/roleExpiry');

async function ensureDeferred(interaction) {
    if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
}

async function handleRoleExpiryCommand(interaction, db) {
    if (interaction.commandName !== 'role-expiry') return false;

    await ensureDeferred(interaction);

    if (!interaction.guild) {
        await interaction.editReply('❌ このコマンドはサーバー内で実行してください。');
        return true;
    }

    const sub = interaction.options.getSubcommand();

    if (sub === 'set') {
        const role = interaction.options.getRole('role', true);
        const days = interaction.options.getInteger('days', true);

        const me = interaction.guild.members.me;
        if (me && role.position >= me.roles.highest.position) {
            await interaction.editReply(
                `❌ ${role} はBotの最上位ロールより上（または同位）にあるため自動解除できません。\n` +
                `サーバー設定 ＞ ロール から、Botのロールを ${role} より上に移動してください。`
            );
            return true;
        }

        await setRoleExpiryRule(db, interaction.guild.id, role.id, days);
        await interaction.editReply(
            `✅ 期限付きロール設定を保存しました。\n` +
            `・対象ロール: ${role}\n` +
            `・解除までの日数: **${days}日**（サーバー参加から${days}日経過後に自動解除）`
        );
        return true;
    }

    if (sub === 'off') {
        await removeRoleExpiryRule(db, interaction.guild.id);
        await interaction.editReply('✅ 期限付きロールの設定を解除しました。');
        return true;
    }

    if (sub === 'status') {
        const rule = await getRoleExpiryRule(db, interaction.guild.id);
        if (!rule) {
            await interaction.editReply('ℹ️ 現在、期限付きロールは設定されていません（`/role-expiry set` で設定できます）。');
            return true;
        }

        const lastRunText = rule.lastRunAt
            ? `<t:${Math.floor(rule.lastRunAt / 1000)}:R>（直近解除: ${rule.lastRemovedCount ?? 0}件）`
            : '未実行';

        await interaction.editReply(
            `📋 **期限付きロール設定（${interaction.guild.name}）**\n` +
            `・対象ロール: <@&${rule.roleId}>\n` +
            `・解除までの日数: **${rule.days}日**\n` +
            `・最終チェック: ${lastRunText}`
        );
        return true;
    }

    if (sub === 'run') {
        const rule = await getRoleExpiryRule(db, interaction.guild.id);
        if (!rule) {
            await interaction.editReply('❌ 先に `/role-expiry set` で対象ロールと日数を設定してください。');
            return true;
        }

        const result = await processGuildRoleExpiry(interaction.guild, db, rule);
        if (!result.ok) {
            await interaction.editReply(`❌ チェックに失敗しました: ${result.errorMessage}`);
            return true;
        }

        await interaction.editReply(
            `✅ 期限チェックが完了しました（対象ロール保持者: ${result.checkedCount}名 / 解除: **${result.removedCount}名**）。`
        );
        return true;
    }

    return false;
}

module.exports = { handleRoleExpiryCommand };
