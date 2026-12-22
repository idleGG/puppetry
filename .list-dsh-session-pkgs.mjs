import fs from 'node:fs'
const asarPath = '/mnt/d/Program/DeepSeekHarness/resources/app.asar'
const fd = fs.openSync(asarPath, 'r')
const sizeBuf = Buffer.alloc(8)
fs.readSync(fd, sizeBuf, 0, 8, 0)
const headerSize = sizeBuf.readUInt32LE(4)
const headerBuf = Buffer.alloc(headerSize)
fs.readSync(fd, headerBuf, 0, headerSize, 8)
const headerStringSize = headerBuf.readUInt32LE(4)
const header = JSON.parse(headerBuf.toString('utf8', 8, 8 + headerStringSize))
const out = []
function walk(node, prefix) {
  for (const [name, entry] of Object.entries(node)) {
    const p = prefix ? `${prefix}/${name}` : name
    if (entry.files) {
      if (depth(p) === 4 && p.startsWith('dsh/node_modules/@deepseek-ai/')) out.push(name)
      walk(entry.files, p)
    }
  }
}
function depth(p) { return p.split('/').length }
walk(header.files, '')
console.log(out.filter(n => /session|query/i.test(n)).join('\n'))
fs.closeSync(fd)
