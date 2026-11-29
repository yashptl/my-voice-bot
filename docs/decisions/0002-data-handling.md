# 0002: How each processor handles visitor data

- **Status:** Recorded 2026-11-07 (Phase 0, Task 11); owner decisions and the data inventory added 2026-11-11; Deepgram's own API replaced Workers AI for speech-to-text on 2026-11-28 (the Deepgram section was re-read that day). Feeds the privacy decision in [0001](0001-phase-0-results.md) and the visitor disclosure.
- **Method:** Primary sources only (each vendor's own policies, terms and docs), all read 2026-11-07. Wording is summarised, not quoted. **Not stated** means the sources listed here don't say. It does not mean "no".

## What reaches whom

| Processor | Receives | Returns |
| --- | --- | --- |
| MiniMax text API (`MiniMax-M3.1-Flash` / `MiniMax-M3`) | The stable prompt (rules plus public knowledge), the conversation so far and the visitor's message, typed or transcribed | Reply text (thinking stays inside the adapter) |
| MiniMax speech API (`speech-2.8-turbo`) | The assistant's reply sentences only, never visitor text | 24 kHz PCM audio |
| Deepgram, running Flux (`flux-general-en`) on its own API since 2026-11-28 | Visitor microphone audio in voice mode (16 kHz PCM), and the knowledge's keyterms (public names such as Yash's employers) in the request URL | Transcripts and turn events |
| Cloudflare Workers and Durable Objects (this app's own runtime and storage) | Everything above, in transit; the `Conversation` object holds the history, deleted 30 days after the session expires | Not applicable |

The code strips invisible characters and caps length, and nothing more: visitor text is not redacted (see Owner decisions below).

## MiniMax (text and speech API)

| Item | Finding |
| --- | --- |
| Legal entity | Nanonoble Pte. Ltd., registered in Singapore. It provides the Open Platform under the Terms and is named as the data controller in the API Privacy Policy. |
| Jurisdiction | Singapore. The Terms are governed by Singapore law, and disputes go to arbitration at the Singapore International Arbitration Centre. |
| Data region | The API Privacy Policy (section 9) says the personal data it covers is stored in a data center in the United States, and processed there by MiniMax or third-party vendors. Its EEA section repeats this and cites the EU-US Data Privacy Framework. The cloud provider is not stated. The policy's Singapore section says MiniMax generally does not move data out of Singapore, which conflicts with section 9. The Terms mention choosing the United States as a "service region" without saying which region `api.minimax.io` serves (not stated). |
| Retention of API inputs and outputs | **Text:** no period is stated. The Privacy Policy lists Input (text, voice and other content) and Output among the data it processes. It keeps personal data while needed for its purpose or as the law allows, then deletes or anonymises it. **Speech:** the API Overview says the speech interfaces are stateless and that a call does not store user data. Whether logs or safety reviews are an exception is not stated. |
| Training and opt-outs | The Terms let MiniMax use input and generated content to provide, maintain, develop and improve its Services. The confidentiality clause also allows using confidential information to improve algorithms. The Privacy Policy rules out only two narrower uses: inferring characteristics about a person, and training to profile or target consumers. It also allows commercial analysis of de-identified data for research and development. **No opt-out is stated**: the sources read show no API flag, console setting or request route. For speech, nothing about training is stated beyond the no-storage line. |
| Sub-processors | None are named, and no sub-processor list or data processing agreement was found. The Privacy Policy names only categories: group affiliates (including for system maintenance and data hosting), and third parties for payments, login, statistics and advertising, security and anti-fraud. |
| Customer duties | The Terms make Yash, as the API customer, responsible for having consent from the people whose personal information is sent. Data requests go to MiniMax at api@minimax.io. |
| Sources (read 2026-11-07) | API Terms of Service, effective March 30, 2026: https://platform.minimax.io/protocol/terms-of-service · API Privacy Policy, updated March 30, 2026: https://platform.minimax.io/protocol/privacy-policy · Overview pages that link the product terms and policies: https://www.minimax.io/terms-of-service-v2.html (updated April 15, 2026) and https://www.minimax.io/privacy-policy-v2.html · API Overview (speech is stateless): https://platform.minimax.io/docs/api-reference/api-overview. The consumer Audio app policy at minimax.io/audio covers MiniMax's own apps, not the API, so it does not apply. The M3 training-content summary linked from https://platform.minimax.io/docs/guides/transparency could not be read as text and is not relied on. |

## Cloudflare Workers AI (where Flux ran until 2026-11-28)

Since 2026-11-28 Workers AI receives nothing: the mic audio goes to Deepgram directly (next section). The findings below are kept for the record; the last row still applies, because the Durable Object and D1 are Cloudflare's.

| Item | Finding |
| --- | --- |
| Legal entity | Cloudflare, Inc., San Francisco, California, US. For content that customers send through its services, it acts as a processor working on the customer's instructions (Privacy Policy). |
| Jurisdiction | United States. The Self-Serve Subscription Agreement is governed by California law and sends most disputes to arbitration. It incorporates Cloudflare's customer data processing addendum (DPA). Transfers from the EU, UK and Switzerland rely on Data Privacy Framework certifications, with standard contractual clauses as the fallback. |
| Data region | Workers AI runs models on GPUs across Cloudflare's network. Neither the data-usage page nor the Flux page says where a request is processed, and neither offers region pinning (not stated). The sub-processor list names CoreWeave, Inc. (United States) and Nebius BV (England) for Workers AI. |
| Retention of inputs and outputs | Zero data retention: for standard inference, inputs and outputs are not kept once the response is delivered. The exceptions are storage features the customer chooses (R2, KV, Durable Objects, Vectorize, AI Gateway logs or cache, application logs, batch or async jobs) and legal or safety obligations. Operational metadata (ids, timestamps, sizes, counts, latency, status codes) is kept, without content. The Flux model page marks the model "Zero data retention: Yes". |
| Training and opt-outs | Cloudflare says it does not train AI models on Workers AI customer content. Content kept for legal or safety reasons is not used to train or improve any product. No opt-out is needed. |
| Sub-processors | For Workers AI, the list names CoreWeave, Inc. (US) and Nebius BV (England). Cloudflare Group companies may also act as sub-processors for support work. Deepgram is not on the list. |
| What this means here | The `Conversation` Durable Object stores visitor text and transcripts. That storage is a feature this app chooses, so the zero-retention promise does not cover it: its retention is this app's own 30-day deletion commitment. For the Durable Object that is enforced in code: `init` sets a storage alarm for 30 days after the session expires, and the alarm deletes everything the object stored (`deleteAll`). The D1 turn log holds no visitor text (measurements only, see `migrations/0001_init.sql`), and the hourly cron deletes its rows 30 days after they were written. The gap log does hold visitor text, on the same 30-day schedule (see the data inventory). |
| Sources (read 2026-11-07) | Workers AI data usage, last updated Oct 16, 2026: https://developers.cloudflare.com/workers-ai/platform/data-usage/ · Flux model page: https://developers.cloudflare.com/workers-ai/models/flux/ · Workers AI overview: https://developers.cloudflare.com/workers-ai/ · Privacy Policy, effective Nov 4, 2025: https://www.cloudflare.com/privacypolicy/ · Self-Serve Subscription Agreement, updated Sept 12, 2025: https://www.cloudflare.com/terms/ · Sub-processors, updated Oct 1, 2025: https://www.cloudflare.com/gdpr/subprocessors/cloudflare-services/ |

## Deepgram (speech-to-text since 2026-11-28)

| Item | Finding |
| --- | --- |
| Role here | Since 2026-11-28 the Worker opens Flux on Deepgram's own API (`wss://api.deepgram.com/v2/listen`) and streams the visitor's mic audio to it in voice mode. Deepgram returns transcripts and turn events. Text mode sends Deepgram nothing. |
| Legal entity | Deepgram, Inc., San Francisco, California, US (Deepgram Terms, effective Aug 6, 2026). |
| Jurisdiction | California law, with most disputes sent to individual arbitration. |
| Data region | The adapter uses the global endpoint, which carries no data residency guarantee. Deepgram has regional endpoints (EU, Australia, India); a full in-region guarantee needs both a regional endpoint and `mip_opt_out=true`. None is used. |
| Retention | Requests join the Model Improvement Program (MIP) by default, and then Deepgram keeps audio and transcripts to improve its models. **Every request this app makes carries `mip_opt_out=true`**, and for opted-out requests the audio and transcript are retained only for the duration needed to process the request ("zero data retention" in Deepgram's words). Request metadata and usage logs, which contain no audio, text or transcripts, are retrievable for 90 days, and summarised usage is kept beyond that. Keyterms sent in the URL can appear in those usage records (`redact_usage=true` would hide them; not used, as they are public names from the knowledge). An opted-out request shows `mip_opt_out` as `true` in the Deepgram Console under Usage > Logs, which is how to check it. |
| Training and opt-outs | Deepgram's Terms grant it a broad licence to use customer content, including to train models, with the per-request opt-out above. Deepgram's changelog of 2026-03-05 says pay as you go and Growth customers can opt in or out of the MIP with no change to the rates on deepgram.com/pricing, so opting out costs nothing extra on Yash's pay as you go account. (An older community answer said opting out raised the rate; the changelog supersedes it.) |
| Sub-processors | Deepgram's list (read 2026-11-28) names 45 sub-processors, by the type of data each handles; no locations and no update date are given. Those listed for audio: Amazon Web Services and Oracle Cloud (hosting, storage, compute), Baseten (model deployment and inference), Cloudflare (security, performance, traffic routing), Coval (evaluation of AI agents), and OpenAI and Anthropic ("interactive text and audio", which reads as Deepgram's Voice Agent product, not speech-to-text). The rest handle sign-up and account data only (CRM, analytics, payments, support tools). The page also says Deepgram may use unnamed third-party speech recognition providers to evaluate its models; whether that can include opted-out requests is not stated. |
| Sources (read 2026-11-28) | Your data at Deepgram: https://developers.deepgram.com/trust-security/your-data · Model Improvement Partnership Program: https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program · Changelog, 2026-03-05: https://developers.deepgram.com/changelog/2026/3/5 · Sub-processors: https://deepgram.com/privacy/subprocessors · Flux API reference (`mip_opt_out`, `redact_usage`): https://developers.deepgram.com/reference/speech-to-text/listen-flux · Deepgram Terms (read 2026-11-07): https://deepgram.com/terms |

Until 2026-11-28, Flux ran on Workers AI, and whether any audio reached Deepgram then was not stated; the adapter sent `mip_opt_out: "true"` there too.

Not covered: Anthropic. The `anthropic-haiku` profile runs only in the probes, and only when `ANTHROPIC_API_KEY` is set. The Worker refuses it: `buildProviders` (in `src/worker/providers.ts`) throws when `LLM_PROFILE` is `anthropic-haiku`, with or without a key, so it never sees visitor data in Phase 0. It needs its own entry here, and that profile added to the visitor allowlist in `buildProviders`, before it serves visitors. Where Cloudflare stores the `Conversation` Durable Object was not researched either.

## Owner decisions (2026-11-11)

1. **No redaction of visitor input.** Emails and phone numbers a visitor types are not removed before the model sees them, and the gap log (below) keeps the question as sent. Visitor text reaches MiniMax as typed. This replaces the earlier Phase 1 plan to redact. The output gate still blocks emails and phone numbers in answers, so the assistant never repeats one, and the disclosure still asks visitors not to share personal details.
2. **MiniMax stays the text model, with its terms accepted.** Yash accepts the MiniMax API terms as read above: no stated retention period, input and output may be used to improve its services, and no opt-out stated. The visitor disclosure (`src/client/disclosure.ts`) names those terms: that messages go to MiniMax, which writes the answers and the voice and may use them to improve its services. The "If MiniMax's terms become a blocker" route below stays available.

## Data inventory (this app's own storage)

| Where | Holds | Visitor text? | Kept |
| --- | --- | --- | --- |
| `Conversation` Durable Object | History (questions, answers, transcripts), the token's secret hash, the session expiry | Yes | Deleted 30 days after the session expires (storage alarm) |
| D1 `turns` | One row of measurements per turn (`migrations/0001_init.sql`) | No | 30 days, deleted hourly |
| D1 `gaps` | Questions the knowledge only partly covered (coverage `adjacent` or `none`): the question as sent or transcribed, unredacted, plus the first 8 characters of the conversation id, mode, coverage, cited refs and time (`migrations/0006_gaps.sql`). Never the answer. Not written for the hourly canary | Yes | 30 days, deleted hourly |
| D1 `daily` | Day, unit and count for the shared ceilings, and the `alert:<kind>` claims | No | 7 days |
| D1 `daily_ip` | Turns per visitor per day, keyed by an HMAC-SHA256 of the day and client IP under the `IP_HASH_KEY` secret: no raw IP, and one day's rows cannot be matched to another's (`migrations/0005_daily_ip.sql`) | No | Deleted once its UTC day ends |
| D1 `daily_ip` (voice) | Mic seconds reserved per visitor per day, in the same table under a key that also includes the unit: HMAC-SHA256 of `<day>\|<client IP>\|voice_seconds` with the same secret. No raw IP; no migration | No | Deleted once its UTC day ends |
| Worker logs | Status codes, error codes, counts. By rule never visitor or answer text, keys or addresses | No | Per Workers Logs retention |

Alert emails (kind, UTC time, reason code) never contain visitor text, and the weekly summary holds counts only. Yash reads the gap log with `npm run gaps`.

## What the visitor disclosure can truthfully say

A line these sources support. The last sentence describes Phase 1 commitments and becomes true only once they ship:

> This is an AI assistant. Your messages go to MiniMax, a Singapore company that stores data in the US and may use it to improve its services; MiniMax writes and speaks the replies. In voice mode, your speech is turned into text by Deepgram, which keeps the audio and text only while it processes them. Please don't share personal details. Yash may read conversations, and this assistant deletes its copy after 30 days.

The disclosure in `src/client/disclosure.ts` says, since 2026-11-28, that in voice mode messages go to Deepgram, "which turns speech into text without keeping it".

It must **not** claim any of these:

- that MiniMax doesn't train on visitor messages;
- that MiniMax deletes them after any set time;
- that data stays in one region;
- that "no one else keeps a copy";
- that Deepgram keeps no record at all. With `mip_opt_out=true` it keeps no audio or transcript after processing, but it keeps request metadata and usage logs (no content) for 90 days.

## What stays unknown

1. How long MiniMax keeps text API inputs and outputs, and whether logs or safety reviews are kept apart from them.
2. Whether MiniMax actually trains on API traffic (the Terms allow it), and whether there is any opt-out, for example by contract or on request.
3. Which region `api.minimax.io` serves compared with the US West host `api-uw.minimax.io`. Also how the Singapore section's statement squares with the US data center in section 9.
4. Whether the "stateless, does not store user data" statement for speech also covers logging and abuse monitoring.
5. Which of Deepgram's audio sub-processors (or which region) handles a given request on the global endpoint, and whether the unnamed third-party providers Deepgram uses to evaluate its models can see opted-out audio.
6. (Until 2026-11-28 only.) Whether a Workers AI Flux request sent anything to Deepgram, and which Cloudflare location or sub-processor handled it.

Points 1 to 3 can be asked of MiniMax in writing (api@minimax.io), and point 5 of Deepgram support. A written answer would replace "not stated" here.

## If MiniMax's terms become a blocker

Only configuration and one adapter change. Every vendor sits behind a port.

- **Text:** set `LLM_PROFILE` to another profile in `src/adapters/llm-profiles.ts`, such as `anthropic-haiku` with `ANTHROPIC_API_KEY`, once that vendor has its section here and the profile is on the visitor allowlist in `src/worker/providers.ts`. Nothing else changes in the brain, protocol, client or Flux.
- **Voice:** write a different `TtsPort` adapter and select it in `src/worker/providers.ts` in place of `createMiniMaxTts`. The voice loop, protocol and client keep working unchanged.

The new vendor then gets its own section in this record before it serves visitors.
