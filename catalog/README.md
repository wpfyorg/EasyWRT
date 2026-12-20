# EasyWRT service catalog

`services.tsv` contains one service per line: display name, category and space-separated suffixes, separated by tabs. Suffix matching respects label boundaries; the most specific match wins. Add a service only where domain attribution is supported. Use `infrastructure` and `advertising` for shared resources, not a guess at the client app. `hosting` allows independent tenant sites without counting the hosting provider as their app. A mapping is not verified domain ownership or proof that a particular app is installed.

`public_suffix_list.dat` is the Mozilla Public Suffix List (MPL-2.0) from https://publicsuffix.org/list/public_suffix_list.dat. Its header records the revision and license. The generator converts multi-label rules to IDNA, preserving wildcards and exceptions. `python3 packaging/activity_catalog.py` rebuilds `overlay/usr/share/easywrt/activity.json`. Use `--check` to detect stale generated data.

## Coverage check, 2026-12-20

The 1,390 named services / 1,866 suffixes were evaluated locally against two development benchmarks. These are suffix matches including shared infrastructure and ads, not a validation of classification accuracy or a measure of user traffic. The lists were used to guide curation and are not an independent holdout. They are not bundled.

- Global: 859/1,000 domains in [Tranco list 29479](https://tranco-list.eu/list/29479), 2026-12-19 (Le Pochat et al., NDSS 2019). 331 matches are hosting, infrastructure or advertising. Tranco includes non-website domains.
- India: 475/500 in a **composite sample**, not an official top 500. [Semrush India, November 2026](https://www.semrush.com/trending-websites/in/all) exposed the first 100 overall (78 matches). The remaining 400 were the highest estimated-traffic unique additions from seven public India category lists for that month. Four of 475 matches are hosting, infrastructure or advertising. The sample is category-biased and cannot establish the true ranks 101–500.

To check another benchmark, run `python3 packaging/activity_coverage.py FILE...` on one-domain-per-line files, without ranks. No online queries are made by the script. Unmatched names remain visible as raw domains and, where applicable, registrable sites; they are not counted as recognized apps.
