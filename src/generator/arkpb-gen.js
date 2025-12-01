#!/usr/bin/env node
/**
 * ArkTS Protobuf Generator
 *
 * - Loads .proto files, resolves types/services and emits ArkTS (.ets) code
 * - Options control int64 mode, JSON API generation, doc comments, packing and runtime bundling
 * - Produces per-package directories with messages/enums/services and index exports
 */
import fs from 'fs'
import path from 'path'
import protobuf from 'protobufjs'

/**
 * Parse CLI args and normalize options with safe defaults
 */
function parseArgs() {
  const args = process.argv.slice(2)
  const opts = { in: './protos', out: './packages', int64: 'bigint', packed: 'on', delimited: 'off', docs: 'on', omitDefaults: 'off', json: 'off', jsonEnum: 'names', jsonStrict: 'off', concurrent: 'off', namespaceAsFile: 'off', bundleRuntime: 'on', runtimeDir: 'protobuf-core' }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--in') opts.in = args[++i]
    else if (a === '--out') opts.out = args[++i]
    else if (a === '--int64') opts.int64 = args[++i]
    else if (a === '--packed') opts.packed = args[++i]
    else if (a === '--delimited') opts.delimited = args[++i]
    else if (a === '--docs') opts.docs = args[++i]
    else if (a === '--omit-defaults') opts.omitDefaults = args[++i]
    else if (a === '--json') opts.json = args[++i]
    else if (a === '--json-strict') opts.jsonStrict = args[++i]
    else if (a === '--json-enum') opts.jsonEnum = args[++i]
    else if (a === '--concurrent') opts.concurrent = args[++i]
    else if (a === '--namespace-as-file') opts.namespaceAsFile = args[++i]
    else if (a === '--bundle-runtime') opts.bundleRuntime = args[++i]
    else if (a === '--runtime-dir') opts.runtimeDir = args[++i]
  }
  if (opts.int64 === 'long') opts.int64 = 'bigint'
  if (!['bigint','number'].includes(opts.int64)) opts.int64 = 'bigint'
  if (!['on','off'].includes(opts.packed)) opts.packed = 'on'
  if (!['on','off'].includes(opts.docs)) opts.docs = 'on'
  if (!['on','off'].includes(opts.omitDefaults)) opts.omitDefaults = 'off'
  if (!['on','off'].includes(opts.json)) opts.json = 'off'
  if (!['on','off'].includes(opts.jsonStrict)) opts.jsonStrict = 'off'
  if (!['names','numbers','accept-both'].includes(opts.jsonEnum)) opts.jsonEnum = 'names'
  if (!['off','sendable'].includes(opts.concurrent)) opts.concurrent = 'off'
  if (!['on','off'].includes(opts.namespaceAsFile)) opts.namespaceAsFile = 'off'
  if (!['on','off'].includes(opts.bundleRuntime)) opts.bundleRuntime = 'on'
  if (!opts.runtimeDir || typeof opts.runtimeDir !== 'string') opts.runtimeDir = 'protobuf-core'
  return opts
}

/**
 * Ensure directory exists (mkdir -p)
 */
function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true })
}
/**
 * Derive namespace segments from a fullName (without the trailing type name)
 */
function packageSegmentsFromObj(obj) {
  const fn = (obj.fullName || '').replace(/^\./, '')
  const parts = fn.split('.')
  return parts.length > 1 ? parts.slice(0, parts.length - 1) : ['default']
}
/**
 * Resolve output base directory for a namespace depending on layout mode
 */
function outBaseDirForSegments(opts, segs) {
  return opts.namespaceAsFile === 'on' ? path.join(opts.out, ...segs) : path.join(opts.out, segs[0] || 'default')
}
/**
 * Compute output file path (messages/enums/services) for a fully-qualified name
 */
function outPathForFull(opts, fullName, kind) {
  const parts = fullName.replace(/^\./,'').split('.')
  const segs = parts.length > 1 ? parts.slice(0, parts.length - 1) : ['default']
  const name = parts[parts.length - 1]
  const base = outBaseDirForSegments(opts, segs)
  return path.join(base, kind, name + '.ets')
}

/**
 * Convert raw comment text into ArkTS JSDoc block lines
 */
function formatDoc(comment) {
  if (!comment) return []
  const safe = String(comment).replace(/\*\//g, '*\\/')
  const lines = safe.split(/\r?\n/)
  const out = ['/**']
  for (const l of lines) out.push(` * ${l}`)
  out.push(' */')
  return out
}

/**
 * Map protobuf field type to ArkTS type name
 */
function typeFor(field, int64Mode) {
  switch (field.type) {
    case 'double':
    case 'float':
    case 'int32':
    case 'uint32':
    case 'sint32':
    case 'fixed32':
    case 'sfixed32':
      return 'number'
    case 'int64':
    case 'uint64':
    case 'sint64':
    case 'fixed64':
    case 'sfixed64':
      return int64Mode === 'number' ? 'number' : 'bigint'
    case 'bool':
      return 'boolean'
    case 'string':
      return 'string'
    case 'bytes':
      return 'Uint8Array'
    default:
      if (field.resolvedType) {
        return field.resolvedType.name
      }
      return 'number'
  }
}
/**
 * Sanitize identifier to avoid ArkTS reserved keywords
 */
function safeIdent(name) {
  const reserved = new Set(['export','default','class','enum','switch','case','function','let','const','var','implements','interface','package','private','protected','public','static','yield','await','delete','in','of','return'])
  return reserved.has(name) ? name + '_' : name
}
/**
 * Compute protobuf wire type for the given field
 */
function wireTypeFor(field) {
  if (field.resolvedType) {
    if (field.resolvedType instanceof protobuf.Enum) return 0
    return 2
  }
  switch (field.type) {
    case 'string':
    case 'bytes':
      return 2
    case 'float':
    case 'fixed32':
    case 'sfixed32':
      return 5
    case 'double':
    case 'fixed64':
    case 'sfixed64':
      return 1
    default:
      return 0
  }
}
/**
 * Whether a field is implicitly packable when repeated
 */
function isPackable(f) {
  if (f.resolvedType) return f.resolvedType instanceof protobuf.Enum
  switch (f.type) {
    case 'int32':
    case 'uint32':
    case 'sint32':
    case 'fixed32':
    case 'sfixed32':
    case 'int64':
    case 'uint64':
    case 'sint64':
    case 'fixed64':
    case 'sfixed64':
    case 'float':
    case 'double':
    case 'bool':
      return true
    default:
      return false
  }
}
/**
 * Select Reader method name for the field (honors int64 mode)
 */
function readerMethodName(f, int64Mode) {
  if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum)) return 'int32'
  switch (f.type) {
    case 'int32':
    case 'uint32': return 'int32'
    case 'sint32': return 'sint32'
    case 'fixed32': return 'fixed32'
    case 'sfixed32': return 'sfixed32'
    case 'int64':
      return int64Mode === 'number' ? 'int64Number' : 'int64'
    case 'uint64':
      return int64Mode === 'number' ? 'uint64Number' : 'uint64'
    case 'sint64': return 'sint64'
    case 'fixed64': return 'fixed64'
    case 'sfixed64': return 'sfixed64'
    case 'float': return 'float'
    case 'double': return 'double'
    case 'bool': return 'bool'
    default: return 'int32'
  }
}

/**
 * Emit ArkTS message class with encode/decode/verify and optional JSON methods
 */
function renderMessage(pkgDir, pkgName, msg, int64Mode, packedOn, docsOn, omitDefaultsOn, jsonOn, commentOf, jsonEnumMode, jsonStrict, opts) {
  const className = msg.name
  const fields = msg.fieldsArray
  const oneofs = msg.oneofs ? Object.entries(msg.oneofs).map(([name, oo]) => ({ name, names: oo.oneof })) : []
  const oneofsWithComments = (msg.oneofsArray || []).map(o => ({ name: o.name, comment: o.comment }))
  const currMsgDir = path.join(pkgDir, 'messages')
  const rtRelRaw = path.relative(currMsgDir, path.join(opts.out, opts.runtimeDir)).replace(/\\/g,'/')
  const rtRel = rtRelRaw.startsWith('.') ? rtRelRaw : './' + rtRelRaw
  const imports = ["import { Writer, Reader" + (jsonOn ? ", util" : "") + ` } from '${rtRel}'`]
  const aliasMap = new Map()
  const usedNames = new Map() // name -> fullName
  const depList = []
  for (const f of fields) {
    if (!f.resolvedType) continue
    const full = (f.resolvedType.fullName || '').replace(/^\./, '')
    // skip self-import when a field references the enclosing message type
    const selfFull = (msg.fullName || '').replace(/^\./, '')
    if (full === selfFull) continue
    if (aliasMap.has(full)) continue
    const isEnum = f.resolvedType instanceof protobuf.Enum
    const depPkg = full.split('.')[0] || 'default'
    const relRaw = path.relative(currMsgDir, outPathForFull(opts, full, isEnum ? 'enums' : 'messages')).replace(/\\/g,'/')
    const relNoExt = relRaw.replace(/\.ets$/,'')
    const rel = relNoExt.startsWith('.') ? relNoExt : './' + relNoExt
    let local = f.resolvedType.name
    if (usedNames.has(local) && usedNames.get(local) !== full) local = `${local}_${depPkg}`
    usedNames.set(local, full)
    aliasMap.set(full, { local, base: f.resolvedType.name, rel, isEnum })
    depList.push({ local, base: f.resolvedType.name, rel })
  }
  const lines = []
  lines.push(...imports)
  if (depList.length) {
    depList.sort((a,b)=> a.local.localeCompare(b.local) || a.rel.localeCompare(b.rel))
    for (const d of depList) {
      if (d.local === d.base) lines.push(`import { ${d.base} } from '${d.rel}'`)
      else lines.push(`import { ${d.base} as ${d.local} } from '${d.rel}'`)
    }
  }
  if (jsonOn && jsonEnumMode === 'names') {
    const emitted = new Set()
    for (const f of fields) {
      if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum)) {
        const full = (f.resolvedType.fullName || '').replace(/^\./,'')
        const alias = (aliasMap.get(full) && aliasMap.get(full).local) || f.resolvedType.name
        if (emitted.has(alias)) continue
        emitted.add(alias)
        const values = Object.entries(f.resolvedType.values)
        const n2sPairs = values.map(([k,v])=> `  [${v}, ${JSON.stringify(k)}]`).join(',\n')
        const s2nPairs = values.map(([k,v])=> `  [${JSON.stringify(k)}, ${v}]`).join(',\n')
        lines.push(`const ${alias}_JSON_N2S = new Map<number, string>([\n${n2sPairs}\n])`)
        lines.push(`const ${alias}_JSON_S2N = new Map<string, number>([\n${s2nPairs}\n])`)
      }
    }
  }
  const fullName = (msg.fullName || '').replace(/^\./,'')
  if (docsOn) {
    const mc = commentOf ? commentOf(fullName) : (msg.comment || (msg.commentRange ? msg.commentRange.leadingComments : ''))
    if (mc) lines.push(...formatDoc(mc))
  }
  if (opts.concurrent === 'sendable') lines.push('@Sendable')
  // init interface to avoid inline object literal types in signatures
  const initFields = fields.map(f => `${safeIdent(f.name)}${f.optional ? '?' : ''}: ${f.map ? `Map<${mapKeyType(f, int64Mode)}, ${f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : typeFor(f, int64Mode)}>` : (f.repeated ? `Array<${f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : typeFor(f, int64Mode)}>` : (f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : typeFor(f, int64Mode)))}`).join('; ')
  const oneofInit = oneofs.length ? ('; ' + oneofs.map(g => `${g.name}?: object`).join('; ')) : ''
  lines.push(`export interface ${className}Init { ${initFields}${oneofInit} }`)
  lines.push(`export class ${className} {`)
  const localType = (ff) => ff.resolvedType ? (aliasMap.get((ff.resolvedType.fullName||'').replace(/^\./,''))?.local || ff.resolvedType.name) : typeFor(ff, int64Mode)
  for (const f of fields) {
    const t = localType(f)
    const opt = f.optional ? ' | undefined' : ''
    const base = f.map ? `Map<${mapKeyType(f, int64Mode)}, ${localType(f)}>` : (f.repeated ? `Array<${t}>` : t)
    const fnameSafe = safeIdent(f.name)
    if (docsOn) {
      const fc = commentOf ? commentOf(`${fullName}#${f.name}`) : (f.comment || (msg.comments && msg.comments[f.name]))
      if (fc) lines.push(...formatDoc(fc).map(s => '  ' + s))
    }
    lines.push(`  ${fnameSafe}: ${base}${opt}`)
  }
  for (const g of oneofs) {
    const union = g.names.map(n => { const f = msg.fields[n]; return `{ kind: '${n}', ${n}: ${localType(f)} }` }).join(' | ')
    if (docsOn) {
      const oc = commentOf ? commentOf(`${fullName}#oneof:${g.name}`) : (oneofsWithComments.find(x => x.name === g.name)?.comment)
      if (oc) lines.push(...formatDoc(oc).map(s => '  ' + s))
    }
    lines.push(`  ${g.name}: (${union}) | undefined`)
  }
  const oneofCtor = oneofs.map(g => {
    const union = g.names.map(n => { const f = msg.fields[n]; return `{ kind: '${n}', ${n}: ${localType(f)} }` }).join(' | ')
    return `${g.name}?: (${union})`
  }).join('; ')
  lines.push(`  constructor(init: ${className}Init) {`)
  for (const f of fields) {
    const fnameSafe = safeIdent(f.name)
    lines.push(`    this.${fnameSafe} = init.${fnameSafe}`)
  }
  for (const g of oneofs) { lines.push(`    this.${g.name} = init.${g.name}`) }
  lines.push('  }')
  lines.push(`  static create(p: ${className}Init): ${className} { return new ${className}(p) }`)
  lines.push('  static encode(m: ' + className + ', w: Writer): Writer {')
  for (const f of fields) {
    const no = f.id
    const fnameSafe = safeIdent(f.name)
    if (f.map) {
      lines.push(`    if (m.${fnameSafe}) {`)
      lines.push(`      for (const [k,v] of m.${fnameSafe}.entries()) {`)
      lines.push(`      w.uint32(${(no << 3) | 2})`)
      lines.push('      const cw = w.fork()')
      lines.push(...renderWriteMapKey(f, int64Mode, 'k').map(s => '      ' + s))
      if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
        const alias = aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name
        lines.push('      cw.uint32((2 << 3) | 2)')
        lines.push(`      { const iw = cw.fork(); ${alias}.encode(v, iw); cw.ldelim(iw) }`)
      } else {
        lines.push(...renderWriteMapValue(f, int64Mode, 'v').map(s => '      ' + s))
      }
      lines.push('      w.ldelim(cw)')
      lines.push('      }')
      lines.push('    }')
    } else {
      const tag = (no << 3) | wireTypeFor(f)
      if (f.repeated) {
        if (packedOn && isPackable(f)) {
          lines.push(`    if (m.${fnameSafe} && m.${fnameSafe}.length > 0) {`)
          lines.push(`      w.uint32(${(no << 3) | 2})`)
          lines.push('      const cw = w.fork()')
          lines.push(`      for (const v of m.${fnameSafe}) {`)
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            const alias = aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name
            lines.push(`        { const iw = cw.fork(); ${alias}.encode(v, iw); cw.ldelim(iw) }`)
          } else {
            lines.push(renderWriteField(f, int64Mode, 'v', 'cw').map(s => '        ' + s).join('\n'))
          }
          lines.push('      }')
          lines.push('      w.ldelim(cw)')
          lines.push('    }')
        } else {
          lines.push(`    if (m.${fnameSafe}) {`)
          lines.push(`      for (const v of m.${fnameSafe}) {`)
          lines.push(`        w.uint32(${tag})`)
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            const alias = aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name
            lines.push(`        { const iw = w.fork(); ${alias}.encode(v, iw); w.ldelim(iw) }`)
          } else {
            lines.push(renderWriteField(f, int64Mode, 'v', 'w').map(s => '        ' + s).join('\n'))
          }
          lines.push('      }')
          lines.push('    }')
        }
      } else {
        if (f.optional) {
          lines.push(`    if (m.${fnameSafe} !== undefined) {`)
          lines.push(`      w.uint32(${tag})`)
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            const alias = aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name
            lines.push(`      { const iw = w.fork(); ${alias}.encode(m.${fnameSafe}, iw); w.ldelim(iw) }`)
          } else {
            lines.push(...renderWriteField(f, int64Mode, `m.${fnameSafe}`, 'w').map(s => '      ' + s))
          }
          lines.push('    }')
        } else {
          const defChk = defaultCheckExpr(f, int64Mode, `m.${fnameSafe}`)
          if (omitDefaultsOn && defChk) {
            lines.push(`    if (m.${fnameSafe} !== undefined && !(${defChk})) {`)
            lines.push(`      w.uint32(${tag})`)
            if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
              const alias = aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name
              lines.push(`      { const iw = w.fork(); ${alias}.encode(m.${fnameSafe}, iw); w.ldelim(iw) }`)
            } else {
              lines.push(...renderWriteField(f, int64Mode, `m.${fnameSafe}`, 'w').map(s => '      ' + s))
            }
            lines.push('    }')
          } else {
            lines.push(`    w.uint32(${tag})`)
            if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
              const alias = aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name
              lines.push(`    { const iw = w.fork(); ${alias}.encode(m.${fnameSafe}, iw); w.ldelim(iw) }`)
            } else {
              lines.push(...renderWriteField(f, int64Mode, `m.${fnameSafe}`, 'w').map(s => '    ' + s))
            }
          }
        }
      }
    }
  }
  for (const g of oneofs) {
    lines.push(`    if (m.${g.name}) {`)
    lines.push(`      switch (m.${g.name}.kind) {`)
    for (const n of g.names) {
      const f = msg.fields[n]
      const no = f.id
      const tag = (no << 3) | wireTypeFor(f)
      lines.push(`        case '${n}': {`)
      lines.push(`          w.uint32(${tag})`)
      if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
        const alias = aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name
        lines.push(`          { const iw = w.fork(); ${alias}.encode(m.${g.name}.${n}, iw); w.ldelim(iw) }`)
      } else {
        lines.push(...renderWriteField(f, int64Mode, `m.${g.name}.${n}`, 'w').map(s => '          ' + s))
      }
      lines.push('          break')
      lines.push('        }')
    }
    lines.push('      }')
    lines.push('    }')
  }
  lines.push('    return w')
  lines.push('  }')
  lines.push('  static decode(r: Reader, len?: number): ' + className + ' {')
  lines.push('    const endPos = len === undefined ? r.len : r.pos + len')
  for (const f of fields) {
    const t = localType(f)
    const base = f.map ? `new Map<${mapKeyType(f, int64Mode)}, ${localType(f)}>()` : (f.repeated ? `new Array<${t}>()` : (f.optional ? 'undefined' : (t === 'string' ? `''` : t === 'boolean' ? 'false' : t === 'number' ? '0' : t === 'Uint8Array' ? 'new Uint8Array(0)' : t === 'bigint' ? '0n' : 'undefined')))
    const fnameSafe = safeIdent(f.name)
    lines.push(`    let ${fnameSafe}: ${f.map ? `Map<${mapKeyType(f, int64Mode)}, ${localType(f)}>` : (f.repeated ? `Array<${t}>` : t + (f.optional ? ' | undefined' : ''))} = ${base}`)
  }
  for (const g of oneofs) {
    const union = g.names.map(n => { const f = msg.fields[n]; return `{ kind: '${n}', ${n}: ${typeFor(f, int64Mode)} }` }).join(' | ')
    lines.push(`    let ${g.name}: (${union}) | undefined = undefined`)
  }
  lines.push('    while (r.pos < endPos) {')
  lines.push('      const fieldTag = r.uint32()')
  lines.push('      switch (fieldTag >>> 3) {')
  for (const f of fields) {
    const no = f.id
    const fnameSafe = safeIdent(f.name)
    lines.push('        case ' + no + ': {')
    if (f.map) {
      const alias = f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : undefined
      lines.push(...renderReadMapField(f, int64Mode, fnameSafe, alias).map(s => '          ' + s))
    } else if (f.repeated && isPackable(f)) {
      lines.push('          if ((fieldTag & 7) === 2) {')
      lines.push('            const l = r.uint32()')
      lines.push('            const end2 = r.pos + l')
      lines.push('            ' + `${fnameSafe} = ${fnameSafe} ?? []`)
      const rm = readerMethodName(f, int64Mode)
      lines.push('            while (r.pos < end2) {')
      if (['sint64','fixed64','sfixed64'].includes(f.type)) {
        lines.push(int64Mode === 'number'
          ? `              ${fnameSafe}.push(Number(r.${f.type}()))`
          : `              ${fnameSafe}.push(r.${f.type}())`)
      } else {
        lines.push(`              ${fnameSafe}.push(r.${rm}())`)
      }
      lines.push('            }')
      lines.push('          } else {')
      {
        const alias = f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : undefined
        lines.push(...renderReadField(f, int64Mode, fnameSafe, alias).map(s => '            ' + s))
      }
      lines.push('          }')
    } else {
      {
        const alias = f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : undefined
        lines.push(...renderReadField(f, int64Mode, fnameSafe, alias).map(s => '          ' + s))
      }
    }
    if (f.partOf) lines.push(`          ${f.partOf.name} = { kind: '${f.name}', ${f.name}: ${fnameSafe} }`)
    lines.push('          break')
    lines.push('        }')
  }
  lines.push('        default: r.skipType(fieldTag & 7)')
  lines.push('      }')
  lines.push('    }')
  lines.push('    return new ' + className + '(' + '{ ' + fields.map(f => `${safeIdent(f.name)}: ${safeIdent(f.name)}`).concat(oneofs.map(g => `${g.name}: ${g.name}`)).join(', ') + ' }' + ')')
  lines.push('  }')
  lines.push('  static toBinary(m: ' + className + '): Uint8Array { const w = new Writer(); ' + className + '.encode(m, w); return w.finish() }')
  lines.push('  static fromBinary(b: Uint8Array): ' + className + ' { return ' + className + '.decode(new Reader(b)) }')
  lines.push('  static verify(o: object): string | null {')
  lines.push('    const v: Record<string, string | number | boolean | bigint | Uint8Array | object | Array<string | number | boolean | bigint | Uint8Array | object>> = o as Record<string, string | number | boolean | bigint | Uint8Array | object | Array<string | number | boolean | bigint | Uint8Array | object>>')
  for (const f of fields) {
    const t = f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : typeFor(f, int64Mode)
    if (f.required) {
      lines.push(`    if (v[${JSON.stringify(f.name)}] === undefined) return 'required ${f.name} missing'`)
    }
    if (f.repeated) {
      lines.push(`    if (v[${JSON.stringify(f.name)}] !== undefined && !Array.isArray(v[${JSON.stringify(f.name)}])) return '${f.name}: array expected'`)
    } else if (f.map) {
      lines.push(`    if (v[${JSON.stringify(f.name)}] !== undefined && !(v[${JSON.stringify(f.name)}] instanceof Map)) return '${f.name}: Map expected'`)
    } else {
      switch (t) {
        case 'string':
          lines.push(`    if (v[${JSON.stringify(f.name)}] !== undefined && typeof v[${JSON.stringify(f.name)}] !== 'string') return '${f.name}: string expected'`)
          break
        case 'boolean':
          lines.push(`    if (v[${JSON.stringify(f.name)}] !== undefined && typeof v[${JSON.stringify(f.name)}] !== 'boolean') return '${f.name}: boolean expected'`)
          break
        case 'number':
          lines.push(`    if (v[${JSON.stringify(f.name)}] !== undefined && typeof v[${JSON.stringify(f.name)}] !== 'number') return '${f.name}: number expected'`)
          break
        case 'bigint':
          lines.push(`    if (v[${JSON.stringify(f.name)}] !== undefined && typeof v[${JSON.stringify(f.name)}] !== 'bigint') return '${f.name}: bigint expected'`)
          break
        case 'Uint8Array':
          lines.push(`    if (v[${JSON.stringify(f.name)}] !== undefined && !(v[${JSON.stringify(f.name)}] instanceof Uint8Array)) return '${f.name}: bytes expected'`)
          break
        default:
          if (f.resolvedType) {
            if (f.resolvedType instanceof protobuf.Enum) {
              const allowed = Object.values(f.resolvedType.values)
              lines.push(`    if (v[${JSON.stringify(f.name)}] !== undefined && ![${allowed.join(',')}].includes(Number(v[${JSON.stringify(f.name)}]))) return '${f.name}: enum value out of range'`)
            } else {
              const alias = aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name
              lines.push(`    { const e = ${alias}.verify(v[${JSON.stringify(f.name)}] as object); if (e) return '${f.name}: ' + e }`)
            }
          }
      }
    }
  }
  lines.push('    return null')
  lines.push('  }')
  if (jsonOn) {
    const fullNoDot = (msg.fullName||'').replace(/^\./,'')
    const isTimestamp = (fullNoDot === 'google.protobuf.Timestamp')
    const isDuration = (fullNoDot === 'google.protobuf.Duration')
    const isAny = (fullNoDot === 'google.protobuf.Any')
    const isStruct = (fullNoDot === 'google.protobuf.Struct')
    const isValue = (fullNoDot === 'google.protobuf.Value')
    const isListValue = (fullNoDot === 'google.protobuf.ListValue')
    const isFieldMask = (fullNoDot === 'google.protobuf.FieldMask')
    const isStringValue = (fullNoDot === 'google.protobuf.StringValue')
    const isBoolValue = (fullNoDot === 'google.protobuf.BoolValue')
    const isBytesValue = (fullNoDot === 'google.protobuf.BytesValue')
    const isDoubleValue = (fullNoDot === 'google.protobuf.DoubleValue')
    const isFloatValue = (fullNoDot === 'google.protobuf.FloatValue')
    const isInt32Value = (fullNoDot === 'google.protobuf.Int32Value')
    const isUInt32Value = (fullNoDot === 'google.protobuf.UInt32Value')
    const isInt64Value = (fullNoDot === 'google.protobuf.Int64Value')
    const isUInt64Value = (fullNoDot === 'google.protobuf.UInt64Value')
    const structAlias = (aliasMap.get('google.protobuf.Struct') && aliasMap.get('google.protobuf.Struct').local) || 'Struct'
    const listAlias = (aliasMap.get('google.protobuf.ListValue') && aliasMap.get('google.protobuf.ListValue').local) || 'ListValue'
    const valueAlias = (aliasMap.get('google.protobuf.Value') && aliasMap.get('google.protobuf.Value').local) || 'Value'
    lines.push('  static toJson(m: ' + className + '): object {')
    if (isTimestamp) {
      lines.push('    return util.timestampToJson(m.seconds as bigint, (m.nanos as number) ?? 0)')
      lines.push('  }')
      lines.push('  static fromJson(j: any): ' + className + ' {')
      lines.push('    const t = util.timestampFromJson(String(j))')
      lines.push('    return new ' + className + '({ seconds: t.seconds, nanos: t.nanos })')
      lines.push('  }')
    } else if (isDuration) {
      lines.push('    return util.durationToJson(m.seconds as bigint, (m.nanos as number) ?? 0)')
      lines.push('  }')
      lines.push('  static fromJson(j: any): ' + className + ' {')
      lines.push('    const t = util.durationFromJson(String(j))')
      lines.push('    return new ' + className + '({ seconds: t.seconds, nanos: t.nanos })')
      lines.push('  }')
    } else if (isAny) {
      lines.push('    const av = m as { [key: string]: string | number | boolean | null | object | Uint8Array }')
      lines.push('    return { typeUrl: String(av["type_url"]), value: util.encodeBase64(av["value"] as Uint8Array) }')
      lines.push('  }')
      lines.push('  static fromJson(j: object): ' + className + ' {')
      lines.push('    return new ' + className + '({ [' + JSON.stringify('type_url') + ']: String((j as { typeUrl: string }).typeUrl), [' + JSON.stringify('value') + ']: util.decodeBase64(String((j as { value: string }).value)) })')
      lines.push('  }')
    } else if (isStruct) {
      lines.push('    const o: Record<string, string | number | boolean | null | object | Array<string | number | boolean | null | object>> = {}')
      lines.push('    const mp = (m as { [key: string]: Map<string, ' + valueAlias + '> | undefined })["fields"] as Map<string, ' + valueAlias + '>')
      lines.push('    if (mp) { for (const [k,v] of mp.entries()) { o[String(k)] = ' + valueAlias + '.toJson(v) as object } }')
      lines.push('    return o')
      lines.push('  }')
      lines.push('  static fromJson(j: object): ' + className + ' {')
      lines.push('    const fields: Map<string, ' + valueAlias + '> = new Map()')
      lines.push('    if (j) for (const k of Object.keys(j)) fields.set(k, ' + valueAlias + '.fromJson((j as Record<string, object>)[k]))')
      lines.push('    return new ' + className + '({ [' + JSON.stringify('fields') + ']: fields })')
      lines.push('  }')
    } else if (isValue) {
      lines.push('    const vv = m as { [key: string]: string | number | boolean | null | object }')
      lines.push('    if (vv["null_value"] !== undefined) return null')
      lines.push('    if (vv["number_value"] !== undefined) return vv["number_value"] as number')
      lines.push('    if (vv["string_value"] !== undefined) return vv["string_value"] as string')
      lines.push('    if (vv["bool_value"] !== undefined) return vv["bool_value"] as boolean')
      lines.push('    if (vv["struct_value"] !== undefined) return ' + structAlias + '.toJson(vv["struct_value"] as object)')
      lines.push('    if (vv["list_value"] !== undefined) return ' + listAlias + '.toJson(vv["list_value"] as Array<string | number | boolean | null | object>)')
      lines.push('    return null')
      lines.push('  }')
      lines.push('  static fromJson(j: string | number | boolean | null | object | Array<string | number | boolean | null | object>): ' + className + ' {')
      lines.push('    if (j === null) return new ' + className + '({ [' + JSON.stringify('null_value') + ']: 0 })')
      lines.push('    if (typeof j === "number") return new ' + className + '({ [' + JSON.stringify('number_value') + ']: j })')
      lines.push('    if (typeof j === "string") return new ' + className + '({ [' + JSON.stringify('string_value') + ']: j })')
      lines.push('    if (typeof j === "boolean") return new ' + className + '({ [' + JSON.stringify('bool_value') + ']: j })')
      lines.push('    if (Array.isArray(j)) return new ' + className + '({ [' + JSON.stringify('list_value') + ']: ' + listAlias + '.fromJson(j as Array<string | number | boolean | null | object>) })')
      lines.push('    return new ' + className + '({ [' + JSON.stringify('struct_value') + ']: ' + structAlias + '.fromJson(j as { [key: string]: string | number | boolean | null | object | Array<string | number | boolean | null | object> }) })')
      lines.push('  }')
    } else if (isListValue) {
      lines.push('    const arr: Array<string | number | boolean | null | object> = []')
      lines.push('    const lv = m as { [key: string]: Array<' + valueAlias + '> | undefined }')
      lines.push('    for (const v of (lv["values"] ?? []) as Array<' + valueAlias + '>) arr.push(' + valueAlias + '.toJson(v))')
      lines.push('    return arr')
      lines.push('  }')
      lines.push('  static fromJson(j: Array<string | number | boolean | null | object>): ' + className + ' {')
      lines.push('    const values: Array<' + valueAlias + '> = []')
      lines.push('    if (Array.isArray(j)) for (const v of j as Array<string | number | boolean | null | object>) values.push(' + valueAlias + '.fromJson(v))')
      lines.push('    return new ' + className + '({ [' + JSON.stringify('values') + ']: values })')
      lines.push('  }')
    } else if (isFieldMask) {
      lines.push('    const fm = m as { [key: string]: Array<string> | undefined }')
      lines.push('    const paths = (fm["paths"] ?? []) as Array<string>')
      lines.push('    return paths.join(",")')
      lines.push('  }')
      lines.push('  static fromJson(j: string): ' + className + ' {')
      lines.push('    const s = String(j)')
      lines.push('    const arr = s.length ? s.split(',').map(x=> x.trim()).filter(x=> x.length>0) : []')
      lines.push('    return new ' + className + '({ [' + JSON.stringify('paths') + ']: arr })')
      lines.push('  }')
    } else if (isStringValue) {
      lines.push('    return (m as { value?: string }).value as string')
      lines.push('  }')
      lines.push('  static fromJson(j: string): ' + className + ' {')
      lines.push('    return new ' + className + '({ value: String(j) })')
      lines.push('  }')
    } else if (isBoolValue) {
      lines.push('    return (m as { value?: boolean }).value as boolean')
      lines.push('  }')
      lines.push('  static fromJson(j: boolean): ' + className + ' {')
      lines.push('    return new ' + className + '({ value: Boolean(j) })')
      lines.push('  }')
    } else if (isBytesValue) {
      lines.push('    return util.encodeBase64((m as { value?: Uint8Array }).value as Uint8Array)')
      lines.push('  }')
      lines.push('  static fromJson(j: string): ' + className + ' {')
      lines.push('    return new ' + className + '({ value: util.decodeBase64(String(j)) })')
      lines.push('  }')
    } else if (isDoubleValue || isFloatValue) {
      lines.push('    return Number((m as { value?: number }).value)')
      lines.push('  }')
      lines.push('  static fromJson(j: number): ' + className + ' {')
      lines.push('    return new ' + className + '({ value: Number(j) })')
      lines.push('  }')
    } else if (isInt32Value || isUInt32Value) {
      lines.push('    return Number((m as { value?: number }).value)')
      lines.push('  }')
      lines.push('  static fromJson(j: number): ' + className + ' {')
      lines.push('    return new ' + className + '({ value: Number(j) })')
      lines.push('  }')
    } else if (isInt64Value || isUInt64Value) {
      lines.push('    return ' + (int64Mode === 'number' ? 'Number((m as { value?: number }).value)' : '(m as { value?: bigint }).value!.toString()') )
      lines.push('  }')
      lines.push('  static fromJson(j: ' + (int64Mode === 'number' ? 'number' : 'string') + '): ' + className + ' {')
      lines.push('    return new ' + className + '({ value: ' + (int64Mode === 'number' ? 'Number(j)' : 'BigInt(String(j))') + ' })')
      lines.push('  }')
    } else {
      lines.push('    const o: Record<string, string | number | boolean | null | object | Array<string | number | boolean | null | object>> = {}')
      for (const f of fields) {
        const fname = f.name
        const fnameSafe = safeIdent(fname)
        const alias = f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : undefined
        if (f.map) {
          lines.push(`    if (m.${fnameSafe}) { const mo: Record<string, string | number | boolean | null | object | Array<string | number | boolean | null | object>> = {}; for (const [k,v] of m.${fnameSafe}.entries()) {`)
          lines.push('      const ks = String(k)')
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            lines.push(`      mo[ks] = ${alias}.toJson(v) as object`)
          } else {
            switch (f.type) {
              case 'bytes':
                lines.push(`      mo[ks] = util.encodeBase64(v as Uint8Array)`)
                break
              case 'int64':
              case 'sint64':
              case 'fixed64':
              case 'sfixed64':
              case 'uint64':
                lines.push(int64Mode === 'number' ? `      mo[ks] = v as number` : `      mo[ks] = (v as bigint).toString()`)
                break
              default:
                if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum) && jsonEnumMode === 'names') {
                  lines.push(`      mo[ks] = ${alias}_JSON_N2S.get(v as number) ?? String(v as number)`)
                } else {
                  lines.push('      mo[ks] = v')
                }
            }
          }
          lines.push('    } o[' + JSON.stringify(fname) + '] = mo }')
        } else if (f.repeated) {
          lines.push(`    if (m.${fnameSafe} && m.${fnameSafe}.length > 0) { o[${JSON.stringify(fname)}] = m.${fnameSafe}.map((v)=>{`)
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            lines.push(`      return ${alias}.toJson(v)`)
          } else {
            switch (f.type) {
              case 'bytes':
                lines.push('      return util.encodeBase64(v as Uint8Array)')
                break
              case 'int64':
              case 'sint64':
              case 'fixed64':
              case 'sfixed64':
              case 'uint64':
                lines.push(int64Mode === 'number' ? '      return v as number' : '      return (v as bigint).toString()')
                break
              default:
                if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum) && jsonEnumMode === 'names') {
                  lines.push(`      return ${alias}_JSON_N2S.get(v as number) ?? String(v as number)`)
                } else {
                  lines.push('      return v')
                }
            }
          }
          lines.push('    }) }')
        } else {
          lines.push(`    if (m.${fnameSafe} !== undefined) {`)
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            lines.push(`      o[${JSON.stringify(fname)}] = ${alias}.toJson(m.${fnameSafe}) as object`)
          } else {
            switch (f.type) {
              case 'bytes':
                lines.push(`      o[${JSON.stringify(fname)}] = util.encodeBase64(m.${fnameSafe} as Uint8Array)`)
                break
              default:
                if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum) && jsonEnumMode === 'names') {
                  lines.push(`      o[${JSON.stringify(fname)}] = ${alias}_JSON_N2S.get(m.${fnameSafe} as number) ?? String(m.${fnameSafe} as number)`)
                } else if (['int64','sint64','fixed64','sfixed64','uint64'].includes(f.type)) {
                  lines.push(int64Mode === 'number' ? `      o[${JSON.stringify(fname)}] = m.${fnameSafe} as number` : `      o[${JSON.stringify(fname)}] = (m.${fnameSafe} as bigint).toString()`)
                } else {
                  lines.push(`      o[${JSON.stringify(fname)}] = m.${fnameSafe}`)
                }
            }
          }
          lines.push('    }')
        }
      }
      for (const g of oneofs) {
        lines.push(`    if (m.${g.name}) {`)
        lines.push(`      switch (m.${g.name}.kind) {`)
        for (const n of g.names) {
          const f = msg.fields[n]
          lines.push(`        case '${n}': { o[${JSON.stringify(n)}] = m.${g.name}.${n} as ${typeFor(f, int64Mode)}; break }`)
        }
        lines.push('      }')
        lines.push('    }')
      }
      lines.push('    return o')
      lines.push('  }')
      lines.push('  static fromJson(j: object): ' + className + ' {')
      const initParts = []
      for (const f of fields) {
        const fname = f.name
        const fnameSafe = safeIdent(fname)
        const alias = f.resolvedType ? (aliasMap.get((f.resolvedType.fullName||'').replace(/^\./,''))?.local || f.resolvedType.name) : undefined
        if (f.map) {
          lines.push(`    const ${fnameSafe}: ${f.map ? `Map<${mapKeyType(f, int64Mode)}, ${localType(f)}>` : ''} = new Map()`) 
          lines.push(`    if (j && (j[${JSON.stringify(fname)}] as object)) { for (const k of Object.keys(j[${JSON.stringify(fname)}] as object)) {`)
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            lines.push(`      ${fnameSafe}.set(k as ${mapKeyType(f, int64Mode)}, ${alias}.fromJson((j[${JSON.stringify(fname)}] as Record<string, object>)[k]))`)
          } else {
            switch (f.type) {
              case 'bytes':
                lines.push(`      ${fnameSafe}.set(k as ${mapKeyType(f, int64Mode)}, util.decodeBase64(String((j[${JSON.stringify(fname)}] as Record<string, string>)[k])))`)
                break
              default:
                if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum)) {
                  lines.push(`      { const vv: string | number = (j[${JSON.stringify(fname)}] as Record<string, string | number>)[k]; ${fnameSafe}.set(k as ${mapKeyType(f, int64Mode)}, ${jsonEnumMode === 'accept-both' ? `typeof vv === 'number' ? vv as ${alias} : ${alias}_JSON_S2N.get(String(vv)) as ${alias}` : (jsonEnumMode === 'names' ? `${alias}_JSON_S2N.get(String(vv)) as ${alias}` : `Number(vv) as ${alias}`)} ) }`)
                } else if (['int64','sint64','fixed64','sfixed64','uint64'].includes(f.type)) {
                  lines.push(int64Mode === 'number' ? `      ${fnameSafe}.set(k as ${mapKeyType(f, int64Mode)}, Number((j[${JSON.stringify(fname)}] as Record<string, number>)[k]))` : `      ${fnameSafe}.set(k as ${mapKeyType(f, int64Mode)}, BigInt(String((j[${JSON.stringify(fname)}] as Record<string, string>)[k])))`)
                } else {
                  lines.push(`      ${fnameSafe}.set(k as ${mapKeyType(f, int64Mode)}, (j[${JSON.stringify(fname)}] as Record<string, ${localType(f)} >)[k] as ${localType(f)})`)
                }
                break
            }
          }
          lines.push('    } }')
          initParts.push(`${fnameSafe}: ${fnameSafe}`)
        } else if (f.repeated) {
          lines.push(`    const ${fnameSafe}: Array<${localType(f)}> = []`)
          lines.push(`    if (j && Array.isArray(j[${JSON.stringify(fname)}])) {`)
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            lines.push(`      for (const v of (j[${JSON.stringify(fname)}] as Array<object>)) ${fnameSafe}.push(${alias}.fromJson(v))`)
          } else {
            switch (f.type) {
              case 'bytes':
                lines.push(`      for (const v of (j[${JSON.stringify(fname)}] as Array<string>)) ${fnameSafe}.push(util.decodeBase64(String(v)))`)
                break
              default:
                if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum)) {
                  if (jsonEnumMode === 'accept-both') lines.push(`      for (const v of (j[${JSON.stringify(fname)}] as Array<string | number>)) ${fnameSafe}.push((typeof v === 'number' ? v as ${alias} : ${alias}_JSON_S2N.get(String(v)) as ${alias}))`)
                  else if (jsonEnumMode === 'names') lines.push(`      for (const v of (j[${JSON.stringify(fname)}] as Array<string>)) ${fnameSafe}.push(${alias}_JSON_S2N.get(String(v)) as ${alias})`)
                  else lines.push(`      for (const v of (j[${JSON.stringify(fname)}] as Array<number>)) ${fnameSafe}.push(Number(v) as ${alias})`)
                } else if (['int64','sint64','fixed64','sfixed64','uint64'].includes(f.type)) {
                  lines.push(int64Mode === 'number' ? `      for (const v of (j[${JSON.stringify(fname)}] as Array<number>)) ${fnameSafe}.push(Number(v))` : `      for (const v of (j[${JSON.stringify(fname)}] as Array<string>)) ${fnameSafe}.push(BigInt(String(v)))`)
                } else {
                  lines.push(`      for (const v of (j[${JSON.stringify(fname)}] as Array<${typeFor(f, int64Mode)}>)) ${fnameSafe}.push(v as ${typeFor(f, int64Mode)})`)
                }
                break
            }
          }
          lines.push('    }')
          initParts.push(`${fnameSafe}: ${fnameSafe}`)
        } else {
          if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) {
            lines.push(`    const ${fnameSafe} = j && (j[${JSON.stringify(fname)}] as object) !== undefined ? ${alias}.fromJson(j[${JSON.stringify(fname)}] as object) : undefined`)
          } else {
            switch (f.type) {
              case 'bytes':
                lines.push(`    const ${fnameSafe} = j && (j[${JSON.stringify(fname)}] as string) !== undefined ? util.decodeBase64(String(j[${JSON.stringify(fname)}] as string)) : undefined`)
                break
              default:
                if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum)) {
                  if (jsonEnumMode === 'accept-both') lines.push(`    const ${fnameSafe} = j && (j[${JSON.stringify(fname)}] as (string | number)) !== undefined ? ((typeof (j[${JSON.stringify(fname)}] as (string | number)) === 'number' ? j[${JSON.stringify(fname)}] as ${alias} : ${alias}_JSON_S2N.get(String(j[${JSON.stringify(fname)}] as string)) as ${alias})) : undefined`)
                  else if (jsonEnumMode === 'names') lines.push(`    const ${fnameSafe} = j && (j[${JSON.stringify(fname)}] as string) !== undefined ? (${alias}_JSON_S2N.get(String(j[${JSON.stringify(fname)}] as string))) as ${alias} : undefined`)
                  else lines.push(`    const ${fnameSafe} = j && (j[${JSON.stringify(fname)}] as number) !== undefined ? Number(j[${JSON.stringify(fname)}] as number) as ${alias} : undefined`)
                } else if (['int64','sint64','fixed64','sfixed64','uint64'].includes(f.type)) {
                  lines.push(int64Mode === 'number' ? `    const ${fnameSafe} = j && (j[${JSON.stringify(fname)}] as number) !== undefined ? Number(j[${JSON.stringify(fname)}] as number) : undefined` : `    const ${fnameSafe} = j && (j[${JSON.stringify(fname)}] as string) !== undefined ? BigInt(String(j[${JSON.stringify(fname)}] as string)) : undefined`)
                } else {
                  lines.push(`    const ${fnameSafe} = j && j[${JSON.stringify(fname)}] !== undefined ? (j[${JSON.stringify(fname)}] as ${typeFor(f, int64Mode)}) : undefined`)
                }
                break
            }
          }
          initParts.push(`${fnameSafe}: ${fnameSafe}`)
        }
      }
      for (const g of oneofs) {
        lines.push(`    let ${g.name}: any = undefined`)
        lines.push(`    if (j) {`)
        for (const n of g.names) {
          lines.push(`      if (j[${JSON.stringify(n)}] !== undefined) ${g.name} = { kind: ${JSON.stringify(n)}, ${n}: j[${JSON.stringify(n)}] }`)
        }
        lines.push('    }')
        initParts.push(`${g.name}: ${g.name}`)
      }
      lines.push('    return new ' + className + '({ ' + initParts.join(', ') + ' })')
      lines.push('  }')
    }
  }
  lines.push('}\n')
  return lines.join('\n')
}

/**
 * Build an expression to detect default scalar/enum values for omit-defaults
 */
function defaultCheckExpr(f, int64Mode, expr) {
  if (f.resolvedType && !(f.resolvedType instanceof protobuf.Enum)) return null
  switch (f.type) {
    case 'string': return `${expr} === ''`
    case 'bytes': return `${expr}.length === 0`
    case 'bool': return `${expr} === false`
    case 'int32':
    case 'uint32':
    case 'sint32':
    case 'fixed32':
    case 'sfixed32':
    case 'float':
    case 'double': return `${expr} === 0`
    case 'int64':
    case 'sint64':
    case 'fixed64':
    case 'sfixed64': return int64Mode === 'number' ? `${expr} === 0` : `${expr} === 0n`
    case 'uint64': return int64Mode === 'number' ? `${expr} === 0` : `${expr} === 0n`
    default:
      if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum)) return `${expr} === 0`
      return null
  }
}

/**
 * Generate Writer calls to serialize a single field value
 */
function renderWriteField(f, int64Mode, expr, wvar) {
  const out = []
  switch (f.type) {
    case 'string':
      out.push(`${wvar}.string(${expr})`)
      break
    case 'bytes':
      out.push(`${wvar}.bytes(${expr})`)
      break
    case 'bool':
      out.push(`${wvar}.bool(${expr})`)
      break
    case 'int32':
    case 'uint32':
      out.push(`${wvar}.int32(${expr} as number)`)
      break
    case 'sint32':
      out.push(`${wvar}.sint32(${expr} as number)`)
      break
    case 'fixed32':
      out.push(`${wvar}.fixed32(${expr} as number)`)
      break
    case 'sfixed32':
      out.push(`${wvar}.sfixed32(${expr} as number)`)
      break
    case 'int64':
    case 'uint64':
      if (int64Mode === 'number') out.push(`${wvar}.int64Number(${expr} as number)`)
      else out.push(`${wvar}.int64(${expr} as bigint)`)
      break
    case 'sint64':
      out.push(`${wvar}.sint64(${int64Mode === 'number' ? `BigInt(${expr} as number)` : `${expr} as bigint`})`)
      break
    case 'fixed64':
      out.push(`${wvar}.fixed64(${int64Mode === 'number' ? `BigInt(${expr} as number)` : `${expr} as bigint`})`)
      break
    case 'sfixed64':
      out.push(`${wvar}.sfixed64(${int64Mode === 'number' ? `BigInt(${expr} as number)` : `${expr} as bigint`})`)
      break
    case 'float':
      out.push(`${wvar}.float(${expr} as number)`)
      break
    case 'double':
      out.push(`${wvar}.double(${expr} as number)`)
      break
    default:
      if (f.resolvedType) {
        if (f.resolvedType instanceof protobuf.Enum) out.push(`${wvar}.int32(${expr} as number)`)
        else out.push(`{ const cw = ${wvar}.fork(); ${f.resolvedType.name}.encode(${expr}, cw); ${wvar}.ldelim(cw) }`)
      } else out.push(`${wvar}.int32(${expr} as number)`)
  }
  return out
}

/**
 * Generate Reader calls to deserialize into target variable
 */
function renderReadField(f, int64Mode, targetExpr, aliasName) {
  const out = []
  const target = targetExpr
  if (f.repeated) out.push(`${target} = ${target} ?? []`)
  switch (f.type) {
    case 'string':
      out.push(f.repeated ? `${target}.push(r.string())` : `${target} = r.string()`)
      break
    case 'bytes':
      out.push(f.repeated ? `${target}.push(r.bytes())` : `${target} = r.bytes()`)
      break
    case 'bool':
      out.push(f.repeated ? `${target}.push(r.bool())` : `${target} = r.bool()`)
      break
    case 'int32':
    case 'uint32':
      out.push(f.repeated ? `${target}.push(r.int32())` : `${target} = r.int32()`)
      break
    case 'sint32':
      out.push(f.repeated ? `${target}.push(r.sint32())` : `${target} = r.sint32()`)
      break
    case 'fixed32':
      out.push(f.repeated ? `${target}.push(r.fixed32())` : `${target} = r.fixed32()`)
      break
    case 'sfixed32':
      out.push(f.repeated ? `${target}.push(r.sfixed32())` : `${target} = r.sfixed32()`)
      break
    case 'int64':
      if (int64Mode === 'number') out.push(f.repeated ? `${target}.push(r.int64Number())` : `${target} = r.int64Number()`)
      else out.push(f.repeated ? `${target}.push(r.int64())` : `${target} = r.int64()`)
      break
    case 'uint64':
      if (int64Mode === 'number') out.push(f.repeated ? `${target}.push(r.uint64Number())` : `${target} = r.uint64Number()`)
      else out.push(f.repeated ? `${target}.push(r.uint64())` : `${target} = r.uint64()`)
      break
    case 'sint64':
      out.push(int64Mode === 'number'
        ? (f.repeated ? `${target}.push(Number(r.sint64()))` : `${target} = Number(r.sint64())`)
        : (f.repeated ? `${target}.push(r.sint64())` : `${target} = r.sint64()`))
      break
    case 'fixed64':
      out.push(int64Mode === 'number'
        ? (f.repeated ? `${target}.push(Number(r.fixed64()))` : `${target} = Number(r.fixed64())`)
        : (f.repeated ? `${target}.push(r.fixed64())` : `${target} = r.fixed64()`))
      break
    case 'sfixed64':
      out.push(int64Mode === 'number'
        ? (f.repeated ? `${target}.push(Number(r.sfixed64()))` : `${target} = Number(r.sfixed64())`)
        : (f.repeated ? `${target}.push(r.sfixed64())` : `${target} = r.sfixed64()`))
      break
    case 'float':
      out.push(f.repeated ? `${target}.push(r.float())` : `${target} = r.float()`)
      break
    case 'double':
      out.push(f.repeated ? `${target}.push(r.double())` : `${target} = r.double()`)
      break
    default:
      if (f.resolvedType) {
        if (f.resolvedType instanceof protobuf.Enum) out.push(f.repeated ? `${target}.push(r.int32())` : `${target} = r.int32()`)
        else {
          const nm = aliasName || f.resolvedType.name
          out.push(f.repeated ? `${target}.push(${nm}.decode(r, r.uint32()))` : `${target} = ${nm}.decode(r, r.uint32())`)
        }
      } else out.push(f.repeated ? `${target}.push(r.int32())` : `${target} = r.int32()`)
  }
  return out
}
/**
 * ArkTS type for map key (depends on int64 mode)
 */
function mapKeyType(f, int64Mode) {
  const kt = f.keyType
  switch (kt) {
    case 'string': return 'string'
    case 'bool': return 'boolean'
    case 'int32':
    case 'uint32':
    case 'sint32':
    case 'fixed32':
    case 'sfixed32': return 'number'
    case 'int64':
    case 'uint64':
    case 'sint64':
    case 'fixed64':
    case 'sfixed64': return int64Mode === 'number' ? 'number' : 'bigint'
    default: return 'string'
  }
}
/**
 * Generate map-entry key write sequence
 */
function renderWriteMapKey(f, int64Mode, expr) {
  const out = []
  const wt = (function(){
    switch (f.keyType) {
      case 'string':
        return 2
      case 'float':
      case 'fixed32':
      case 'sfixed32':
        return 5
      case 'double':
      case 'fixed64':
      case 'sfixed64':
        return 1
      default:
        return 0
    }
  })()
  out.push(`cw.uint32((1 << 3) | ${wt})`)
  switch (f.keyType) {
    case 'string': out.push(`cw.string(${expr})`); break
    case 'bool': out.push(`cw.bool(${expr})`); break
    case 'int32':
    case 'uint32': out.push(`cw.int32(${expr} as number)`); break
    case 'sint32': out.push(`cw.sint32(${expr} as number)`); break
    case 'fixed32': out.push(`cw.fixed32(${expr} as number)`); break
    case 'sfixed32': out.push(`cw.sfixed32(${expr} as number)`); break
    case 'int64':
    case 'uint64': out.push(int64Mode === 'number' ? `cw.int64Number(${expr} as number)` : `cw.int64(${expr} as bigint)`); break
    case 'sint64': out.push(`cw.sint64(${int64Mode === 'number' ? `BigInt(${expr} as number)` : `${expr} as bigint`})`); break
    case 'fixed64': out.push(`cw.fixed64(${int64Mode === 'number' ? `BigInt(${expr} as number)` : `${expr} as bigint`})`); break
    case 'sfixed64': out.push(`cw.sfixed64(${int64Mode === 'number' ? `BigInt(${expr} as number)` : `${expr} as bigint`})`); break
    default: out.push(`cw.int32(${expr} as number)`)
  }
  return out
}
/**
 * Generate map-entry value write sequence
 */
function renderWriteMapValue(f, int64Mode, expr) {
  const out = []
  const vt = f.type
  if (f.resolvedType && (f.resolvedType instanceof protobuf.Enum)) {
    out.push('cw.uint32((2 << 3) | 0)')
    out.push(`cw.int32(${expr} as number)`)
  } else {
    out.push('cw.uint32((2 << 3) | ' + (f.resolvedType ? 2 : wireTypeFor(f)) + ')')
    out.push(...renderWriteField(f, int64Mode, expr, 'cw'))
  }
  return out
}
/**
 * Generate map-entry read loop for a map field
 */
function renderReadMapField(f, int64Mode, varName, aliasName) {
  const out = []
  out.push(`${varName} = ${varName} ?? new Map()`) 
  out.push('const l = r.uint32()')
  out.push('const end2 = r.pos + l')
  const vType = (function(){
    if (f.resolvedType) {
      if (f.resolvedType instanceof protobuf.Enum) return 'number'
      return aliasName || f.resolvedType.name
    }
    return typeFor(f, int64Mode)
  })()
  out.push(`let k: ${mapKeyType(f, int64Mode)}; let v: ${vType}`)
  out.push('while (r.pos < end2) {')
  out.push('  const tt = r.uint32()')
  out.push('  switch (tt >>> 3) {')
  out.push('    case 1: {')
  switch (f.keyType) {
    case 'string': out.push('      k = r.string(); break'); break
    case 'bool': out.push('      k = r.bool(); break'); break
    case 'int32':
    case 'uint32': out.push('      k = r.int32(); break'); break
    case 'sint32': out.push('      k = r.sint32(); break'); break
    case 'fixed32': out.push('      k = r.fixed32(); break'); break
    case 'sfixed32': out.push('      k = r.sfixed32(); break'); break
    case 'int64':
    case 'uint64': out.push(int64Mode === 'number' ? '      k = r.int64Number(); break' : '      k = r.int64(); break'); break
    case 'sint64': out.push(int64Mode === 'number' ? '      k = Number(r.sint64()); break' : '      k = r.sint64(); break'); break
    case 'fixed64': out.push(int64Mode === 'number' ? '      k = Number(r.fixed64()); break' : '      k = r.fixed64(); break'); break
    case 'sfixed64': out.push(int64Mode === 'number' ? '      k = Number(r.sfixed64()); break' : '      k = r.sfixed64(); break'); break
    default: out.push('      k = r.int32(); break'); break
  }
  out.push('      break')
  out.push('    }')
  out.push('    case 2: {')
  switch (f.type) {
    case 'string': out.push('      v = r.string(); break'); break
    case 'bytes': out.push('      v = r.bytes(); break'); break
    case 'bool': out.push('      v = r.bool(); break'); break
    case 'int32':
    case 'uint32': out.push('      v = r.int32(); break'); break
    case 'sint32': out.push('      v = r.sint32(); break'); break
    case 'fixed32': out.push('      v = r.fixed32(); break'); break
    case 'sfixed32': out.push('      v = r.sfixed32(); break'); break
    case 'int64': out.push(int64Mode === 'number' ? '      v = r.int64Number(); break' : '      v = r.int64(); break'); break
    case 'uint64': out.push(int64Mode === 'number' ? '      v = r.uint64Number(); break' : '      v = r.uint64(); break'); break
    case 'sint64': out.push(int64Mode === 'number' ? '      v = Number(r.sint64()); break' : '      v = r.sint64(); break'); break
    case 'fixed64': out.push(int64Mode === 'number' ? '      v = Number(r.fixed64()); break' : '      v = r.fixed64(); break'); break
    case 'sfixed64': out.push(int64Mode === 'number' ? '      v = Number(r.sfixed64()); break' : '      v = r.sfixed64(); break'); break
    case 'float': out.push('      v = r.float(); break'); break
    case 'double': out.push('      v = r.double(); break'); break
    default: if (f.resolvedType) { out.push(`      v = ${(aliasName || f.resolvedType.name)}.decode(r, r.uint32()); break`) } else { out.push('      v = r.int32(); break') } break
  }
  out.push('      break')
  out.push('    }')
  out.push('    default: r.skipType(tt & 7)')
  out.push('  }')
  out.push('}')
  out.push(`${varName}.set(k as ${mapKeyType(f, int64Mode)}, v as ${vType})`)
  return out
}

/**
 * Determine top-level package name from a reflection object
 */
function pkgFromObj(obj) {
  const fn = (obj.fullName || '').replace(/^\./, '')
  const seg = fn.split('.')[0]
  return seg || 'default'
}
/**
 * DFS walk protobuf reflection tree and invoke callback for types/enums/services
 */
function walk(node, cb) {
  if (!node) return
  if (node instanceof protobuf.Type || node instanceof protobuf.Enum || node instanceof protobuf.Service) cb(node)
  if (node.nestedArray) for (const n of node.nestedArray) walk(n, cb)
}
/**
 * Main entry: preprocess protos, load, emit code, build indexes
 */
async function main() {
  const opts = parseArgs()
  ensureDir(opts.out)
  function collectProtoFiles(dir) {
    const out = []
    for (const entry of fs.readdirSync(dir)) {
      const p = path.join(dir, entry)
      const st = fs.statSync(p)
      if (st.isDirectory()) out.push(...collectProtoFiles(p))
      else if (entry.endsWith('.proto')) out.push(p)
    }
    return out
  }
  const files = collectProtoFiles(opts.in)
  const tmpDir = path.join(process.cwd(), '.proto-preprocessed')
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  fs.mkdirSync(tmpDir, { recursive: true })
  function preprocessProto(src) {
    return src.replace(/=\s*(-?)\s*(0[xX][0-9a-fA-F]+)/g, (_, sign, hex) => {
      const v = parseInt(hex, 16)
      return `= ${sign === '-' ? -v : v}`
    })
  }
  function mirrorWrite(srcPath) {
    const rel = path.relative(opts.in, srcPath)
    const outPath = path.join(tmpDir, rel)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    const src = fs.readFileSync(srcPath, 'utf-8')
    fs.writeFileSync(outPath, preprocessProto(src))
    return outPath
  }
  const preFiles = files.map(mirrorWrite)
  if (opts.bundleRuntime === 'on') {
    const rtSrc = path.join(process.cwd(), 'runtime', 'arkpb')
    const rtDst = path.join(opts.out, opts.runtimeDir)
    ensureDir(rtDst)
    for (const f of ['index.ets','Reader.ets','Writer.ets','RpcTransport.ets','util.ets']) {
      const s = path.join(rtSrc, f)
      if (fs.existsSync(s)) fs.copyFileSync(s, path.join(rtDst, f))
    }
  }
  function extractComments(src) {
    const lines = src.split(/\r?\n/)
    const pkgMatch = src.match(/\bpackage\s+([A-Za-z0-9_.]+)\s*;/)
    const pkg = pkgMatch ? pkgMatch[1] : 'default'
    const map = new Map()
    let pending = []
    function flushPending() {
      const txt = pending.join('\n').trim()
      pending = []
      return txt.length ? txt : undefined
    }
    let stack = []
    function full(n) { return pkg + '.' + n }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const trimmed = line.trim()
      if (trimmed.startsWith('/*')) {
        let block = trimmed
        while (!block.includes('*/') && i + 1 < lines.length) { i++; block += '\n' + lines[i] }
        const body = block.replace(/^\/*\*?/,'').replace(/\*\/\s*$/,'')
        pending.push(body)
        continue
      }
      if (trimmed.startsWith('//')) { pending.push(trimmed.replace(/^\/\//,'')); continue }
      const msgMatch = trimmed.match(/^message\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
      const enumMatch = trimmed.match(/^enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
      const svcMatch = trimmed.match(/^service\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
      const oneofMatch = trimmed.match(/^oneof\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
      if (msgMatch) { const name = msgMatch[1]; const c = flushPending(); if (c) map.set(full(name), c); stack.push({ kind: 'message', name }) ; continue }
      if (enumMatch) { const name = enumMatch[1]; const c = flushPending(); if (c) map.set(full(name), c); stack.push({ kind: 'enum', name }) ; continue }
      if (svcMatch) { const name = svcMatch[1]; const c = flushPending(); if (c) map.set(full(name), c); stack.push({ kind: 'service', name }) ; continue }
      if (oneofMatch) { const name = oneofMatch[1]; const c = flushPending(); if (c && stack[stack.length-1]?.kind==='message') map.set(full(stack[stack.length-1].name)+`#oneof:${name}`, c); stack.push({ kind: 'oneof', name }); continue }
      if (trimmed.startsWith('}')) { stack.pop(); continue }
      if (stack.length) {
        const top = stack[stack.length-1]
        if (top.kind === 'message') {
          const fieldInline = trimmed.match(/^(?:repeated\s+|optional\s+)?(?:map<[^>]+>|[A-Za-z_][A-Za-z0-9_.]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\d+.*?;/)
          if (fieldInline) {
            const name = fieldInline[1]
            let trailing = undefined
            const idx = line.indexOf('//')
            if (idx >= 0) trailing = line.slice(idx + 2).trim()
            const bidx = line.indexOf('/*')
            if (bidx >= 0) {
              let block = line.slice(bidx + 2)
              if (block.includes('*/')) {
                block = block.split('*/')[0]
              } else {
                let j = i + 1
                while (j < lines.length) {
                  const ln = lines[j]
                  const pos = ln.indexOf('*/')
                  if (pos >= 0) { block += '\n' + ln.slice(0, pos); i = j; break }
                  block += '\n' + ln
                  j++
                }
              }
              trailing = (trailing ? (trailing + '\n' + block.trim()) : block.trim())
            }
            const c = trailing || flushPending()
            if (c) map.set(full(top.name)+`#${name}`, c)
          }
        } else if (top.kind === 'enum') {
          const valInline = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[-]?(?:0[xX][0-9a-fA-F]+|\d+)\s*;/)
          if (valInline) {
            const name = valInline[1]
            let trailing = undefined
            const idx = line.indexOf('//')
            if (idx >= 0) trailing = line.slice(idx + 2).trim()
            const bidx = line.indexOf('/*')
            if (bidx >= 0) {
              let block = line.slice(bidx + 2)
              if (block.includes('*/')) {
                block = block.split('*/')[0]
              } else {
                let j = i + 1
                while (j < lines.length) {
                  const ln = lines[j]
                  const pos = ln.indexOf('*/')
                  if (pos >= 0) { block += '\n' + ln.slice(0, pos); i = j; break }
                  block += '\n' + ln
                  j++
                }
              }
              trailing = (trailing ? (trailing + '\n' + block.trim()) : block.trim())
            }
            const c = trailing || flushPending()
            if (c) map.set(full(top.name)+`#${name}`, c)
          }
        } else if (top.kind === 'service') {
          const rpcInline = trimmed.match(/^rpc\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
          if (rpcInline) {
            const name = rpcInline[1]
            let trailing = undefined
            const idx = line.indexOf('//')
            if (idx >= 0) trailing = line.slice(idx + 2).trim()
            const bidx = line.indexOf('/*')
            if (bidx >= 0) {
              let block = line.slice(bidx + 2)
              if (block.includes('*/')) {
                block = block.split('*/')[0]
              } else {
                let j = i + 1
                while (j < lines.length) {
                  const ln = lines[j]
                  const pos = ln.indexOf('*/')
                  if (pos >= 0) { block += '\n' + ln.slice(0, pos); i = j; break }
                  block += '\n' + ln
                  j++
                }
              }
              trailing = (trailing ? (trailing + '\n' + block.trim()) : block.trim())
            }
            const c = trailing || flushPending()
            if (c) map.set(full(top.name)+`#method:${name}`, c)
          }
        }
      }
    }
    return map
  }
  const globalComments = new Map()
  for (const f of preFiles) {
    const srcText0 = fs.readFileSync(f, 'utf-8')
    const cm0 = extractComments(srcText0)
    for (const [k,v] of cm0.entries()) if (!globalComments.has(k)) globalComments.set(k, v)
  }
  const commentOfGlobal = (key) => globalComments.get(key)
  for (const f of preFiles) {
    const root = await protobuf.load(f)
    root.resolveAll()
    const pkgDirs = new Set()
    const pkgIndex = new Map()
    walk(root, (obj) => {
      const pkgName = pkgFromObj(obj)
      const segs = packageSegmentsFromObj(obj)
      const pkgDir = outBaseDirForSegments(opts, segs)
      ensureDir(pkgDir)
      ensureDir(path.join(pkgDir, 'messages'))
      ensureDir(path.join(pkgDir, 'enums'))
      ensureDir(path.join(pkgDir, 'services'))
      if (!pkgDirs.has(pkgName)) {
        pkgDirs.add(pkgName)
        pkgIndex.set(pkgName, { messages: [], enums: [], services: [] })
      }
      if (obj instanceof protobuf.Type) {
        const code = renderMessage(pkgDir, pkgName, obj, opts.int64, opts.packed === 'on', opts.docs === 'on', opts.omitDefaults === 'on', opts.json === 'on', commentOfGlobal, opts.jsonEnum, opts.jsonStrict, opts)
        fs.writeFileSync(path.join(pkgDir, 'messages', obj.name + '.ets'), code)
        pkgIndex.get(pkgName).messages.push(obj.name)
      } else if (obj instanceof protobuf.Enum) {
        const enumLines = []
        if (opts.docs === 'on') enumLines.push(...formatDoc(commentOfGlobal((obj.fullName||'').replace(/^\./,'')) || obj.comment))
        enumLines.push(`export enum ${obj.name} {`)
        const commentsMap = (obj.comments || {})
        const entries = Object.entries(obj.values)
        for (let i = 0; i < entries.length; i++) {
          const [k,v] = entries[i]
          const vc = commentOfGlobal(`${(obj.fullName||'').replace(/^\./,'')}#${k}`) || commentsMap[k]
          if (opts.docs === 'on' && vc) enumLines.push(...formatDoc(vc).map(s => '  ' + s))
          const comma = i < entries.length - 1 ? ',' : ''
          enumLines.push(`  ${k} = ${v}${comma}`)
        }
        enumLines.push('}')
        enumLines.push('')
        fs.writeFileSync(path.join(pkgDir, 'enums', obj.name + '.ets'), enumLines.join('\n'))
        pkgIndex.get(pkgName).enums.push(obj.name)
      } else if (obj instanceof protobuf.Service) {
        const svcName = obj.name
        const methods = Object.entries(obj.methods).map(([n,m]) => ({ n, m }))
        const used = new Map()
        const imports = new Map()
        const currSvcDir = path.join(pkgDir, 'services')
        for (const { n, m } of methods) {
          const reqT = m.resolvedRequestType
          const resT = m.resolvedResponseType
          for (const T of [reqT, resT]) {
            const full = (T.fullName || '').replace(/^\./,'')
            const depPkg = full.split('.')[0] || 'default'
            const relRaw = path.relative(currSvcDir, outPathForFull(opts, full, 'messages')).replace(/\\/g,'/')
            const relNoExt = relRaw.replace(/\.ets$/,'')
            const rel = relNoExt.startsWith('.') ? relNoExt : './' + relNoExt
            let local = T.name
            if (used.has(local) && used.get(local) !== full) local = `${local}_${depPkg}`
            used.set(local, full)
            imports.set(full, { base: T.name, local, rel })
          }
        }
        const rtRelRawSvc = path.relative(currSvcDir, path.join(opts.out, opts.runtimeDir)).replace(/\\/g,'/')
        const rtRelSvc = rtRelRawSvc.startsWith('.') ? rtRelRawSvc : './' + rtRelRawSvc
        const importLines = ["import { RpcTransport, Writer, Reader } from '" + rtRelSvc + "'"]
        const sorted = Array.from(imports.values()).sort((a,b)=> a.local.localeCompare(b.local) || a.rel.localeCompare(b.rel))
        for (const d of sorted) {
          if (d.local === d.base) importLines.push(`import { ${d.base} } from '${d.rel}'`)
          else importLines.push(`import { ${d.base} as ${d.local} } from '${d.rel}'`)
        }
        const codeLines = []
        codeLines.push(...importLines)
        if (opts.docs === 'on') codeLines.push(...formatDoc(commentOfGlobal((obj.fullName||'').replace(/^\./,'')) || obj.comment))
        if (opts.concurrent === 'sendable') codeLines.push('@Sendable')
        codeLines.push(`export class ${svcName}Client {`)
        codeLines.push('  private t: RpcTransport')
        codeLines.push('  constructor(t: RpcTransport) { this.t = t }')
        for (const { n, m } of methods) {
          const reqT = m.resolvedRequestType
          const resT = m.resolvedResponseType
          const reqFull = (reqT.fullName || '').replace(/^\./,'')
          const resFull = (resT.fullName || '').replace(/^\./,'')
          const reqLocal = imports.get(reqFull).local
          const resLocal = imports.get(resFull).local
          if (opts.docs === 'on') {
            const mc = commentOfGlobal(`${(obj.fullName||'').replace(/^\./,'')}#method:${n}`) || m.comment
            const doc = mc ? `${mc}\n@rpc /${pkgName}.${svcName}/${n}\n@param req ${reqLocal}\n@returns ${resLocal}` : `@rpc /${pkgName}.${svcName}/${n}\n@param req ${reqLocal}\n@returns ${resLocal}`
            codeLines.push(...formatDoc(doc).map(s => '  ' + s))
          }
          codeLines.push(`  async ${n}(req: ${reqLocal}): Promise<${resLocal}> {`)
          codeLines.push('    const w = new Writer()')
          codeLines.push(`    ${reqLocal}.encode(req, w)`) 
          codeLines.push(`    const res = await this.t.unary('/${pkgName}.${svcName}/${n}', w.finish())`)
          codeLines.push('    return ' + `${resLocal}.decode(new Reader(res))`)
          codeLines.push('  }')
        }
        codeLines.push('}')
        fs.writeFileSync(path.join(pkgDir, 'services', svcName + '.ets'), codeLines.join('\n'))
        pkgIndex.get(pkgName).services.push(svcName)
      }
    })
    function mergeIndex(idxPath, lines) {
      const prev = fs.existsSync(idxPath) ? fs.readFileSync(idxPath, 'utf-8').split(/\r?\n/).filter(Boolean) : []
      const merged = Array.from(new Set(prev.concat(lines))).join('\n') + '\n'
      fs.writeFileSync(idxPath, merged)
    }
    for (const pkgName of pkgDirs) {
      const pkgDir = path.join(opts.out, pkgName)
      const index = pkgIndex.get(pkgName)
      const enumsLines = []
      const messagesLines = []
      const servicesLines = []
      if (index.enums.length) {
        for (const e of index.enums.sort()) enumsLines.push(`export * from './enums/${e}'`)
      }
      if (index.messages.length) {
        for (const m of index.messages.sort()) messagesLines.push(`export * from './messages/${m}'`)
      }
      if (index.services.length) {
        for (const s of index.services.sort()) servicesLines.push(`export * from './services/${s}'`)
      }
      mergeIndex(path.join(pkgDir, 'index.enums.ets'), enumsLines)
      mergeIndex(path.join(pkgDir, 'index.messages.ets'), messagesLines)
      mergeIndex(path.join(pkgDir, 'index.services.ets'), servicesLines)
      mergeIndex(path.join(pkgDir, 'index.ets'), [`export * from './index.enums'`, `export * from './index.messages'`, `export * from './index.services'`])
    }
    if (opts.namespaceAsFile === 'on') {
      function buildIndexesRecursive(dir) {
        const entries = fs.readdirSync(dir, { withFileTypes: true })
        const subdirs = entries.filter(e => e.isDirectory()).map(e => e.name)
        let lines = []
        for (const sd of subdirs) {
          const childIdx = path.join(dir, sd, 'index.ets')
          if (fs.existsSync(childIdx)) lines.push(`export * from './${sd}/index'`)
          buildIndexesRecursive(path.join(dir, sd))
        }
        if (lines.length) {
          const out = lines.join('\n') + '\n'
          const idxPath = path.join(dir, 'index.ets')
          fs.writeFileSync(idxPath, out)
        }
      }
      buildIndexesRecursive(opts.out)
    }
  }
}

main().catch(e => { console.error(e); process.exit(1) })
