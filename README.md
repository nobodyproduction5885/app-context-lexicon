# Context Lexicon

Curate terms, language-specific aliases and the evidence linking them.

## Source overview

The workspace includes `app/`, `src-tauri/`, `tests/`, `schemas/`, `examples/`.

See `package.json`, `Cargo.toml`, `src-tauri/Cargo.toml` for dependencies and toolchain settings.

This source snapshot is under review. Some assets, datasets and local configuration may be absent. The checks below cover selected components. Full runtime behavior remains unverified.

## Local data

Keep personal workspaces, browser profiles, credentials, backups and exports outside this checkout. Use fictional test inputs. Review changes in a separate copy before sharing. Ignore rules cannot protect tracked files.

Use a separate browser profile for testing. Export a personal backup from the original profile before switching devices.


## Source checks

- Install dependencies with npm install --ignore-scripts and run npm run build.
- Check Rust with cargo check --locked --manifest-path Cargo.toml after preparing any desktop resources. This does not produce an installer.

## License

MIT. See the root license file for the applicable terms. Third-party material retains its own terms.
