const Ajv = require("ajv")
const addFormats = require("ajv-formats")

const ajv = new Ajv()
addFormats(ajv)

const schema = {
    "type": "object",
    "properties": {
        "mode": {
            "type": "string",
            "enum": ["source", "turnstile-min", "turnstile-max", "waf-session"],
        },
        "engine": {
            "type": "string",
            "enum": ["browser", "vm", "cfsolve"]
        },
        "proxy": {
            "type": "object",
            "properties": {
                "host": { "type": "string" },
                "port": { "type": "integer" },
                "username": { "type": "string" },
                "password": { "type": "string" },
                // Transport used to reach the proxy. Omitted means "http".
                "scheme": { "type": "string", "enum": ["http", "https", "socks5"] }
            },
            "additionalProperties": false
        },
        "url": {
            "type": "string",
            "format": "uri",
        },
        "authToken": {
            "type": "string"
        },
        "clientKey": {
            "type": "string"
        },
        "readyClass": {
            "type": "string",
            "pattern": "^[a-zA-Z][a-zA-Z0-9_-]{0,63}$"
        },
        "siteKey": {
            "type": "string"
        },
        "action": {
            "type": "string",
            "minLength": 1,
            "maxLength": 32,
            "pattern": "^[a-zA-Z0-9_-]+$"
        }
    },
    "required": ["mode", "url"],
    "allOf": [
        {
            "if": { "required": ["readyClass"] },
            "then": {
                "properties": { "mode": { "const": "source" } },
                "not": { "required": ["engine"] }
            }
        },
        {
            "if": { "required": ["action"] },
            "then": { "properties": { "mode": { "const": "turnstile-min" } } }
        },
        {
            "if": {
                "required": ["engine"],
                "properties": { "engine": { "enum": ["browser", "vm"] } }
            },
            "then": { "properties": { "mode": { "const": "waf-session" } } }
        },
        {
            "if": {
                "required": ["engine"],
                "properties": { "engine": { "const": "cfsolve" } }
            },
            "then": {
                "properties": {
                    "mode": { "const": "source" },
                    "url": { "type": "string", "pattern": "^[Hh][Tt][Tt][Pp][Ss]://[^/?#@]+(?:[/?#]|$)" },
                    "proxy": {
                        "type": "object",
                        "required": ["host", "port"],
                        "properties": {
                            "host": { "type": "string", "minLength": 1 },
                            "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                            // The native runner only speaks HTTP CONNECT proxying.
                            "scheme": { "const": "http" }
                        }
                    }
                }
            }
        },
        {
            // Playwright's Firefox build rejects SOCKS5 credentials when the
            // context is created ("Browser does not support socks5 proxy
            // authentication"). Refuse it here so a bad request fails fast
            // instead of burning a queue slot and a browser attempt.
            "if": {
                "required": ["proxy"],
                "properties": {
                    "proxy": {
                        "required": ["scheme"],
                        "properties": { "scheme": { "const": "socks5" } }
                    }
                }
            },
            "then": {
                "properties": {
                    "proxy": {
                        "not": {
                            "anyOf": [
                                { "required": ["username"] },
                                { "required": ["password"] }
                            ]
                        }
                    }
                }
            }
        },
        {
            "if": {
                "required": ["mode", "engine"],
                "properties": {
                    "mode": { "const": "waf-session" },
                    "engine": { "const": "vm" }
                }
            },
            "then": { "not": { "required": ["proxy"] } }
        }
    ],
    "additionalProperties": false
}

// const data = {
//     mode: "source",
//     url: "https://example.com",
//     proxy: {
//         host: "localhost",
//         port: 8080,
//         username: "test",
//         password: "test"
//     },
//     authToken: "123456"
// }


function validate(data) {
    const valid = ajv.validate(schema, data)
    if (!valid) return ajv.errors
    else return true
}

module.exports = validate
