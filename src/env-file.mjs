export function serializeEnv(values) {
  return ['# Local configuration. Do not share this file.', ...Object.entries(values).map(([key, value]) => {
    const text = String(value);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\r\n]/.test(text)) throw new Error('配置名称或内容包含无效字符。');
    if (!text.includes("'")) return `${key}='${text}'`;
    // Node expands \\n in double-quoted values. Backticks keep Windows paths literal.
    const literalQuote = String.fromCharCode(96);
    if (!text.includes(literalQuote)) return key + '=' + literalQuote + text + literalQuote;
    if (!text.includes('"') && !/\\[nr]/.test(text)) return `${key}="${text}"`;
    throw new Error('该配置值无法无损保存，请避免同时使用多种引号。');
  }), ''].join('\n');
}
