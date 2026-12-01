# Feedback audio: R2 provisioning

The feedback audio upload (`POST /api/feedback/upload-url`, `audioKey` on feedback,
`DELETE /api/feedback/audio`) needs one private R2 bucket, one lifecycle rule, and four
secrets. None of this is applied by CI or by the build. Do these steps by hand, in order,
before the next Worker deploy. The deploy fails if the bucket in `wrangler.jsonc` does
not exist.

Only names appear here. Do not paste a secret value into this file, a commit, or a chat.

## 1. Create the bucket

1. Create an R2 bucket named `sound-buddy-feedback-audio`. This name must match
   `r2_buckets[FEEDBACK_AUDIO].bucket_name` and the `R2_FEEDBACK_BUCKET` var in
   `worker/wrangler.jsonc`. A test checks that those two match.

   ```bash
   cd worker
   npx wrangler r2 bucket create sound-buddy-feedback-audio
   ```

2. Keep the bucket private:
   - Do not enable the `r2.dev` public URL.
   - Do not connect a custom domain.

   All reads go through short-lived presigned GET links.

## 2. Apply the 30-day lifecycle rule

The rule is in `worker/r2/feedback-audio-lifecycle.json`. It deletes every object under
`feedback/` 30 days after upload. It also aborts any incomplete multipart upload after
1 day.

> **Warning:** `lifecycle set` replaces every lifecycle rule on the bucket, including
> R2's default 7-day multipart-abort rule. The JSON file includes its own multipart-abort
> condition, so nothing is lost on this bucket. Do not use `set` with this file on any
> other bucket.

```bash
cd worker
npx wrangler r2 bucket lifecycle set sound-buddy-feedback-audio --file r2/feedback-audio-lifecycle.json
npx wrangler r2 bucket lifecycle list sound-buddy-feedback-audio
```

Check that the list shows `delete-feedback-audio-after-30-days` with the `feedback/`
prefix and a 30-day expiry.

## 3. Create an R2 API token for presigning

1. In the Cloudflare dashboard, go to R2 > Manage API tokens and create a token with:
   - Permission: **Object Read & Write**
   - Scope: **only** the `sound-buddy-feedback-audio` bucket
2. The dashboard shows an Access Key ID and a Secret Access Key one time. Put them
   straight into the Worker secrets in step 4. Do not save them anywhere else.

## 4. Set the Worker secrets

```bash
cd worker
npx wrangler secret put R2_ACCOUNT_ID          # Cloudflare account id (R2 S3 endpoint host)
npx wrangler secret put R2_ACCESS_KEY_ID       # from step 3
npx wrangler secret put R2_SECRET_ACCESS_KEY   # from step 3
npx wrangler secret put FEEDBACK_ADMIN_TOKEN   # new random value, for the admin delete
```

`R2_FEEDBACK_BUCKET` is not a secret. It is already in `wrangler.jsonc` `vars`.

If any of these are missing, the Worker does not crash:

- `POST /api/feedback/upload-url` returns 503 and logs the names of the missing vars.
- Feedback that has an `audioKey` returns 503 when the `FEEDBACK_AUDIO` binding is
  missing.
- `DELETE /api/feedback/audio` returns 401 when `FEEDBACK_ADMIN_TOKEN` is missing.

## 5. CORS

You do not need a CORS policy if the Mac app uploads from the Electron main process,
because a Node `fetch` sends no browser `Origin` header. If a client ever uploads from a
renderer or a web page, add an R2 CORS policy that allows `PUT` from that origin, with
the `content-type` header.

## Deleting one clip on request (admin)

Use this when a user asks for their clip to be deleted before the 30 days are up. The
key is in the private feedback record (`audioKey`), and in the ticket body once slice 1
lands.

```bash
curl -X DELETE \
  -H "Authorization: Bearer $FEEDBACK_ADMIN_TOKEN" \
  "https://soundbuddy.online/api/feedback/audio?key=feedback/<uuid>/<filename>"
```

| Response | Meaning |
| --- | --- |
| `200 {"status":"deleted"}` | The clip is deleted. |
| `404` | No object has that key. It may already be expired or deleted. |
| `400` | The key is not in `feedback/<uuid>/<filename>` form. The endpoint refuses to delete anything outside `feedback/`. |
| `401` | The token is missing or wrong, or `FEEDBACK_ADMIN_TOKEN` is not set. |
