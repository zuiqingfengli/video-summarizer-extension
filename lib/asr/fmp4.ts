// —— fMP4(fragmented MP4) → ADTS AAC 转封装 ——
// B站 DASH 音频是 fMP4：moov 里采样表为空，样本全在 moof/mdat 片段里。
// Chrome/Edge 的 decodeAudioData 对这种结构常报 "Unable to decode audio data"
// （ffmpeg 路径要完整采样表）。拆出 AAC 裸帧重新包 ADTS 头是稳定兜底——
// 只重组容器，不动码流。仅支持 mp4a(AAC)；杜比 ec-3/ac-3 等明确报错。

export class Fmp4Error extends Error {}

const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000,
  22050, 16000, 12000, 11025, 8000, 7350,
];

interface Box { type: string; start: number; payload: number; end: number; }

const fourcc = (u8: Uint8Array, at: number) =>
  String.fromCharCode(u8[at], u8[at + 1], u8[at + 2], u8[at + 3]);
const u24 = (u8: Uint8Array, at: number) => (u8[at] << 16) | (u8[at + 1] << 8) | u8[at + 2];

function* boxes(u8: Uint8Array, dv: DataView, from: number, to: number): Generator<Box> {
  let pos = from;
  while (pos + 8 <= to) {
    let size = dv.getUint32(pos);
    let header = 8;
    if (size === 1) { size = Number(dv.getBigUint64(pos + 8)); header = 16; }
    else if (size === 0) size = to - pos;
    if (size < header || pos + size > to) return;
    yield { type: fourcc(u8, pos + 4), start: pos, payload: pos + header, end: pos + size };
    pos += size;
  }
}

const child = (u8: Uint8Array, dv: DataView, box: Box, type: string): Box | null => {
  for (const b of boxes(u8, dv, box.payload, box.end)) if (b.type === type) return b;
  return null;
};
function* children(u8: Uint8Array, dv: DataView, box: Box, type: string): Generator<Box> {
  for (const b of boxes(u8, dv, box.payload, box.end)) if (b.type === type) yield b;
}

// MPEG-4 描述符 TLV 遍历：tag(1) + 变长 size（7bit/字节，≤4字节）+ body。
// 0x03 ES_Descriptor / 0x04 DecoderConfigDescriptor 体内嵌套子描述符——递归找。
function findDesc(u8: Uint8Array, from: number, to: number, want: number): Uint8Array | null {
  let pos = from;
  while (pos + 2 <= to) {
    const tag = u8[pos++];
    let len = 0, n = 0;
    while (pos < to && n++ < 4) {
      const b = u8[pos++];
      len = (len << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    const end = Math.min(pos + len, to);
    if (tag === want) return u8.subarray(pos, end);
    let inner = -1;
    if (tag === 0x03) {
      // ES_ID(2) + flags(1) + 可选 streamDependenceID/URL/OCRstreamId
      const flags = u8[pos + 2] ?? 0;
      let q = pos + 3;
      if (flags & 0x80) q += 1;
      if (flags & 0x40) q += 1 + (u8[q] ?? 0);
      if (flags & 0x20) q += 1;
      inner = q;
    } else if (tag === 0x04) {
      inner = pos + 13; // objectType+streamType+bufferSize(3)+maxBr(4)+avgBr(4)
    }
    if (inner >= 0 && inner < end) {
      const hit = findDesc(u8, inner, end, want);
      if (hit) return hit;
    }
    pos = end;
  }
  return null;
}

interface AudioInfo { codec: string; trackId: number; stbl: Box; objType: number; freqIdx: number; chanCfg: number }

function audioTrack(u8: Uint8Array, dv: DataView, moov: Box): AudioInfo {
  for (const trak of children(u8, dv, moov, 'trak')) {
    const mdia = child(u8, dv, trak, 'mdia');
    const hdlr = mdia && child(u8, dv, mdia, 'hdlr');
    const minf = mdia && child(u8, dv, mdia, 'minf');
    const stbl = minf && child(u8, dv, minf, 'stbl');
    const stsd = stbl && child(u8, dv, stbl, 'stsd');
    if (!stsd || !hdlr || fourcc(u8, hdlr.payload + 8) !== 'soun') continue;
    const tkhd = child(u8, dv, trak, 'tkhd');
    // tkhd v0 track_ID 在 payload+12，v1 在 +20
    const trackId = tkhd ? dv.getUint32(tkhd.payload + (u8[tkhd.payload] === 1 ? 20 : 12)) : 0;
    const entry = stsd.payload + 8; // version/flags(4) + entry_count(4)
    const entryEnd = Math.min(entry + dv.getUint32(entry), stsd.end);
    const codec = fourcc(u8, entry + 4);
    if (codec !== 'mp4a') throw new Fmp4Error(`音频编码 ${codec} 不支持本地解码，请改用云端 ASR`);
    // AudioSampleEntry v0：channelcount @entry+24，samplerate(16.16) @entry+32，子盒 @entry+36
    const chans = dv.getUint16(entry + 24);
    const rate = dv.getUint32(entry + 32) >>> 16;
    let objType = 2;
    let freqIdx = SAMPLE_RATES.indexOf(rate);
    let chanCfg = chans;
    for (const b of boxes(u8, dv, entry + 36, entryEnd)) {
      if (b.type !== 'esds') continue;
      // DecoderSpecificInfo(tag 0x05) = AudioSpecificConfig：objType|freqIdx|chanCfg 打包在前 2 字节
      const asc = findDesc(u8, b.payload + 4, b.end, 0x05);
      if (asc && asc.length >= 2) {
        objType = asc[0] >> 3;
        freqIdx = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
        chanCfg = (asc[1] >> 3) & 0x0f;
      }
      break;
    }
    if (freqIdx < 0 || freqIdx > 12) freqIdx = 4; // 兜底 44.1kHz
    return { codec, trackId, stbl, objType, freqIdx, chanCfg };
  }
  throw new Fmp4Error('MP4 中找不到音轨');
}

// 分片 MP4：moof→traf→tfhd(默认尺寸/base偏移)+trun(data_offset/逐样本尺寸) 定位样本
function fragmentFrames(u8: Uint8Array, dv: DataView, moofs: Box[], mdats: Box[], trackId: number): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (const moof of moofs) {
    // trun 缺 data_offset 时的隐式起点：本 moof 之后第一个 mdat 的载荷
    const implicit = mdats.find(m => m.start >= moof.end)?.payload ?? moof.end;
    for (const traf of children(u8, dv, moof, 'traf')) {
      const tfhd = child(u8, dv, traf, 'tfhd');
      if (!tfhd) continue;
      const tfFlags = u24(u8, tfhd.payload + 1);
      if (dv.getUint32(tfhd.payload + 4) !== trackId) continue;
      let q = tfhd.payload + 8;
      let baseOff = -1, defSize = 0;
      if (tfFlags & 0x01) { baseOff = Number(dv.getBigUint64(q)); q += 8; }
      if (tfFlags & 0x02) q += 4;
      if (tfFlags & 0x08) q += 4; // default_sample_duration 用不上
      if (tfFlags & 0x10) { defSize = dv.getUint32(q); q += 4; }
      const base = baseOff >= 0 ? baseOff : moof.start;
      let cursor = -1;
      for (const trun of children(u8, dv, traf, 'trun')) {
        const trFlags = u24(u8, trun.payload + 1);
        const count = dv.getUint32(trun.payload + 4);
        let r = trun.payload + 8;
        if (trFlags & 0x01) { cursor = base + dv.getInt32(r); r += 4; }
        else if (cursor < 0) cursor = implicit;
        if (trFlags & 0x04) r += 4; // first_sample_flags
        const step = (trFlags & 0x100 ? 4 : 0) + (trFlags & 0x200 ? 4 : 0)
          + (trFlags & 0x400 ? 4 : 0) + (trFlags & 0x800 ? 4 : 0);
        const sizeOff = trFlags & 0x100 ? 4 : 0; // size 在 duration 之后
        for (let i = 0; i < count; i++) {
          const sz = trFlags & 0x200 ? dv.getUint32(r + i * step + sizeOff) : defSize;
          if (!sz) throw new Fmp4Error('fMP4 样本缺少尺寸信息');
          if (cursor + sz > u8.byteLength) throw new Fmp4Error('fMP4 样本越界');
          frames.push(u8.subarray(cursor, cursor + sz));
          cursor += sz;
        }
        r += count * step;
      }
    }
  }
  return frames;
}

// 常规 MP4：stsz(样本尺寸表) + stco/co64(块偏移) + stsc(块→样本数映射)
function tableFrames(u8: Uint8Array, dv: DataView, stbl: Box): Uint8Array[] {
  const stsz = child(u8, dv, stbl, 'stsz');
  const stco = child(u8, dv, stbl, 'stco') ?? child(u8, dv, stbl, 'co64');
  const stsc = child(u8, dv, stbl, 'stsc');
  if (!stsz || !stco || !stsc) throw new Fmp4Error('常规 MP4 缺 stsz/stco/stsc 采样表');
  const fixedSize = dv.getUint32(stsz.payload + 4);
  const count = dv.getUint32(stsz.payload + 8);
  const sizeAt = (i: number) => fixedSize || dv.getUint32(stsz.payload + 12 + i * 4);
  const is64 = stco.type === 'co64';
  const nChunk = dv.getUint32(stco.payload + 4);
  const chunkOff = (i: number) =>
    is64 ? Number(dv.getBigUint64(stco.payload + 8 + i * 8)) : dv.getUint32(stco.payload + 8 + i * 4);
  const scN = dv.getUint32(stsc.payload + 4);
  const firstAt = (i: number) => dv.getUint32(stsc.payload + 8 + i * 12);
  const perAt = (i: number) => dv.getUint32(stsc.payload + 8 + i * 12 + 4);
  const frames: Uint8Array[] = [];
  let si = 0;
  for (let c = 1; c <= nChunk && si < count; c++) {
    // stsc 条目按 first_chunk 升序——取最后一个 first_chunk ≤ c 的条目
    let e = 0;
    for (let i = 0; i < scN; i++) {
      if (firstAt(i) <= c) e = i; else break;
    }
    let pos = chunkOff(c - 1);
    for (let k = 0, per = perAt(e); k < per && si < count; k++, si++) {
      const sz = sizeAt(si);
      if (!sz || pos + sz > u8.byteLength) throw new Fmp4Error('MP4 样本越界');
      frames.push(u8.subarray(pos, pos + sz));
      pos += sz;
    }
  }
  return frames;
}

/** 嗅探是否 MP4 族容器（ftyp/moov 开头）——决定解码策略：MP4 族只信拆帧重封装 */
export function isMp4Family(u8: Uint8Array): boolean {
  if (u8.byteLength < 8) return false;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  for (const b of boxes(u8, dv, 0, u8.byteLength)) {
    return b.type === 'ftyp' || b.type === 'moov' || b.type === 'moof';
  }
  return false;
}

/** MP4/fMP4 字节 → ADTS AAC 流（可直接喂 decodeAudioData）。名字留 fmp4 是历史遗留——两种容器都认 */
export function fmp4ToAdts(u8: Uint8Array): Uint8Array {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tops = [...boxes(u8, dv, 0, u8.byteLength)];
  const moov = tops.find(b => b.type === 'moov') ?? null;
  const moofs = tops.filter(b => b.type === 'moof');
  const mdats = tops.filter(b => b.type === 'mdat');
  if (!moov) {
    // 诊断优先：顶层盒类型 + 头部嗅探——ASCII 文本=HTML/JSON 错误页；
    // 不可打印就给 hex 头（1f8b=gzip、fff1=ADTS、47=MPEG-TS 一眼可辨）
    const head = u8.subarray(0, Math.min(32, u8.byteLength));
    const ascii = head.length && [...head].every(b => b >= 0x20 && b < 0x7f)
      ? `；头部疑似文本「${String.fromCharCode(...head.subarray(0, 24))}」`
      : `；head=${[...head.subarray(0, 12)].map(b => b.toString(16).padStart(2, '0')).join(' ')}`;
    throw new Fmp4Error(`不是 MP4 音频：顶层盒=${tops.map(b => b.type).join(',') || '无法解析'}${ascii}`);
  }
  const info = audioTrack(u8, dv, moov); // 非 AAC 编码在此抛诊断性错误
  // ADTS 只表达 AAC-LC/Main/SSR/LTP；HE-AAC(5)/HE-AACv2(29) 带 SBR，
  // 当 LC 重封装会解码成垃圾 PCM——宁可明确报错走云端 ASR
  if (info.objType !== 2 && info.objType !== 1) {
    throw new Fmp4Error(`AAC profile ${info.objType}（非 AAC-LC）不支持本地重封装，请改用云端 ASR`);
  }
  const frames = moofs.length
    ? fragmentFrames(u8, dv, moofs, mdats, info.trackId)
    : tableFrames(u8, dv, info.stbl);
  if (!frames.length) throw new Fmp4Error(`未拆出音频帧（${moofs.length ? 'fMP4 片段' : '采样表'}路径）`);

  // ADTS 固定头 7B/帧：syncword 0xFFF，MPEG-4，无 CRC；profile = objType - 1
  const out = new Uint8Array(frames.reduce((s, f) => s + f.length + 7, 0));
  const prof = Math.min(Math.max(info.objType - 1, 0), 3);
  let w = 0;
  for (const f of frames) {
    const fl = f.length + 7;
    out[w] = 0xFF; out[w + 1] = 0xF1;
    out[w + 2] = (prof << 6) | (info.freqIdx << 2) | (info.chanCfg >> 2);
    out[w + 3] = ((info.chanCfg & 3) << 6) | ((fl >> 11) & 0x03);
    out[w + 4] = (fl >> 3) & 0xFF;
    out[w + 5] = ((fl & 7) << 5) | 0x1F;
    out[w + 6] = 0xFC;
    w += 7;
    out.set(f, w);
    w += f.length;
  }
  return out;
}
