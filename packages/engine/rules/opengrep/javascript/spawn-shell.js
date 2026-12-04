const { spawn, execFile } = require("child_process");
// ruleid: hades.js.spawn-shell
spawn("ls " + dir, { shell: true });
// ruleid: hades.js.spawn-shell
execFile("ls " + dir, { shell: true });
// ok: hades.js.spawn-shell
spawn("ls", ["-l"]);
