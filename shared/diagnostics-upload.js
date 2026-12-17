// One phone message holds at most this many bytes of JSON.
export const MAX_DIAGNOSTICS_UPLOAD_BYTES = 4096;

// Keeps the newest steps that fit: the last ones explain a failure best. The health summary and the
// envelope always stay, so a payload without steps is returned as it is.
export function capDiagnosticsUpload(payload, maxBytes = MAX_DIAGNOSTICS_UPLOAD_BYTES) {
  const report = payload?.diagnostics;
  if (!Array.isArray(report?.lines)) return payload;
  const { lines } = report;
  let size = JSON.stringify({ ...payload, diagnostics: { ...report, lines: [] } }).length;
  let first = lines.length;
  while (first > 0 && size + JSON.stringify(lines[first - 1]).length + 1 <= maxBytes) {
    first -= 1;
    size += JSON.stringify(lines[first]).length + 1;
  }
  return { ...payload, diagnostics: { ...report, lines: lines.slice(first) } };
}
