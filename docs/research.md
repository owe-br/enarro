# Research record

What was studied before building, with revisions and licenses, so nobody has to do it again.

Dates are 2026-10-28 and 2026-10-29 unless noted. Nothing here was measured on Enarro itself except in [recording-proof.md](recording-proof.md).

## Revisions read

| Source                         | Revision                                   | Use                                                                                   |
| ------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------- |
| TabRunner (`tabrunner/chrome`) | `eea7c4d451febb7d0789e8744ad41ebed1372043` | MIT. Browser-control ideas adapted into `modules/browser`. See THIRD_PARTY_NOTICES.md |
| OpenScreen (`refs/openscreen`) | `5d82a0cb2c1d54a8310836497966c49da4012ca2` | MIT. Not used yet. Timing, caption and cursor code is a later reference               |

## What each reference is for

| Reference                          | License                         | Verdict                                                                                                                                                                                                                                                           |
| ---------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenScreen                         | MIT                             | Desktop app (Electron, Rust compositor). No browser agent, no text-to-speech. Not a base. Pure TypeScript timing, auto-zoom, captions and cursor smoothing are worth porting later. Its wallpapers and some cursor art have no recorded license: do not copy them |
| Cap                                | AGPLv3 (some native crates MIT) | Best durable-storage and upload design. Ideas only. Do not copy its recorder code                                                                                                                                                                                 |
| ShareX                             | GPL                             | Windows desktop. Ideas only                                                                                                                                                                                                                                       |
| Captura                            | MIT                             | Windows and .NET. Click and key feedback ideas                                                                                                                                                                                                                    |
| Kap                                | MIT                             | macOS desktop. Export progress and cancel ideas                                                                                                                                                                                                                   |
| chrome-recorder-extension          | MIT                             | Audio-only. Offscreen audio routing idea                                                                                                                                                                                                                          |
| screen-recorder (Reco)             | Apache-2.0                      | Small capture controls. Keeps recordings in memory                                                                                                                                                                                                                |
| screen-recorder-extension          | MIT                             | Recorder window and codec negotiation. Keeps recordings in memory                                                                                                                                                                                                 |
| screncastme-chrome                 | MIT                             | Its "MP4" export is WebM, and trimming can lose audio                                                                                                                                                                                                             |
| superfly-screen-recorder-extension | Conflicting or missing          | No code reuse                                                                                                                                                                                                                                                     |

## Decisions that came out of it

- A new monorepo. TabRunner supplies browser-control patterns. Enarro does not fork it, because it has no video storage and its recordings are screenshots deleted with their chats.
- Tab capture records page content only. Google's sensitive-scope verification asks for the OAuth client ID in the real address bar, so review videos need a screen or window recording.
- The debugger notice ("started debugging this browser") appears in screen and window recordings. Hiding it needs a browser flag or an enterprise policy. This project does not rely on either.
- Tab capture survives page navigation. A separate popup window is another surface and is not included.
- `MediaRecorder` `timeslice` is not a clock or a size limit. Save chunks as they arrive and finalize after the last data event, the stop event and the pending writes.
- Probe the real codec. This build tries H.264 in MP4, then falls back to VP8 in WebM.

## Review video rules

They live in `packages/shared/src/templates.ts`, each with the platform's own page in `source`. They were read on 2026-12-22 and can change, so read that page again before you change one. OpenAI's app review also asks for a video, of the test cases sent with the app. It has no template yet.

## Not verified

Codec support on other machines and operating systems, Edge and Brave, long recordings, service worker restarts, low disk, and popup and address-bar capture in a real screen recording. Text-to-speech licenses and animation tooling were researched but are out of scope for this build.
