// ruleid: hades.js.jwt-none-or-decode
jwt.verify(token, { algorithms: ["none"] });
// ruleid: hades.js.jwt-none-or-decode
const u = jwt.decode(t);
// ok: hades.js.jwt-none-or-decode
jwt.verify(token, { algorithms: ["HS256"] });
