'use strict';

require('dotenv').config();

const {
    Client,
    GatewayIntentBits,
    Partials,
    REST,
    Routes,
    SlashCommandBuilder,
    ChannelType,
    ActivityType,
    Events,
    EmbedBuilder,
    InteractionContextType,
} = require('discord.js');

const express = require('express');
const admin   = require('firebase-admin');

// ─── モジュール読み込み ────────────────────────────────────────
const { ACTIVITIES, PUBLIC_COMMANDS, MODAL_COMMANDS, OWNER_COMMANDS } = require('./config');
const { ROLE, hasFeature } = require('./roles'); // BOT_ROLE（未設定なら all = 従来どおり）
const { hasCommandAccess, sendCommandLog, sendLog } = require('./utils/permissions');
const { startEarthquakeMonitor }          = require('./utils/earthquake');
const { startNervMonitor }                 = require('./utils/nerv');
const { getVerifyPanelRoleId }             = require('./utils/verifyPanel');
const { startRoleExpiryMonitor }           = require('./utils/roleExpiry');
const { startWelcomeChannelSync, handleWelcomeChannelMemberAdd } = require('./utils/welcomeChannel');

const { handleAdminCommand }      = require('./commands/admin');
const { handleModerationCommand } = require('./commands/moderation');
const { handleMessagingCommand }  = require('./commands/messaging');
const { handleExportCommand }     = require('./commands/export');
const { handleEarthquakeCommand } = require('./commands/earthquake');
const { handleEntryMessageCommand, handleGuildMemberAdd } = require('./commands/entryMessage');
const { handleChangeNameCommand } = require('./commands/changeName');
const { handleScheduleCommand } = require('./commands/schedule');
const { handleRecruitCommand }  = require('./commands/recruit');
const { handleChatTimeCommand }  = require('./commands/chatTime');
const { startChatTimeSync, handleChatTimeMessage } = require('./utils/chatTime');
const { handleVcTimeCommand }    = require('./commands/vcTime');
const { startVcTimeSync, handleVcTimeVoiceUpdate } = require('./utils/vcTime');
const { handleCardReportCommand } = require('./commands/cardReport');
const { runDailyJobsIfNeeded } = require('./utils/cardReportSchedule');
const { handleVcAutoCommand } = require('./commands/vcAuto');
const {
    loadVcAutoCache,
    reconcileVcAutoSessions,
    handleVoiceStateUpdate,
    handleChannelDelete,
} = require('./utils/vcAuto');
const { handleInviteGuardCommand } = require('./commands/inviteGuard');
const { getInviteGuardConfig }     = require('./utils/inviteGuard');
const { handleRoleExpiryCommand }  = require('./commands/roleExpiry');
const { handleWelcomeCommand }     = require('./commands/welcome');
const { handleIpAllowCommand }     = require('./commands/ipAllow');

const { handleButton, handleModal, handleSelectMenu, handleUserSelect, handleJinroVoteReaction, createTicketChannelCore } = require('./interactions/handlers');
const { handleJinroCommand, handleJinroDmRelay } = require('./commands/jinro');
const { startLinkClient } = require('./utils/googleLink');
const { handleFormCommand } = require('./commands/form');
const {
    handleFormTicketWebhookMessage,
    FORM_TICKET_CHANNEL_ID,
    FORM_TICKET_WEBHOOK_ID,
} = require('./utils/formTicket');

// ─── ログ除外サーバーID ────────────────────────────────────────
const LOG_EXCLUDED_GUILD_IDS = new Set(['1554083416281063424']);

// ─── 起動時診断ログ ─────────────────────────────────────────────
console.log(`[起動診断] Node.js: ${process.version} / platform: ${process.platform} / arch: ${process.arch}`);

// ─── Firebase 初期化 ───────────────────────────────────────────
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

// ─── セッション・キャッシュストア ──────────────────────────────
const broadcastRoleMap  = new Map(); // userId → roleId
const ticketMessages    = new Map(); // key → panelDesc
const cardAttachmentMap = new Map(); // userId → {nickname, attachments, expiresAt}（/card-report 用）
const jinroSessions     = new Map(); // messageId → {gmId, guildId, players, distributed, ...}（/game-jinro 用）
const jinroVoteMessages = new Map(); // DMメッセージID → {sid, voterId}（/game-jinro 投票リアクション用）
const verifyPanelCache  = new Map(); // `${messageId}:${emojiKey}` → roleId（リアクション連打時のFirestore負荷軽減）

// ─── Discord への接続先 ────────────────────────────────────────
// ブローカー経由にする場合だけ DISCORD_API_BASE を設定する（例: https://discord-broker.netbird.cloud/api）。
// 未設定なら従来どおり Discord へ直接つなぐ。Gateway の URL は /gateway/bot の応答で決まるので、ここでは指定しない。
const restOptions = process.env.DISCORD_API_BASE ? { api: process.env.DISCORD_API_BASE } : {};

// ─── Discord Client ────────────────────────────────────────────
const client = new Client({
    rest: restOptions,
    // intents と partials は、roles.js の役割ごとの定義による（all なら、従来と同じ）。
    // 補足: GuildInvites は /invite-guard、DirectMessages と DirectMessageReactions は /game-jinro のために要る
    intents: ROLE.intents.map(name => GatewayIntentBits[name]),
    partials: ROLE.partials.map(name => Partials[name]),
});

// ─── スラッシュコマンド定義 ────────────────────────────────────
const allCommands = [
    new SlashCommandBuilder()
        .setName('verify')
        .setDescription('認証パネル（パネル＋ボタン形式）を作成します')
        .addRoleOption(o => o.setName('role').setDescription('付与するロール').setRequired(true))
        .addStringOption(o => o.setName('title').setDescription('パネルのタイトル'))
        .addStringOption(o => o.setName('description').setDescription('パネルの説明文')),

    new SlashCommandBuilder()
        .setName('unverify')
        .setDescription('ロール解除パネルを作成します')
        .addRoleOption(o => o.setName('role').setDescription('剥奪するロール').setRequired(true))
        .addStringOption(o => o.setName('title').setDescription('パネルのタイトル'))
        .addStringOption(o => o.setName('description').setDescription('パネルの説明文')),

    new SlashCommandBuilder()
        .setName('verifies')
        .setDescription('最大15ロール対応のリアクション式認証パネルを作成します（role-1が1番目の絵文字と同期）')
        .addRoleOption(o => o.setName('role-1').setDescription('1番目のリアクションに対応するロール').setRequired(true))
        .addRoleOption(o => o.setName('role-2').setDescription('2番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-3').setDescription('3番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-4').setDescription('4番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-5').setDescription('5番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-6').setDescription('6番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-7').setDescription('7番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-8').setDescription('8番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-9').setDescription('9番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-10').setDescription('10番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-11').setDescription('11番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-12').setDescription('12番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-13').setDescription('13番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-14').setDescription('14番目のリアクションに対応するロール'))
        .addRoleOption(o => o.setName('role-15').setDescription('15番目のリアクションに対応するロール'))
        .addStringOption(o => o.setName('title').setDescription('パネルのタイトル'))
        .addStringOption(o => o.setName('description').setDescription('パネルの説明文')),

    new SlashCommandBuilder()
        .setName('ticket')
        .setDescription('チケット機能（パネル設置・カテゴリー管理）')
        .addSubcommand(sub => sub
            .setName('panel')
            .setDescription('チケットパネルを設置します')
            .addRoleOption(o => o.setName('admin-role').setDescription('対応を行う管理ロール（既定値）').setRequired(true))
            .addStringOption(o => o.setName('title').setDescription('パネルのタイトル'))
            .addStringOption(o => o.setName('description').setDescription('パネルの説明文'))
            .addStringOption(o => o.setName('panel-desc').setDescription('チケット作成時に送信されるメッセージ（既定値）'))
        )
        .addSubcommand(sub => sub
            .setName('category-add')
            .setDescription('チケット作成時に選択できるカテゴリーを登録します')
            .addStringOption(o => o.setName('name').setDescription('カテゴリー名').setRequired(true))
            .addStringOption(o => o.setName('emoji').setDescription('カテゴリーに表示する絵文字').setRequired(true))
            .addRoleOption(o => o.setName('admin-role').setDescription('このカテゴリー専用の対応ロール（省略時はパネルの既定ロール）'))
            .addChannelOption(o => o.setName('parent').setDescription('チケットチャンネルの作成先カテゴリー').addChannelTypes(ChannelType.GuildCategory))
            .addStringOption(o => o.setName('panel-desc').setDescription('このカテゴリー専用のチケット内メッセージ（省略時はパネルの既定値）'))
        )
        .addSubcommand(sub => sub
            .setName('category-remove')
            .setDescription('登録済みのチケットカテゴリーを削除します')
            .addStringOption(o => o.setName('name').setDescription('削除するカテゴリー名').setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('category-list')
            .setDescription('登録済みのチケットカテゴリー一覧を表示します')
        ),

    new SlashCommandBuilder()
        .setName('delete')
        .setDescription('メッセージを一括削除します')
        .addIntegerOption(o => o.setName('amount').setDescription('件数(1-100)').setRequired(true).setMinValue(1).setMaxValue(100)),

    new SlashCommandBuilder()
        .setName('log')
        .setDescription('ログの送信先を設定または解除します')
        .addChannelOption(o => o.setName('channel').setDescription('送信先チャンネル（指定なしで設定解除）').setRequired(false)),

    new SlashCommandBuilder()
        .setName('give-role')
        .setDescription('指定したユーザーにロールを付与します')
        .addUserOption(o => o.setName('target').setDescription('対象ユーザー').setRequired(true))
        .addRoleOption(o => o.setName('role').setDescription('付与するロール').setRequired(true)),

    new SlashCommandBuilder()
        .setName('remove-role')
        .setDescription('指定したユーザーからロールを剥奪します')
        .addUserOption(o => o.setName('target').setDescription('対象ユーザー').setRequired(true))
        .addRoleOption(o => o.setName('role').setDescription('剥奪するロール').setRequired(true)),

    new SlashCommandBuilder()
        .setName('role-confirmation')
        .setDescription('指定ユーザーが所持しているロールの一覧を確認します')
        .addUserOption(o => o.setName('target').setDescription('確認対象のユーザー').setRequired(true)),

    new SlashCommandBuilder()
        .setName('role-expiry')
        .setDescription('サーバー参加から指定日数経過したメンバーの特定ロールを自動解除します')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('対象ロールと経過日数を設定します')
            .addRoleOption(o => o.setName('role').setDescription('自動解除するロール').setRequired(true))
            .addIntegerOption(o => o.setName('days').setDescription('参加から何日後に外すか（例: 90）').setRequired(true).setMinValue(1).setMaxValue(3650))
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('期限付きロールの自動解除を停止・削除します')
        )
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('現在の期限付きロール設定を表示します')
        )
        .addSubcommand(sub => sub
            .setName('run')
            .setDescription('今すぐ期限経過をチェックしてロールを解除します')
        ),

    new SlashCommandBuilder()
        .setName('welcome')
        .setDescription('新規参加者向けのウェルカム案内（1on1やルール・リンクなど）を設定します')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('送信先チャンネルを選び、モーダルで案内文（メンション・リンク可）を入力します')
            .addChannelOption(o => o
                .setName('channel')
                .setDescription('案内を流すチャンネル')
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                .setRequired(true)
            )
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('ウェルカムチャンネル通知を解除します')
        )
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('現在のウェルカム通知設定を表示します')
        ),

    new SlashCommandBuilder()
        .setName('entry-message')
        .setDescription('新規メンバー参加時に送信するDMメッセージを設定します'),

    new SlashCommandBuilder()
        .setName('change-name')
        .setDescription('名前変更パネルを作成します（ボタンを押すとモーダルで自分のニックネームを変更できます）')
        .addStringOption(o => o.setName('title').setDescription('パネルのタイトル'))
        .addStringOption(o => o.setName('description').setDescription('パネルの説明文'))
        .addStringOption(o => o.setName('modal-title').setDescription('ボタンを押した際に表示するモーダルのタイトル')),

    new SlashCommandBuilder()
        .setName('schedule')
        .setDescription('日程調整パネル（調整さん風）を作成します。プルダウンで日程を選んで⭕🔺❌を回答できます'),

    new SlashCommandBuilder()
        .setName('recruit')
        .setDescription('イベント・ゲーム・作業の参加者募集パネルを作成します（定員・補欠・DM通知付き）')
        .setContexts(InteractionContextType.Guild),

    new SlashCommandBuilder()
        .setName('notice')
        .setDescription('コマンドを実行したサーバーの全メンバーにお知らせをDM送信します(管理者専用)')
        .addStringOption(o => o.setName('password').setDescription('認証パスワード').setRequired(true)),

    new SlashCommandBuilder()
        .setName('broadcast')
        .setDescription('指定ロールの所持者に一斉DMを送信します(管理者専用)')
        .addRoleOption(o => o.setName('target-role').setDescription('送信対象のロール').setRequired(true))
        .addStringOption(o => o.setName('password').setDescription('認証パスワード').setRequired(true)),

    new SlashCommandBuilder()
        .setName('request')
        .setDescription('新規コマンドの作成依頼を送ります'),

    new SlashCommandBuilder()
        .setName('help')
        .setDescription('コマンドの一覧と詳細を表示します'),

    new SlashCommandBuilder()
        .setName('export')
        .setDescription('チャンネルまたはカテゴリーのメッセージをテキストファイルにエクスポートします')
        .addChannelOption(o => o.setName('channel').setDescription('エクスポートするチャンネル（省略時: 現在のチャンネル）').setRequired(false))
        .addChannelOption(o => o
            .setName('category')
            .setDescription('一括エクスポートするカテゴリー（指定時はカテゴリー内の全テキストチャンネルを書き出します）')
            .addChannelTypes(ChannelType.GuildCategory)
            .setRequired(false)
        )
        .addIntegerOption(o => o.setName('limit').setDescription('取得するメッセージ数（省略時: 全件 / カテゴリー時はチャンネルごとの上限）').setMinValue(1).setRequired(false))
        .addStringOption(o => o.setName('before').setDescription('このメッセージID以前のメッセージを取得').setRequired(false))
        .addStringOption(o => o.setName('after').setDescription('このメッセージID以降のメッセージを取得').setRequired(false)),

    new SlashCommandBuilder()
        .setName('earthquake-setup')
        .setDescription('地震・緊急地震速報の通知チャンネルを設定または解除します')
        .addChannelOption(o => o.setName('channel').setDescription('通知先チャンネル（省略すると設定を解除）').setRequired(false)),

    new SlashCommandBuilder()
        .setName('earthquake-test')
        .setDescription('地震通知の表示テストを行います（管理者専用）')
        .addStringOption(o =>
            o.setName('type')
                .setDescription('通知の種類')
                .setRequired(true)
                .addChoices(
                    { name: '🌏 震源・震度情報（確定報）',          value: 'quake' },
                    { name: '🚨 緊急地震速報（EEW）形式',            value: 'eew' },
                    { name: '▶️ 震度速報→震源情報→確定報 の連続テスト', value: 'sequence' },
                    { name: '🌊 津波警報・注意報',                  value: 'tsunami' },
                )
        )
        .addStringOption(o =>
            o.setName('location')
                .setDescription('震源地プリセット')
                .setRequired(false)
                .addChoices(
                    { name: '東京 (東京湾北部)',          value: 'tokyo' },
                    { name: '大阪 (大阪府南部)',          value: 'osaka' },
                    { name: '仙台 (宮城県沖)',            value: 'sendai' },
                    { name: '福岡 (福岡県西方沖)',        value: 'fukuoka' },
                    { name: '北海道 (胆振地方中東部)',    value: 'hokkaido' },
                    { name: '沖縄 (沖縄本島近海)',        value: 'okinawa' },
                )
        ),

    new SlashCommandBuilder()
        .setName('weather-setup')
        .setDescription('特務機関NERVの気象情報を自動通知するチャンネルを設定します')
        .addChannelOption(o => o.setName('channel')
            .setDescription('通知先チャンネル (省略すると設定を解除します)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        ),

    new SlashCommandBuilder()
        .setName('chat-time')
        .setDescription('指定した時間帯は、サーバー全体で管理権限を持つ人以外の投稿を禁止します（JST）')
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('投稿禁止時間を設定します')
            .addStringOption(o => o.setName('start').setDescription('開始時刻 HH:MM（例: 22:00）').setRequired(true))
            .addStringOption(o => o.setName('end').setDescription('終了時刻 HH:MM（例: 06:00 ※日付をまたぐ指定も可）').setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('投稿禁止時間の設定を解除します')
        )
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('現在の投稿禁止時間の設定を表示します')
        ),

    new SlashCommandBuilder()
        .setName('vc-time')
        .setDescription('指定した時間帯は、サーバー全体で全メンバー（管理者含む）のVC参加・通話を禁止します（JST）')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('VC禁止時間を設定します')
            .addStringOption(o => o.setName('start').setDescription('開始時刻 HH:MM（例: 22:00）').setRequired(true))
            .addStringOption(o => o.setName('end').setDescription('終了時刻 HH:MM（例: 06:00 ※日付をまたぐ指定も可）').setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('VC禁止時間の設定を解除します')
        )
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('現在のVC禁止時間の設定を表示します')
        ),

    new SlashCommandBuilder()
        .setName('weather-nerv')
        .setDescription('特務機関NERVの最新情報を都道府県名で検索し、最新の1件を表示します')
        .addStringOption(o => o.setName('prefecture').setDescription('都道府県名（例: 東京都、大阪府、福岡県、北海道）').setRequired(true)),

    new SlashCommandBuilder()
        .setName('grant-access')
        .setDescription('指定ユーザーに全コマンドの使用を許可します（オーナー専用）')
        .addUserOption(o => o.setName('target').setDescription('許可するユーザー').setRequired(true)),

    new SlashCommandBuilder()
        .setName('revoke-access')
        .setDescription('指定ユーザーのコマンド使用許可を解除します（オーナー専用）')
        .addUserOption(o => o.setName('target').setDescription('解除するユーザー').setRequired(true)),

    new SlashCommandBuilder()
        .setName('list-access')
        .setDescription('コマンド使用を許可しているユーザーの一覧を表示します（オーナー専用）'),

    new SlashCommandBuilder()
        .setName('vc-auto')
        .setDescription('通話VCの自動作成（参加で同名VCを複製・設定パネル設置・終了時にエクスポートをDM送信して削除）')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('待機VCを登録します（誰かが入ると同名の新しいVCが作られます）')
            .addChannelOption(o => o.setName('channel').setDescription('対象のボイスチャンネル').addChannelTypes(ChannelType.GuildVoice).setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('待機VCの登録を解除します（VC自体は削除されません）')
            .addChannelOption(o => o.setName('channel').setDescription('解除するVC（省略するとこのサーバーの全て）').addChannelTypes(ChannelType.GuildVoice))
        )
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('待機中・使用中のVCを表示します')
        ),

    new SlashCommandBuilder()
        .setName('invite-guard')
        .setDescription('特定の招待リンク以外が発行された際に自動無効化し、発行者DMへ正規リンクを案内します')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('add')
            .setDescription('許可する招待リンクを追加し、制限を有効化します')
            .addStringOption(o => o.setName('invite').setDescription('招待URL または 招待コード（例: https://discord.gg/xxxx）').setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('remove')
            .setDescription('許可リストから招待リンクを削除します')
            .addStringOption(o => o.setName('invite').setDescription('削除する招待URL または 招待コード').setRequired(true))
        )
        .addSubcommand(sub => sub
            .setName('list')
            .setDescription('現在の制限状態と許可リストを表示します')
        )
        .addSubcommand(sub => sub
            .setName('off')
            .setDescription('招待リンクの自動無効化を無効化します')
        ),

    new SlashCommandBuilder()
        .setName('card-report')
        .setDescription('名刺取次を報告します（DM限定・画像1枚以外はすべて任意）')
        .setContexts(InteractionContextType.BotDM)
        .addAttachmentOption(o => o.setName('image').setDescription('名刺の写真').setRequired(true)),

    new SlashCommandBuilder()
        .setName('game-jinro')
        .setDescription('防災人狼のゲームマスターパネルを作成します（プレイヤー選択プルダウン付き・公開表示）')
        .setContexts(InteractionContextType.Guild),

    new SlashCommandBuilder()
        .setName('form')
        .setDescription('情報部への依頼フォームの案内パネルを設置します'),

    new SlashCommandBuilder()
        .setName('ip-allow')
        .setDescription('このネットワーク（IP）を12時間ゲートに許可するリンクを発行します（対象ロールのみ）')
        .setContexts(InteractionContextType.Guild),

].map(c => c.toJSON());

// 登録するのは、この役割のコマンドだけ（PUT は全置換なので、役割から外したコマンドは、Discord 側からも消える）
const commands = ROLE.commands
    ? allCommands.filter(c => ROLE.commands.includes(c.name))
    : allCommands;

// ─── Bot 起動イベント ──────────────────────────────────────────
client.once(Events.ClientReady, async () => {
    const rest = new REST({ version: '10', ...restOptions }).setToken(process.env.DISCORD_TOKEN);
    try {
        await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
        console.log('--- All Commands Registered ---');
    } catch (error) {
        console.error(error);
    }

    if (hasFeature('activity')) setInterval(() => {
        try {
            client.user.setActivity(
                ACTIVITIES[Math.floor(Math.random() * ACTIVITIES.length)],
                { type: ActivityType.Custom }
            );
        } catch (e) {
            console.error('[activity] 更新エラー:', e.message);
        }
    }, 15000);

    if (hasFeature('quake'))      startEarthquakeMonitor(client, db);
    if (hasFeature('chatTime'))   startChatTimeSync(db);
    if (hasFeature('vcTime'))     startVcTimeSync(client, db);
    if (hasFeature('nerv'))       startNervMonitor(client, db);
    if (hasFeature('roleExpiry')) startRoleExpiryMonitor(client, db);
    if (hasFeature('welcome'))    startWelcomeChannelSync(db);

    // ─── /invite-guard 定期巡回（API直接取得・GUILD_ID強制チェック・ハング防止版）───
    const sweepUnauthorizedInvites = async () => {
        try {
            const fetchedGuilds = await client.guilds.fetch();
            const guildIds = new Set(fetchedGuilds.keys());

            // 環境変数 GUILD_ID（およびカンマ区切り GUILD_IDS 対応）も漏れなくチェック対象に追加
            if (process.env.GUILD_ID) {
                guildIds.add(process.env.GUILD_ID.trim());
            }
            if (process.env.GUILD_IDS) {
                for (const id of process.env.GUILD_IDS.split(',')) {
                    const trimmed = id.trim();
                    if (trimmed) guildIds.add(trimmed);
                }
            }

            const visibleGuildIds = [...guildIds].filter(id => !LOG_EXCLUDED_GUILD_IDS.has(id));
            const envGuildIdLog = process.env.GUILD_ID && !LOG_EXCLUDED_GUILD_IDS.has(process.env.GUILD_ID.trim())
                ? process.env.GUILD_ID
                : '非表示/未設定';
            console.log(`[invite-guard診断] チェック対象サーバーID一覧: ${JSON.stringify(visibleGuildIds)} / 環境変数GUILD_ID:${envGuildIdLog}`);

            for (const guildId of guildIds) {
                const shouldLog = !LOG_EXCLUDED_GUILD_IDS.has(guildId);
                try {
                    const guild = await client.guilds.fetch(guildId);
                    const config = await getInviteGuardConfig(db, guild.id);
                    if (shouldLog) {
                        console.log(`[invite-guard診断] サーバー:${guild.name}(${guild.id}) / enabled:${config.enabled} / 許可:${JSON.stringify(config.allowedCodes)}`);
                    }
                    if (!config.enabled) continue;

                    const invites = await guild.invites.fetch();
                    if (shouldLog) {
                        console.log(`[invite-guard診断] 取得した招待数:${invites.size} / コード一覧:${JSON.stringify([...invites.keys()])}`);
                    }

                    for (const invite of invites.values()) {
                        if (config.allowedCodes.includes(invite.code)) continue;
                        if (shouldLog) {
                            console.log(`[invite-guard診断] 削除実行開始: ${invite.code} (チャンネル:#${invite.channel?.name || '不明'})`);
                        }
                        await Promise.race([
                            invite.delete('許可されていない招待リンクのため定期巡回で自動削除'),
                            new Promise((_, reject) => setTimeout(() => reject(new Error('削除APIタイムアウト(10秒)')), 10000)),
                        ]);
                        if (shouldLog) {
                            console.log(`[invite-guard診断] 削除成功: ${invite.code}`);
                        }
                    }
                } catch (err) {
                    if (shouldLog) {
                        console.error(`[invite-guard診断] サーバー処理エラー (${guildId}):`, err.message);
                    }
                }
            }
        } catch (err) {
            console.error('[invite-guard診断] 定期巡回全体エラー:', err.message);
        }
    };
    if (hasFeature('inviteGuard')) {
        sweepUnauthorizedInvites();
        setInterval(sweepUnauthorizedInvites, 5 * 60 * 1000); // 5分おきに自動スキャン
    }

    if (hasFeature('vcAuto')) {
        loadVcAutoCache(db)
            .then(() => reconcileVcAutoSessions(client, db))
            .catch(err => console.error('[vc-auto] 初期化エラー:', err));
    }

    console.log(`Logged in as ${client.user.tag}`);
});

// ─── Keep Alive & Web Endpoints (Render用) ─────────────────────
// 外に開けているのは、この 2 つ（/ と /health）だけ。Render の Web サービスは、ポートを開ける必要があり、
// /health は、外部の watchdog（GitHub Actions）と、Render の死活確認が使う。
// 本文は読まない（JSON パーサーは付けない）。返す内容も最小限にする。
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    next();
});

app.get('/', (req, res) => res.send('Bot is online!'));
app.get('/health', (req, res) => {
    const ready = client.isReady();
    res.status(ready ? 200 : 503).json({ ready });
    if (ready && hasFeature('cardReport')) {
        runDailyJobsIfNeeded(client, db).catch(err => console.error('[card-report] 定期ジョブ確認に失敗:', err));
    }
});

// それ以外は、すべて 404（中身を返さない）
app.use((req, res) => res.status(404).type('text/plain').send('not found'));

app.listen(process.env.PORT || 3000);

// Google Workspace 連携: Cloudflare Worker に WebSocket で外向きに接続し、頼まれたロール付与などを行う
// （連携リンクの発行と Discord の OAuth は、Worker 側。Bot は、外から受けるエンドポイントを持たない）
if (hasFeature('googleLink')) startLinkClient(client, db);

// ─── インタラクション受信 ──────────────────────────────────────

/**
 * Discordのインタラクショントークンが既に失効している場合のエラーかどうかを判定する。
 * 10062 = Unknown interaction（3秒の応答期限切れ）
 * 10008 = Unknown Message（編集対象のメッセージが既に消えている等）
 * 40060 = already acknowledged（二重に応答しようとした）
 * これらはBot側の不具合ではなく「間に合わなかった／既に終わった」状態なので、
 * スタックトレースを撒き散らさず静かにあきらめるのが正しい。
 */
function isStaleInteractionError(e) {
    return e && typeof e.code !== 'undefined' && [10062, 10008, 40060].includes(e.code);
}

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
        const { commandName } = interaction;

        if (OWNER_COMMANDS.includes(commandName)) {
            await handleAdminCommand(interaction, db);
            return;
        }

        if (PUBLIC_COMMANDS.includes(commandName)) {
            if (await handleModerationCommand(interaction, db, ticketMessages)) return;
            if (await handleExportCommand(interaction, db)) return;
            if (await handleEarthquakeCommand(interaction, client, db)) return;
            if (await handleMessagingCommand(interaction, db, broadcastRoleMap)) return;
            if (await handleEntryMessageCommand(interaction, db)) return;
            if (await handleChangeNameCommand(interaction, db)) return;
            if (await handleScheduleCommand(interaction)) return;
            if (await handleRecruitCommand(interaction)) return;
            if (await handleChatTimeCommand(interaction, db)) return;
            if (await handleCardReportCommand(interaction, db, cardAttachmentMap)) return;
            if (await handleJinroCommand(interaction, db, jinroSessions)) return;
            if (await handleFormCommand(interaction)) return;
            if (await handleRoleExpiryCommand(interaction, db)) return;
            if (await handleWelcomeCommand(interaction, db)) return;
            if (await handleIpAllowCommand(interaction, db)) return;
            return;
        }

        if (!MODAL_COMMANDS.includes(commandName)) {
            // 何らかの理由（Bot起動直後のGateway再接続中、瞬間的なイベントループの遅延など）で
            // Discordの3秒応答期限を過ぎていると、ここで「Unknown interaction」が発生する。
            // この場合トークンは既に死んでいるため、以降 reply/editReply を呼んでも同じエラーが
            // 連鎖するだけ。ログだけ残して静かに終了する。
            try {
                await interaction.deferReply({ flags: 64 });
            } catch (e) {
                if (isStaleInteractionError(e)) {
                    console.warn(`[interaction] /${commandName} の応答がタイムアウトしたため中断しました（応答期限切れ: code ${e.code}）`);
                    return;
                }
                throw e;
            }
        }
        const allowed = await hasCommandAccess(interaction, db);
        if (!allowed) {
            const errMsg = { content: '❌ このコマンドを使用する権限がありません。\nBotオーナーにアクセス許可を申請してください。' };
            if (MODAL_COMMANDS.includes(commandName)) {
                await interaction.reply({ ...errMsg, flags: 64 });
            } else {
                await interaction.editReply(errMsg);
            }
            return;
        }

        if (await handleModerationCommand(interaction, db, ticketMessages)) return;
        if (await handleExportCommand(interaction, db)) return;
        if (await handleEarthquakeCommand(interaction, client, db)) return;
        if (await handleMessagingCommand(interaction, db, broadcastRoleMap)) return;
        if (await handleEntryMessageCommand(interaction, db)) return;
        if (await handleChangeNameCommand(interaction, db)) return;
        if (await handleScheduleCommand(interaction)) return;
        if (await handleRecruitCommand(interaction)) return;
        if (await handleChatTimeCommand(interaction, db)) return;
        if (await handleVcTimeCommand(interaction, db)) return;
        if (await handleVcAutoCommand(interaction, db)) return;
        if (await handleInviteGuardCommand(interaction, db)) return;
    }

    if (interaction.isModalSubmit()) {
        await handleModal(interaction, client, db, broadcastRoleMap, cardAttachmentMap);
        return;
    }

    if (interaction.isButton()) {
        await handleButton(interaction, db, ticketMessages, jinroSessions, jinroVoteMessages);
        return;
    }

    if (interaction.isStringSelectMenu()) {
        await handleSelectMenu(interaction, db, jinroSessions);
        return;
    }

    if (interaction.isUserSelectMenu()) {
        await handleUserSelect(interaction, jinroSessions, db);
        return;
    }
  } catch (e) {
    // 応答期限切れ(トークン失効)はここでも拾う。それ以外の予期しないエラーはログに残す。
    if (isStaleInteractionError(e)) {
        console.warn(`[interaction] 応答期限切れのため中断しました（code ${e.code}）`);
        return;
    }
    console.error('[interaction] 処理中にエラーが発生しました:', e.stack || e.message || e);
    // 可能ならユーザーにも一言返す（既に何か返信済み／トークン失効なら黙って諦める）
    try {
        const payload = { content: '❌ 処理中にエラーが発生しました。しばらくしてからもう一度お試しください。' };
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply(payload).catch(() => {});
        } else if (interaction.isRepliable?.()) {
            await interaction.reply({ ...payload, flags: 64 }).catch(() => {});
        }
    } catch { /* ここで失敗しても無視 */ }
  }
});

// ─── 招待リンク制限（/invite-guard）──────────────────────────
if (hasFeature('inviteGuard')) client.on(Events.InviteCreate, async invite => {
    if (!invite.guild) return;

    const shouldLog = !LOG_EXCLUDED_GUILD_IDS.has(invite.guild.id);

    try {
        const config = await getInviteGuardConfig(db, invite.guild.id);
        if (shouldLog) {
            console.log(`[invite-guard診断] InviteCreate検知: サーバー:${invite.guild.name}(${invite.guild.id}) / code:${invite.code} / enabled:${config.enabled} / 許可:${JSON.stringify(config.allowedCodes)}`);
        }
        if (!config.enabled) return;

        // 許可リストに含まれていれば何もしない
        if (config.allowedCodes.includes(invite.code)) return;

        // 1. 許可されていない招待リンクを即座に削除（失敗時は以降のDM・ログ送信を行わない）
        try {
            await Promise.race([
                invite.delete('許可されていない招待リンクのため自動削除'),
                new Promise((_, reject) => setTimeout(() => reject(new Error('削除APIタイムアウト(10秒)')), 10000)),
            ]);
        } catch (delErr) {
            if (delErr.code === 10006) return; // すでに削除済みの場合は無視
            if (shouldLog) {
                console.error(`[invite-guard] 招待リンク削除失敗 (${invite.code}):`, delErr.message);
            }
            return;
        }

        // 2. 発行者へDMで「正規の招待リンク」を送信
        if (invite.inviter && !invite.inviter.bot) {
            const allowedLinksText = config.allowedCodes.length > 0
                ? config.allowedCodes.map(c => `・https://discord.gg/${c}`).join('\n')
                : '（※現在、使用可能な招待リンクは設定されていません。管理者にお問い合わせください）';

            const dmEmbed = new EmbedBuilder()
                .setTitle('⚠️ 招待リンクの自動無効化のお知らせ')
                .setDescription(
                    `**${invite.guild.name}** では、許可された招待リンク以外の新規発行が制限されています。\n` +
                    `先ほど作成された招待リンク（\`${invite.code}\`）は自動的に無効化しました。\n\n` +
                    `サーバーへ招待する際は、以下の公式（許可済み）招待リンクをご使用ください。`
                )
                .addFields({
                    name: '🔗 使用可能な招待リンク',
                    value: allowedLinksText,
                })
                .setColor(0xE67E22)
                .setTimestamp();

            await invite.inviter.send({ embeds: [dmEmbed] }).catch(() => {
                if (shouldLog) {
                    console.warn(`[invite-guard] DM送信スキップ (受信拒否): ${invite.inviter.tag}`);
                }
            });
        }

        // 3. 管理ログチャンネルへの通知
        const creator = invite.inviter ? `${invite.inviter} (${invite.inviter.tag})` : '不明';
        Promise.resolve(sendLog(invite.guild, new EmbedBuilder()
            .setTitle('🚫 不正な招待リンクを自動無効化しました')
            .addFields(
                { name: '発行者', value: creator, inline: true },
                { name: '削除したコード', value: `\`${invite.code}\``, inline: true },
                { name: '対象チャンネル', value: invite.channel ? `${invite.channel}` : '不明', inline: true },
            )
            .setColor(0xE74C3C)
            .setTimestamp(), db)).catch(() => {});
    } catch (e) {
        if (shouldLog) {
            console.error('[invite-guard]', e);
        }
    }
});

// ─── VC時間制限（/vc-time）＆ VC自動作成（/vc-auto）─────────
if (hasFeature('vcTime') || hasFeature('vcAuto')) {
    client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
        if (hasFeature('vcTime')) await handleVcTimeVoiceUpdate(oldState, newState).catch(e => console.error('[vc-time]', e));
        if (hasFeature('vcAuto')) handleVoiceStateUpdate(oldState, newState, client, db).catch(e => console.error('[vc-auto]', e));
    });
}

if (hasFeature('vcAuto')) {
    client.on(Events.ChannelDelete, channel => {
        handleChannelDelete(channel, client, db).catch(e => console.error('[vc-auto]', e));
    });
}

// ─── 入室時DMメッセージ送信 ＆ ウェルカム案内送信 ──────────────
if (hasFeature('entryMessage') || hasFeature('welcome')) {
    client.on(Events.GuildMemberAdd, async member => {
        if (hasFeature('entryMessage')) await handleGuildMemberAdd(member, db);
        if (hasFeature('welcome'))      await handleWelcomeChannelMemberAdd(member, db);
    });
}

// ─── メッセージ受信（チャット制限 ＆ 人狼DM中継 ＆ フォーム連携チケット作成）─────
if (hasFeature('formTicket') || hasFeature('chatTime') || hasFeature('jinro')) client.on(Events.MessageCreate, async message => {
    // 0. Googleフォーム連携（GAS→Discord Webhook）検知。
    //    指定の連携用チャンネルID・連携用WebhookID以外は単純な文字列比較だけで即return し、
    //    通常メッセージの処理負荷を増やさない（Web サーバーや Google API はここでは一切呼ばない）。
    if (hasFeature('formTicket') && message.channelId === FORM_TICKET_CHANNEL_ID && message.webhookId === FORM_TICKET_WEBHOOK_ID) {
        handleFormTicketWebhookMessage(message, client, db, { createTicketChannelCore })
            .catch(e => console.error('[form-ticket] 処理エラー:', e));
        return;
    }

    // 1. チャット時間制限チェック
    if (hasFeature('chatTime')) handleChatTimeMessage(message).catch(e => console.error('[chat-time]', e));

    // 2. 防災人狼: 人狼のDMからのメッセージを相方に中継する
    if (hasFeature('jinro')) await handleJinroDmRelay(message, jinroSessions).catch(e => console.error('[game-jinro] DM中継エラー:', e));
});

// ─── 認証パネル（複数ロール・リアクション形式）────────────────
async function resolveVerifyRole(reaction, user) {
    if (user.bot) return null;
    try {
        if (reaction.partial) await reaction.fetch();
        if (reaction.message.partial) await reaction.message.fetch();
    } catch {
        return null;
    }

    const guild = reaction.message.guild;
    if (!guild) return null;

    const key = reaction.emoji.id ?? reaction.emoji.name;
    const cacheKey = `${reaction.message.id}:${key}`;

    if (verifyPanelCache.has(cacheKey)) {
        const cachedRoleId = verifyPanelCache.get(cacheKey);
        return cachedRoleId ? { guild, roleId: cachedRoleId } : null;
    }

    const roleId = await getVerifyPanelRoleId(db, reaction.message.id, key);
    verifyPanelCache.set(cacheKey, roleId ?? null);

    // メモリ肥大化防止（上限1000件で古い順に削除）
    if (verifyPanelCache.size > 1000) {
        const oldestKey = verifyPanelCache.keys().next().value;
        verifyPanelCache.delete(oldestKey);
    }

    if (!roleId) return null;
    return { guild, roleId };
}

if (hasFeature('jinro') || hasFeature('verifyReaction')) client.on(Events.MessageReactionAdd, async (reaction, user) => {
    if (hasFeature('jinro') && !user.bot && jinroVoteMessages.has(reaction.message.id)) {
        try {
            if (reaction.partial) await reaction.fetch();
        } catch { /* 無視 */ }
        await handleJinroVoteReaction(reaction, user, jinroVoteMessages, jinroSessions).catch(e => console.error('[game-jinro] 投票処理エラー:', e));
        return;
    }

    if (!hasFeature('verifyReaction')) return;
    const resolved = await resolveVerifyRole(reaction, user);
    if (!resolved) return;
    const { guild, roleId } = resolved;

    try {
        const member = await guild.members.fetch(user.id);
        await member.roles.add(roleId);

        Promise.resolve(sendLog(guild, new EmbedBuilder()
            .setTitle('🔐 認証ログ（リアクション）')
            .addFields(
                { name: '使用者',     value: `${member}`,                         inline: true },
                { name: '使用コマンド', value: '認証パネル（リアクション）',         inline: true },
                { name: '日時',       value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: false },
                { name: '取得ロール', value: `<@&${roleId}>`,                     inline: false }
            )
            .setColor(0x2ECC71)
            .setTimestamp(),
            db
        )).catch(() => {});
    } catch (e) {
        console.error('[認証パネル] ロール付与エラー:', e);
    }
});

if (hasFeature('verifyReaction')) client.on(Events.MessageReactionRemove, async (reaction, user) => {
    const resolved = await resolveVerifyRole(reaction, user);
    if (!resolved) return;
    const { guild, roleId } = resolved;

    try {
        const member = await guild.members.fetch(user.id);
        await member.roles.remove(roleId);
    } catch (e) {
        console.error('[認証パネル] ロール剥奪エラー:', e);
    }
});

// ─── Bot ログイン ──────────────────────────────────────────────
async function loginWithRetry() {
    for (let attempt = 1; ; attempt++) {
        try {
            await client.login(process.env.DISCORD_TOKEN);
            console.log('[LOGIN OK]');
            return;
        } catch (err) {
            console.error(`[LOGIN REJECTED] ${attempt}回目`, err);
            if (err.code === 'TokenInvalid') {
                console.error('Botトークンが無効です。DISCORD_TOKEN を確認してください。');
                process.exit(1);
            }
            await new Promise(r => setTimeout(r, Math.min(60000, 5000 * attempt)));
        }
    }
}
loginWithRetry();

// ─── 落ちないための監視（Gatewayゾンビ化対策強化版）──────────
let notReadySince = null;
setInterval(() => {
    const isHealthy = client.isReady() && Number.isFinite(client.ws.ping) && client.ws.ping > 0;
    if (isHealthy) {
        notReadySince = null;
        return;
    }
    if (notReadySince === null) notReadySince = Date.now();
    if (Date.now() - notReadySince >= 5 * 60 * 1000) {
        console.error('[watchdog] 5分以上Discord Gatewayと正常通信できていないため再起動します');
        process.exit(1);
    }
}, 60 * 1000);

const selfUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
if (selfUrl) {
    setInterval(() => {
        fetch(`${selfUrl}/health`, { signal: AbortSignal.timeout(10000) })
            .catch(e => console.error('[self-ping] 失敗:', e.message));
    }, 4 * 60 * 1000);
}

process.on('SIGTERM', async () => {
    console.log('[SIGTERM] 終了します');
    try { await client.destroy(); } catch { /* 無視 */ }
    process.exit(0);
});

process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err);
});
