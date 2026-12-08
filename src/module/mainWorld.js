// Camoufox isolates automation evaluations unless the main-world prefix is explicit.
function evaluateMainWorld(page, callback, argument) {
    const encoded = argument === undefined ? '' : JSON.stringify(argument)
    return page.evaluate(`mw:(${callback.toString()})(${encoded})`)
}

module.exports = { evaluateMainWorld }
