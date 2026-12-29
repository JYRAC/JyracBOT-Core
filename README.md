# JyracBOT-Core（JYRAC Discord Bot 本体）運用・保守マニュアル

日本若者防災協議会（JYRAC）および関連Discordサーバーで稼働する管理・パネル系Discord Bot **「JyracBOT-Core」** のリポジトリです。
認証パネル、お問い合わせチケット、Googleフォーム連動チケット、ロール管理、参加歓迎メッセージ、日程調整、イベント募集、招待リンク制限、IP許可ゲート署名（`/ip-allow`）など、サーバー運営の基幹機能を担っています。
ゼロトラスト基盤（Render × NetBird × OpenBao × Discord Secretless Broker）の仕組みから各ファイルの役割・注意点までを網羅してまとめています。

---

## 目次

1. [システム概要と4分割Bot構成（`BOT_ROLE`）](#1-システム概要と4分割bot構成bot_role)
2. [全体アーキテクチャ・ゼロトラスト起動フロー](#2-全体アーキテクチャゼロトラスト起動フロー)
3. [フォルダ・全ファイル構成一覧](#3-フォルダ全ファイル構成一覧)
4. [スラッシュコマンド全26種と権限体系](#4-スラッシュコマンド全26種と権限体系)
5. [常駐機能（Features）とFirestoreコレクション一覧](#5-常駐機能featuresとfirestoreコレクション一覧)
6. [環境変数・OpenBaoシークレット・GitHub設定一覧](#6-環境変数openbaoシークレットgithub設定一覧)
7. [【逆引き】やりたいこと別・修正＆運用ガイド](#7-逆引きやりたいこと別修正運用ガイド)
8. [CI/CD・死活監視（Watchdog）・自動更新（Renovate）](#8-cicd死活監視watchdog自動更新renovate)
9. [【重要】コード解析で判明した注意点・セキュリティ確認事項](#9-重要コード解析で判明した注意点セキュリティ確認事項)

---

## 1. システム概要と4分割Bot構成（`BOT_ROLE`）

かつて1つの巨大なBotだった `JyracBOT` は、負荷分散・権限分離のため **4つの専門Bot（別リポジトリ）** に分割されました。本リポジトリはそのうちの **本体（`core`）** です。

| Bot名 / リポジトリ | 担当領域 | 本リポジトリでの状態 |
| :--- | :--- | :--- |
| **`JyracBOT-Core`（本リポジトリ）** | 認証・チケット・ロール管理・歓迎通知・日程調整・募集・招待制限・`/ip-allow` 等のパネル＆サーバー管理機能 | **稼働中**（既定: `BOT_ROLE=core`） |
| `jyrac-quake` | 地震速報・緊急地震速報（EEW）・津波情報（P2P地震情報 WebSocket）・NERV防災気象通知 | 分離済み（`core` では無効） |
| `jyrac-game` | 防災人狼（Gemini AI GM）・VC自動生成・VC/チャット時間制限 | 分離済み（`core` では無効） |
| `jyrac-google` | Google Workspace アカウント連携・ロール同期・名刺OCR＆スプレッドシート出力 | 分離済み（`core` では無効） |

### ⚠️ なぜ分離済みのファイル（`jinro.js` や `earthquake.js` 等）が残っているのか？
- `roles.js` によって起動時に `BOT_ROLE=core`（デフォルト）が選ばれ、**`core` 以外のスラッシュコマンドやイベント処理は登録・実行されません**（Discord側のコマンド登録も `PUT` 上書きにより `core` の26コマンドのみになります）。
- ただし、`index.js` と `interactions/handlers.js` の先頭で分離済みモジュールを `require()` しているため、ファイル自体は残されています。
- **ファイルを削除したい場合**は、先に `index.js` と `interactions/handlers.js` から該当の `require(...)` と分岐を削除してからファイルを消してください（そのまま消すと `MODULE_NOT_FOUND` で起動時にクラッシュします）。
- なお、緊急切り戻し用に `BOT_ROLE=all`（分割前の全部入りモード）も残されていますが、**分離先Botと同時に `BOT_ROLE=all` を起動するとメッセージや処理が二重実行されるため絶対に併用しないでください**。

---

## 2. 全体アーキテクチャ・ゼロトラスト起動フロー

本Botは **「コンテナ自身に本物のDiscord Botトークンを持たせない（Secretless Broker方式）」「使い捨てトークンでプライベート網（NetBird）越しにOpenBaoから秘密情報を取得する」** というゼロトラスト構成で動いています。

### 技術スタック
- **ランタイム**: Node.js 22 (`discord.js` v14 / `firebase-admin` v12 / `express` v5) + Go 1.26（TCP中継バイナリ `nbtcp` ビルド用）
- **ホスティング**: Render（Docker Web Service / **`autoDeploy: false` 必須**）
- **データベース**: Google Firebase Firestore
- **閉域網・秘密管理**: NetBird（Userspace netstack SOCKS5）+ OpenBao（KV v2 / Transit署名 / Agent Proxy）+ Discord Secretless Broker

### デプロイ＆コンテナ起動シーケンス図

```mermaid
sequenceDiagram
    autonumber
    participant GHA as GitHub Actions<br/>(deploy-secrets.yml)
    participant NB as NetBird API / Mesh<br/>(閉域ネットワーク)
    participant BAO as OpenBao Server<br/>(KV & Transit署名)
    participant RND as Render Container<br/>(entrypoint.sh)
    participant BRK as Discord Broker<br/>(NetBird内プロキシ)
    participant DSC as Discord API / Gateway

    GHA->>NB: 1回限りの使い捨て Setup Key を発行
    GHA->>BAO: GitHub OIDC で認証し Wrapped Token (TTL 600秒・1回限り) を発行
    GHA->>BAO: Transit鍵で Broker用署名トークン (sdc1.xxx, 180日有効) を生成
    GHA->>RND: Render環境変数 (NB_SETUP_KEY / OPENBAO_WRAPPED_TOKEN / DISCORD_TOKEN=sdc1...) を更新しデプロイ開始

    RND->>NB: netbird-up.sh で閉域網に参加 (127.0.0.1:1080 SOCKS5) → NB_SETUP_KEY を即破棄
    RND->>BAO: SOCKS5経由で OPENBAO_WRAPPED_TOKEN を Unwrap → /tmp/vault-token 保存＆環境変数破棄
    RND->>RND: nbtcp 起動 (127.0.0.1:443 → SOCKS5 → BrokerへTLSパススルー中継)
    RND->>RND: OpenBao Agent #1 (127.0.0.1:8200) 起動 (/ip-allow 署名APIプロキシ用)
    RND->>BAO: OpenBao Agent #2 (agent.hcl) が KV から Firebase鍵・一斉送信PWを取得
    RND->>RND: HTTPS_PROXY や BAO_* 環境変数を除去したクリーン環境で node index.js を起動
    RND->>BRK: Gateway接続 & REST通信 (sdc1... トークン提示)
    BRK->>DSC: Brokerが保持する本物のBotトークンに差し替えてDiscordと通信
```

> [!IMPORTANT]
> **Renderの管理画面から「Manual Deploy」や「Restart」を直接押さないでください！**
> `NB_SETUP_KEY` と `OPENBAO_WRAPPED_TOKEN` は**1回使い切り**です。Render単体でコンテナを再起動するとトークンが既に使用済みのため起動に失敗します。再起動・再デプロイは必ず **GitHub Actions の `Deploy JyracBOT secrets` ワークフロー** から実行してください。

---

## 3. フォルダ・全ファイル構成一覧

> 凡例：🟢 = `BOT_ROLE=core`（本リポジトリ）で稼働中 ／ ⚪ = 他Botへ分離済み（参照維持のため残置）

```text
JyracBOT-Core-main/
├── index.js                     # 🟢 メインエントリポイント（コマンド定義・Discordイベント・Express /health・自己監視）
├── roles.js                     # 🟢 BOT_ROLE (core / all) に応じた有効コマンド・有効機能・Intents の切り替え定義
├── config.js                    # 🟢 共通定数（PUBLIC_COMMANDS、ステータスメッセージ ACTIVITIES 等）
├── package.json                 # 🟢 Node.js 依存パッケージ定義
├── Dockerfile                   # 🟢 マルチステージビルド（Go製 nbtcp ビルド + OpenBao + NetBird + Node.js 22）
├── render.yaml                  # 🟢 Render Blueprint 設定（Docker, autoDeploy: false, healthCheckPath: /health）
├── renovate.json                # 🟢 Renovate 自動アップデート設定（npm / Dockerfile / BAO_VERSION / NETBIRD_VERSION）
│
├── openbao/                     # 🟢 ゼロトラスト起動・閉域網接続・秘密注入スクリプト群
│   ├── entrypoint.sh            # 🟢 コンテナ起動スクリプト（NetBird接続 → Unwrap → nbtcp → OpenBao Agent起動）
│   ├── netbird-up.sh            # 🟢 Render（/dev/net/tun 無し環境）向け NetBird userspace (SOCKS5:1080) 起動処理
│   ├── nbtcp.go                 # 🟢 127.0.0.1:443 を NetBird SOCKS5 経由で Discord Broker へTLSパススルー中継するGoプログラム
│   ├── agent.hcl                # 🟢 OpenBao Agent設定①：KVから環境変数（Firebase鍵・PW）を注入して node index.js を起動
│   ├── agent-proxy.hcl          # 🟢 OpenBao Agent設定②：127.0.0.1:8200 で Transit署名APIプロキシを提供（/ip-allow 用）
│   └── ca.crt                   # 🟢 OpenBao / Broker 内部TLS検証用の公開CA証明書
│
├── .github/workflows/           # 🟢 CI/CD・自動復旧・脆弱性検査ワークフロー
│   ├── deploy-secrets.yml       # 🟢 本番デプロイ（NetBird一時鍵・OpenBao Wrapped Token・Broker署名を発行しRenderへデプロイ）
│   ├── watchdog.yml             # 🟢 死活監視（外部cronから呼ばれ /health 異常時に deploy-secrets.yml を自動起動）
│   ├── verify-update.yml        # 🟢 Renovate Dockerfile PR のカナリア検証デプロイ・自動マージ・失敗時ロールバック
│   └── trivy.yml                # 🟢 Dockerイメージの脆弱性スキャン（HIGH/CRITICAL 検出時にDiscord Webhook通知）
│
├── interactions/
│   └── handlers.js              # 🟢 ボタン・セレクトメニュー・モーダル送信の一括ハンドラー
│
├── commands/                    # スラッシュコマンド実装
│   ├── admin.js                 # 🟢 /grant-access, /revoke-access, /list-access（コマンド権限管理）
│   ├── moderation.js            # 🟢 /verify, /unverify, /verifies, /ticket, /delete, /log, /give-role, /remove-role, /role-confirmation
│   ├── messaging.js             # 🟢 /notice, /broadcast, /request, /help
│   ├── export.js                # 🟢 /export (channel / category メッセージ履歴TXT出力)
│   ├── roleExpiry.js            # 🟢 /role-expiry（サーバー参加からN日経過後のロール自動剥奪）
│   ├── welcome.js               # 🟢 /welcome（新規参加時の歓迎チャンネルEmbed投稿設定）
│   ├── entryMessage.js          # 🟢 /entry-message（新規参加メンバーへの自動DM設定）
│   ├── changeName.js            # 🟢 /change-name（ニックネーム変更ボタンパネル設置）
│   ├── schedule.js              # 🟢 /schedule（「調整さん」風の日程調整パネル作成）
│   ├── recruit.js               # 🟢 /recruit（定員・補欠・リマインド付きイベント募集パネル作成）
│   ├── inviteGuard.js           # 🟢 /invite-guard（許可リスト外の招待リンクからの参加者を自動キック）
│   ├── form.js                  # 🟢 /form（Googleフォーム回答と連動するお問い合わせ案内パネル設置）
│   ├── ipAllow.js               # 🟢 /ip-allow（OpenBao Transit署名を用いた gate-allow IP許可URLの発行）
│   ├── cardReport.js            # ⚪ [分離済: jyrac-google] 名刺OCR・Googleスプレッドシート連携
│   ├── chatTime.js              # ⚪ [分離済: jyrac-game] チャット利用時間帯制限
│   ├── earthquake.js            # ⚪ [分離済: jyrac-quake] 地震速報設定
│   ├── jinro.js                 # ⚪ [分離済: jyrac-game] 防災人狼ゲーム
│   ├── vcAuto.js                # ⚪ [分離済: jyrac-game] VC自動作成
│   └── vcTime.js                # ⚪ [分離済: jyrac-game] VC利用時間制限
│
├── utils/                       # 各種ロジック・Firestore永続化ヘルパー
│   ├── permissions.js           # 🟢 オーナー判定・Firestore `command_access` 権限判定・操作ログ送信 (`sendLog`)
│   ├── verifyPanel.js           # 🟢 複数ロールリアクション認証パネルの絵文字解析・Firestore保存
│   ├── ticketCategory.js        # 🟢 チケットカテゴリー（絵文字・担当ロール・親カテゴリ）のFirestore管理
│   ├── ticketPanel.js           # 🟢 チケットパネル既定設定のFirestore管理
│   ├── formTicket.js            # 🟢 GAS Webhook投稿を検知してGoogleフォーム回答から自動でチケットCHを作成する処理
│   ├── gateAllow.js             # 🟢 OpenBao Agent Proxy (`127.0.0.1:8200`) を使った `gate-grant` Transit署名トークン生成
│   ├── roleExpiry.js            # 🟢 期限付きロールのFirestoreリアルタイム同期＆1時間ごとの自動解除スイープ
│   ├── welcomeChannel.js        # 🟢 歓迎チャンネル設定のリアルタイム同期＆参加時Embed送信
│   ├── changeName.js            # 🟢 名前変更モーダル設定のFirestore保存
│   ├── schedule.js              # 🟢 日程調整パネルの集計・ページネーション・トランザクション更新
│   ├── recruit.js               # 🟢 イベント募集の定員/キャンセル待ち管理・Embed生成
│   ├── inviteGuard.js           # 🟢 招待リンクコード抽出・許可招待リストのFirestore管理
│   ├── export.js                # 🟢 メッセージ全件フェッチ・テキスト整形・9.5MB単位のファイル分割
│   └── (その他 ⚪ 分離済ファイル) # adjustment.js, cardReport*.js, chatTime.js, earthquake.js, gemini.js, googleLink.js, japan.json, jinro.js, map.js, nerv.js, staticMap.js, vcAuto.js, vcTime.js
│
└── stations.json                # ⚪ [分離済: jyrac-quake] 震度観測点座標データ
```

---

## 4. スラッシュコマンド全26種と権限体系

### 権限体系の仕組み（重要！）
本Botは、Discord標準の「管理者権限」ではなく、**独自の3段階アクセス制御**を採用しています（`index.js` 618〜635行目・`utils/permissions.js`）。

1. **👑 オーナー専用（`ADMIN_USER_ID`）**: 環境変数 `ADMIN_USER_ID` に一致する1名のみ実行可能。
2. **🔑 コマンド許可制（`command_access`）**: オーナーが `/grant-access` で許可し、Firestore の `command_access/{userId}` に `allowed: true` が記録されているユーザー（＋オーナー本人）のみ実行可能。
3. **🌐 一般公開（`PUBLIC_COMMANDS`）**: `config.js` の `PUBLIC_COMMANDS` に登録されたコマンドは `command_access` チェックを通過し、原則誰でも実行可能（一部コマンドは内部でロール等を独自チェック）。

> [!WARNING]
> `/role-expiry` と `/welcome` は現在 `config.js` の `PUBLIC_COMMANDS` に含まれており、コマンド内部にも権限チェックがないため、**一般メンバーでも実行できる状態**になっています。詳細は [9章の注意点](#9-重要コード解析で判明した注意点セキュリティ確認事項) を必ずご確認ください。

### コマンド一覧表（`BOT_ROLE=core` 有効分・全26種）

| コマンド | 権限区分 | 実装ファイル | 機能概要 |
| :--- | :--- | :--- | :--- |
| `/grant-access` | 👑 オーナー専用 | `commands/admin.js` | 指定ユーザーにBot管理コマンド（🔑枠）の実行権限を付与 |
| `/revoke-access` | 👑 オーナー専用 | `commands/admin.js` | 指定ユーザーからBot管理コマンドの実行権限を剥奪 |
| `/list-access` | 👑 オーナー専用 | `commands/admin.js` | 現在コマンド実行権限を持つユーザーの一覧を表示 |
| `/verify` | 🔑 許可制 | `commands/moderation.js` | 認証パネル設置（`role` 単一ボタン式 / `roles` 複数絵文字リアクション式に対応） |
| `/unverify` | 🔑 許可制 | `commands/moderation.js` | 指定ロール未所持メンバー全員にDMで認証リマインドを一斉送信 |
| `/verifies` | 🔑 許可制 | `commands/moderation.js` | 指定ロールの所持者・未所持者リストを集計表示 |
| `/ticket` | 🔑 許可制 | `commands/moderation.js` | お問い合わせパネル設置（`panel`）およびカテゴリー管理（`category-add` / `remove` / `list`） |
| `/delete` | 🔑 許可制 + CHメッセージ管理 | `commands/moderation.js` | チャンネル内の直近メッセージを一括削除（1〜100件、14日以内） |
| `/log` | 🔑 許可制 | `commands/moderation.js` | このサーバーのBot操作ログ出力先チャンネルを設定 |
| `/give-role` | 🔑 許可制 | `commands/moderation.js` | Bot以外の全メンバーに指定ロールを一括付与 |
| `/remove-role` | 🔑 許可制 | `commands/moderation.js` | 指定ロールを持つ全メンバーからそのロールを一括剥奪 |
| `/role-confirmation` | 🔑 許可制 | `commands/moderation.js` | サーバー内の全ロールと人数の一覧を表示 |
| `/entry-message` | 🔑 許可制 | `commands/entryMessage.js` | サーバー新規参加者にBotから自動送信するDM文面を設定（`off` で停止） |
| `/change-name` | 🔑 許可制 | `commands/changeName.js` | 押すとモーダルが開き自分のサーバーニックネームを変更できるパネルを設置 |
| `/schedule` | 🔑 許可制 | `commands/schedule.js` | 「調整さん」風の⭕/🔺/❌日程調整パネルを作成（最大100候補・10件ずつページ切替） |
| `/export` | 🔑 許可制 | `commands/export.js` | 指定チャンネル（`channel`）またはカテゴリー内全CH（`category`）の履歴を `.txt` 出力（9.5MB自動分割） |
| `/invite-guard` | 🔑 許可制 | `commands/inviteGuard.js` | 許可コード以外の招待リンクから入った新規参加者を自動キック＋DM通知（`add`/`remove`/`list`/`on`/`off`） |
| `/notice` | 🔑 許可制 + **PW必須** | `commands/messaging.js` | 全参加サーバーのオーナーへ一斉DM送信（`BROADCAST_PASSWORD` 入力必須） |
| `/broadcast` | 🔑 許可制 + **PW必須** | `commands/messaging.js` | 全参加サーバーの「一般」または先頭テキストCHへ一斉告知（`BROADCAST_PASSWORD` 入力必須） |
| `/ip-allow` | 🛡️ 特定サーバー＆ロール限定 | `commands/ipAllow.js` | `GATE_GUILD_ID` 内で `GATE_ROLE_ID` を持つ人のみ実行可。OpenBao署名付きのIP許可URL（TTL 5分）を本人だけに発行 |
| `/recruit` | 🌐 一般公開 | `commands/recruit.js` | 定員・キャンセル待ち付きのイベント募集パネルを作成（通知・締切ボタンは主催者またはメッセージ管理権限者のみ操作可） |
| `/form` | 🌐 一般公開 | `commands/form.js` | Discord ID事前入力済みGoogleフォームへのリンクボタンパネルを設置 |
| `/request` | 🌐 一般公開 | `commands/messaging.js` | Bot開発者（`ADMIN_USER_ID`）へ機能要望・バグ報告をDM送信（60秒クールダウン付） |
| `/help` | 🌐 一般公開 | `commands/messaging.js` | プルダウン選択式のコマンドヘルプを表示 |
| `/role-expiry` | ⚠️ 一般公開枠（※要確認） | `commands/roleExpiry.js` | 参加からN日経過したメンバーのロール自動解除設定（`set` / `off` / `status` / `run`） |
| `/welcome` | ⚠️ 一般公開枠（※要確認） | `commands/welcome.js` | 新規参加者を指定チャンネルで歓迎するEmbed設定（`set` / `off` / `status`、`{user}` `{username}` `{server}` 変数対応） |

---

## 5. 常駐機能（Features）とFirestoreコレクション一覧

### `BOT_ROLE=core` で稼働する7つの常駐機能（`roles.js`）
1. **`activity`**: 10秒ごとにBotのステータスメッセージ（`config.js` の `ACTIVITIES`）をローテーション表示。
2. **`roleExpiry`**: 起動時にFirestoreをリアルタイム購読し、1時間ごとに期限切れロールを自動解除。
3. **`welcome`**: `guildMemberAdd` 発火時、設定された歓迎チャンネルにメンション＋Embedを投稿。
4. **`entryMessage`**: `guildMemberAdd` 発火時、設定された案内メッセージを新規参加者へDM送信。
5. **`inviteGuard`**: 招待リンクの使用回数の増分から使用コードを特定し、未許可コードなら自動キック。
6. **`verifyReaction`**: リアクション追加（`messageReactionAdd`）/ 削除（`messageReactionRemove`）に応じて複数ロール認証パネルのロールを付与・剥奪。
7. **`formTicket`**: 専用監視チャンネルへのGAS Webhook投稿を検知し、対象サーバーにプライベートチケットチャンネルを自動開設。

### Firestore コレクション一覧（`core` 使用分）

| コレクション名 | ドキュメントID | 主な保存フィールド | 用途・参照ファイル |
| :--- | :--- | :--- | :--- |
| `command_access` | `{userId}` | `allowed`, `username`, `grantedAt` | Bot管理コマンド実行権限リスト（`utils/permissions.js`） |
| `guild_configs` | `{guildId}` | `logChannelId` | `/log` で設定した各サーバーの操作ログ送信先CH（`utils/permissions.js`） |
| `verify_panels` | `{messageId}` | `guildId`, `channelId`, `roles` (`{emojiKey: roleId}`) | `/verify`（複数ロール式）の絵文字⇔ロール対応表（`utils/verifyPanel.js`） |
| `ticket_categories` | `{guildId}__{name}` | `guildId`, `name`, `emoji`, `adminRoleId`, `parentId`, `panelDesc` | `/ticket category-add` で登録した問い合わせ種別（`utils/ticketCategory.js`） |
| `ticket_panels` | `{guildId}_{timestamp}` | `guildId`, `adminRoleId`, `panelDesc` | `/ticket panel` のデフォルト設定（`utils/ticketPanel.js`） |
| `entry_messages` | `{guildId}` | `message`, `updatedBy`, `updatedAt` | `/entry-message` の新規参加者向けDM文面（`commands/entryMessage.js`） |
| `welcome_channel_settings` | `{guildId}` | `channelId`, `title`, `message`, `updatedAt` | `/welcome` の歓迎チャンネル投稿設定（`utils/welcomeChannel.js`） |
| `role_expiry_settings` | `{guildId}` | `roleId`, `days`, `lastRunAt`, `lastRemovedCount` | `/role-expiry` の期限付きロール設定（`utils/roleExpiry.js`） |
| `change_name_panels` | `{guildId}_{timestamp}` | `guildId`, `modalTitle`, `inputLabel` | `/change-name` パネルのモーダル表示設定（`utils/changeName.js`） |
| `schedules` | `{messageId}` | `title`, `deadline`, `candidates[]`, `responses{}`, `closed`, `page` | `/schedule` 日程調整パネルの候補日と回答データ（`utils/schedule.js`） |
| `event_recruits` | `{messageId}` | `hostId`, `title`, `dateTime`, `maxSlots`, `participants[]`, `waitlist[]`, `closed` | `/recruit` イベント募集パネルの参加者・補欠データ（`utils/recruit.js`） |
| `invite_guard_settings` | `{guildId}` | `guildName`, `enabled`, `allowedCodes[]` | `/invite-guard` の招待制限ON/OFFと許可コード一覧（`utils/inviteGuard.js`） |

---

## 6. 環境変数・OpenBaoシークレット・GitHub設定一覧

設定値は用途に応じて **① OpenBao KV**、**② Render 環境変数**、**③ GitHub Secrets / Variables** の3箇所に分かれています。

### ① OpenBao KV（`kv/secrets/jyrac-bot/config` → `openbao/agent.hcl` が環境変数として注入）

| OpenBao KV キー名 | 注入される環境変数名 | 必須 | 用途 |
| :--- | :--- | :---: | :--- |
| `firebase_service_account` | `FIREBASE_SERVICE_ACCOUNT` | ✅ | Firebase Admin SDK サービスアカウントJSON文字列 |
| `broadcast_password` | `BROADCAST_PASSWORD` | ✅ | `/notice`・`/broadcast` 実行時の承認パスワード |

### ② Render 環境変数（Web Service Environment）

| 環境変数名 | 設定方法 | 必須 | 用途 |
| :--- | :--- | :---: | :--- |
| `NB_SETUP_KEY` | GitHub Actions が毎回自動更新 | ✅ | NetBird 閉域網参加用の1回使い捨てキー（起動直後に `unset`） |
| `OPENBAO_WRAPPED_TOKEN` | GitHub Actions が毎回自動更新 | ✅ | OpenBao 認証用の1回使い捨てラップトークン（TTL 600秒） |
| `DISCORD_TOKEN` | GitHub Actions が毎回自動更新 | ✅ | Discord Broker 用の署名トークン（`sdc1.<payload>.<sig>` 形式。本物のBotトークンではない） |
| `BROKER_NB_ADDR` | Render画面で固定設定 | ✅ | NetBird上の Discord Secretless Broker の `IPv4:Port`（設定時のみ `nbtcp` 経由のBroker通信が有効化） |
| `ADMIN_USER_ID` | Render画面で固定設定 | ✅ | オーナー専用コマンド実行者および `/request` 受信者のDiscordユーザーID |
| `BOT_ROLE` | Render画面（未設定時は `core`） | 任意 | 起動ロール（通常は未設定または `core`） |
| `GATE_ALLOW_URL` | Render画面で固定設定 | `/ip-allow` 用 | IP許可Worker（`gate-allow`）の公開ベースURL（例: `https://allow.example.org`） |
| `GATE_GUILD_ID` | Render画面で固定設定 | `/ip-allow` 用 | `/ip-allow` の実行を許可するDiscordサーバーID |
| `GATE_ROLE_ID` | Render画面で固定設定 | `/ip-allow` 用 | `/ip-allow` の実行を許可するDiscordロールID |
| `GATE_TRANSIT_KEY` | Render画面（既定: `gate-grant`） | 任意 | OpenBao Transit 署名キー名 |
| `FORM_BASE_URL` | Render画面で固定設定 | `/form` 用 | Googleフォームの `viewform` URL |
| `FORM_ENTRY_DISCORD_ID` | Render画面で固定設定 | `/form` 用 | Googleフォーム内の「Discord ID」欄の `entry.XXXXXXX` キー |
| `FORM_TICKET_CHANNEL_ID` | Render画面（コード内既定値あり） | `/form` 用 | GAS Webhookがフォーム回答を投稿する監視用チャンネルID |
| `FORM_TICKET_WEBHOOK_ID` | Render画面（コード内既定値あり） | `/form` 用 | 上記GAS WebhookのID（なりすまし投稿防止用） |
| `FORM_GUILD_ID_NSF` / `FORM_ADMIN_ROLE_ID_NSF` | Render画面で固定設定 | `/form` 用 | フォームで「NSF」選択時にチケットを作るサーバーIDと担当ロールID |
| `FORM_GUILD_ID_JYRAC` / `FORM_ADMIN_ROLE_ID_JYRAC` | Render画面で固定設定 | `/form` 用 | フォームで「JYRAC」選択時にチケットを作るサーバーIDと担当ロールID |

### ③ GitHub Actions Secrets & Variables

| 種類 | 名前 | 用途 |
| :--- | :--- | :--- |
| Secret | `NETBIRD_API_TOKEN` | デプロイ時に使い捨て NetBird Setup Key を自動発行するためのAPIトークン |
| Secret | `NETBIRD_SETUP_KEY_ACTIONS` | GitHub Actions ランナー自身が閉域網内の OpenBao に到達するための Setup Key |
| Secret | `RENDER_API_KEY` | Render の環境変数更新・デプロイ発火・ロールバックを行うAPIキー |
| Secret | `RENDER_SERVICE_ID` | デプロイ対象の Render サービスID（`srv-...`） |
| Secret | `DISCORD_WEBHOOK_URL` | デプロイ失敗・Watchdog復旧・Canary検証・Trivy脆弱性検知の通知先Webhook |
| Secret | `CANARY_READ_TOKEN` | `verify-update.yml` が先行検証リポジトリ（`vaultwarden`）の稼働バージョンを読むためのPAT |
| Variable | `NETBIRD_BOT_GROUP_ID` | 発行する一時 Setup Key に付与する NetBird グループID（`JyracBOT` グループ） |
| Variable | `HEALTH_URL` | Render の公開ヘルスチェックURL（例: `https://<service>.onrender.com/health`） |

---

## 7. 【逆引き】やりたいこと別・修正＆運用ガイド

### Q1. 新しいスラッシュコマンドを追加したい
以下の5箇所を順番に編集します。

1. **`commands/` に処理ファイルを作成（または既存ファイルに関数追加）**
2. **`index.js` の `allCommands` 配列（129行目付近〜）に `SlashCommandBuilder` を追加**
3. **`roles.js` の `ROLES.core.commands` 配列（22行目付近）にコマンド名を追加**
   - ※ここに追加しないと、`BOT_ROLE=core` でDiscordに登録されません！
4. **`index.js` の `interactionCreate` 内 `switch (commandName)`（640行目付近〜）に呼び出し分岐を追加**
5. **権限設定と `/help` への追加**
   - 誰でも使えるコマンドにする場合のみ `config.js` の `PUBLIC_COMMANDS` に追加（管理者系コマンドなら**絶対に入れない**こと）。
   - ボタンやモーダルを使う場合は `interactions/handlers.js` にも `customId` の処理を追加。
   - `/help` に載せる場合は `commands/messaging.js` のプルダウン選択肢と `interactions/handlers.js` の `helpTexts` に説明を追加。

### Q2. Botのステータスメッセージ（「〇〇をプレイ中」等）を変えたい
- `config.js` の `ACTIVITIES` 配列（17〜23行目）を編集して `main` ブランチへ push してください。10秒ごとに順番に切り替わります。

### Q3. Googleフォーム連動チケット（`/form`）の対象サーバーを増やしたい・変更したい
- `utils/formTicket.js` の `SERVER_GUILD_MAP`（23〜32行目）で、Googleフォーム側の選択肢名（例: `'NSF'`, `'JYRAC'`）と、作成先サーバーID・メンション先ロールIDの対応を定義しています。
- 新しい選択肢を増やす場合は `SERVER_GUILD_MAP` にキーを追加し、対応する環境変数を Render に追加してください。

### Q4. OpenBao KV に新しい秘密情報（APIキー等）を追加・削除したい
`openbao/agent.hcl` では **`error_on_missing_key = true`** が有効になっています。**順番を間違えるとコンテナが起動しなくなる**ため、以下の順序を厳守してください。

- **追加するとき**:
  1. **先に** OpenBao KV (`kv/secrets/jyrac-bot/config`) にキーと値を登録する
  2. **その後** `openbao/agent.hcl` に `env_template` ブロックを追記し、必要なら OpenBao Agent の環境変数クリア設定を確認して commit & push する
- **削除するとき（逆順！）**:
  1. **先に** `openbao/agent.hcl` から該当の `env_template` ブロックを削除して commit & push（デプロイ完了を確認）
  2. **その後** OpenBao KV からキーを削除する

### Q5. Botを手動で再起動・再デプロイしたい
1. GitHub リポジトリの **Actions** タブを開く
2. 左側メニューから **`Deploy JyracBOT secrets`** を選択
3. 右上の **`Run workflow`** → `main` ブランチを選んで実行
- ※なお、`README.md` などの Markdown ファイルだけを変更して push した場合、`deploy-secrets.yml` の `paths-ignore: ["**.md"]` 設定により自動デプロイは走りません（無駄な再起動を防ぐ仕様です）。

### Q6. ローカルPCで開発・動作テストをしたい
`Dockerfile`（OpenBao / NetBird / Broker）を通さず、ローカルの Node.js で直接 `node index.js` を起動できます。プロジェクト直下に `.env` を作成してください（`.gitignore` 済みであることを確認し、**絶対にコミットしないこと**）。

```env
# ローカルテスト用 .env 例（本物のテスト用Botトークンを直接指定可能）
DISCORD_TOKEN=テスト用BotのDiscordトークン
FIREBASE_SERVICE_ACCOUNT={"type":"service_account", ...1行のJSON文字列...}
ADMIN_USER_ID=あなたのDiscordユーザーID
BROADCAST_PASSWORD=任意のテスト用パスワード
BOT_ROLE=core
```

その後、以下を実行します。
```bash
npm install
npm start
```
> ※ローカル環境では `DISCORD_API_BASE` を指定しないため、Brokerを経由せず公式の `https://discord.com/api` に直接接続されます（ただし `/ip-allow` のみローカルに OpenBao Agent Proxy `127.0.0.1:8200` が無いため署名エラーになります）。

---

## 8. CI/CD・死活監視（Watchdog）・自動更新（Renovate）

`.github/workflows/` には4つの自動化ワークフローが構築されています。

| ワークフロー | トリガー | 役割と仕組み |
| :--- | :--- | :--- |
| **`deploy-secrets.yml`**<br/>(`Deploy JyracBOT secrets`) | `main` への push（`.md` 等を除く）または手動実行 | NetBird一時鍵・OpenBao Wrapped Token・Discord Broker署名トークンを発行してRender環境変数を差し替え、新コンテナをデプロイします。失敗時はDiscordへ通知します。 |
| **`watchdog.yml`**<br/>(`JyracBOT health watchdog`) | 外部cron（Cloudflare Worker等）からの `workflow_dispatch` | Render上の `/health` を最大3回チェックし、応答なし/`503` 等の異常を検知すると自動で `deploy-secrets.yml` を起動して使い捨てトークンを再発行・復旧させます（連続暴走防止のため前回デプロイから15分以内はスキップ）。 |
| **`verify-update.yml`**<br/>(`Verify and auto-merge dependency update`) | Renovate PR の作成・更新時、および6時間ごとの定期再試行 | Renovateが作成した `Dockerfile` 更新PRを検査します。`BAO_VERSION` / `NETBIRD_VERSION` は先行カナリア環境（`vaultwarden`）で20時間以上無事稼働していることを確認した上でRenderにテストデプロイし、`/health` が4回連続 `200` なら自動Squashマージ、失敗なら即 `main` にロールバックしてPRを閉じます。 |
| **`trivy.yml`**<br/>(`Trivy scan`) | 6時間ごと、`Dockerfile`/`package*.json` 変更時、デプロイ完了後 | Dockerイメージをビルドして Trivy で `HIGH` / `CRITICAL`（修正版あり）の脆弱性を検査します。GitHub Actions Cache で通知済みCVEを記録し、**新規の脆弱性が出たときだけ** Discord Webhook に通知します。 |

---

## 9. 【重要】コード解析で判明した注意点・セキュリティ確認事項

現行コードベースを精査した結果、今後の運用・改修時に把握しておくべき重要なポイントが4点あります。

### ① 【要確認】`/role-expiry` と `/welcome` が一般メンバーでも実行可能な設定になっている
- **箇所**: `config.js` 6行目 `PUBLIC_COMMANDS`、および `commands/roleExpiry.js`・`commands/welcome.js`
- **現象**: `PUBLIC_COMMANDS` に `'role-expiry'` と `'welcome'` が含まれているため、`index.js`（618行目）の `hasCommandAccess()` チェックがスキップされます。同じ `PUBLIC_COMMANDS` 内の `/ip-allow` はファイル内部でサーバー＆ロール判定を行っていますが、`/role-expiry` と `/welcome` には実行者の権限チェック（および `SlashCommandBuilder` の `.setDefaultMemberPermissions(...)`）がありません。
- **影響**: Discordサーバー側の「サーバー設定 ＞ 連携サービス ＞ JyracBOT」でコマンド権限を手動制限していない限り、**一般のサーバー参加者が誰でも歓迎チャンネル設定を書き換えたり、期限付きロール自動解除を設定・実行できてしまいます**。
- **推奨修正方法**: 管理者（`command_access` 登録者）のみに使わせたい場合は、`config.js` の `PUBLIC_COMMANDS` から `'role-expiry'` と `'welcome'` を削除するだけで、他の管理コマンドと同じく許可制に統一できます。

### ② `/help` コマンドの選択肢に一部コマンドが未掲載
- **箇所**: `commands/messaging.js`（147〜181行目）および `interactions/handlers.js`（580〜609行目）
- **現象**:
  - `interactions/handlers.js` の `helpTexts` には `h_recruit`（`/recruit`）と `h_inviteguard`（`/invite-guard`）の説明文が用意されていますが、`commands/messaging.js` のプルダウンメニュー（`select1` / `select2`）に選択肢が追加されていないため、ユーザーが閲覧できません。
  - また、後から追加された `/role-expiry`, `/welcome`, `/form`, `/ip-allow` は説明文・選択肢ともに未登録です。必要に応じて追加してください。

### ③ ハードコードされている除外・既定IDについて
以下の箇所には特定のサーバーIDやチャンネルIDがコード内に直接記載されています。サーバー移転時などは併せて確認してください。
- `index.js` 71行目: `LOG_EXCLUDED_GUILD_IDS`（特定サーバーでのコマンド実行ログ出力を除外するSet）
- `utils/formTicket.js` 14〜18行目: `FORM_TICKET_CHANNEL_ID` と `FORM_TICKET_WEBHOOK_ID` のフォールバック既定値
- `config.js` 13行目: `VC_AUTO_EXPORT_CHANNEL_ID`（分離済み `vcAuto` 用の残置定数）

### ④ Express Webサーバーは `/health` 専用（外部Webhook受信口は無し）
- `index.js`（28〜61行目）の Express サーバーはセキュリティ強化のため `GET /` と `GET /health` のみを受け付け、それ以外のパス・メソッドはすべて `404` を返します。
- Googleフォーム連動（`formTicket`）も HTTP エンドポイントで受けるのではなく、**GAS から Discord Webhook に投稿されたメッセージを Bot が Gateway 経由で検知する設計**になっており、外部からのHTTP攻撃面を極小化しています。
