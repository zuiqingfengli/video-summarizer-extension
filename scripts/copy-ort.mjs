// 本地 ASR 需要 ONNX Runtime 的运行资产（wasm 后端 + WebGPU jsep 后端的工作线程/wasm 文件）。
// 这些二进制不进 git（太大），构建前从 node_modules 拷到 public/ort/，
// offscreen 侧 env.backends.onnx.wasm.wasmPaths 指向 runtime.getURL('ort/')。
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'node_modules', 'onnxruntime-web', 'dist');
const dst = join(root, 'public', 'ort');
const FILES = [
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.jsep.wasm',
  'ort-wasm-simd-threaded.jsep.mjs',
];
mkdirSync(dst, { recursive: true });
for (const f of FILES) copyFileSync(join(src, f), join(dst, f));
console.log(`[copy-ort] ${FILES.length} files -> public/ort`);
