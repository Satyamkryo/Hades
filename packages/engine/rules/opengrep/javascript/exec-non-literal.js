const { exec, execSync, execFile } = require("child_process");
// ruleid: hades.js.exec-non-literal
exec(userInput);
// ruleid: hades.js.exec-non-literal
execSync("ls " + dir);
// ok: hades.js.exec-non-literal
execFile("ls", ["-l"]);
