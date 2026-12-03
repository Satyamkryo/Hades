const vm = require("vm");
// ruleid: hades.js.vm-non-literal
vm.runInNewContext(userCode);
// ruleid: hades.js.vm-non-literal
const s = new vm.Script(userCode);
// ok: hades.js.vm-non-literal
vm.createContext({});
