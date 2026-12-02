'use strict';

// /ip-allow のリンク（gate-allow Worker が受け取る）を作る。
//
// 中身（JSON → base64url）に、OpenBao Transit の Ed25519 鍵 gate-grant で署名する。鍵は Bot にも見えない。
// Worker は公開鍵だけを持ち、署名・期限・宛先（aud）を確かめてから、ブラウザの CF-Connecting-IP を登録する。
// ナンスの使い捨ては、DB 側（gate.temp_grants の一意制約）で保証する。
//
// 署名する文字列: "jyrac-gate-grant/v1\n<中身の base64url>"（gate-allow の src/index.ts と同じ）
// リンク:        <GATE_ALLOW_URL>/allow#<中身>.<kid>.<署名の base64url>
//   # の後ろはサーバーに送られない（ログや Referer に残らない）。ページの JS が読んで POST する。

const crypto = require('crypto');

const BAO_LOCAL = (process.env.LINK_BAO_URL || 'http://127.0.0.1:8200').replace(/\/$/, ''); // OpenBao Agent（api_proxy）
const TRANSIT_KEY = 'gate-grant';
const SIGN_PREFIX = 'jyrac-gate-grant/v1';
const LINK_TTL_SEC = 5 * 60;        // リンクを開いて、ボタンを押すまで
const GRANT_TTL_SEC = 12 * 60 * 60; // 許可の長さ（DB 側でも 12 時間を上限にしている）

async function transitSign(message) {
    const res = await fetch(`${BAO_LOCAL}/v1/transit/sign/${TRANSIT_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: Buffer.from(message, 'utf8').toString('base64') }),
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`transit sign HTTP ${res.status}`);
    const sig = (await res.json())?.data?.signature;
    const m = /^[a-z]+:(v\d+):([A-Za-z0-9+/]+={0,2})$/.exec(typeof sig === 'string' ? sig : '');
    if (!m) throw new Error('transit sign: unexpected response');
    return { kid: m[1], sig: Buffer.from(m[2], 'base64').toString('base64url') };
}

/**
 * @param {{ userId: string, guildId: string, baseUrl: string }} p
 * @returns {Promise<{ url: string, exp: number }>}
 */
async function createGateAllowLink({ userId, guildId, baseUrl }) {
    const url = new URL('/allow', baseUrl);
    if (url.protocol !== 'https:') throw new Error('GATE_ALLOW_URL must be https');

    const now = Math.floor(Date.now() / 1000);
    const exp = now + LINK_TTL_SEC;
    const payload = {
        v: 1,
        aud: url.host,
        sub: userId,
        gid: guildId,
        iat: now,
        exp,
        ttl: GRANT_TTL_SEC,
        nonce: crypto.randomBytes(16).toString('hex'),
    };
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const { kid, sig } = await transitSign(`${SIGN_PREFIX}\n${body}`);
    url.hash = `${body}.${kid}.${sig}`;
    return { url: url.toString(), exp };
}

module.exports = { createGateAllowLink, GRANT_TTL_SEC };
