import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const distDir = join(root, 'dist')

rmSync(distDir, { recursive: true, force: true })

const tscEntry = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
execFileSync(process.execPath, [tscEntry, '-p', 'tsconfig.build.json'], { stdio: 'inherit' })

// Ensure emitted .d.ts files use standard .js relative import extensions so consumers
// on all TypeScript 5.x/7.x versions resolve declarations even without allowImportingTsExtensions.
function rewriteDtsExtensions(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      rewriteDtsExtensions(full)
    } else if (entry.endsWith('.d.ts')) {
      const before = readFileSync(full, 'utf8')
      const after = before.replace(/((?:from\s+|import\()\s*['"]\.\.?\/[^'"]+)\.ts(['"])/g, '$1.js$2')
      if (after !== before) writeFileSync(full, after, 'utf8')
    }
  }
}

rewriteDtsExtensions(distDir)

// Verify critical runtime headers on emitted entrypoints.
const reactEntry = readFileSync(join(distDir, 'react', 'index.js'), 'utf8')
if (!reactEntry.startsWith("'use client';")) {
  throw new Error("Expected dist/react/index.js to start with 'use client';")
}
const cliBinPath = join(distDir, 'cli', 'bin.js')
const cliBin = readFileSync(cliBinPath, 'utf8').replace(/\r\n/g, '\n')
writeFileSync(cliBinPath, cliBin, 'utf8')
if (!cliBin.startsWith('#!/usr/bin/env node\n')) {
  throw new Error('Expected dist/cli/bin.js to start with LF shebang #!/usr/bin/env node\\n')
}
