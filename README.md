# YashOS Assistant

A voice and text assistant that answers recruiters' questions about Yash's work, grounded only in Yash's published portfolio content. It runs as one Cloudflare Worker: a Durable Object per conversation streams speech-to-text (Deepgram Flux, on Deepgram's own API), the language model and text-to-speech (MiniMax) in a server-side turn loop, and a React playground exercises it locally. Vendors sit behind small ports with fakes, so the tests run without API keys, and a fresh clone runs in demo mode (below). The design is in the [assistant blueprint](docs/design/assistant-blueprint.html).

```sh
npm install
npm run dev     # applies the local D1 migrations, then the playground and Worker on the Vite dev server
npm run check   # typecheck, lint, tests, knowledge bundle check
```

Keys go in `.dev.vars` (see `.dev.vars.example`, which sets `ASSISTANT_DEMO=1` so a fresh clone runs without a MiniMax key).

Voice under `npm run dev` needs `DEEPGRAM_API_KEY` in `.dev.vars`: speech-to-text (Flux) always runs on Deepgram's own API, even locally, and spends that account's credit (about $0.0065 to $0.0077 per audio minute). Without the key the session starts in text.

## Running the text assistant locally

1. `cp .dev.vars.example .dev.vars`. It carries Cloudflare's published Turnstile test secret
   (`TURNSTILE_SECRET=1x0000000000000000000000000000000AA`), which accepts only the test token
   `XXXX.DUMMY.TOKEN.XXXX`; the playground's test site key `1x00000000000000000000BB` produces that
   token. These are safe in a public repo; production uses a real secret set as a Worker secret.
   Without `TURNSTILE_SECRET`, `/assistant/session` refuses everyone with 503. Without
   `MINIMAX_API_KEY`, the answers are scripted only because the example sets `ASSISTANT_DEMO=1` (see Demo mode).
2. `npm run dev` and open the URL Vite prints. It first runs `npm run db:migrate:local`, which applies
   `migrations/` to the local D1 database in `playground/.wrangler/state` (where the Vite plugin keeps
   local state, since Vite's root is `playground/`); with new migrations it asks once to confirm.
   The **Text** tab comes first. Each finished answer has
   an **Under the hood** panel (the inspector): marks, tokens, estimated cost, the data line, what the
   output gate dropped or flagged, and the grounding check. `playground/README.md` has the details.
3. Or from a shell (the port is the one Vite prints):

   ```sh
   TOKEN=$(curl -s -X POST localhost:5173/assistant/session -H 'content-type: application/json' \
     -d '{"turnstile":"XXXX.DUMMY.TOKEN.XXXX"}' | jq -r .token)
   curl -N -X POST localhost:5173/assistant/chat -H "authorization: Bearer $TOKEN" \
     -H 'content-type: application/json' -d '{"message":"Where does Yash work now?"}'
   ```

   The reply is a stream of server-sent events: `turn.start`, `sentence`…, `meta`, `turn.end`.

## Limits

All counts are per UTC day and live in D1. If D1 can't be reached, the assistant rests rather than answer uncounted. A ceiling var set to anything but a whole number counts as 0 (paused) and logs an error; `"0"` pauses on purpose.

| Limit | Value | When it is hit |
| --- | --- | --- |
| Session requests, per IP | 10 a minute (separate keys for `/session`, `/chat` and `/voice`) | 429 `rate_limited` |
| One answer at a time, per conversation | 1 | `/chat`: 409 `busy` |
| Message length, text | 12,000 characters (a voice transcript is cut at 4,000) | `/chat`: 400 `bad_request` |
| A long message | Over 4,000 characters counts as three questions, against the conversation, the visitor's day and the shared day | `/chat`: 429 `limit` or 503 `resting`, when three do not fit |
| Questions per conversation, text and voice together | 30 | `/chat`: 429 `limit`; voice: `error` event `limit`, then the socket closes (1008) |
| Mic audio per conversation | 600 s | voice: `error` `limit`, socket closes |
| Model turns per visitor (client IP), text and voice | `DAILY_TURNS_PER_IP` = 60 | `/chat`: 503 `resting` with reason `visitor`; voice: `error` `resting` with reason `visitor`, socket closes |
| Model turns, everyone | `DAILY_TURNS` = 400 | `/session` reports `resting` with its reason (`"ceiling"`, `"visitor"` or `"outage"`, or `null`), here `"ceiling"`; `/chat`: 503 `resting`; voice: `error` `resting`, socket closes |
| Mic seconds sent to Deepgram Flux, everyone | `DAILY_VOICE_SECONDS` = 1800, reserved 15 s at a time | voice rests: `/session` returns `mode: "text"`; an open socket gets `error` `voice_resting` and closes; text carries on |
| Characters sent to MiniMax speech, everyone | `DAILY_TTS_CHARS` = 60000, reserved 500 (one reply) at a time | voice rests, as above |
| Mic seconds per visitor (client IP) | `DAILY_VOICE_SECONDS_PER_IP` = 300, reserved 15 s at a time with everyone's block | voice rests for that visitor, as for everyone's seconds, above |
| Spoken reply | 500 characters | sentences past it arrive with `spoken: false`: captions only, never spoken |
| Answers per voice connection | 15, and 5 speech-to-text sessions | once the 15th answer ends, or the 5th Deepgram session closes (Deepgram closes one after about 60 s without audio, so the visitor is quiet then), the server sends `listening` and closes the socket normally (1000) with the reason `reconnect`. The client opens a new socket on the same session on its own and the conversation continues: the answer keeps playing, mic audio waits for the new socket, and the snapshot does not change. If the conversation has no questions left, the turn-limit close is sent instead |

The visitor is the client IP, kept only as an HMAC of the day and IP under `IP_HASH_KEY`, so D1 never holds a raw IP. A turn is counted for the conversation first, then the visitor and everyone together at once; any refusal gives the others back. Each 15 s block of mic audio is reserved from everyone's seconds and the visitor's own at once, under a second `daily_ip` row keyed by an HMAC that includes the unit; if either refuses, voice rests as above (at upgrade: the socket is accepted, gets `voice_resting` and closes 1008; `/session` says `mode: "text"` for that visitor), and the one that succeeded is given back. On close the unused part goes back to both, only to the same UTC day. `ASSISTANT_MODE` is `voice` by default, `text` turns voice off, and `off` refuses everything (503). Without `DEEPGRAM_API_KEY`, `voice` serves text: `/session` says `mode: "text"` and `/assistant/voice` answers 503 `{"mode":"text"}`.

## Where data lives

| Where | Holds | Kept |
| --- | --- | --- |
| Conversation object (Durable Object) | Visitor text and answers (history), the token's secret hash, the session expiry | Deleted 30 days after the session expires |
| D1 `turns` | Measurements per turn: ids, timings, tokens, cost, coverage, gate and grounding counts. No question or answer text | 30 days |
| D1 `gaps` | Questions the knowledge only partly covered, as the visitor sent or said them, unredacted, with the first 8 characters of the conversation id, mode, coverage and cited refs. No answers | 30 days |
| D1 `daily` | Counts per unit per day, and the alert claims (`alert:<kind>`) | 7 days |
| D1 `daily_ip` | Turns and mic seconds per visitor per day, each keyed by an HMAC of the day and IP (seconds: with the unit too) | Until its UTC day ends |
| Worker logs | Operational lines (status codes, error codes, counts). Never visitor or answer text, keys or addresses | Per the account's Workers Logs retention |

Every vendor's handling of visitor data is in [docs/decisions/0002-data-handling.md](docs/decisions/0002-data-handling.md). The hourly cron does all the deleting except the Durable Object's own alarm.

**Turn log.** After every answer ends, the Worker writes one row to `turns`, off the visitor's path: a failed write is logged, and the answer is unaffected. The row holds measurements only: the turn and conversation ids, mode, model, protocol, prompt and knowledge hashes, timings, tokens, estimated cost, coverage, whether the data line came out ok, missing or invalid, the mic seconds and spoken characters a voice turn used, what the output gate dropped or flagged, how many claims the grounding check found unsupported or uncited, whether the visitor stopped it, and any error code. Canary rows are tagged `source = 'canary'`.

**Gap log.** "What is missing": when a reply's data line parsed with coverage `adjacent` or `none` (the pressed-answer rule's filled-in line included), the Worker writes the question to `gaps`, off the visitor's path like the turn log; the canary's questions are skipped. A failed write is logged without the question. Read the last 30 days, newest first, then write the missing knowledge:

```sh
npm run gaps         # the deployed database (wrangler d1 execute DB --remote)
npm run gaps:local   # the local one in playground/.wrangler/state
```

## Demo mode

`ASSISTANT_DEMO=1` serves a few scripted replies and silent speech instead of MiniMax. It applies only while `MINIMAX_API_KEY` is missing: a key always wins. Without the key and without the flag the Worker is misconfigured, never quietly a demo: `/assistant/session` answers 503 `not_configured`, the canary fails with `not configured`, and `/assistant/health` says what is missing. `.dev.vars.example` sets the flag; production `wrangler.jsonc` never does.

## Browser client

`src/client` is framework-free and is copied unedited into YashOS (with the zod-free files of `src/protocol`). A page binds to one `AssistantSession` and renders its `snapshot` (`subscribe` notifies on change; `useAssistant` in `src/client/react.ts` wraps both for React). Text: `start()`, `ask(text)`, `stop()`, `reset()`, `dispose()`. Voice, called from a click or key press:

- `startVoice()` connects and turns the mic on; `talk()` does the same when voice is off (reopening it on the same session, so the conversation keeps its history), or turns the mic live now, interrupting the answer in progress. Both resolve once the mic is up, and never reject.
- `pauseTalking()` lets go of hold-to-talk: the mic sends silence until the turn starts (at most 6 s), then turns off, and no listening window follows that answer.
- `interrupt()` stops the spoken answer; `stopVoice()` ends voice; `setSpeakerMuted(muted)` silences the answer, which plays on as if audible.
- `readLevels(out)` fills a `Float32Array` with band levels from 0 to 1 and returns `"mic"`, `"voice"` or null. It allocates nothing, so read it once per animation frame and write the bars directly, not through React state.

`snapshot.voice` holds `state` (the server's turn state), `transcript`, `mic` (`off`, `live` or `muted`), `followUp` (the 8 s listening window after an answer is open), `playing` (the answer and sentence being heard, or null: the page's "speaking") and `ended` (why voice ended: `connect`, `dropped`, `idle`, `mic_blocked`, `mic_missing`, `mic`, `listening`, `resting`, `limit` or `reconnect`; null while voice is on or when the visitor ended it). `reconnect` means the connection took its share of answers (see Limits) and opening the next one on its own failed; normally that swap goes unnoticed, with no `ended` and no `connecting`. `talk()` continues the conversation on a new one, so a page can offer "tap to keep talking". Whenever the server closes voice while an answer is still playing (a limit close comes right after the last answer), the mic turns off at once and `ended` is set once that answer has played, or as soon as `interrupt()` cuts it. A client from before `reconnect` sees an unknown close reason and reports `dropped`, which also offers to start voice again, so the protocol version stays 2. An assistant message has `heardThrough` when its spoken answer was cut off (the last sentence heard, or null for none) and `speechFailed` when its speech failed and the rest is text only. The design is in [docs/superpowers/specs/2026-11-26-voice-view-client-design.md](docs/superpowers/specs/2026-11-26-voice-view-client-design.md).

## Health, canary and alerts

`GET /assistant/health` returns `ok`, `mode`, `demo`, and `missing`: the names, never the values, of missing required config (`TURNSTILE_SECRET`, `IP_HASH_KEY`, and `MINIMAX_API_KEY` outside demo mode), of what voice needs (`DEEPGRAM_API_KEY`, while `ASSISTANT_MODE` is `voice`) and of optional config (`ALERT_TO`). `ok` is false, with status 503, while anything required or anything voice needs is missing; without `DEEPGRAM_API_KEY` text still answers.

**Canary.** Every hour (cron `17 * * * *`) the Worker asks "Where does Yash work now?" through `/assistant/chat`, the way a visitor does, and logs `canary ok in <ms> ms` or `canary failed: <reason>`. The reason is an HTTP status, an error code, a missing event, `not configured` or `assistant is off` (it does not ask while `ASSISTANT_MODE` is `off`), never answer text. It spends one of the day's turns; once they are used up it does not ask, logs `canary skipped: resting` and that is not a failure. A 503 `resting` from the ask itself, with reason `outage` or none, is a failure, `ledger unavailable` (the database is down); any other reason is reported with the reason added. A failure is run once more straight away. It sends no `cf-connecting-ip`, so it counts against the per-IP bucket `"unknown"` (24 a day, up to 48 with the retry, still under 60). Its turns are tagged `source = 'canary'`. To run it under `npm run dev`, open `/cdn-cgi/local/scheduled` on the dev server.

**Outage flag.** One row in D1 that rests the assistant for every visitor. A turn that ends `llm_auth` or `llm_quota` sets it, and so do two failed canary runs in a row; the first reason is kept. A canary that passes clears it. One outage sends one email, however long it lasts and across UTC days. A canary skipped as resting leaves the flag as it was.

**Voice outage flag.** A second row that rests only voice; text carries on. Deepgram refusing the upgrade with 401 or 403 (the key) sets it as `stt_auth`, and 402 (the credit is used up) as `stt_quota`. While it is set, `/session` says `mode: "text"` and a voice socket gets `voice_resting` and closes. Each hourly run opens one Flux session with no audio while the flag is set, and clears it once Deepgram accepts. One `voice_outage` email per outage. A 429 or 5xx from Deepgram is an ordinary `stt_failed`.

**Alerts.** Every failure a visitor could have seen, and a few things that stop visitors before they start, email the owner through the `ALERT_EMAIL` binding, from `ALERT_FROM` to the `ALERT_TO` secret, at most once per kind per UTC day (claimed in `daily` as `alert:<kind>` before sending):

| Kind | When |
| --- | --- |
| `outage` | the flag was set (the provider's key or plan failed, or two canary runs failed), with the reason |
| `voice_outage` | the voice outage flag was set: Deepgram refused the key (`stt_auth`) or the credit is used up (`stt_quota`) |
| `answer_failed` | a visitor's answer ended in an error, or the canary failed once and then passed, with the code |
| `voice_failed` | speech recognition or speech output failed (`stt_failed`, `tts_failed`, `tts_timeout`) |
| `slow` | the canary took more than 10 s end to end |
| `resting` | the day's shared turns are used up |
| `misconfigured` | required config is missing, or `DEEPGRAM_API_KEY` while voice is on (names listed) |
| `voice_resting` | the day's shared listening seconds or spoken characters are used up (a visitor who only used up their own raises nothing) |
| `visitors_blocked` | Turnstile itself is failing on our side, so every visitor is refused: the codes are listed. A visitor's own bad or expired token raises nothing. The hourly check cannot see this because it skips Turnstile |
| `weekly` | not a failure: a summary of the week to date (counts only), sent on Mondays from 03:00 UTC. It also shows the bot and its email are alive, so if it stops coming, something is down. It is sent even while the assistant is `off` |

The body is the kind, the UTC time and the reason, never visitor text (the weekly summary holds counts only). Without `ALERT_TO` or the binding, a warning is logged instead; staging has no binding, so nothing is sent there. If sending fails the claim is given back, so the next hour tries again. If the claim itself fails (the database is down), the email is sent anyway and the failure logged: at most one an hour during an outage. An assistant switched `off` on purpose raises nothing.

## Deploying

Deploy with `npm run deploy` (or `npm run deploy:staging`), never a bare `wrangler deploy`. The Vite plugin builds the Worker into `dist/yashos_assistant/` with its own `wrangler.json`, and the scripts deploy that file. Because Vite's root is `playground/`, the plugin's redirect file lands in `playground/.wrangler/deploy/`, where `wrangler` won't use it. Other `wrangler` commands (`secret put`, `d1 migrations apply`, `d1 execute`) read `wrangler.jsonc` directly; add `--env staging` for the staging copy.

**Staging** is a separate Worker, `yashos-assistant-staging` on workers.dev, defined under `env.staging` in `wrangler.jsonc`. It has its own D1 database, Turnstile's test secret, voice on, with ceilings of 100 answers, 300 s of listening and 30,000 spoken characters a day (and 300 s of listening per visitor too), and no alert email. It needs its own `DEEPGRAM_API_KEY` secret for voice: `npx wrangler secret put DEEPGRAM_API_KEY --env staging`. Anyone with its URL can use it, within those limits. Remove it with `npx wrangler delete --env staging`. `npm run gaps -- --env staging` reads its gap log.

### First production deploy

Production is two routes, `yashos.dev/assistant/*` and `www.yashos.dev/assistant/*` (in `wrangler.jsonc`), with no workers.dev or preview URL; the site's own Worker serves everything else. Run these once, in order:

1. Create the database (done on 2026-11-25, and its id is in `wrangler.jsonc`, so only for a rebuild): `npx wrangler d1 create yashos-assistant`, then put the id it prints in `wrangler.jsonc` as `database_id` under `d1_databases`.
2. Apply every migration, through `0007_flags.sql`: `npx wrangler d1 migrations apply DB --remote`. Until then the assistant rests, because the ledger fails closed.
3. Set the required secret `TURNSTILE_SECRET`. The first `secret put` creates the Worker, which is why each one names it with `--name yashos-assistant`: `npx wrangler secret put TURNSTILE_SECRET --name yashos-assistant`. It must be the secret paired with the site key YashOS uses for the assistant's widget, not the test one.
4. Set the required secret `IP_HASH_KEY`: `openssl rand -hex 32 | npx wrangler secret put IP_HASH_KEY --name yashos-assistant`.
5. Set the required secret `MINIMAX_API_KEY`: `npx wrangler secret put MINIMAX_API_KEY --name yashos-assistant`.
6. Set the secret `DEEPGRAM_API_KEY`, for voice (without it the assistant serves text only): `npx wrangler secret put DEEPGRAM_API_KEY --name yashos-assistant`. For staging: `npx wrangler secret put DEEPGRAM_API_KEY --env staging`.
7. Verify the alert address as a destination in Cloudflare Email Routing. Email Routing on `yashos.dev` is enough; no Email Sending onboarding is needed (`ALERT_FROM` is `assistant@yashos.dev`).
8. Set the optional secret `ALERT_TO` to that verified address: `npx wrangler secret put ALERT_TO --name yashos-assistant`. Without it alerts are only logged.
9. Leave `ASSISTANT_DEMO` unset; it is for `.dev.vars` only.
10. Deploy: `npm run deploy`.
11. Check `https://yashos.dev/assistant/health` replies `ok: true` with nothing required or voice missing: `curl -s https://yashos.dev/assistant/health`.
12. Check `https://yashos.dev/assistant/blueprint` loads in a browser.
13. Check a voice session connects over `wss://yashos.dev/assistant/voice`, by starting one from the YashOS widget with the real Turnstile site key.
14. After the next hourly run (minute 17), check the logs show `canary ok`: `npx wrangler tail`.

Also worth doing once: check the Rate Limiting binding works on the account's plan (an 11th `POST /assistant/session` from one IP within a minute should get `429`), confirm the voice ceilings against the Deepgram and MiniMax dashboards, and check in the Deepgram Console under Usage > Logs that a voice request shows `mip_opt_out` as `true`.

Production launches on Workers Free (decided 2026-11-25). Speech-to-text moved from Workers AI to Deepgram's own API on 2026-11-28, paid from the account's one-time $200 credit, so there is no shared 857 s Workers AI allowance any more. Voice is capped at 1,800 s of listening a day: at about $0.0077 a minute that is at most about $0.23 of credit a day (Deepgram listed $0.0065 a minute on 2026-11-28), and about 22,500 of Workers Free's 100,000 Durable Object requests (the mic sends 12.5 frames a second). Raise it if it is hit often. On Workers Free an invocation may make 50 external subrequests, and a voice socket appears to be one invocation for its whole life: each answer makes 2 (MiniMax's model and speech), 3 when the model retries, and each Deepgram session 1 (the Workers AI binding call did not count). So a socket closes with `reconnect` after 15 answers or 5 Deepgram sessions, and the client continues on a new one (see Limits). Staging's hourly text check passed every hour from 12 to 24 November apart from provider errors, so the 10 ms CPU limit has not been a problem for text. Details in [docs/research/stt-options.md](docs/research/stt-options.md). Confirm the voice ceilings against the Deepgram and MiniMax dashboards; after the first live week, compare Deepgram's usage with the sum of `audio_in_seconds` in `turns`.
