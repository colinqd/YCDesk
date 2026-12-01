import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseStoredArray,
  normalizeDeviceId,
  validateServerInput,
  upsertServerEntry,
  removeArrayIndex,
  upsertDeviceEntry,
  removeDeviceEntry,
  upsertHistoryEntry
} from '../modules/storage-logic.js'

describe('Android storage-logic 纯逻辑单元测试', () => {
  it('parseStoredArray 应对合法 JSON 数组、非法 JSON 和非数组安全处理', () => {
    assert.deepEqual(parseStoredArray('[{"a":1}]'), [{ a: 1 }])
    assert.deepEqual(parseStoredArray('{"notArray":true}'), [])
    assert.deepEqual(parseStoredArray('invalid-json'), [])
    assert.deepEqual(parseStoredArray(null), [])
  })

  it('normalizeDeviceId 应规范化大小写、去空格并校验 6-16 位长度', () => {
    assert.deepEqual(normalizeDeviceId('  abc123  '), { valid: true, deviceId: 'ABC123', error: '' })
    assert.equal(normalizeDeviceId('short').valid, false)
    assert.equal(normalizeDeviceId('12345678901234567').valid, false)
    assert.equal(normalizeDeviceId('').valid, false)
  })

  it('validateServerInput 与 upsertServerEntry 应支持添加、编辑和空白校验', () => {
    assert.equal(validateServerInput('', 'http://localhost:3000').valid, false)
    assert.equal(validateServerInput('本地', '  ').valid, false)

    const added = upsertServerEntry([], ' 测试节点 ', ' http://127.0.0.1:3000 ', null, 1000)
    assert.equal(added.ok, true)
    assert.equal(added.action, 'added')
    assert.deepEqual(added.servers, [{ name: '测试节点', url: 'http://127.0.0.1:3000', timestamp: 1000 }])

    const updated = upsertServerEntry(added.servers, '生产节点', 'https://yc.example.com', 0, 2000)
    assert.equal(updated.ok, true)
    assert.equal(updated.action, 'updated')
    assert.deepEqual(updated.servers, [{ name: '生产节点', url: 'https://yc.example.com', timestamp: 2000 }])

    const removed = removeArrayIndex(updated.servers, 0)
    assert.equal(removed.ok, true)
    assert.deepEqual(removed.items, [])
  })

  it('upsertDeviceEntry 与 removeDeviceEntry 应正确新增、更新别名及删除', () => {
    const res1 = upsertDeviceEntry([], 'dev001', '办公室', 100)
    assert.equal(res1.ok, true)
    assert.equal(res1.action, 'added')
    assert.equal(res1.devices[0].deviceId, 'DEV001')

    const res2 = upsertDeviceEntry(res1.devices, 'DEV001', '', 200)
    assert.equal(res2.ok, true)
    assert.equal(res2.action, 'updated')
    assert.equal(res2.devices[0].alias, '办公室')
    assert.equal(res2.devices[0].lastConnected, 200)

    const bad = upsertDeviceEntry(res2.devices, '12', '太短', 300)
    assert.equal(bad.ok, false)

    const del = removeDeviceEntry(res2.devices, 'DEV001')
    assert.equal(del.ok, true)
    assert.deepEqual(del.devices, [])
  })

  it('upsertHistoryEntry 应对 direct 与 signaling 去重并限制最大条目数', () => {
    let list = []
    list = upsertHistoryEntry(list, 'direct', { ip: '10.0.0.1', port: 8080 }, 2, 10)
    list = upsertHistoryEntry(list, 'direct', { ip: '10.0.0.2', port: 8080 }, 2, 20)
    list = upsertHistoryEntry(list, 'direct', { ip: '10.0.0.1', port: 8080 }, 2, 30)
    assert.equal(list.length, 2)
    assert.equal(list[0].ip, '10.0.0.1')
    assert.equal(list[0].timestamp, 30)

    list = upsertHistoryEntry(list, 'direct', { ip: '10.0.0.3', port: 8080 }, 2, 40)
    assert.equal(list.length, 2)
    assert.deepEqual(list.map((i) => i.ip), ['10.0.0.3', '10.0.0.1'])
  })
})
