'use strict';

// ─── この Bot の役割 ─────────────────────────────────────────
// JyracBOT（本体）は、パネル（ボタン）を持つ機能だけを動かす。
// 防災・人狼/VC・Google 連携は、別のリポジトリ・別の Bot に分けた（jyrac-quake / jyrac-game / jyrac-google）。
// 分けた機能のコード（utils/ と commands/）は、handlers.js が読み込むので、まだ残してある。使われないだけ。
// 消すときは、interactions/handlers.js と index.js から、先に参照を外すこと。
//
// 役割は、環境変数 BOT_ROLE で切り替えられる。未設定なら、core。

const FEATURES = [
    'activity', 'roleExpiry', 'welcome', 'entryMessage', 'inviteGuard', 'verifyReaction', 'formTicket',
    // 以下は、別の Bot に分けたので、core では動かさない
    'quake', 'nerv', 'chatTime', 'vcTime', 'vcAuto', 'jinro', 'googleLink', 'cardReport',
];

const ROLES = {
    // 本体
    core: {
        intents: ['Guilds', 'GuildMembers', 'GuildMessages', 'MessageContent', 'GuildMessageReactions', 'GuildInvites'],
        partials: ['Message', 'Channel', 'Reaction'],
        commands: [
            'verify', 'unverify', 'verifies', 'ticket', 'delete', 'log',
            'give-role', 'remove-role', 'role-confirmation', 'role-expiry',
            'welcome', 'entry-message', 'change-name', 'schedule', 'recruit',
            'notice', 'broadcast', 'request', 'help', 'export',
            'grant-access', 'revoke-access', 'list-access',
            'invite-guard', 'form', 'ip-allow',
        ],
        features: ['activity', 'roleExpiry', 'welcome', 'entryMessage', 'inviteGuard', 'verifyReaction', 'formTicket'],
    },

    // 切り戻し用: 全部入り（分割前と同じ）。BOT_ROLE=all を入れたときだけ。他の Bot と同時には動かさないこと
    all: {
        intents: [
            'Guilds', 'GuildMembers', 'GuildMessages', 'MessageContent', 'GuildMessageReactions',
            'GuildVoiceStates', 'GuildInvites', 'DirectMessages', 'DirectMessageReactions',
        ],
        partials: ['Message', 'Channel', 'Reaction'],
        commands: null,
        features: FEATURES,
    },
};

const ROLE_NAME = (process.env.BOT_ROLE || 'core').trim().toLowerCase();
const ROLE = ROLES[ROLE_NAME];

if (!ROLE) {
    console.error(`[roles] BOT_ROLE="${process.env.BOT_ROLE}" は、未定義の役割です。使えるのは: ${Object.keys(ROLES).join(', ')}`);
    process.exit(1);
}

const FEATURE_SET = new Set(ROLE.features);

/** この役割で、その機能を動かすか */
function hasFeature(name) {
    if (!FEATURES.includes(name)) throw new Error(`[roles] 未定義の機能: ${name}`);
    return FEATURE_SET.has(name);
}

console.log(`[roles] BOT_ROLE=${ROLE_NAME} / intents=${ROLE.intents.join(',')} / features=${ROLE.features.join(',')}`);

module.exports = { ROLE, ROLE_NAME, ROLES, FEATURES, hasFeature };
