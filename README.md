# Context Lexicon

**Application** · Source under review

Curate terms, language-specific aliases and supporting evidence with browser-local storage.

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Try a small example

Start with [`examples/dictionary-capture.json`](examples/dictionary-capture.json).

Review a sample entry, add a fictional alias and export a backup. Restore to a second profile before clearing the original. Browser-local data belongs to the active origin.

## Scope and data

Use a separate browser profile for experiments. Export a backup before changing devices or clearing local storage.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the available checks. Start in a clean checkout at the repository root.

```sh
npm ci --ignore-scripts
npm run build
```

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

[MIT](LICENSE) applies to the original project material. Third-party components retain their own terms.
