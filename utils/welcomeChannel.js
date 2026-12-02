'use strict';

const { EmbedBuilder, PermissionsBitField } = require('discord.js');

const COLLECTION = 'welcome_channel_settings';
const cache = new Map(); // guildId → { channelId, title, message }

function startWelcomeChannelSync(db) {
    db.collection(COLLECTION).onSnapshot(
        snap => {
            snap.docChanges().forEach(change => {
                const d = change.doc.data() ?? {};
                if (change.type === 'removed' || !d.channelId || !d.message) {
                    cache.delete(change.doc.id);
                } else {
                    cache.set(change.doc.id, {
                        channelId: String(d.channelId),
                        title: d.title ? String(d.title) : '🎉 ようこそ！',
                        message: String(d.message),
                    });
                }
            });
            console.log(`[welcome-channel] 設定を同期しました（${cache.size} サーバー）`);
        },
        err => console.error('[welcome-channel] 設定の同期エラー:', err.message)
    );
}

async function setWelcomeChannelRule(db, guildId, { channelId, title, message }) {
    await db.collection(COLLECTION).doc(guildId).set(
        { channelId, title: title?.trim() || '🎉 ようこそ！', message, updatedAt: Date.now() },
        { merge: true }
    );
}

async function removeWelcomeChannelRule(db, guildId) {
    await db.collection(COLLECTION).doc(guildId).delete();
}

async function getWelcomeChannelRule(db, guildId) {
    if (cache.has(guildId)) return cache.get(guildId);
    const doc = await db.collection(COLLECTION).doc(guildId).get();
    if (!doc.exists) return null;
    const d = doc.data() ?? {};
    if (!d.channelId || !d.message) return null;
    const rule = {
        channelId: String(d.channelId),
        title: d.title ? String(d.title) : '🎉 ようこそ！',
        message: String(d.message),
    };
    cache.set(guildId, rule);
    return rule;
}

function formatWelcomeText(template, member, { userAsMention = true } = {}) {
    const userValue = userAsMention
        ? `${member}`
        : (member.displayName || member.user.username);

    return String(template ?? '')
        .replace(/\{user\}/g, userValue)
        .replace(/\{username\}/g, member.user.username)
        .replace(/\{server\}/g, member.guild.name);
}

function extractUserMentionIds(text, fallbackUserId) {
    const ids = new Set();
    if (fallbackUserId) ids.add(fallbackUserId);

    const regex = /<@!?(\d{15,22})>/g;
    let match;
    while ((match = regex.exec(String(text ?? ''))) !== null) {
        ids.add(match[1]);
    }
    return [...ids];
}

async function handleWelcomeChannelMemberAdd(member, db) {
    if (!member?.guild || member.user?.bot) return;

    const rule = await getWelcomeChannelRule(db, member.guild.id);
    if (!rule) return;

    const channel = member.guild.channels.cache.get(rule.channelId)
        ?? await member.guild.channels.fetch(rule.channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;

    const me = member.guild.members.me;
    const perms = channel.permissionsFor(me);
    if (!perms?.has(PermissionsBitField.Flags.SendMessages) || !perms?.has(PermissionsBitField.Flags.EmbedLinks)) {
        console.warn(`[welcome-channel] 送信権限が不足しています: #${channel.name} (${member.guild.id})`);
        return;
    }

    const description = formatWelcomeText(rule.message, member, { userAsMention: true });
    const title = formatWelcomeText(rule.title, member, { userAsMention: false });
    const allowedUserIds = extractUserMentionIds(`${title}\n${description}`, member.id);

    const embed = new EmbedBuilder()
        .setTitle(title)
        .setDescription(description)
        .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
        .setColor(0x5865F2)
        .setTimestamp();

    await channel.send({
        content: `${member}`,
        embeds: [embed],
        allowedMentions: {
            users: allowedUserIds,
            parse: [],
        },
    }).catch(e => console.error('[welcome-channel] 送信失敗:', e.message));
}

module.exports = {
    startWelcomeChannelSync,
    setWelcomeChannelRule,
    removeWelcomeChannelRule,
    getWelcomeChannelRule,
    handleWelcomeChannelMemberAdd,
};
