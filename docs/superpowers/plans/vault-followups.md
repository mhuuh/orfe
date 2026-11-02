# Vault: open follow-ups

Left open after the vault plan. Only the trust gate blocks anything, and only a future ability.

## Blocker for any `untrusted` ability
Nothing in the app is `untrusted` today, so the gate stays closed. The first ability that reads outside content must do both of these first:
- `needsOk` in `src/lib/abilities/registry.ts` looks only at the current reply. It must cover every `untrusted` step in the sent window, or a hostile page read one reply ago can still drive a note write.
- Spec §13 says a chat with private data, untrusted content and an outward channel at once must warn or refuse. That check does not exist yet. Build it before the trait is used.

## 20-case tool eval
Spec §15. Run 20 realistic cases across Mikael's main models: search before answering, saving nothing, a stale edit, a refusal followed by the right next step, a protected note, `chat/` against `shared/`. It uses the `oddsandends.key` budget. Score whether the tool choices were right, not the prose. It blocks nothing. If a model does badly, the fix is its ability instructions or a per-model rule.

## Summary model blind A/B
Spec §11. Compare on Mikael's own chats, with the model names hidden. Haiku 5.5 and Gemma come first, against today's `google/gemini-3.1-flash-lite`.
- **The language finding.** Summaries of Finnish text come out in English: 26 of 27 in the test chat, also for the Finnish half. The prompt says not to translate, and that does not hold. `docs/research/live-checks-2026-11.md` has the four prompt variants: today's prompt and a generic last line gave English. A stronger system rule gave short Finnish. A last line that names the language gave Finnish at about the asked length.
- Naming the language needs a check per span. The share of ä and ö is enough. A mixed span is unsolved.
- A translated "Exact phrases" heading would hide the quotes from the clip. Headings stayed in English in all 6 Finnish replies so far. Check this in the A/B, for each model.
- Summaries in Finnish run longer per word, so one in Finnish gets about 20% fewer words for the same characters.
- Two calls on one model prove little, so nothing is tuned yet.

## Stemmers
Check both stemmers against a real Snowball word list, input by expected stem. Today's evidence is a few hand-picked words. `@orama/stemmers` carries the Finnish one and `porter2` the English one. A word that fails costs a search miss, not data.

## Check on the real phone
- The search bench page (`?bench`) stays until Mikael has run it. Remove nothing about it.
