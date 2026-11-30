// WebP 文件头检查（零依赖、双端）：决定能不能重编码、用无损还是有损。
//   动图：sharp 默认只读第一帧、网页版编码器也只编单帧——重编码会丢帧，一律跳过；
//   无损编码（VP8L）的原图才做无损重编码（像素不变）；有损原图（VP8）只有用户允许有损时才重编码；
//   ICC 配置文件 / EXIF（含拍摄方向）：网页版编码器会丢，丢了可能偏色 / 转向，网页版遇到就跳过
//   （CLI 用 sharp 保留元数据，不受影响）。

const tag = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** { animated, lossless, icc, exif }；不是 WebP 返回 null */
export function webpInfo(b) {
  if (b.length < 20 || tag(b, 0) !== 'RIFF' || tag(b, 8) !== 'WEBP') return null;
  const info = { animated: false, lossless: false, icc: false, exif: false };
  for (let o = 12; o + 8 <= b.length;) {
    const t = tag(b, o), size = (b[o + 4] | (b[o + 5] << 8) | (b[o + 6] << 16) | (b[o + 7] << 24)) >>> 0;
    if (t === 'VP8X') { const f = b[o + 8]; info.animated = !!(f & 0x02); info.icc = !!(f & 0x20); info.exif = !!(f & 0x08); }
    else if (t === 'VP8L') { info.lossless = true; break; }
    else if (t === 'VP8 ') break;
    else if (t === 'ANMF') { info.animated = true; break; }
    o += 8 + size + (size & 1);
  }
  return info;
}
