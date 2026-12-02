'use strict';

const { EmbedBuilder, PermissionsBitField } = require('discord.js');
const { sendLog } = require('./permissions');

const COLLECTION = 'role_expiry_settings';
const DAY_MS = 24 * 60 * 60 * 1000;

/** guildId → { roleId: string, days: number, lastRunAt?: number, lastRemovedCount?: number } */
const cache = new Map();

/** Firestore の設定をリアルタイム購読してキャッシュする（起動時に1回呼ぶ） */
function startRoleExpirySync(client, db) {
    db.collection(COLLECTION).onSnapshot(
        snap => {
            snap.docChanges().forEach(change => {
                const d = change.doc.data() ?? {};
                if (change.type === 'removed' || !d.roleId || !d.days) {
                    cache.delete(change.doc.id);
                } else {
                    cache.set(change.doc.id, {
                        roleId: String(d.roleId),
                        days: Number(d.days),
                        lastRunAt: d.lastRunAt ?? null,
                        lastRemovedCount: d.lastRemovedCount ?? 0,
                    });
                }
            });
            console.log(`[role-expiry] 設定を同期しました（${cache.size} サーバー）`);
        },
        err => console.error('[role-expiry] 設定の同期エラー:', err.message)
    );
}

async function setRoleExpiryRule(db, guildId, roleId, days) {
    await db.collection(COLLECTION).doc(guildId).set(
        { roleId, days, updatedAt: Date.now() },
        { merge: true }
    );
}

async function removeRoleExpiryRule(db, guildId) {
    await db.collection(COLLECTION).doc(guildId).delete();
}

async function getRoleExpiryRule(db, guildId) {
    if (cache.has(guildId)) return cache.get(guildId);
    const doc = await db.collection(COLLECTION).doc(guildId).get();
    if (!doc.exists) return null;
    const d = doc.data() ?? {};
    if (!d.roleId || !d.days) return null;
    const rule = {
        roleId: String(d.roleId),
        days: Number(d.days),
        lastRunAt: d.lastRunAt ?? null,
        lastRemovedCount: d.lastRemovedCount ?? 0,
    };
    cache.set(guildId, rule);
    return rule;
}

/**
 * 1サーバー分の期限経過チェックとロール解除を実行する
 * @returns {{ ok: boolean, removedCount: number, checkedCount: number, errorMessage?: string }}
 */
async function processGuildRoleExpiry(guild, db, rule) {
    if (!rule?.roleId || !rule?.days) {
        return { ok: false, removedCount: 0, checkedCount: 0, errorMessage: '設定が不正です。' };
    }

    const me = guild.members.me;
    if (!me?.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
        return {
            ok: false,
            removedCount: 0,
            checkedCount: 0,
            errorMessage: 'Botに「ロールの管理」権限がありません。',
        };
    }

    const role = guild.roles.cache.get(rule.roleId) ?? await guild.roles.fetch(rule.roleId).catch(() => null);
    if (!role) {
        return {
            ok: false,
            removedCount: 0,
            checkedCount: 0,
            errorMessage: `対象ロール（ID: ${rule.roleId}）が見つかりません（削除された可能性があります）。`,
        };
    }

    if (role.position >= me.roles.highest.position) {
        return {
            ok: false,
            removedCount: 0,
            checkedCount: 0,
            errorMessage: `対象ロール ${role} がBotの最上位ロールより上（または同位）にあるため操作できません。ロールの順番を調整してください。`,
        };
    }

    const members = await guild.members.fetch();
    const thresholdMs = rule.days * DAY_MS;
    const now = Date.now();

    let checkedCount = 0;
    let removedCount = 0;

    for (const [, member] of members) {
        if (member.user.bot) continue;
        if (!member.roles.cache.has(role.id)) continue;
        if (!member.joinedTimestamp) continue;

        checkedCount++;
        if (now - member.joinedTimestamp >= thresholdMs) {
            try {
                await member.roles.remove(role, `参加から${rule.days}日経過したため自動解除`);
                removedCount++;

                Promise.resolve(sendLog(guild, new EmbedBuilder()
                    .setTitle('⏳ 期限付きロール自動解除')
                    .addFields(
                        { name: '対象ユーザー', value: `${member} (${member.user.tag})`, inline: true },
                        { name: '解除ロール',   value: `${role}`, inline: true },
                        { name: '設定日数',     value: `${rule.days}日`, inline: true },
                        { name: '参加日時',     value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:F>`, inline: false }
                    )
                    .setColor(0xF39C12)
                    .setTimestamp(), db)).catch(() => {});

                await new Promise(r => setTimeout(r, 300));
            } catch (e) {
                console.error(`[role-expiry] ロール解除失敗 (${guild.id} / ${member.id}):`, e.message);
            }
        }
    }

    await db.collection(COLLECTION).doc(guild.id).set(
        { lastRunAt: now, lastRemovedCount: removedCount },
        { merge: true }
    );

    return { ok: true, removedCount, checkedCount };
}

async function runRoleExpirySweep(client, db) {
    for (const [guildId, rule] of cache.entries()) {
        const guild = client.guilds.cache.get(guildId) ?? await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) continue;
        try {
            const res = await processGuildRoleExpiry(guild, db, rule);
            if (!res.ok) {
                console.warn(`[role-expiry] サーバー処理スキップ (${guild.name}/${guild.id}): ${res.errorMessage}`);
            }
        } catch (e) {
            console.error(`[role-expiry] サーバー処理エラー (${guildId}):`, e.message);
        }
    }
}

function startRoleExpiryMonitor(client, db) {
    startRoleExpirySync(client, db);
    // 1時間ごとに巡回（日数単位の判定のため十分）
    setInterval(() => {
        runRoleExpirySweep(client, db).catch(e => console.error('[role-expiry] 定期巡回エラー:', e));
    }, 60 * 60 * 1000);
}

module.exports = {
    startRoleExpirySync,
    setRoleExpiryRule,
    removeRoleExpiryRule,
    getRoleExpiryRule,
    processGuildRoleExpiry,
    runRoleExpirySweep,
    startRoleExpiryMonitor,
};
