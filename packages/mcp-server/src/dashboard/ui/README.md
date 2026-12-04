# Dashboard UI

The finished dashboard pages. Plain HTML, CSS and JavaScript: no framework, no build step, no remote content.

- One page per screen: `live.html`, `judgment.html`, `underworld.html`, `archive.html`, `cerberus.html`, `phantom.html`, `home.html`.
- `app.js`: sidebar resize (200 to 440 px) and Hiro show/hide, both remembered in the browser profile.
- `fonts/`: Bricolage Grotesque, Inter and JetBrains Mono under the SIL Open Font License 1.1 (`fonts/OFL-LICENSES.txt`).
- Images load from `/assets/...`; the dashboard server serves the repository's `assets/` folder there.

The pages hold sample data. Wiring keeps the markup and styles as they are and replaces the sample values with real ones (inserted with `textContent`), turning repeated sample cards into `<template>` elements.
