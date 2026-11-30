# Agent jobs: staged rollout

The local implementation adds **Admin → Agent Jobs** (`/admin/agents`). It is not active until the database migration and worker configuration are deployed.

## Tasks and review

### Manual batches (no AI)

**Check 10 songs** at the top of Agent Jobs assigns up to ten songs on request, alphabetically, with saved per-editor progress. An unfinished batch resumes rather than assigning duplicate work. Review the title, lyrics, reference, karaoke/audio links and timing; mark each **Checked**, **Needs fixing** (notes required), or save notes to check later. The next batch excludes previously assigned songs. The final batch can contain fewer than ten. Flagged songs remain on a separate fixes list until explicitly rechecked. Editing links uses the existing Admin editor in a new tab. No songs are changed by the review status itself, no scheduled job runs, and no AI key is needed.

Migration `202611300002_manual_review.sql` adds the per-editor queue and guarded RPCs. It depends on the two migrations above. Review records are removed when their song is deleted. Progress is personal to each editor, not shared team assignment.

- **Songbook photo:** upload one JPG/PNG/WebP page (20 MB maximum). The worker drafts a title and lyrics, preserving Fijian spelling and verse labels. Compare against the original photo, edit, then approve to create one song. Approval is transactional and repeat clicks do not create duplicates.
- **Singing start:** select an existing song and one of its linked recordings, then upload matching audio from the beginning (20 MB maximum). The worker suggests the first detected voice. This is not reliable singing classification: spoken introductions, instrumental tracks and transcription errors require human review. Listen, correct the timestamp, then approve. Only that recording's `vocal_starts` entry changes; existing lyrics and legacy timing remain untouched. Already timed recordings are rejected and should use the existing timing editor.
- **Catalogue check:** a deterministic, read-only check of existing songs for missing fields and possible duplicate titles. It makes no AI request and does not edit songs.

The page shows queued, running, needs review, completed, failed and cancelled jobs; per-attempt usage, elapsed time and an audit history. Costs are labelled unreported unless known, never assumed free. Review edits are saved only on approval; closing discards unsaved edits. The original draft persists.

## Deploy in order

1. Back up the database and test both migrations in filename order: `202611300000_editor_access.sql`, then `202611300001_agent_jobs.sql`. The first replaces the permissive write policies discovered in the live database with editor-only song/media changes and admin-only role changes. Public song reads and existing admin-read policies are retained for compatibility. These expect the existing `songs`, `admins`, Supabase Auth and Storage schema. The automated database tests reproduce the permissive song/admin policies and verify their removal.
2. Verify existing Storage policies do not grant broad public access to the new **private** `agent-inputs` bucket. Editor access is based on the signed-in email's `admin`/`editor` role in `admins`. Verify with an ordinary signed-in account as well as an editor. Source uploads are immutable through this feature.
3. Apply the migration once to the intended project, then deploy the application changes. No migration is run by the frontend or worker. Existing songs are not backfilled or rewritten.
4. Configure repository Actions secrets `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `OPENAI_API_KEY`. The service-role and provider keys belong only in the worker, never in Vite variables, client bundles, or chat. They must point to the same Supabase project used by the app.
5. Set the repository Actions variable `AGENT_WORKER_ENABLED=true` to enable `.github/workflows/agent-worker.yml`; it is disabled by default. Dispatch it manually for the initial test. The five-minute schedule can be delayed by GitHub; this is a small-batch queue, not a real-time service.
6. Try one photo, one existing song with no saved timing, and one catalogue check. Verify preview, approval, retry and cancellation. Then trial 5–10 songs before increasing limits. Rebuild Android after the web changes pass acceptance testing.

## Limits and recovery

The worker processes at most three jobs per run; provider calls have a two-minute timeout and no automatic retries. Editors can create at most 25 jobs per 24 hours with 10 queued/running at a time. A failed job allows up to three processing attempts. Configure a provider spending limit separately: these count limits are not a dollar cap.

Claims carry a 15-minute lease. A later worker marks expired claims failed for manual review/retry, rather than silently repeating a billed call. Stale or cancelled results cannot advance a job or publish content, but any returned usage is retained. Cancellation cannot stop or refund an already dispatched provider request. If the worker is disabled, jobs remain queued. To pause processing, set `AGENT_WORKER_ENABLED=false`; cancelling a running Actions job can leave an interrupted attempt until its lease expires.

Uploaded sources and audit history are retained. A retention/deletion procedure is still needed before large-scale use; failed submissions can leave orphaned private uploads. No automatic YouTube downloading or matching of uploaded audio to a link is implemented: the editor must confirm the exact recording.

The initial adapters use `gpt-4o` for photos and `whisper-1` segment timestamps for voice suggestions. Replace/revalidate the timestamp adapter before the announced Whisper retirement on February 26, 2027; consult the provider's current speech-to-text documentation. Provider accuracy on your Fijian recordings still needs real sample evaluation.

## Local verification

Run `npm test`, then `npm run build:android`. The test command enables VM modules required by the existing catalogue tests. Database tests execute the actual migration in PGlite and cover roles, leases, cancellation, approval idempotency and preservation of old songs. They do not make paid AI calls. `node scripts/agent-worker.mjs` processes real queued jobs only when backend environment variables are configured.
