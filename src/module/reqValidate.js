const Ajv = require("ajv")
const addFormats = require("ajv-formats")

const ajv = new Ajv()
addFormats(ajv)

const schema = {
    "type": "object",
    "maxProperties": 7,
    "properties": {
        "mode": {
            "type": "string",
            "enum": ["source", "turnstile-min", "turnstile-max", "waf-session"],
        },
        "engine": {
            "type": "string",
            "enum": ["browser", "cfsolve", "vm"],
        },
        "proxy": {
            "type": "object",
            "properties": {
                "host": { "type": "string", "minLength": 1, "maxLength": 255 },
                "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                "username": { "type": "string", "maxLength": 512 },
                "password": { "type": "string", "maxLength": 512 }
            },
            "required": ["host", "port"],
            "additionalProperties": false
        },
        "url": {
            "type": "string",
            "format": "uri",
            "pattern": "^[Hh][Tt][Tt][Pp][Ss]?://",
            "maxLength": 4096
        },
        "authToken": {
            "type": "string",
            "maxLength": 4096
        },
        "clientKey": {
            "type": "string",
            "maxLength": 4096
        },
        "siteKey": {
            "type": "string",
            "minLength": 1,
            "maxLength": 512
        }
    },
    "required": ["mode", "url"],
    "allOf": [
        {
            "if": {
                "properties": { "mode": { "const": "turnstile-min" } },
                "required": ["mode"]
            },
            "then": { "required": ["siteKey"] }
        },
        {
            // The VM engine only solves AWS WAF sessions and rejects a proxy
            // instead of silently ignoring it.
            "if": {
                "required": ["engine"],
                "properties": { "engine": { "const": "vm" } }
            },
            "then": {
                "properties": { "mode": { "const": "waf-session" } },
                "not": { "required": ["proxy"] }
            }
        },
        {
            // A native source request must be HTTPS without inline credentials:
            // the solver never follows a non-TLS or credential-bearing transport.
            "if": {
                "required": ["engine"],
                "properties": { "engine": { "const": "cfsolve" } }
            },
            "then": {
                "properties": {
                    "mode": { "const": "source" },
                    "url": {
                        "type": "string",
                        "pattern": "^[Hh][Tt][Tt][Pp][Ss]://[^/?#@]+(?:[/?#]|$)"
                    },
                    "proxy": {
                        "type": "object",
                        "required": ["host", "port"],
                        "properties": {
                            "host": { "type": "string", "minLength": 1 },
                            "port": { "type": "integer", "minimum": 1, "maximum": 65535 }
                        }
                    }
                }
            }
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


const validateRequest = ajv.compile(schema)

function validate(data) {
    const valid = validateRequest(data)
    if (!valid) return validateRequest.errors
    else return true
}

module.exports = validate
