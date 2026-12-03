import {readdir, readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

export function unsafeApiErrors(sql) {
  // Keep line positions while ignoring SQL comments.
  const clean = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, text => text.replace(/[^\n]/g, ' '));
  return [...clean.matchAll(/\b(?:errcode\s*=\s*|sqlstate\s*)'(40001|40P01)'/gi)]
    .map(match => ({code: match[1].toUpperCase(), line: clean.slice(0, match.index).split('\n').length}));
}

async function check(directory) {
  let files = 0, failures = 0;
  async function visit(path) {
    for (const entry of await readdir(path, {withFileTypes:true})) {
      const next = resolve(path, entry.name);
      if (entry.isDirectory()) await visit(next);
      else if (entry.name.endsWith('.sql')) {
        files++;
        for (const finding of unsafeApiErrors(await readFile(next, 'utf8'))) {
          failures++;
          console.error(`${next}:${finding.line}: ${finding.code} puede provocar reintentos infinitos de PostgREST. Usar PT409 para conflictos de negocio.`);
        }
      }
    }
  }
  await visit(directory);
  if (failures) process.exitCode = 1;
  else console.log(`SQL de API verificado: ${files} archivos sin codigos de reintento reservados.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await check(resolve(process.argv[2] || 'supabase/migrations'));
}
