const vm = require('node:vm')

const DECODER_TIMEOUT_MS = 10000
const MAX_DECODED_STRINGS = 0x600

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function extractFunctionAt(script, startPosition) {
    const braceStart = script.indexOf('{', startPosition)
    if (braceStart === -1) return null

    let depth = 0
    let stringCharacter = ''
    let escaped = false
    let lineComment = false
    let blockComment = false

    for (let index = braceStart; index < script.length; index += 1) {
        const character = script[index]
        const nextCharacter = script[index + 1]

        if (lineComment) {
            if (character === '\n') lineComment = false
            continue
        }
        if (blockComment) {
            if (character === '*' && nextCharacter === '/') {
                blockComment = false
                index += 1
            }
            continue
        }
        if (escaped) {
            escaped = false
            continue
        }
        if (stringCharacter) {
            if (character === '\\') escaped = true
            else if (character === stringCharacter) stringCharacter = ''
            continue
        }
        if (character === '/' && nextCharacter === '/') {
            lineComment = true
            index += 1
            continue
        }
        if (character === '/' && nextCharacter === '*') {
            blockComment = true
            index += 1
            continue
        }
        if (character === '"' || character === "'" || character === '`') {
            stringCharacter = character
            continue
        }
        if (character === '{') depth += 1
        if (character !== '}') continue

        depth -= 1
        if (depth === 0) return script.substring(startPosition, index + 1)
    }

    return null
}

function findDecoderSetup(script) {
    const arrayNameMatch = script.match(
        /function\s+(a\d+_0x[0-9a-f]+)\s*\(\)\s*\{\s*(?:var|let|const)\s+_0x[0-9a-f]+\s*=\s*\[/u,
    )
    if (!arrayNameMatch) throw new Error('Could not find AWS WAF string array')

    const decoderNameMatch = script.match(
        /function\s+(a\d+_0x[0-9a-f]+)\s*\(\s*_0x[0-9a-f]+\s*,\s*_0x[0-9a-f]+\s*\)/u,
    )
    if (!decoderNameMatch) throw new Error('Could not find AWS WAF decoder')

    const arrayFunction = extractFunctionAt(script, script.indexOf(arrayNameMatch[0]))
    const decoderFunction = extractFunctionAt(script, script.indexOf(decoderNameMatch[0]))
    if (!arrayFunction || !decoderFunction) {
        throw new Error('Could not isolate AWS WAF decoder functions')
    }

    const rotationExpression = findArrayRotation(script, arrayNameMatch[1])

    return {
        decoderName: decoderNameMatch[1],
        setupCode: [arrayFunction, decoderFunction, rotationExpression]
            .filter(Boolean)
            .join(';\n'),
    }
}

function findArrayRotation(script, arrayName) {
    const invocation = new RegExp(
        `^\\s*\\)?\\s*\\(\\s*${escapeRegExp(arrayName)}\\s*,\\s*(0x[0-9a-f]+)\\s*\\)`,
        'u',
    )
    // Scan complete function bodies rather than backtracking across unrelated
    // IIFEs. Newer challenges can omit the rotation altogether.
    for (const match of script.matchAll(/\(\s*function\s*\(\s*\w+\s*,\s*\w+\s*\)\s*\{/gu)) {
        const start = match.index + match[0].indexOf('function')
        const body = extractFunctionAt(script, start)
        if (!body || !body.includes('push') || !body.includes('shift')) continue
        const call = invocation.exec(script.slice(start + body.length))
        if (call) return `(${body})(${arrayName},${call[1]});`
    }
    return null
}

function decodeStringTable(script) {
    const { decoderName, setupCode } = findDecoderSetup(script)
    const sandbox = Object.create(null)
    vm.createContext(sandbox, {
        codeGeneration: { strings: false, wasm: false },
    })

    const program = `${setupCode};\n`
        + `const __decoder = ${decoderName};\n`
        + 'const __decoded = Object.create(null);\n'
        + `for (let __index = 0; __index < ${MAX_DECODED_STRINGS}; __index += 1) {\n`
        + '  try {\n'
        + '    const __value = __decoder(__index);\n'
        + '    if (typeof __value === "string" && __value.length > 0) {\n'
        + '      __decoded[__index] = __value;\n'
        + '    }\n'
        + '  } catch (_error) {}\n'
        + '}\n'
        + '__decoded;'

    const decodedObject = vm.runInContext(program, sandbox, {
        timeout: DECODER_TIMEOUT_MS,
    })
    return new Map(
        Object.entries(decodedObject).map(([index, value]) => [Number(index), value]),
    )
}

function findIdentifier(script, decoded, decoderName) {
    const directMatch = script.match(
        /\['identifier'\]\s*=\s*\w+\s*\(\s*0x([0-9a-f]+)/u,
    )
    if (directMatch) {
        const value = decoded.get(Number.parseInt(directMatch[1], 16))
        if (typeof value === 'string' && /^[A-Za-z]/u.test(value)) return value
    }

    const aliases = new Set([decoderName])
    const aliasExpression = new RegExp(
        `(?:var|let|const)\\s+(\\w+)\\s*=\\s*${escapeRegExp(decoderName)}\\b`,
        'gu',
    )
    for (const match of script.matchAll(aliasExpression)) aliases.add(match[1])
    // Current challenges initialize the identifier in an object literal.
    // Resolve only calls to the string-table decoder (or one of its aliases).
    for (const match of script.matchAll(
        /['"]identifier['"]\s*:\s*(\w+)\s*\(\s*0x([0-9a-f]+)/gu,
    )) {
        if (!aliases.has(match[1])) continue
        const value = decoded.get(Number.parseInt(match[2], 16))
        if (typeof value === 'string' && value.length > 0) return value
    }
    for (const alias of aliases) {
        const match = new RegExp(
            `\\['identifier'\\]\\s*=\\s*${escapeRegExp(alias)}\\s*\\(\\s*0x([0-9a-f]+)`,
            'u',
        ).exec(script)
        if (!match) continue
        const value = decoded.get(Number.parseInt(match[1], 16))
        if (typeof value === 'string' && value.length > 0) return value
    }

    const materialMatch = script.match(
        /=(\w+)\((0x[0-9a-f]+)\)\s*,\s*_0x[0-9a-f]+\[[^\]]*\]\s*=\s*\[0x4e2f88b3/u,
    )
    if (materialMatch) {
        const value = decoded.get(Number.parseInt(materialMatch[2], 16))
        if (typeof value === 'string' && /^[A-Za-z]/u.test(value)) return value
    }

    const ignored = new Set([
        'Present', 'Browser', 'String', 'Count', 'Milliseconds', 'Object',
        'Array', 'Function', 'Error', 'Number', 'Boolean', 'RegExp', 'Date',
        'Symbol', 'Promise', 'Proxy', 'Map', 'Set', 'Uint8Array', 'ArrayBuffer',
        'TypeError', 'RangeError', 'SyntaxError', 'UNIVERSAL', 'SEQUENCE',
        'INTEGER', 'OCTET', 'BOOLEAN',
    ])
    const presentIndex = [...decoded].find(([, value]) => value === 'Present')?.[0]
    if (presentIndex === undefined) return null
    for (let offset = -20; offset <= 0; offset += 1) {
        const value = decoded.get(presentIndex + offset)
        if (typeof value === 'string'
            && /^[A-Z][a-z]{1,15}$/u.test(value)
            && !ignored.has(value)) return value
    }
    return null
}

function extractConfig(script) {
    if (typeof script !== 'string' || script.length === 0) {
        throw new Error('AWS WAF challenge script is empty')
    }

    const { decoderName } = findDecoderSetup(script)
    const decoded = decodeStringTable(script)
    const key = [...decoded.values()].find(value => /^[0-9a-f]{64}$/u.test(value))
    const identifier = findIdentifier(script, decoded, decoderName)
    if (!key) throw new Error('AWS WAF AES key was not found')
    if (!identifier) throw new Error('AWS WAF signal identifier was not found')

    const typeNames = {}
    const hashes = [...script.matchAll(/['"](h[0-9a-f]{60,})['"]/gu)]
        .map(match => match[1])
    for (const hash of hashes) {
        if (hash.startsWith('ha9faaffd')) typeNames[hash] = 'mp_verify'
        else if (hash.startsWith('h72f957df') || hash.startsWith('h7b0c470f')) {
            typeNames[hash] = 'verify'
        }
    }
    const decodedTypeNames = new Set([...decoded.values()].filter(
        value => ['verify', 'mp_verify', 'captcha', 'interstitial'].includes(value),
    ))
    if (decodedTypeNames.size > 0) {
        for (const hash of hashes) {
            if (!typeNames[hash]) typeNames[hash] = 'mp_verify'
        }
    }

    const signalVersion = [...decoded.values()].find(
        value => /^\d+\.\d+\.\d+$/u.test(value) && value !== '0.1.0',
    ) || '2.4.0'

    return { key, identifier, typeNames, signalVersion }
}

module.exports = { extractConfig, extractFunctionAt }
