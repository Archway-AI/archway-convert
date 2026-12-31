# Changelog

All notable changes to Archway Convert are documented in this file.

## [Unreleased]

### Added

- Local 60-second quickstart with `.env.example`, `docker-compose.yml` (PostgreSQL 18, migrations, API, worker, and Admin), and `scripts/quickstart.sh` (`umask 077` strong secret generation).
- Root `start`, `start:worker`, `start:admin`, `dev`, and `test:unit` scripts in `package.json`, with automatic `.env` loading via `--env-file-if-exists=.env`.
- Open-source contributor documentation (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`).

### Changed

- Replaced Doppler-specific secret slot references in `examples/merchant-pilot.convert-profile.json` with generic `vault:merchant-pilot/dev:*` secret references while keeping canonical JSON formatting byte-identical.
- Updated `docs/database.md`, `docs/deployment.md`, and `docs/shopify-plus-deploy.md` to remove stale rollout holds and reflect migration `0028` live on `main`.
- Updated `NOTICE` project URL to `https://archwayai.com`.
