// ruleid: hades.js.prototype-pollution
for (const k of Object.keys(obj)) { obj[k] = 1; }
// ok: hades.js.prototype-pollution
for (const k of Object.keys(obj)) { obj.name = 1; }
