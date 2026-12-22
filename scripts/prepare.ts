// Pack from a clean checkout without installing the development toolchain.
// Node refuses raw .ts modules under node_modules, so ship executable ESM.
import {stripTypeScriptTypes} from 'node:module'
import {globSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {dirname} from 'node:path'

for (const file of globSync(['bin/*.ts','src/**/*.ts'])) {
  const target='dist/'+file.replace(/\.ts$/,'.js')
  const js=stripTypeScriptTypes(readFileSync(file,'utf8'))
  const output=js.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.{1,2}\/[^'"\n]+)\.ts\2/g,'$1$2$3.js$2')
  mkdirSync(dirname(target),{recursive:true})
  writeFileSync(target,output,{mode:file.startsWith('bin/')?0o755:0o644})
}
