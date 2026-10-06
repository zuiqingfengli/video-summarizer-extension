import { describe, it, expect } from 'vitest';
import { fmp4ToAdts, Fmp4Error } from '../lib/asr/fmp4';

// —— 最小 fMP4 构造器 ——
// moov(trak(soun) + mp4a/esds ASC=0x12 0x10 → LC 44.1kHz 立体声) + moof/mdat 片段
const u32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v); return b; };
const u16 = (v: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v); return b; };
const box = (type: string, ...parts: Uint8Array[]) => {
  const size = 8 + parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let w = 8;
  for (const p of parts) { out.set(p, w); w += p.length; }
  return out;
};
const cat = (...parts: Uint8Array[]) => {
  const o = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let w = 0;
  for (const p of parts) { o.set(p, w); w += p.length; }
  return o;
};
const ftyp = box('ftyp', new Uint8Array([0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0]));

const esds = box('esds', u32(0), new Uint8Array([
  0x03, 0x16, 0, 1, 0,                                   // ES_Descriptor: ES_ID=1 flags=0
  0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,  // DecoderConfigDescriptor(13B)
  0x05, 0x02, 0x12, 0x10,                                // ASC: objType=2(LC) freq=44100 ch=2
]));
const mp4a = (codec = 'mp4a') => box(codec,
  new Uint8Array(6), u16(1),            // reserved + data_reference_index
  new Uint8Array(8),                    // reserved
  u16(2), u16(16), u16(0), u16(0),      // channelcount/samplesize/predefined/reserved
  u32(44100 * 65536),                   // samplerate 16.16
  codec === 'mp4a' ? esds : new Uint8Array(0),
);
const stsd = (codec?: string) => box('stsd', u32(0), u32(1), mp4a(codec));
const tkhd = box('tkhd', u32(0), u32(0), u32(0), u32(1), u32(0), u32(0)); // v0 trackId=1
const hdlr = box('hdlr', u32(0), u32(0), new Uint8Array([0x73, 0x6f, 0x75, 0x6e])); // 'soun'
const moov = (codec?: string) => box('moov',
  box('trak', tkhd, box('mdia', hdlr, box('minf', box('stbl', stsd(codec))))));

// 常规 MP4 的 moov：stbl 里挂采样表 stsz/stsc/stco
const moovRegular = (dataOff: number) => box('moov',
  box('trak', tkhd, box('mdia', hdlr, box('minf', box('stbl', cat(
    stsd(),
    box('stsz', u32(0), u32(0), u32(3), u32(4), u32(5), u32(6)),  // 逐样本尺寸 4/5/6
    box('stsc', u32(0), u32(1), u32(1), u32(3), u32(1)),          // first_chunk=1 每块3样本
    box('stco', u32(0), u32(1), u32(dataOff)),                    // 单块偏移
  ))))));
const regularFile = () => {
  const probe = moovRegular(0);
  const off = ftyp.length + probe.length + 8; // mdat 载荷起点
  return cat(ftyp, moovRegular(off), mdat);
};

const FRAMES = [new Uint8Array([0x11, 0x22, 0x33, 0x44]), new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee]), new Uint8Array([0x99, 0x88, 0x77, 0x66, 0x55, 0x44])];
const mdat = box('mdat', ...FRAMES);

// trun 带 data_offset + 逐样本 size
const mkMoof = (dataOffset: number) => box('moof', box('traf',
  box('tfhd', u32(0), u32(1)), // ver0 flags0 trackId=1
  box('trun',
    new Uint8Array([0, 0, 0x02, 0x01]), // flags: data_offset | sample_size
    u32(3), u32(dataOffset),
    u32(FRAMES[0].length), u32(FRAMES[1].length), u32(FRAMES[2].length),
  ),
));

const fileWithOffset = () => {
  const probe = mkMoof(0);
  return cat(ftyp, moov(), mkMoof(probe.length + 8), mdat); // data_offset = moof 长度 + mdat 头
};

// trun 无 data_offset（隐式落到 moof 后的 mdat）+ tfhd default_sample_size
const mkMoofImplicit = () => box('moof', box('traf',
  box('tfhd', new Uint8Array([0, 0, 0, 0x10]), u32(1), u32(4)), // default_sample_size=4
  box('trun', new Uint8Array([0, 0, 0, 0]), u32(3)),            // flags=0 count=3
));

describe('fmp4ToAdts', () => {
  it('trun data_offset 寻址：逐帧拆出并包 ADTS 头', () => {
    const out = fmp4ToAdts(fileWithOffset());
    // 3 帧 ×(7B 头 + 载荷)：4+5+6=15 载荷 + 21 头 = 36
    expect(out.length).toBe(36);
    // ADTS 头：sync 0xFFF、MPEG-4 无CRC、profile=1(LC) freqIdx=4(44.1k) ch=2
    expect([out[0], out[1], out[2]]).toEqual([0xff, 0xf1, (1 << 6) | (4 << 2) | (2 >> 2)]);
    expect(out[4]).toBe((4 + 7) >> 3); // 第1帧 fl=11
    expect(out.subarray(7, 11)).toEqual(FRAMES[0]);
    // 第2帧头从 11 起，fl=12
    expect(out[11]).toBe(0xff);
    expect(out.subarray(18, 23)).toEqual(FRAMES[1]);
    expect(out.subarray(30, 36)).toEqual(FRAMES[2]);
  });

  it('trun 无 data_offset：隐式取 moof 后的 mdat 载荷 + tfhd 默认尺寸', () => {
    const out = fmp4ToAdts(cat(ftyp, moov(), mkMoofImplicit(), mdat));
    expect(out.length).toBe(3 * (7 + 4)); // defSize=4 → 每帧取 4B
    // 默认尺寸是顺序切片：f1=[0-3] f2=[4-7] f3=[8-11]（跨帧界连续取）
    expect(out.subarray(7, 11)).toEqual(new Uint8Array([0x11, 0x22, 0x33, 0x44]));
    expect(out.subarray(18, 22)).toEqual(new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));
    expect(out.subarray(29, 33)).toEqual(new Uint8Array([0xee, 0x99, 0x88, 0x77]));
  });

  it('常规 MP4：stsz/stco/stsc 采样表路径逐帧拆出', () => {
    const out = fmp4ToAdts(regularFile());
    expect(out.length).toBe(36);
    expect([out[0], out[1], out[2]]).toEqual([0xff, 0xf1, 0x50]);
    expect(out.subarray(7, 11)).toEqual(FRAMES[0]);
    expect(out.subarray(18, 23)).toEqual(FRAMES[1]);
    expect(out.subarray(30, 36)).toEqual(FRAMES[2]);
  });

  it('非 AAC 编码（ec-3）→ 明确报错', () => {
    const probe = mkMoof(0);
    const file = cat(ftyp, moov('ec-3'), mkMoof(probe.length + 8), mdat);
    expect(() => fmp4ToAdts(file)).toThrowError(/ec-3.*不支持/);
  });

  it('常规 MP4 缺采样表 → 明确报错', () => {
    expect(() => fmp4ToAdts(cat(ftyp, moov(), mdat))).toThrowError(/采样表/);
  });

  it('非 MP4 内容（HTML 错误页）→ 报错带头部文本嗅探', () => {
    const html = new TextEncoder().encode('<!DOCTYPE html><html><head>error');
    expect(() => fmp4ToAdts(html)).toThrowError(/头部疑似文本/);
  });
});
