// 使用 Node 22 或更高版本在任意路径运行，无需安装项目依赖或执行测试。
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
function table(name) {
  const [header, ...lines] = readFileSync(new URL('./' + name + '.tsv', import.meta.url), 'utf8')
    .replaceAll('\r', '').replace(/\n$/, '').split('\n')
  const columns = header.split('\t')
  return lines.map((line, i) => {
    const values = line.split('\t')
    assert.equal(values.length, columns.length, name + ' 第 ' + (i + 2) + ' 行列数')
    return Object.fromEntries(columns.map((k, j) => [k, values[j]]))
  })
}
const sum = (xs, field = '耗时毫秒') => xs.reduce((acc, x) => acc + Number(x[field]), 0)
const minutes = ms => (ms / 60000).toFixed(2)
const time = x => Date.parse(x['起始UTC+8'].replace(' ', 'T') + '+08:00')
const byTime = (a, b) => time(a) - time(b)
function union(xs) {
  let latest = -Infinity, ms = 0
  for (const x of xs.toSorted(byTime)) {
    const left = time(x), right = left + Number(x.耗时毫秒)
    assert.ok(Number.isFinite(left) && right >= left)
    ms += Math.max(0, right - Math.max(latest, left))
    latest = Math.max(latest, right)
  }
  return ms
}
function describe(label, xs) {
  console.log(label, xs.length, '条，累计', minutes(sum(xs)), '分，区间并集', minutes(union(xs)), '分')
}
const logs = table('runs'), valid = logs.filter(x => x.可计时 === '1').sort(byTime)
assert.equal(logs.length, 1890)
assert.equal(new Set(logs.map(x => x.记录)).size, logs.length)
assert.equal(new Set(valid.map(x => x.原件SHA256)).size, 1631)
assert.equal(valid.length, 1631)
assert.equal(valid.filter(x => x.退出码 !== '0').length, 540)
assert.equal(minutes(union(valid)), '496.33')
const recorded = valid.filter(x => x.命令组)
assert.equal(recorded.length, 562)
const commits = table('commits'), trees = new Map(commits.map(x => [x.提交, x.文件树]))
const merges = commits.filter(x => x.合并提交 === '1')
const same = merges.filter(x => x.文件树 === trees.get(x.父提交.split(' ')[1]))
assert.deepEqual([commits.length, commits.filter(x => x.范围 === '已集成').length, merges.length, same.length], [171, 87, 15, 12])
console.log('提交', commits.length, '合并', merges.length, '合并树与第二父相同', same.length)
const changes = table('changes')
assert.ok(changes.every(x => trees.has(x.非合并提交)))
const hits = Object.entries(Object.groupBy(changes, x => x.相对路径)).sort((a,b) => b[1].length - a[1].length)
console.log('首位变动路径', hits[0][0], hits[0][1].length, '个非合并提交')
describe('全样本', valid)
for (const phase of ['S0', 'S1']) describe(phase, valid.filter(x => x.阶段 === phase))
describe('离线安装', valid.filter(x => x.本地相对文件名.endsWith('-locked-offline.log')))
describe('S0 汇合见证和验证', valid.filter(x => /^S0\/S0-[a-f0-9]{8}-(witness|verify)\.log$/.test(x.本地相对文件名)))
const builds = recorded.filter(x => x.标准命令 === 'npm run build')
describe('有命令清单的根构建', builds)
console.log('涉及提交', new Set(builds.map(x => x.提交)).size)
const exact = x => [x.提交, x.任务, x.命令组].join('/')
const groups = fn => Object.values(Object.groupBy(recorded, fn)).filter(g => g.length > 1)
const dup = groups(exact), labeled = groups(x => exact(x) + '/' + x.原标签)
const cross = groups(x => [trees.get(x.提交) || x.提交, x.任务, x.命令组].join('/'))
  .filter(g => new Set(g.map(x => x.提交)).size > 1)
for (const [name, sets] of [['同提交', dup], ['同提交且同标签', labeled], ['跨提交同文件树', cross]]) {
  const later = sets.flatMap(g => g.slice(1))
  console.log(name, sets.length, '组，共', sets.flat().length, '条，组内首条之后', later.length, '条，累计', minutes(sum(later)), '分')
}
for (const [name, sets] of [['repeat-check', dup], ['same-tree', cross]]) {
  const rows = table(name)
  assert.deepEqual(rows.map(x => x.记录).sort(), sets.flat().map(x => x.记录).sort())
}
assert.equal(cross.length, 65)
const commands = table('commands'), two = table('intervals')
assert.equal(commands.length, 17168)
assert.equal(sum(two, '命令记录'), commands.length)
const git = commands.filter(x => x.纯Git状态查询)
assert.equal(git.length, 2968)
assert.equal(sum(git), sum(two, '纯查询累计毫秒'))
console.log('纯 Git 查询', git.length, '次，累计', minutes(sum(git)), '分')
const issues = table('acceptance')
assert.equal(new Set(issues.map(x => x.原编号)).size, 73)
assert.equal(issues.filter(x => x.级别 === '阻断').length, 29)
assert.equal(issues.filter(x => x.级别 === '高').length, 44)
assert.equal(table('decisions').length, 165)
assert.equal(table('reviews').length, 228)
assert.equal(table('support').length, 37)
console.log('表间复算通过。只验证这批记录的内部一致性，未重跑业务验收。')
