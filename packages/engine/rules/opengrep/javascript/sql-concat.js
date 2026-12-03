// ruleid: hades.js.sql-concat
db.query("SELECT * FROM t WHERE id = " + id);
// ruleid: hades.js.sql-concat
db.query(`SELECT * FROM t WHERE id = ${id}`);
// ok: hades.js.sql-concat
db.query("SELECT * FROM t");
