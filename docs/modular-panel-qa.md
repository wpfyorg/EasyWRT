# Modular panel browser QA (fixture/jsdom)

Scope: onboarding and add-on UI QA for the opt-in modular panel. No network, credentials, router, guest VM or user session was used. T3 preview/browser tooling was not available in this worker, so checks use jsdom against the actual overlay JavaScript/CSS with mocked LuCI RPC/menu/shell.

Run:

```sh
NODE_PATH=.work/tests/node_modules node --test tests/browser-qa.test.cjs
NODE_PATH=.work/tests/node_modules node --test tests/browser-qa.test.cjs tests/addons-ui.test.cjs \
  tests/onboarding-ui.test.cjs tests/management.test.cjs tests/ap-optional.test.cjs \
  tests/wifi-optional.test.cjs tests/multiap-optional.test.cjs tests/speedtest-optional.test.cjs \
  tests/profiles-isolation.test.cjs tests/radio-limits.test.cjs tests/adguard-optional.test.cjs \
  tests/usteer-optional.test.cjs tests/navigation.test.cjs
NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs cloudflare/worker.test.mjs
```

Results:

- `tests/browser-qa.test.cjs`: 13 passed, 0 failed (~0.9s).
- Targeted existing suite: 174 passed, 0 failed (~4.2s).
- Full Node suite: 301 passed, 0 failed (~5.2s).
- `git diff --check`: clean.

Covered by `tests/browser-qa.test.cjs`:

- Desktop/mobile structure and CSS rules for onboarding and Add-ons, including reduced-motion handling.
- Keyboard/focus: step heading and alert focus, modal Tab trap, Escape handling, Escape blocked while applying, focus restoration after cancel/failure/blocked removal.
- Restricted read-only sessions and denied menu routes with no mutation RPCs.
- Wired Multi AP controller without local radios (Connect APs, no Configure Wi-Fi, finish unpaired) and Single AP onboarding without controller steps.
- Denied mode transitions, cleared incompatible add-ons, blocked reviews and disabled confirm actions.
- Review/partial failure: installed vs failed items, later add-ons not attempted, retry only missing ids, failure stays in modal with focused alert.
- r21 success-modal closure: successful install removes the modal/overlay, clears body state, restores focus, shows the outcome, updates counts and refreshes navigation only when routes change; stale key handlers are unbound.

Findings: no UI fix was required from these checks. Not verified here: real browser layout at mobile width, real keyboard/screen-reader behavior, live LuCI modal implementation, live router RPC/UCI persistence, and disposable guest runs. The orchestrator should run sequential offline guest checks after integration.
