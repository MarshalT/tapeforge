// 纯文本压缩器（零依赖，浏览器/Node 双端）：HTML / SVG 保守压缩。
// 语义安全：保护 script/style/pre/textarea 内容；只动注释与标签间空白。

const enc = new TextEncoder();

export function minifyHtml(text) {
  const keep = [];
  // 注释与受保护块按文档顺序一次扫描（谁先出现谁先认）：注释里写着的 <script …> 示例不能被当成脚本开头——
  // 否则保护块会从注释里一直吞到后面真脚本的 </script>，删注释时连真脚本一起删掉（实测 1.1196 站的 tape-ads 配置没了）
  let out = text.replace(/<!--[\s\S]*?-->|<(script|style|pre|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, (m, tag) => {
    if (!tag && !/^<!--\[if/.test(m)) return ''; // 普通注释删掉；条件注释保留
    keep.push(m);
    return `\u0000${keep.length - 1}\u0000`;
  });
  out = out
    .replace(/>\s+</g, '><')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n\s*\n/g, '\n');
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)]);
}

export function minifySvg(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ');
}

export function minifyJson(text) {
  return JSON.stringify(JSON.parse(text));
}

export const te = enc;
