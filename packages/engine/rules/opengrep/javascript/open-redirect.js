// ruleid: hades.js.open-redirect
res.redirect(req.query.next);
// ruleid: hades.js.open-redirect
res.location(req.body.next);
// ok: hades.js.open-redirect
res.redirect("/home");
