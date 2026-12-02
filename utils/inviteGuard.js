'use strict';

const COLLECTION = 'invite_guard_settings';

/** 入力されたURLまたはコードから招待コード部分（例: "abc123XYZ"）だけを抽出する */
function extractInviteCode(input) {
    const trimmed = input.trim();
    const match = trimmed.match(/(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)([a-zA-Z0-9-]+)/i);
    return match ? match[1] : trimmed;
}

/** サーバーの招待制限設定を取得する */
async function getInviteGuardConfig(db, guildId) {
    const doc = await db.collection(COLLECTION).doc(guildId).get();
    if (!doc.exists) return { enabled: false, allowedCodes: [] };
    const data = doc.data();
    return {
        enabled: Boolean(data.enabled),
        allowedCodes: Array.isArray(data.allowedCodes) ? data.allowedCodes : [],
    };
}

/** 許可する招待コードを追加（同時に機能を有効化） */
async function addAllowedInvite(db, guildId, guildName, rawInput) {
    const code = extractInviteCode(rawInput);
    const config = await getInviteGuardConfig(db, guildId);
    const nextCodes = [...new Set([...config.allowedCodes, code])];

    await db.collection(COLLECTION).doc(guildId).set({
        guildName,
        enabled: true,
        allowedCodes: nextCodes,
        updatedAt: new Date(),
    }, { merge: true });

    return code;
}

/** 許可リストから招待コードを削除 */
async function removeAllowedInvite(db, guildId, rawInput) {
    const code = extractInviteCode(rawInput);
    const config = await getInviteGuardConfig(db, guildId);
    const nextCodes = config.allowedCodes.filter(c => c !== code);

    await db.collection(COLLECTION).doc(guildId).set({
        allowedCodes: nextCodes,
        updatedAt: new Date(),
    }, { merge: true });

    return { code, removed: nextCodes.length !== config.allowedCodes.length };
}

/** 招待制限のON/OFF切り替え */
async function setInviteGuardEnabled(db, guildId, guildName, enabled) {
    await db.collection(COLLECTION).doc(guildId).set({
        guildName,
        enabled,
        updatedAt: new Date(),
    }, { merge: true });
}

module.exports = {
    extractInviteCode,
    getInviteGuardConfig,
    addAllowedInvite,
    removeAllowedInvite,
    setInviteGuardEnabled,
};
