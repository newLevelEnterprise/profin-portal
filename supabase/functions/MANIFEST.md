# Pluggy sync/classification Edge Functions

Source of truth: Supabase project `xsdsfgvwwotxwibrsmnt`.

## Snapshot before architecture change (2026-12-06)

| slug | version | verify_jwt | notes |
|------|---------|------------|-------|
| pluggy-sync-item | 7 | true | PATCH+GET combined (legacy) |
| pluggy-webhook | 8 | false | |
| sync-integrations | 8 | true | hourly PATCH orchestrator |
| scheduled-refresh | 8 | true | classify + cashflow |
| classify-transactions | 11 | true | |
| pluggy-connect-token | 10 | true | |
| pluggy-disconnect-item | 7 | true | |

## After architecture change (2026-12-06)

| slug | version | verify_jwt | role |
|------|---------|------------|------|
| pluggy-sync-worker | 3 | false | Process A/B orchestrator (cron 1 min) |
| pluggy-sync-item | 9 | true | Process B only (`connect`/`import`); blocks user PATCH |
| pluggy-webhook | 9 | false | events + dedupe + import/classify |
| sync-integrations | 9 | true | no longer PATCHes Open Finance |
| scheduled-refresh | 8 | true | Process C companion (unchanged) |
| classify-transactions | 11 | true | Process C (unchanged) |
| pluggy-app-info | 1 | false | temporary diagnostics |
| pluggy-register-webhook | 1 | false | attempted Dashboard-required registration |

## Crons

### Previous
- `sync-integrations-hourly-weekdays` — `0 * * * 1-5`
- `dashboard-refresh-hourly` — `10 * * * 1-5`

### Current
- `pluggy-sync-worker-every-minute` — `* * * * *`
- `dashboard-refresh-hourly` — `10 * * * *` (every day)
