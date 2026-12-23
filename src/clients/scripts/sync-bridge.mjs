// 把 shared/puppetry-bridge.js 同步到三端资源目录（唯一来源 → 三份拷贝）。
// 用法：node scripts/sync-bridge.mjs

import { copyFileSync, readFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = resolve(root, 'shared/puppetry-bridge.js')

const targets = [
  resolve(root, 'android/app/src/main/assets/puppetry-bridge.js'),
  resolve(root, 'ios/PuppetryClient/Resources/puppetry-bridge.js'),
  resolve(root, 'harmonyos/entry/src/main/resources/rawfile/puppetry-bridge.js'),
]

const sourceText = readFileSync(source, 'utf8')
for (const target of targets) {
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
  const copied = readFileSync(target, 'utf8')
  if (copied !== sourceText) {
    console.error(`sync failed: ${target}`)
    process.exit(1)
  }
  console.log(`synced -> ${target.replace(root + '/', '')}`)
}
console.log(`bridge bytes: ${Buffer.byteLength(sourceText, 'utf8')}`)
