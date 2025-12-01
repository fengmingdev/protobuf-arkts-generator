/**
 * Public API surface of the ArkTS protobuf runtime:
 * - Writer/Reader primitives
 * - util helpers for base64, zigzag, WKT JSON conversion
 * - RpcTransport interface for service clients
 */
export { Writer } from './Writer'
export { Reader } from './Reader'
export * as util from './util'
export { RpcTransport } from './RpcTransport'
