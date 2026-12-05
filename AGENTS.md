# keyboard-alert repository instructions

- Read README.md and the target source/workflow documentation before changes. Preserve the separation between fast, slow and watchdog workflows, source state, concurrency groups, heartbeat and system-health behavior.
- Use fixture/synthetic data for development. Verify Node 24 and use the committed lockfile and documented checks.
- Treat collector runs against live sources, cron dispatch, scheduled workflows, Discord/ntfy/webhook delivery, state updates on `watcher-state`, and GitHub Actions dispatch as external side effects. Do not run them without explicit authorization and the applicable project/Notion gate.
- Keep webhook URLs, Healthchecks ping URLs, credentials and session data out of code, test output and logs. Do not add secrets to repository files.
- Preserve retry, idempotency, duplicate suppression, baseline, state restore and stale-write protections. Never modify state or tests merely to obtain a passing result.
- For Android Restock Worker changes, also follow `android/restock-worker/README.md`; device/release signing and release workflows have separate validation and approval requirements.
- Report exact branch/SHA, files, commands/results, whether checks were synthetic/local/live, external effects and unresolved gates. Do not push, create PRs or modify CI unless explicitly authorized.
