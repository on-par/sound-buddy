# Feedback audio is an opt-in clip uploaded straight to a private R2 bucket by presigned PUT, read only through short-lived presigned GET links, and deleted after 30 days

- Status: Proposed (needs a constitution amendment before it can be Accepted; see Consequences)
- Date: 2026-12-01

## Context

Feedback about sound ("the low end gets muddy at the bridge") is far more useful with
the clip that shows the problem. This is slice 2 of 3 of the feedback rework. Slice 1
moves feedback from public GitHub issues (ADR 0064) to a private Linear ticket. Slice 2
lets a feedback submission carry an audio clip. Slice 3 is the client.

Five forces shaped the design:

1. **Size.** A useful clip is tens to hundreds of megabytes. `/api/ingest` caps bodies
   at 32 KB on purpose. A Worker should not stream 200 MB uploads through itself.
2. **Privacy.** Audio is the most sensitive thing Sound Buddy touches. The bucket must
   never be public. A read link is a bearer credential, so it must be short-lived. The
   clip must not outlive its usefulness.
3. **The current destination is public.** Until slice 1 lands, feedback files an issue
   on the public `on-par/sound-buddy` repo. A presigned link written there would be
   world-readable for its lifetime and archived forever.
4. **No new dependencies, no Node compat.** The Worker targets Web Crypto with no
   `nodejs_compat` flag. No existing dependency signs AWS SigV4.
5. **Abuse.** `/api/feedback/upload-url` is unauthenticated, like `/api/ingest`.

## Decision

**Upload by presigned PUT, straight to R2.** `POST /api/feedback/upload-url` takes
`{ filename, contentType, contentLength }` and returns a SigV4 presigned PUT URL for the
R2 S3 endpoint. The rules are:

- The URL expires in 10 minutes.
- `contentType` must be `audio/*`. Anything else gets a 400.
- `contentLength` must be at most 200 MB. A larger value gets a 413.
- Both values are signed headers, so R2 rejects an upload whose type or length differs
  from what was declared.
- The key is `feedback/<server-generated uuid>/<sanitized filename>`. The client never
  chooses the path.
- The endpoint is rate-limited per IP in `EVENTS_KV` (3 per 60 s) and has a 4 KB body
  cap.
- If the R2 vars or the binding are missing, it returns 503 and logs the missing names.

The Worker never handles audio bytes.

**SigV4 is hand-rolled on Web Crypto** (`worker/src/sigv4.ts`, about 100 lines). It is
tested against AWS's published presigned-URL example signature. We did not add the AWS
SDK or `aws4fetch`.

**Feedback references the clip by key.** A feedback event may carry `audioKey`. The
handler checks it in two steps:

1. Shape: `feedback/<lowercase uuid>/<safe name>` and nothing else.
2. Existence: a `FEEDBACK_AUDIO.head()` call, before any ticket is filed.

A key that is not in the bucket gets a 400 `audio_not_found`. If the binding is missing
or R2 fails, the handler returns 503. It does not file a feedback ticket without the
clip it refers to.

**The read link is built by one function, and the public repo never sees it.**
`buildFeedbackAudioBodyText(env, audioKey)` in `worker/src/feedback-audio.ts` returns
ready-to-insert Markdown for a ticket body. It contains:

- a presigned GET link that expires in 24 hours,
- the expiry time,
- the storage key, for admin delete.

The R2 credentials live only in the Worker, so the link is never a public URL. While the
destination is still the public GitHub repo, the handler does not call this function.
It treats `audioKey` like `contactEmail` (ADR 0064): the public issue carries neither the
key nor a link, and the event, with its `audioKey`, is also written to the private
`EVENTS_KV`. Slice 1 calls the function when it builds the private Linear ticket body.

**Retention is enforced by the bucket, not by code.** An R2 lifecycle rule
(`worker/r2/feedback-audio-lifecycle.json`) deletes `feedback/` 30 days after upload.
The rule is kept in the repo and applied by hand (`worker/docs/feedback-audio-r2-provisioning.md`).
A test pins the rule's prefix to the Worker's key prefix.

**Early delete is an admin action.** `DELETE /api/feedback/audio?key=…` deletes one clip.
It is behind a new `FEEDBACK_ADMIN_TOKEN` bearer secret, using the same SHA-256 compare
as `WAITLIST_ADMIN_TOKEN`. It is a separate secret so the two admin scopes do not share a
credential. It refuses any key outside `feedback/<uuid>/`.

## Consequences

Positive:

- 200 MB clips never pass through the Worker. Upload cost and latency are R2's.
- A leaked upload URL is useful for 10 minutes. It can write exactly one object, of the
  declared type and size, at a key nobody else knows.
- A leaked read link is useful for at most 24 hours.
- Every clip disappears after 30 days even if nobody remembers to delete it.
- No new dependency.
- A deploy with nothing provisioned keeps working. Audio is simply unavailable, and the
  errors and logs name what to set.

Negative:

- **This conflicts with the written policy.** `.factory/constitution.md` (Paid-product
  safety) says that a change adding an audio upload path under `worker/` fails. CLAUDE.md
  says nothing under `worker/` uploads audio. The locked marketing line is "Your audio
  never leaves your machine". This ADR stays Proposed until those are amended. The
  amendment must separate on-device analysis (unchanged: Pro analysis never uploads) from
  an explicit, per-submission, user-chosen feedback attachment. The in-app copy must say
  plainly that the clip is uploaded.
- An unauthenticated client can still fill the bucket. The limit is 200 MB × 3 per minute
  per IP until the 30-day rule fires. Per-IP limits in KV are best effort.
- A 24-hour link expires before a slow triage. Someone with R2 access then has to mint a
  new link. The TTL is a single constant.
- `lifecycle set` replaces every rule on the bucket. The runbook warns about this, and
  the file brings its own multipart-abort condition.
- Until slice 1 lands, a feedback submission with audio is in two places: the public
  issue has the text, and private KV has the key. A triager must check both. ADR 0064
  already accepted this for `contactEmail`.

## References

- ADR 0064: Feedback ingest files a public GitHub issue (the `contactEmail` precedent)
- ADR 0147: Privacy boundary is tier-split (partly superseded 2026-11-30)
- [AWS SigV4 query-string authentication](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html)
- [Cloudflare R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
- [Cloudflare R2 object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)
