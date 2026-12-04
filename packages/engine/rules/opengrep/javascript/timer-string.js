// ruleid: hades.js.timer-string
setTimeout("doWork()", 100);
// ruleid: hades.js.timer-string
setInterval('doWork()', 100);
// ok: hades.js.timer-string
setTimeout(() => doWork(), 100);
