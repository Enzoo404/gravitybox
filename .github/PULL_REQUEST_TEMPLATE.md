## Summary / 变更概述

<!-- Briefly describe the problem solved or feature introduced. Reference related issues, e.g. Closes #123 -->

## Type of Change / 变更类型

- [ ] 🐛 Bug fix (`fix`)
- [ ] ✨ New feature (`feat`)
- [ ] 🌐 Localization dictionary / string catalog update (`dict/` / `ui-strings/`)
- [ ] 🎨 UI & UX polish (`style` / `native/` / `windows/`)
- [ ] ♻️ Refactoring (`refactor`)
- [ ] 🧪 Tests (`test`)
- [ ] 📝 Documentation or chore (`docs` / `chore`)

## Checklist / 开发者自检清单

Before submitting, please confirm:

- [ ] Ran `npm run lint`, `npm run test:changed` (or `npm test`), and `npm run check:arch` locally (plus `npm run verify` for runtime, dictionary, native, or release-impacting changes; `npm run test:native-ui` when updating native UI; `npm run audit:poster` when changing poster layouts; `npm run test:win` on Windows when changing `src/platform/` or `windows/`, verifying macOS `sourceDigest` isolation)
- [ ] Privacy & copyright guardrails upheld: no upstream `vendor/` binaries, real emails, OAuth tokens, or local user paths committed
- [ ] Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)

## How Has This Been Tested? / 测试与验证说明

<!-- Summarize local test runs, affected Antigravity version(s), or attach screenshots -->
