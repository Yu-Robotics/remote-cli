# ACP image MIME correction

Status: implemented and locally verified. Runtime package version is 1.6.328 in the root, CLI, Router, and lockfile. No commit, publication, deployment, live session, or service operation was performed.

## Cause and behavior

Feishu standalone-image and rich-post handlers previously labeled every downloaded image `image/png`, regardless of its bytes. JPEG payloads therefore reached ACP with a PNG MIME label and were rejected by native ACP validation. The handler now identifies PNG, JPEG, GIF, WebP, TIFF, BMP, and ICO from their leading signatures and forwards the original bytes unchanged. If an image download is absent, empty, or has an unrecognized signature, Router replies with a visible failure and does not dispatch any text or partial image set from that message. Malformed standalone image JSON and embedded image nodes without a usable image key are also rejected visibly rather than being dropped.

At CLI ingress, the new `IncomingImage` utility validates canonical padded Base64 and derives MIME from the decoded signature. The shared `AcpExecutor` queued dispatch, AGY ACP dispatch, and the AGY executor entry point apply it, covering old Routers that still send JPEG bytes labeled as PNG. Invalid input is rejected before prompt dispatch; it does not start AGY or consume a pending handoff seed, and the shared executor keeps its healthy host available for a later turn. Image output validation remains unchanged, including strict MIME agreement and its separate 2 MiB size limit. Input signature recognition is not full image decoding and cannot establish that a structurally signed file is complete or safe for every native model.

Relevant implementation: `packages/router/src/utils/ImageMime.ts`, `packages/router/src/feishu/FeishuLongConnHandler.ts`, `packages/cli/src/utils/IncomingImage.ts`, `packages/cli/src/executor/AcpExecutor.ts`, and `packages/cli/src/executor/agy/AgyAcpRuntime.ts`.

Regression fixtures are small synthetic valid raster samples. Tests exercise standalone and inline JPEG ingress, all recognized signatures, unchanged bytes, MIME normalization at shared and AGY ACP boundaries, queued attachments, malformed/empty/unknown payload rejection, malformed embedded image keys, pre-start AGY rejection, and the unchanged strict output validator. Router tests also verify that failure in any embedded image rejects the whole message rather than sending a text-only prompt.

## Verification

- CLI focused suite before the final review fixes: 855 tests passed. After those fixes, the four affected CLI test files passed 263 tests. Scoped coverage from the initial focused coverage run: 86.13% overall; `IncomingImage.ts` and `ImageValidation.ts` 100%; `AgyAcpRuntime.ts` 97.54%. `AcpExecutor.ts` is 75.9% across the full large executor module, below the repository's 80% target; the changed attachment-normalization dispatch path is directly covered, while unrelated executor paths account for the broader module's uncovered code.
- Router focused suite: 353 tests passed. Scoped coverage: 89.53% for `FeishuLongConnHandler.ts` and 100% for `ImageMime.ts`.
- `npm run build` passed for both workspaces, including native helper build and release-note generation.
- Router focused suite after the final review fixes: 354 tests passed. `npm run build` passed again after the final review fixes; `git diff --check` passed; all six package version fields match 1.6.328.
- Tests and build ran on Linux only. Changes were reviewed for use of portable Node `Buffer` and file APIs, but native macOS and Windows test runs are unavailable here.

The regression tests assert the stale-JPEG-label condition and corrected payloads. A separate recorded run against the original unmodified implementation was not retained, so this report does not claim an independently captured before-fix test failure. No native ACP backend or live Feishu connection was invoked.

## Documentation and privacy

The 1.6.328 English changelog and approved Chinese release summary were added. Root English/Chinese README sections and the CLI and Router package READMEs describe the same ingress behavior and limits; the README_ZH image-input paragraphs use matching English text in accordance with the repository localization allowlist. Tests use synthetic image data and generic message identifiers. Temporary test/build logs containing local workspace paths were removed; the retained report contains no private paths, identifiers, credentials, or raw logs.
