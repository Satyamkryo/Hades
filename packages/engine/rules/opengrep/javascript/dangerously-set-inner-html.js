// ruleid: hades.js.dangerously-set-inner-html
const a = <div dangerouslySetInnerHTML={{ __html: userHtml }} />;
// ok: hades.js.dangerously-set-inner-html
const b = <div dangerouslySetInnerHTML={{ __html: "<b>hi</b>" }} />;
