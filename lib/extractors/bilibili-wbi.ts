// B 站 WBI 签名相关工具：md5、mixin_key、签名、wbi/v2 兜底请求
// 参考: bilibili-API-collect docs/misc/sign/wbi.md

// ---------- MD5（纯 TS 实现，无第三方依赖；crypto.subtle 不支持 MD5） ----------

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

// K[i] = floor(2^32 * abs(sin(i + 1)))，RFC 1321 定义
const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
}

const utf8Encoder = new TextEncoder();

export function md5(input: string): string {
  const msg = utf8Encoder.encode(input);
  // 追加 0x80，再补零到 ≡56 (mod 64)，最后 8 字节小端位长
  const total = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const dv = new DataView(buf.buffer);
  const bitLen = msg.length * 8;
  dv.setUint32(total - 8, bitLen >>> 0, true);
  dv.setUint32(total - 4, Math.floor(bitLen / 4294967296) >>> 0, true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const sum = (A + F + MD5_K[i] + M[g]) | 0;
      const rot = (sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i]));
      A = D; D = C; C = B; B = (B + rot) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const hex = (w: number): string => {
    let s = '';
    for (let i = 0; i < 4; i++) s += ((w >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    return s;
  };
  return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}

// ---------- WBI 签名 ----------

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

/** img_key + sub_key 重排取前 32 位 → mixin_key */
export function mixinKey(imgKey: string, subKey: string): string {
  const raw = imgKey + subKey;
  return MIXIN_KEY_ENC_TAB.map((i) => raw[i]).join('').slice(0, 32);
}

// B 站要求 !'()* 也必须百分号编码（encodeURIComponent 默认保留这些字符）
function wbiEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** 参数按 key 升序排序、编码拼 query，w_rid = md5(query + mixinKey) */
export function signWbiParams(
  params: Record<string, string | number>, key: string,
): { query: string; wRid: string } {
  const query = Object.keys(params)
    .sort()
    .map((k) => `${wbiEncode(k)}=${wbiEncode(String(params[k]))}`)
    .join('&');
  return { query, wRid: md5(query + key) };
}

/** 从 img/sub url 截文件名去扩展名 */
function wbiKeyFromUrl(url: unknown): string {
  const base = String(url ?? '').split('?')[0];
  return base.split('/').pop()?.split('.')[0] ?? '';
}

// mixin key 按 fetcher 缓存：生产环境始终是全局 fetch → 只查一次 nav；
// 测试里每个 fake fetcher 是独立键 → 天然隔离。仅缓存成功结果，失败下次重试。
const mixinKeyCache = new WeakMap<typeof fetch, string>();

export async function getWbiMixinKey(fetcher: typeof fetch = fetch): Promise<string | null> {
  const cached = mixinKeyCache.get(fetcher);
  if (cached) return cached;
  try {
    const res = await fetcher('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' });
    if (!res.ok) return null;
    const j: any = await res.json();
    const imgKey = wbiKeyFromUrl(j?.data?.wbi_img?.img_url);
    const subKey = wbiKeyFromUrl(j?.data?.wbi_img?.sub_url);
    if (!imgKey || !subKey) return null;
    const key = mixinKey(imgKey, subKey);
    mixinKeyCache.set(fetcher, key);
    return key;
  } catch {
    return null;
  }
}

/**
 * 兜底路径：nav → mixin_key → 签名 → x/player/wbi/v2。
 * 任何一步失败返回 null（不抛错），由调用方决定是否报 NO_CAPTIONS。
 */
export async function fetchWbiPlayerData(
  bvid: string, cid: number, fetcher: typeof fetch = fetch,
): Promise<any | null> {
  try {
    const key = await getWbiMixinKey(fetcher);
    if (!key) return null;
    const { query, wRid } = signWbiParams(
      { bvid, cid, wts: Math.floor(Date.now() / 1000) }, key,
    );
    const res = await fetcher(
      `https://api.bilibili.com/x/player/wbi/v2?${query}&w_rid=${wRid}`,
      { credentials: 'include' },
    );
    if (!res.ok) return null;
    const j: any = await res.json();
    if (j?.code !== 0) return null;
    return j?.data ?? null;
  } catch {
    return null;
  }
}

/**
 * B站官方"AI视频总结"接口：model_result 里可能带官方 AI 识别的字幕
 * （subtitle[].part_subtitle，含逐段时间戳）——无字幕视频的零成本兜底：
 * 免音频下载、免 ASR key、免配额。需要登录 cookie 与 WBI 签名；
 * 覆盖不全（官方只为部分视频生成），失败/无产物返回 null。
 */
export async function fetchWbiConclusion(
  bvid: string, cid: number, upMid: number | undefined, fetcher: typeof fetch = fetch,
): Promise<any | null> {
  try {
    const key = await getWbiMixinKey(fetcher);
    if (!key) return null;
    const params: Record<string, string | number> = { bvid, cid, wts: Math.floor(Date.now() / 1000) };
    if (upMid) params.up_mid = upMid;
    const { query, wRid } = signWbiParams(params, key);
    const res = await fetcher(
      `https://api.bilibili.com/x/web-interface/view/conclusion/get?${query}&w_rid=${wRid}`,
      { credentials: 'include' },
    );
    if (!res.ok) return null;
    const j: any = await res.json();
    if (j?.code !== 0) return null;
    return j?.data?.model_result ?? null;
  } catch {
    return null;
  }
}

/**
 * WBI 签名版 playurl：个别视频普通 playurl 不返回 DASH 音频，
 * 走 x/player/wbi/playurl 才能拿到。失败返回 null 由调用方处理。
 */
export async function fetchWbiPlayurlData(
  bvid: string, cid: number, fetcher: typeof fetch = fetch,
): Promise<any | null> {
  try {
    const key = await getWbiMixinKey(fetcher);
    if (!key) return null;
    const { query, wRid } = signWbiParams(
      { bvid, cid, fnval: 16, platform: 'pc', wts: Math.floor(Date.now() / 1000) }, key,
    );
    const res = await fetcher(
      `https://api.bilibili.com/x/player/wbi/playurl?${query}&w_rid=${wRid}`,
      { credentials: 'include' },
    );
    if (!res.ok) return null;
    const j: any = await res.json();
    if (j?.code !== 0) return null;
    return j?.data ?? null;
  } catch {
    return null;
  }
}
