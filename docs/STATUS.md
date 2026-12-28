# Context Lexicon · Current scope

Curate terms, language-specific aliases and supporting evidence with browser-local storage.

Use a separate browser profile for experiments. Export a backup before changing devices or clearing local storage.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../examples/dictionary-capture.json). Compare the observed result with the expected behavior before relying on it.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Test references

- [`tests/accessibility.test.js`](../tests/accessibility.test.js)
- [`tests/browser-discovery.test.js`](../tests/browser-discovery.test.js)
- [`tests/browser-smoke-cleanup.test.js`](../tests/browser-smoke-cleanup.test.js)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.

## Pack examples

Run `npm run build`, then `node scripts/serve.mjs --dist`. The distribution includes the example and schema directories. Open the Packs view and import the [Markdown example](../examples/cardiology.md). Inspect the heading hierarchy and six child or group terms. This fixture contains vocabulary only.
