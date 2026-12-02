'use strict';

const { EmbedBuilder } = require('discord.js');

/**
 * /schedule （「調整さん」風の日程調整パネル）用のユーティリティ
 * 候補日は最大 MAX_CANDIDATES 件。パネルは PAGE_SIZE 件ごとにページ分割して表示する。
 */

const COLLECTION = 'schedules';
const MAX_CANDIDATES = 100;     // 候補日の上限
const PAGE_SIZE = 10;           // 1ページに表示する候補日数（セレクトメニューの上限25以内）
const MAX_NAMES_SHOWN = 6;      // パネル上に名前を表示する人数（超過分は「他n名」）
const MARKS = { o: '⭕', s: '🔺', x: '❌' };

/**
 * 候補日の複数行テキストをパースして配列にする（空行・重複は除外）
 * @param {string} raw
 * @returns {string[]}
 */
function parseCandidates(raw) {
    const seen = new Set();
    const result = [];
    for (const line of raw.split('\n')) {
        const v = line.trim().slice(0, 90);
        if (!v || seen.has(v)) continue;
        seen.add(v);
        result.push(v);
        if (result.length >= MAX_CANDIDATES) break;
    }
    return result;
}

function pageCount(candidateCount) {
    return Math.max(1, Math.ceil(candidateCount / PAGE_SIZE));
}

async function createSchedule(db, messageId, data) {
    await db.collection(COLLECTION).doc(messageId).set({
        guildId: data.guildId,
        channelId: data.channelId,
        creatorId: data.creatorId,
        title: data.title,
        deadline: data.deadline ?? null,
        candidates: data.candidates,
        responses: {},
        closed: false,
        page: 0,
        createdAt: Date.now(),
    });
}

async function getSchedule(db, messageId) {
    const doc = await db.collection(COLLECTION).doc(messageId).get();
    return doc.exists ? doc.data() : null;
}

async function setSchedulePage(db, messageId, page) {
    await db.collection(COLLECTION).doc(messageId).update({ page });
}

/**
 * 1人分の1候補分の回答を記録する
 * @param {string} mark 'o' | 's' | 'x'
 */
async function setScheduleAnswer(db, messageId, userId, username, candidateIndex, mark) {
    const ref = db.collection(COLLECTION).doc(messageId);
    await db.runTransaction(async tx => {
        const doc = await tx.get(ref);
        if (!doc.exists) return;
        const data = doc.data();
        const responses = data.responses ?? {};
        const current = responses[userId]?.answers ?? [];
        while (current.length < data.candidates.length) current.push(null);
        current[candidateIndex] = mark;
        responses[userId] = { username, answers: current };
        tx.update(ref, { responses });
    });
}

async function closeSchedule(db, messageId) {
    await db.collection(COLLECTION).doc(messageId).update({ closed: true });
}

/** 候補1件ぶんの集計 */
function tally(data, index) {
    const counts = { o: 0, s: 0, x: 0 };
    const names = { o: [], s: [], x: [] };
    for (const r of Object.values(data.responses ?? {})) {
        const mark = r.answers?.[index];
        if (!mark) continue;
        counts[mark]++;
        names[mark].push(r.username);
    }
    return { counts, names };
}

function tallyText(counts) {
    return `${MARKS.o}${counts.o} ${MARKS.s}${counts.s} ${MARKS.x}${counts.x}`;
}

/** 公開パネルのEmbed（現在ページの候補日のみ表示） */
function buildScheduleEmbed(data) {
    const total = pageCount(data.candidates.length);
    const page = Math.min(data.page ?? 0, total - 1);
    const start = page * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, data.candidates.length);

    const lines = [];
    for (let i = start; i < end; i++) {
        const { counts, names } = tally(data, i);
        let line = `**${i + 1}. ${data.candidates[i]}**\n　${tallyText(counts)}`;
        const detail = ['o', 's', 'x'].filter(k => names[k].length > 0).map(k => {
            const shown = names[k].slice(0, MAX_NAMES_SHOWN).join('、');
            const rest = names[k].length - MAX_NAMES_SHOWN;
            return `${MARKS[k]} ${shown}${rest > 0 ? ` 他${rest}名` : ''}`;
        });
        if (detail.length > 0) line += `\n　${detail.join(' / ')}`;
        lines.push(line);
    }

    const participants = Object.keys(data.responses ?? {}).length;
    const embed = new EmbedBuilder()
        .setTitle(`🗓️ ${data.title}`)
        .setDescription(lines.join('\n\n').slice(0, 4000))
        .setColor(data.closed ? 0x95A5A6 : 0x1ABC9C)
        .setFooter({
            text: `ページ ${page + 1}/${total}｜全${data.candidates.length}日程｜回答者${participants}名` +
                (data.closed ? '｜🔒 締め切り済み' : '｜下のプルダウンで日程を選んで回答（回答画面はあなただけに表示）'),
        })
        .setTimestamp();

    if (data.deadline) embed.addFields({ name: '回答締切', value: data.deadline });
    return embed;
}

/** 本人用（ephemeral）の回答パネルEmbed */
function buildPersonalEmbed(data, index, userId) {
    const mine = data.responses?.[userId]?.answers?.[index] ?? null;
    const { counts } = tally(data, index);
    return new EmbedBuilder()
        .setTitle(`📝 ${data.title}`)
        .setDescription(`**${index + 1}. ${data.candidates[index]}**\n\nあなたの回答: ${mine ? MARKS[mine] : '未回答'}\n全体: ${tallyText(counts)}`)
        .setColor(0xF1C40F)
        .setFooter({ text: `${index + 1}/${data.candidates.length}｜⭕ 参加 / 🔺 未定 / ❌ 不可` });
}

module.exports = {
    MAX_CANDIDATES,
    PAGE_SIZE,
    MARKS,
    parseCandidates,
    pageCount,
    createSchedule,
    getSchedule,
    setSchedulePage,
    setScheduleAnswer,
    closeSchedule,
    buildScheduleEmbed,
    buildPersonalEmbed,
};
