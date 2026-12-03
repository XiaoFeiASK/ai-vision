// Native command hook. Writing no control fields leaves the host turn untouched.
try {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('Oversized host hook');
    chunks.push(chunk);
  }
  const { observeHook } = await import('../lib/native.mjs');
  observeHook(JSON.parse(Buffer.concat(chunks).toString('utf8')));
} catch {
  // Missing binding, unavailable storage or an unknown payload must never
  // prevent a prompt or tool from running. Do not expose its content.
}
process.stdout.write('{}\n');
