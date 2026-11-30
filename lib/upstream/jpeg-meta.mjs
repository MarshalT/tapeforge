// JPEG 元数据检查（零依赖、双端）：重新编码会丢掉、而且丢了会变样的信息。
// 网页版有损重编码 JPEG 前用它挑出要跳过的图（web/src/images.js）。
//   拍摄方向（EXIF Orientation ≠ 1）：丢了照片会转向；
//   广色域配置文件（Display P3 / Adobe RGB 等）：丢了会偏色。sRGB 配置文件丢了没关系——
//   浏览器对没有配置文件的图片本来就按 sRGB 显示。

const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

/** JPEG 重新编码会丢、且丢了会变样的信息：返回 'orientation' / 'icc'，没有则 null */
export function jpegKeepsMeta(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 'not-jpeg';
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const mk = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
    if (mk === 0xda || len < 2) break; // 图像数据开始：后面不再有元数据段
    // ICC_PROFILE\0 + 序号 + 总段数 + 配置文件；分段的（大配置文件）不细看，直接跳过
    if (mk === 0xe2 && ascii(b, i + 4, 11) === 'ICC_PROFILE' && !(b[i + 17] === 1 && isSrgbProfile(b.subarray(i + 18, i + 2 + len)))) return 'icc';
    if (mk === 0xe1 && ascii(b, i + 4, 4) === 'Exif') { const o = exifOrientation(b.subarray(i + 10, i + 2 + len)); if (o && o !== 1) return 'orientation'; }
    i += 2 + len;
  }
  return null;
}
// sRGB 三原色（D50 适配后的 rXYZ / gXYZ / bXYZ）。按原色比对而不是按名字：Chrome / Skia 等写的 sRGB 配置文件，描述是一串哈希
const SRGB = [[0.4361, 0.2225, 0.0139], [0.3851, 0.7169, 0.0971], [0.1431, 0.0606, 0.7141]];
function isSrgbProfile(icc) {
  if (icc.length < 132 || ascii(icc, 16, 4) !== 'RGB ') return false;
  const dv = new DataView(icc.buffer, icc.byteOffset, icc.byteLength), col = {};
  for (let k = 0, n = dv.getUint32(128); k < n && 144 + k * 12 <= icc.length; k++) {
    const e = 132 + k * 12, sig = ascii(icc, e, 4), off = dv.getUint32(e + 4);
    if (/^[rgb]XYZ$/.test(sig) && off + 20 <= icc.length) col[sig[0]] = [0, 1, 2].map((j) => dv.getInt32(off + 8 + j * 4) / 65536);
  }
  return ['r', 'g', 'b'].every((c, i) => col[c] && col[c].every((v, j) => Math.abs(v - SRGB[i][j]) < 0.005));
}
function exifOrientation(t) { // TIFF 头 + IFD0 里的 0x0112
  if (t.length < 8) return 0;
  const le = t[0] === 0x49, u16 = (o) => (le ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1]);
  const u32 = (o) => (le ? (t[o] | (t[o + 1] << 8) | (t[o + 2] << 16) | (t[o + 3] << 24)) >>> 0 : ((t[o] << 24) | (t[o + 1] << 16) | (t[o + 2] << 8) | t[o + 3]) >>> 0);
  const ifd = u32(4);
  if (ifd + 2 > t.length) return 0;
  for (let k = 0, n = u16(ifd); k < n; k++) { const e = ifd + 2 + k * 12; if (e + 12 > t.length) break; if (u16(e) === 0x0112) return u16(e + 8); }
  return 0;
}
