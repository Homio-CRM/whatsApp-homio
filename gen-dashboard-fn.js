const fs = require('fs');
const html = fs.readFileSync('dashboard/index.html', 'utf8');
// Escape for JS template literal: backslashes, backticks, ${
const escaped = html
  .replace(/\\/g, '\\\\')
  .replace(/`/g, '\\`')
  .replace(/\$\{/g, '\\${');

const ts = `import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const HTML = \`${escaped}\`;

Deno.serve(async (_req: Request) => {
  return new Response(HTML, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Connection': 'keep-alive',
    },
  });
});
`;
fs.writeFileSync('supabase/functions/dashboard/index.ts', ts);
console.log('Written. Size:', ts.length);
