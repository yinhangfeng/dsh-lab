import { describe, expect, it } from 'vitest'
import {
  GATEWAY_ACTION_MAX,
  GATEWAY_NAME_MAX,
  validGatewayActionName,
  validGatewayName,
} from '../../src/network/gateway-policy.js'
import { isNodeToolCallErrorCode } from '../../src/network/proxy-policy.js'

describe('gateway policy helpers', () => {
  it('accepts stable lowercase gateway family and action identifiers only', () => {
    expect(validGatewayName('desktop')).toBe(true)
    expect(validGatewayName('desktop.control')).toBe(true)
    expect(validGatewayName('desktop-v2')).toBe(true)
    expect(validGatewayName('a'.repeat(GATEWAY_NAME_MAX))).toBe(true)
    expect(validGatewayName('')).toBe(false)
    expect(validGatewayName('Desktop')).toBe(false)
    expect(validGatewayName('1desktop')).toBe(false)
    expect(validGatewayName('desktop space')).toBe(false)
    expect(validGatewayName('a'.repeat(GATEWAY_NAME_MAX + 1))).toBe(false)
    expect(validGatewayName(1)).toBe(false)

    expect(validGatewayActionName('screenshot')).toBe(true)
    expect(validGatewayActionName('click.left')).toBe(true)
    expect(validGatewayActionName('a'.repeat(GATEWAY_ACTION_MAX))).toBe(true)
    expect(validGatewayActionName('')).toBe(false)
    expect(validGatewayActionName('Screenshot')).toBe(false)
    expect(validGatewayActionName('a'.repeat(GATEWAY_ACTION_MAX + 1))).toBe(false)
    expect(validGatewayActionName(undefined)).toBe(false)
  })

  it('recognizes gateway error codes as stable node tool call codes', () => {
    expect(isNodeToolCallErrorCode('gateway-unknown')).toBe(true)
    expect(isNodeToolCallErrorCode('gateway-action-unknown')).toBe(true)
    expect(isNodeToolCallErrorCode('gateway-ambiguous')).toBe(true)
  })
})
