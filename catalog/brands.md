# Device brand catalog

`brands.txt` selects existing `marks.js` keys by display name, then additional Simple Icons slugs and recognition aliases. Underscores in names and aliases stand for spaces. Avoid short model fragments and generic device classes. `brands.template.js` contains the matcher and local-only renderer. The generated module needs no network, package manager, or catalog file on the router.

Regenerate and verify offline from the repository root:

```sh
python3 catalog/brands.py
node --test tests/brands.test.cjs
```

`brand-icons.json` is the selected path and provenance subset, not a runtime download. To reproduce it, obtain `https://registry.npmjs.org/simple-icons/-/simple-icons-15.0.0.tgz` and run `python3 catalog/brands.py --import-tgz /path/to/simple-icons-15.0.0.tgz`. The importer verifies the pinned SHA-256 before reading the archive. It rejects entries carrying an individual license rather than assuming they are covered by the collection dedication. Absence of such metadata is not independent rights clearance; review the recorded sources and guidelines for any new use. See `overlay/usr/share/easywrt/brand-notices.txt`.
