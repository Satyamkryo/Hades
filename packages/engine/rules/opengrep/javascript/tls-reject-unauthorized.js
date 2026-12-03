// ruleid: hades.js.tls-reject-unauthorized
https.request({ rejectUnauthorized: false });
// ok: hades.js.tls-reject-unauthorized
https.request({ rejectUnauthorized: true });
