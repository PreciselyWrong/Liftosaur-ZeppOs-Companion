// The staged zml copy is patched; node_modules stays untouched. Each rewrite must match exactly once,
// so a zml upgrade fails the build instead of silently dropping a fix.
// Plain || instead of ?. keeps the patch inside the ES2018 target the watch runtime is compiled to.
const ZML_REWRITES = [
  {
    // A phone reply for an unknown traceId (the app restarted) threw a TypeError, which also skipped
    // the session cleanup that frees the reply buffer.
    name: 'response lookup',
    files: ['dist/zml-app.js', 'dist/zml-side.js'],
    from: 'const t=this.handlers.get(e.traceId).handler',
    to: 'const t=(this.handlers.get(e.traceId)||{}).handler',
  },
  {
    // The unused cancel closure made every request task a reference cycle holding its parsed reply,
    // so each reply stayed in memory until a cycle collection that the watch rarely runs.
    name: 'task cancel closure',
    files: ['dist/zml-app.js', 'dist/zml-page.js', 'dist/zml-side.js'],
    from: ',e.cancel=()=>{e.canceled=!0,e.reject(new Error("Task canceled"))}',
    to: '',
  },
];

export const ZML_PATCHED_FILES = [...new Set(ZML_REWRITES.flatMap((rewrite) => rewrite.files))];

export function patchZmlSource(source, file) {
  let patched = source;
  for (const rewrite of ZML_REWRITES) {
    if (!rewrite.files.includes(file)) continue;
    const occurrences = patched.split(rewrite.from).length - 1;
    if (occurrences !== 1) {
      throw new Error(`zml ${rewrite.name} not found exactly once in ${file} (found ${occurrences}); review tools/zml-patch.js before building`);
    }
    patched = patched.replace(rewrite.from, rewrite.to);
  }
  return patched;
}
