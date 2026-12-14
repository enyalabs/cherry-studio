import { createRequire } from 'node:module'

import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const {
  assertCalendarEntitlementOnly,
  assertMcpContract,
  parseEntitlementKeys
} = require('../scripts/smoke-packaged.cjs')

const calendars = 'com.apple.security.personal-information.calendars'
const tools = ['calendars_list', 'events_create', 'events_delete', 'events_fetch', 'events_update']

function responses(call: { isError: boolean; text: string }, toolNames = tools) {
  return [
    { jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'cherry-apple-calendar', version: '0.1.0' } } },
    { jsonrpc: '2.0', id: 2, result: { tools: toolNames.map((name) => ({ name })) } },
    { jsonrpc: '2.0', id: 3, result: { isError: call.isError, content: [{ type: 'text', text: call.text }] } }
  ]
}

const guidance = 'Cherry Studio has not been granted calendar access yet. Do not make up events.'

describe('packaged Apple Calendar helper entitlements', () => {
  it('requires exactly the calendar entitlement', () => {
    expect(() => assertCalendarEntitlementOnly([calendars])).not.toThrow()
    // An empty set is what the system-speech helper uses; a forgotten mapping inherits Electron's.
    expect(() => assertCalendarEntitlementOnly(parseEntitlementKeys('<plist><dict/></plist>'))).toThrow(calendars)
    expect(() =>
      assertCalendarEntitlementOnly([calendars, 'com.apple.security.cs.disable-library-validation'])
    ).toThrow('disable-library-validation')
  })
})

describe('Apple Calendar helper MCP contract', () => {
  it('accepts the tool list and a tool result that matches the access status', () => {
    expect(assertMcpContract(responses({ isError: true, text: guidance }), 'not-determined')).toEqual(tools)
    expect(assertMcpContract(responses({ isError: false, text: '{"calendars":[]}' }), 'full-access')).toEqual(tools)
  })

  it('rejects a call that reads the calendar without access or fails with it', () => {
    expect(() => assertMcpContract(responses({ isError: false, text: '{}' }), 'denied')).toThrow('isError=false')
    expect(() => assertMcpContract(responses({ isError: true, text: guidance }), 'full-access')).toThrow('isError=true')
    expect(() => assertMcpContract(responses({ isError: true, text: 'Failed' }), 'denied')).toThrow('guidance')
  })

  it('rejects a missing tool', () => {
    expect(() => assertMcpContract(responses({ isError: true, text: guidance }, tools.slice(1)), 'denied')).toThrow(
      'Unexpected tools'
    )
  })
})
