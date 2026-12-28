// Find keys that are repeated in the same object. JSON.parse keeps only the last value
// and gives no warning. Comments and trailing commas are read too, for tsconfig.json.
// Text that does not close every string, comment, object and list gives no result.
function duplicateKeys(text, packageManifest) {
  const duplicates = [];
  const open = [];
  let line = 1;
  let keyNext = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\n' || (char === '\r' && text[i + 1] !== '\n')) line++;
    else if (char === '/' && text[i + 1] === '/') {
      while (i + 1 < text.length && !'\r\n'.includes(text[i + 1])) i++;
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return [];
      line += text.slice(i, end).split(/\r\n|\n|\r/).length - 1;
      i = end + 1;
    } else if (char === '"') {
      const start = i++;
      while (i < text.length && !'"\r\n'.includes(text[i])) i += text[i] === '\\' ? 2 : 1;
      if (text[i] !== '"') return [];
      if (!keyNext) continue;
      keyNext = false;
      let key;
      try { key = JSON.parse(text.slice(start, i + 1)); } catch { return []; }
      const lines = open.at(-1).lines;
      // npm lets package.json repeat "//" to hold comments.
      if (packageManifest && open.length === 1 && key === '//') continue;
      if (lines.has(key)) duplicates.push({ key, line, first: lines.get(key) });
      else lines.set(key, line);
    } else if (char === '{' || char === '[') {
      open.push(char === '{' ? { closer: '}', lines: new Map() } : { closer: ']' });
      keyNext = char === '{';
    } else if (char === '}' || char === ']') {
      if (open.pop()?.closer !== char) return [];
      keyNext = false;
    } else if (char === ',') keyNext = open.at(-1)?.closer === '}';
  }

  return open.length ? [] : duplicates;
}

export function duplicateJsonKeys(entries) {
  return entries
    .filter(([path]) => /\.json$/i.test(path))
    .map(([path, text]) => ({ path, duplicates: duplicateKeys(text, /(?:^|\/)package\.json$/.test(path)) }))
    .filter(({ duplicates }) => duplicates.length);
}
