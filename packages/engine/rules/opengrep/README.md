# Hades Opengrep rule pack

Original Hades work under the repo's licence. The rules were written from the
MITRE CWE entries, the OWASP Top 10 2021 and the OWASP Cheat Sheet Series.
Semgrep-maintained rules (the `semgrep-rules` repository and the registry) were
not used, adapted or consulted.

## Sources

- MITRE CWE entries linked in each rule's `references` (for example
  `https://cwe.mitre.org/data/definitions/95.html`).
- OWASP Top 10 2021 (`https://owasp.org/Top10/`) and the linked category pages
  (for example `https://owasp.org/Top10/A03_2021-Injection/`).
- OWASP Cheat Sheet Series where a rule names one
  (`https://cheatsheetseries.owasp.org/`).

## How a rule is written

One file per rule: `javascript/<name>.yaml`, with id `hades.js.<name>`.

```yaml
rules:
  - id: hades.js.eval-non-literal
    languages: [javascript, typescript]
    severity: ERROR
    message: >-
      eval() runs this string as code, and the string is not a fixed literal. If any part
      comes from input, that input becomes code. Parse the data instead (for example with
      JSON.parse) or call the function directly.
    patterns:
      - pattern: eval($ARG)
      - pattern-not: eval("...")
    metadata:
      cwe:
        - "CWE-95"
      owasp:
        - "A03:2021 Injection"
      references:
        - https://cwe.mitre.org/data/definitions/95.html
        - https://owasp.org/Top10/A03_2021-Injection/
      author: hades
      rule-version: 1
```

- `languages` is always `[javascript, typescript]` (covers JS, JSX, TS, TSX).
- `severity` is `ERROR`, `WARNING` or `INFO`.
- `message` is plain English and says what to do instead.
- `metadata.cwe` names the CWE id; `metadata.owasp` names the OWASP Top 10
  2021 category where one applies; `metadata.references` links the public
  source pages used; `author` is `hades`; `rule-version` is `1`.
- Prefer `pattern` / `pattern-not` / `pattern-either`. Use `pattern-regex`
  only where the syntax form cannot be expressed as a structural pattern
  (JSX props, loop shapes); the regex still matches only the risky form
  shown in the fixture.

## How a rule is tested

One fixture per rule: `javascript/<name>.js` (plus `javascript/<name>.ts`
where the pattern is type-specific). Each fixture holds at least one line
marked `ruleid:` (must match) and one line marked `ok:` (must not match):

```js
// ruleid: hades.js.eval-non-literal
eval(userInput);
// ok: hades.js.eval-non-literal
eval("1 + 1");
```

Run the suite with Opengrep installed:

```sh
opengrep scan --test <rulePackDir>
```

where `<rulePackDir>` is `packages/engine/rules/opengrep`. Without Opengrep
the test is skipped with a message; the static test
(`test/rules-static.test.ts`) always runs and checks ids, CWE metadata,
source links and that no rule references the registry.
