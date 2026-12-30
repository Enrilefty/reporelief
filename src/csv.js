function field(value) {
  const raw = String(value ?? '');
  const text = /^[\t\r\n]|^\s*[=+@-]/u.test(raw) ? "'" + raw : raw;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function toCsv({ findings }) {
  const rows = ['severity,rule_id,file,line,message'];
  for (const { priority, id, locations = [], title } of findings) {
    const rule = id.split(':', 1)[0];
    // Keep repository-wide findings even when there is no file to report.
    for (const location of locations.length ? locations : [null]) {
      rows.push([priority, rule, location?.path, location?.line, title].map(field).join(','));
    }
  }
  return rows.join('\r\n') + '\r\n';
}
