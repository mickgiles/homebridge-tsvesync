# AGENTS.md

homebridge-tsvesync exposes VeSync devices to HomeKit through Homebridge 1.8+ and 2.x. Device communication lives in the `tsvesync` library, usually checked out at `../tsvesync`.

## Commands

```bash
npm run lint
npm run typecheck
npm test                                          # Full offline suite
npm run test:one -- accessories/fan               # Substring of the test path
npm run build
npm run build && npm run docs:devices             # Regenerate docs/DEVICES.md (-- --check to verify)
npm run test:smoke                                # Boot a real Homebridge against a local fake cloud
npm run link:local                                # Build ../tsvesync and link it into node_modules
npm run sync:fixtures                             # Rebuild test/fixtures/devices.json from ../tsvesync
```

Run lint, typecheck and tests before finishing. `HOMEBRIDGE_ROOT=<path to a homebridge package>` runs the tests against another Homebridge version.

## Layout

- `src/index.ts`, `src/settings.ts`: platform registration and names.
- `src/platform.ts`: login, recovery and the polling loop.
- `src/platform-client.ts`: client options, rate limits, error classification, log redaction.
- `src/platform-registry.ts`: creates, restores and removes accessories as the device list changes.
- `src/link.ts`: `DeviceLink` serializes traffic for one device and tracks availability.
- `src/config.ts`: parsed configuration and exclusion rules. Keep `config.schema.json` in step.
- `src/cli.ts`: the `homebridge-tsvesync login` command.
- `src/accessories/index.ts`: maps each product type to accessories.
- `src/accessories/base.ts`: `BaseAccessory` and the shared controls. One file per family sits beside it.
- `src/util/`: write batching, logging, name sanitizing, value helpers.
- `test/`: `core`, `accessories`, `e2e` and platform tests. Helpers are in `test/helpers/` and `test/e2e/shared.ts`.

Do not hand-edit `dist/`, `test/fixtures/devices.json` or `docs/DEVICES.md`. Change `scripts/sync-fixtures.mjs` to adjust fixtures.

## Rules

- Fix device behavior in `tsvesync`. If an accessory needs a fact about a model, add a capability or property there.
- Decide what to expose from `this.supports()`, modes, levels and ranges. Never match model numbers.
- Use only `import type` from `'homebridge'`. Take constructors and enums from `this.hap`, `this.C` and `this.S`.
- Strict TypeScript. No `any` in `src/`. Use `override`. Add no runtime dependencies.
- Keep accessory UUIDs (`deviceKey()` and the `-AQ` suffix), `PLATFORM_NAME` and service subtypes stable. Changing them breaks users' rooms, scenes and automations.
- New controls are opt-in through `this.extra(name, fallback)`. Keys are in `EXTRAS` in `src/config.ts`.
- Never log credentials or tokens. Keep real identifiers out of fixtures and docs.

## Writing accessories

- Declare services in `setup()` with `service()` and `bind()`. The first service is primary. Give secondary services a stable subtype. Cached services and characteristics that `setup()` does not claim are removed.
- `get` reads cached `device.state` and never does I/O. Return `null` for unknown values. Values are clamped to the characteristic's props.
- Send related writes (power, mode, speed, color) through `write` and resolve them together in `apply()`. Use `set` for independent settings.
- Follow the existing batch rules in `apply()`: explicit off wins, a 0% slider means off only on its own, and an explicit mode usually beats the slider.
- Wrap device commands in `this.cmd()`. Use `this.power(on)` for explicit power and `this.ensureOn()` before commands that imply power.
- Call `this.pollSoon()` when a command leaves state unknown. Use `settleFor()` or `hold()`/`held()` for devices whose status lags, `onPoll()` for extra reads, `later()` for timers and `load()`/`save()` for persisted values.
- Reuse `addSwitch`, `addChildLock`, `addDisplay`, `addFilter`, `addTemperature`, `addHumidity` and `addTimer`.

## Common tasks

- **New model in an existing family**: add it to `tsvesync`, then `npm run link:local && npm run sync:fixtures`. Extend the accessory only for controls it lacks. Add the model to the per-model table in `test/accessories/*-models.test.ts` where one exists. Models `tsvesync` adds outside pyvesync also need a fixture in `scripts/sync-fixtures.mjs`.
- **New family**: add an accessory, register it in `src/accessories/index.ts`, and add the type to `DEVICE_TYPES`, `config.schema.json`, `scripts/sync-fixtures.mjs` and `scripts/gen-docs.mjs`.
- **New setting**: update `src/config.ts`, `config.schema.json`, `test/core/config.test.ts`, `test/schema.test.ts` and `README.md`. Keep accepting configurations written by older versions.
- After changing exposed controls, regenerate `docs/DEVICES.md`.

## Tests

Use `node:test`. `mount(model, opts)` in `test/helpers/harness.ts` runs one accessory on a real driver and real HAP against a fake cloud. `launch()` in `test/helpers/platform.ts` runs the whole platform. Any HAP warning fails a `mount()` test.

Cover every model in the family with default and all extras, remounting from cache, scene batches, rejected commands, unknown values and offline devices. Assert on wire commands (`m.cloud.ops`, `m.cloud.last.data`) and driver state. Avoid real sleeps. Do not call the live VeSync API or read `.env` files.

## Releases

The version stays in lockstep with `tsvesync`, which is pinned to the exact same version. Record user-visible changes in `CHANGELOG.md`.
